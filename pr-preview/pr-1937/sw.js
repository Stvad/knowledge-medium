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
		buildId: "9dbccc947bab-a2d2cd0e",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1937/\":\"1e39800fe4cd49ce\",\"/knowledge-medium/pr-preview/pr-1937/index.html\":\"1e39800fe4cd49ce\",\"/knowledge-medium/pr-preview/pr-1937/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1937/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1937/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1937/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1937/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1937/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1937/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1937/assets/FacadeVFS-BMPN1lJ9.js\":\"183a7251b34b849b\",\"/knowledge-medium/pr-preview/pr-1937/assets/OPFSCoopSyncVFS-CESWiSsn.js\":\"fd60eaba24b26202\",\"/knowledge-medium/pr-preview/pr-1937/assets/OPFSWriteAheadVFS-BrtoAdd-.js\":\"1fdb23891aacb533\",\"/knowledge-medium/pr-preview/pr-1937/assets/wa-sqlite-B3WjRIy8.js\":\"42b802606f6ddc78\",\"/knowledge-medium/pr-preview/pr-1937/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1937/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1937/assets/wa-sqlite-async-C76_IWSv.js\":\"d6bc1ece6866a086\",\"/knowledge-medium/pr-preview/pr-1937/assets/worker-BPNWC-JI.js\":\"6cab6a25cfff74b4\",\"/knowledge-medium/pr-preview/pr-1937/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1937/chunks/app-BnuHxU9e.js\":\"9e9a1f28b7cde28b\",\"/knowledge-medium/pr-preview/pr-1937/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1937/index.js\":\"49d23ae95ea5e4ba\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1937/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1937/assets/AccessHandlePoolVFS-DXA9Qjmn.js\":\"23c0d4fcdc4bd8d0\",\"/knowledge-medium/pr-preview/pr-1937/assets/IDBBatchAtomicVFS-ClFyoGmW.js\":\"c43b14ad9139ce3f\",\"/knowledge-medium/pr-preview/pr-1937/assets/MemoryVFS-DwbsRN87.js\":\"c8465eec89473bcd\",\"/knowledge-medium/pr-preview/pr-1937/assets/SimpleOpfsFileSystem-BxQQpFp7.js\":\"98a51c245b07de2f\",\"/knowledge-medium/pr-preview/pr-1937/assets/mc-wa-sqlite-Cifb0WWC.js\":\"09f18e8030b42718\",\"/knowledge-medium/pr-preview/pr-1937/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1937/assets/mc-wa-sqlite-async-ChOoBkFo.js\":\"f3077d8afe9b4006\",\"/knowledge-medium/pr-preview/pr-1937/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1937/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1937/chunks/AccessHandlePoolVFS-zOfwBCAD.js\":\"9aae84544e05c83a\",\"/knowledge-medium/pr-preview/pr-1937/chunks/FacadeVFS-OP6xjF3v.js\":\"6184ecb7b2282fa8\",\"/knowledge-medium/pr-preview/pr-1937/chunks/IDBBatchAtomicVFS-CDlPIPV_.js\":\"168b0951f70a7af6\",\"/knowledge-medium/pr-preview/pr-1937/chunks/MemoryVFS-CAazpLPp.js\":\"063f288d2b80e031\",\"/knowledge-medium/pr-preview/pr-1937/chunks/OPFSCoopSyncVFS-rryp64Xv.js\":\"1dc0e3f7275afbe2\",\"/knowledge-medium/pr-preview/pr-1937/chunks/OPFSWriteAheadVFS-B8hNz4La.js\":\"a30435ff54b0d4eb\",\"/knowledge-medium/pr-preview/pr-1937/chunks/Preview-tigFNvNU.js\":\"75757f050617f874\",\"/knowledge-medium/pr-preview/pr-1937/chunks/SimpleOpfsFileSystem-B_Kgft2r.js\":\"f2c4cfc3a79ee2a2\",\"/knowledge-medium/pr-preview/pr-1937/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1937/chunks/card-DCOj0paW.js\":\"1e90a2d9bd54c32e\",\"/knowledge-medium/pr-preview/pr-1937/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1937/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1937/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1937/chunks/dist-C8hebzWT.js\":\"99caeb8f0ec18816\",\"/knowledge-medium/pr-preview/pr-1937/chunks/freezeExtensionImports-Bzg9kx3c.js\":\"9e48c08f1ffcdc2d\",\"/knowledge-medium/pr-preview/pr-1937/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1937/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1937/chunks/mc-wa-sqlite-CybxFThv.js\":\"6b72cbe373133685\",\"/knowledge-medium/pr-preview/pr-1937/chunks/mc-wa-sqlite-async-DCZCM-st.js\":\"94706209876e89d9\",\"/knowledge-medium/pr-preview/pr-1937/chunks/react-BBvGUr0T.js\":\"d17b316be6d3c07c\",\"/knowledge-medium/pr-preview/pr-1937/chunks/react-BqKb3iHP.js\":\"f480e48539917cd6\",\"/knowledge-medium/pr-preview/pr-1937/chunks/react-C1O2nf3f.js\":\"67b103b4a814668d\",\"/knowledge-medium/pr-preview/pr-1937/chunks/react-Ci0yKfMR.js\":\"1de39a7a951814dc\",\"/knowledge-medium/pr-preview/pr-1937/chunks/react-CwQAyZva.js\":\"c6e6f63093aad3e9\",\"/knowledge-medium/pr-preview/pr-1937/chunks/react-CygIv6tE.js\":\"a7cb76d45f4fbc1e\",\"/knowledge-medium/pr-preview/pr-1937/chunks/react-D2-hlohg.js\":\"d823ff9a0dc0683f\",\"/knowledge-medium/pr-preview/pr-1937/chunks/react-dom-server-legacy.browser.production-WYtwC6p2.js\":\"79e685d50f06cd15\",\"/knowledge-medium/pr-preview/pr-1937/chunks/react-dom-server.browser.production-4a-6YajN.js\":\"84e1a5f1571d9c42\",\"/knowledge-medium/pr-preview/pr-1937/chunks/react-dom-server.edge.production-XT0AWTTE.js\":\"033b631fbb291fde\",\"/knowledge-medium/pr-preview/pr-1937/chunks/react-iXVOXCEk.js\":\"316eaba646e80204\",\"/knowledge-medium/pr-preview/pr-1937/chunks/server.browser-HkPbXuMl.js\":\"48b9678f3ade6dc5\",\"/knowledge-medium/pr-preview/pr-1937/chunks/textarea-BvAPDPYM.js\":\"848257d0228b3e2c\",\"/knowledge-medium/pr-preview/pr-1937/chunks/ui-CSVNeOE4.js\":\"d8647c87b55c9da6\",\"/knowledge-medium/pr-preview/pr-1937/chunks/wa-sqlite-ClHGxqHt.js\":\"f79dfd7d93a3ba5a\",\"/knowledge-medium/pr-preview/pr-1937/chunks/wa-sqlite-async-BJtleEW3.js\":\"ad35736a04de79ca\",\"/knowledge-medium/pr-preview/pr-1937/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1937/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1937/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1937/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1937/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1937/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1937/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1937/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1937/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1937/src/App.js\":\"b9d6b53ccbb1557e\",\"/knowledge-medium/pr-preview/pr-1937/src/appUpdate.js\":\"cb43db55a549d859\",\"/knowledge-medium/pr-preview/pr-1937/src/appVersion.js\":\"504bb77850b22e54\",\"/knowledge-medium/pr-preview/pr-1937/src/bootstrap/initialLayout.js\":\"6ef16d4d59cfc390\",\"/knowledge-medium/pr-preview/pr-1937/src/bootstrap/openWorkspaceData.js\":\"f2800dfce0ea9a65\",\"/knowledge-medium/pr-preview/pr-1937/src/bootstrap/resolveWorkspace.js\":\"b851ae81979782cc\",\"/knowledge-medium/pr-preview/pr-1937/src/bootstrap/workspaceBootstrap.js\":\"59d91b31f479236f\",\"/knowledge-medium/pr-preview/pr-1937/src/components/BlockComponent.js\":\"ecb4a81caf698589\",\"/knowledge-medium/pr-preview/pr-1937/src/components/BlockCrumbs.js\":\"551b9f2f5dafa33a\",\"/knowledge-medium/pr-preview/pr-1937/src/components/BlockEditor.js\":\"5e7cd1a308bacf4c\",\"/knowledge-medium/pr-preview/pr-1937/src/components/BlockLoadingPlaceholder.js\":\"07478abf2188da6c\",\"/knowledge-medium/pr-preview/pr-1937/src/components/BlockProperties.js\":\"c857817b80410260\",\"/knowledge-medium/pr-preview/pr-1937/src/components/BlockSearchPicker.js\":\"102f30d9115e3f84\",\"/knowledge-medium/pr-preview/pr-1937/src/components/ConfirmBulkDeleteDialog.js\":\"0b791cec0e80c88c\",\"/knowledge-medium/pr-preview/pr-1937/src/components/DividerHandle.js\":\"0e70cda56b77d1b4\",\"/knowledge-medium/pr-preview/pr-1937/src/components/DraftEditor.js\":\"1e83d08132f7dcdb\",\"/knowledge-medium/pr-preview/pr-1937/src/components/GutterPill.js\":\"cb67a58c68f748e1\",\"/knowledge-medium/pr-preview/pr-1937/src/components/Header.js\":\"cfa202320c5ca826\",\"/knowledge-medium/pr-preview/pr-1937/src/components/LazyBlockComponent.js\":\"8a9a3391428e11e7\",\"/knowledge-medium/pr-preview/pr-1937/src/components/Login.js\":\"0e9ea34b1a782f80\",\"/knowledge-medium/pr-preview/pr-1937/src/components/ZoomableSurface.js\":\"7caa9e86641ddec4\",\"/knowledge-medium/pr-preview/pr-1937/src/components/editModeKeepalive.js\":\"44671d446659dd16\",\"/knowledge-medium/pr-preview/pr-1937/src/components/propertyDisplay/PropertyDisplayScope.js\":\"21d35fd2a9711425\",\"/knowledge-medium/pr-preview/pr-1937/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"52f514ff04825e9d\",\"/knowledge-medium/pr-preview/pr-1937/src/components/propertyEditors/RefPropertyEditor.js\":\"3c3e8c6d7560d003\",\"/knowledge-medium/pr-preview/pr-1937/src/components/propertyEditors/RefTargetTypePicker.js\":\"72f9ab8593036739\",\"/knowledge-medium/pr-preview/pr-1937/src/components/propertyEditors/SelectPropertyEditor.js\":\"dfc3e497d41bc193\",\"/knowledge-medium/pr-preview/pr-1937/src/components/propertyEditors/TypesPropertyEditor.js\":\"8179760dd835f2ed\",\"/knowledge-medium/pr-preview/pr-1937/src/components/propertyEditors/defaults.js\":\"577be5fbd960e416\",\"/knowledge-medium/pr-preview/pr-1937/src/components/propertyEditors/kernelValuePresets.js\":\"de1f2158716ec45e\",\"/knowledge-medium/pr-preview/pr-1937/src/components/propertyEditors/selectablePresets.js\":\"9d8743e44b7a304a\",\"/knowledge-medium/pr-preview/pr-1937/src/components/propertyEditors/typesPropertyUi.js\":\"15590074db3a9208\",\"/knowledge-medium/pr-preview/pr-1937/src/components/propertyPanel/AddPropertyForm.js\":\"c211d1b120b634b6\",\"/knowledge-medium/pr-preview/pr-1937/src/components/propertyPanel/PropertyPicker.js\":\"a9589c2b120b622a\",\"/knowledge-medium/pr-preview/pr-1937/src/components/propertyPanel/PropertyRow.js\":\"4a6cbbd52fd2fef2\",\"/knowledge-medium/pr-preview/pr-1937/src/components/propertyPanel/Rows.js\":\"1643bacd89a1e288\",\"/knowledge-medium/pr-preview/pr-1937/src/components/propertyPanel/actions.js\":\"fc62c6af238efede\",\"/knowledge-medium/pr-preview/pr-1937/src/components/propertyPanel/declarationOnly.js\":\"0045395c82d68f8e\",\"/knowledge-medium/pr-preview/pr-1937/src/components/propertyPanel/layout.js\":\"5fc1c24d6b86b8a4\",\"/knowledge-medium/pr-preview/pr-1937/src/components/propertyPanel/model.js\":\"d4851f7b1ad0f46b\",\"/knowledge-medium/pr-preview/pr-1937/src/components/propertyPanel/shapeUi.js\":\"2a9e097f8585b25a\",\"/knowledge-medium/pr-preview/pr-1937/src/components/propertyPanel/shapes.js\":\"4355ec8058366d38\",\"/knowledge-medium/pr-preview/pr-1937/src/components/propertyPanel/usePropertyEditingActivation.js\":\"64f3f54bfe948735\",\"/knowledge-medium/pr-preview/pr-1937/src/components/propertyPanel/visibility.js\":\"c2fe31f268cb5d64\",\"/knowledge-medium/pr-preview/pr-1937/src/components/propertyPanelSections.js\":\"48cd286dc7bdef7b\",\"/knowledge-medium/pr-preview/pr-1937/src/components/references/BlockEmbed.js\":\"0d41037661ec6ad8\",\"/knowledge-medium/pr-preview/pr-1937/src/components/references/BlockLink.js\":\"6d9eb81f7ce8366b\",\"/knowledge-medium/pr-preview/pr-1937/src/components/references/BlockRef.js\":\"2c9deaff2058fd92\",\"/knowledge-medium/pr-preview/pr-1937/src/components/references/CompactReferenceLink.js\":\"d24bd1fa570b3e5d\",\"/knowledge-medium/pr-preview/pr-1937/src/components/references/ReferenceLink.js\":\"75793d5a44ee162b\",\"/knowledge-medium/pr-preview/pr-1937/src/components/references/cycleGuard.js\":\"22fc8c055a4d3435\",\"/knowledge-medium/pr-preview/pr-1937/src/components/references/cycleGuardContext.js\":\"2fb89e76e6f1d6d3\",\"/knowledge-medium/pr-preview/pr-1937/src/components/references/linkInteraction.js\":\"5d123270ed074c79\",\"/knowledge-medium/pr-preview/pr-1937/src/components/references/referenceLayout.js\":\"bf5ac527ee0628e1\",\"/knowledge-medium/pr-preview/pr-1937/src/components/references/useBlockRefAncestors.js\":\"f916b538ab850d78\",\"/knowledge-medium/pr-preview/pr-1937/src/components/renderer/BlockGutter.js\":\"616ac2c5ee98d102\",\"/knowledge-medium/pr-preview/pr-1937/src/components/renderer/BlockInfoDialog.js\":\"4ef3d2bda21238a2\",\"/knowledge-medium/pr-preview/pr-1937/src/components/renderer/BlockReadText.js\":\"a7d62420f0bdbf44\",\"/knowledge-medium/pr-preview/pr-1937/src/components/renderer/BlockTypeBlockRenderer.js\":\"84837b3e67b61847\",\"/knowledge-medium/pr-preview/pr-1937/src/components/renderer/BulletHoverCard.js\":\"51603978b5f65912\",\"/knowledge-medium/pr-preview/pr-1937/src/components/renderer/CodeMirrorContentRenderer.js\":\"c01031d53f4f25c1\",\"/knowledge-medium/pr-preview/pr-1937/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"8ad3e4e8368894e1\",\"/knowledge-medium/pr-preview/pr-1937/src/components/renderer/ColumnResizeHandles.js\":\"e9a0554a71e62ddc\",\"/knowledge-medium/pr-preview/pr-1937/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"b9c5937d50af1f3d\",\"/knowledge-medium/pr-preview/pr-1937/src/components/renderer/DefaultBlockRenderer.js\":\"4b91a21c06591824\",\"/knowledge-medium/pr-preview/pr-1937/src/components/renderer/LayoutRenderer.js\":\"3faaea6c4ad07c60\",\"/knowledge-medium/pr-preview/pr-1937/src/components/renderer/MarkdownContentRenderer.js\":\"13c76607e4718f8b\",\"/knowledge-medium/pr-preview/pr-1937/src/components/renderer/MissingDataRenderer.js\":\"c42c3d39e4ada3c8\",\"/knowledge-medium/pr-preview/pr-1937/src/components/renderer/PanelRenderer.js\":\"d2aa4764aab22b6f\",\"/knowledge-medium/pr-preview/pr-1937/src/components/renderer/PropertySchemaBlockRenderer.js\":\"92ce8ad2cad9599e\",\"/knowledge-medium/pr-preview/pr-1937/src/components/renderer/TopLevelRenderer.js\":\"f754cbe470889031\",\"/knowledge-medium/pr-preview/pr-1937/src/components/renderer/blockGutterMode.js\":\"d81fafd0e07f5450\",\"/knowledge-medium/pr-preview/pr-1937/src/components/renderer/blockTitleText.js\":\"3db7b33bdeeedb62\",\"/knowledge-medium/pr-preview/pr-1937/src/components/renderer/fieldCreationKeydown.js\":\"0ce0ab678db7513f\",\"/knowledge-medium/pr-preview/pr-1937/src/components/renderer/layoutRootContext.js\":\"619892b1bd941d94\",\"/knowledge-medium/pr-preview/pr-1937/src/components/typeChip/TypeChip.js\":\"45492ec89679581d\",\"/knowledge-medium/pr-preview/pr-1937/src/components/typeChip/chipStyle.js\":\"fb047ef917ea8dd2\",\"/knowledge-medium/pr-preview/pr-1937/src/components/ui/anchored-floating.js\":\"979910e2a0a83d64\",\"/knowledge-medium/pr-preview/pr-1937/src/components/ui/button.js\":\"342dcefaf0c0f80f\",\"/knowledge-medium/pr-preview/pr-1937/src/components/ui/card.js\":\"7b0c60e8349f346f\",\"/knowledge-medium/pr-preview/pr-1937/src/components/ui/checkbox.js\":\"e91b0f3d04d9751c\",\"/knowledge-medium/pr-preview/pr-1937/src/components/ui/collapsible.js\":\"9fb72eb360d6663d\",\"/knowledge-medium/pr-preview/pr-1937/src/components/ui/command.js\":\"a8a06ab133e94e44\",\"/knowledge-medium/pr-preview/pr-1937/src/components/ui/context-menu.js\":\"2cd8f523238f7a48\",\"/knowledge-medium/pr-preview/pr-1937/src/components/ui/dialog.js\":\"5e0507757d76da3a\",\"/knowledge-medium/pr-preview/pr-1937/src/components/ui/dropdown-menu.js\":\"a940a2730791d5bb\",\"/knowledge-medium/pr-preview/pr-1937/src/components/ui/floating-listbox.js\":\"b994b14d79d14b96\",\"/knowledge-medium/pr-preview/pr-1937/src/components/ui/index.js\":\"1bb01b10414b9f8d\",\"/knowledge-medium/pr-preview/pr-1937/src/components/ui/input.js\":\"5b0206f16cfe8a20\",\"/knowledge-medium/pr-preview/pr-1937/src/components/ui/kbd.js\":\"9c2532c5db38cc4b\",\"/knowledge-medium/pr-preview/pr-1937/src/components/ui/label.js\":\"9c37c91f2ff92961\",\"/knowledge-medium/pr-preview/pr-1937/src/components/ui/textarea.js\":\"6ff6512cb8a8ac2d\",\"/knowledge-medium/pr-preview/pr-1937/src/components/useEditModeYieldKeepalive.js\":\"34106b35cac49aad\",\"/knowledge-medium/pr-preview/pr-1937/src/components/util/BootFallback.js\":\"eaffc65976f458f8\",\"/knowledge-medium/pr-preview/pr-1937/src/components/util/FocusedRowLazyMount.js\":\"6df959b9ac657283\",\"/knowledge-medium/pr-preview/pr-1937/src/components/util/LazyViewportMount.js\":\"f75154cce9078ded\",\"/knowledge-medium/pr-preview/pr-1937/src/components/util/LocalDbCorruptionFallback.js\":\"993bb7cd355a33a7\",\"/knowledge-medium/pr-preview/pr-1937/src/components/util/error.js\":\"6786ed3ccec88303\",\"/knowledge-medium/pr-preview/pr-1937/src/components/util/lazyMountRegistry.js\":\"9508189227a32bba\",\"/knowledge-medium/pr-preview/pr-1937/src/components/util/suspense.js\":\"716ec869b428b18b\",\"/knowledge-medium/pr-preview/pr-1937/src/components/workspace/CreateWorkspaceDialog.js\":\"96e829b1dde2a22a\",\"/knowledge-medium/pr-preview/pr-1937/src/components/workspace/PendingInvitations.js\":\"01c19ccea6479156\",\"/knowledge-medium/pr-preview/pr-1937/src/components/workspace/SyncProgress.js\":\"a9c0d78db8d7848d\",\"/knowledge-medium/pr-preview/pr-1937/src/components/workspace/UnlockProgress.js\":\"a16d12360b41b968\",\"/knowledge-medium/pr-preview/pr-1937/src/components/workspace/WorkspaceKeyGate.js\":\"bb2452fd64e33212\",\"/knowledge-medium/pr-preview/pr-1937/src/components/workspace/WorkspaceSettingsDialog.js\":\"14e53203d398e543\",\"/knowledge-medium/pr-preview/pr-1937/src/components/workspace/WorkspaceSwitcher.js\":\"f64af8ec20bc9fa6\",\"/knowledge-medium/pr-preview/pr-1937/src/components/workspace/WorkspaceSyncGate.js\":\"566ff23fb2a118a3\",\"/knowledge-medium/pr-preview/pr-1937/src/components/workspace/conversion/ConversionFlow.js\":\"1c72ee0e291cf2ad\",\"/knowledge-medium/pr-preview/pr-1937/src/components/workspace/conversion/ConversionFlowHost.js\":\"443334e06c68f781\",\"/knowledge-medium/pr-preview/pr-1937/src/components/workspace/conversion/EncryptionSection.js\":\"6ed7007e895fd90d\",\"/knowledge-medium/pr-preview/pr-1937/src/components/workspace/conversion/attachmentPrompts.js\":\"dcc6681c496508ee\",\"/knowledge-medium/pr-preview/pr-1937/src/components/workspace/conversion/bundleFolderPrompts.js\":\"ab6abd6932ee20ed\",\"/knowledge-medium/pr-preview/pr-1937/src/components/workspace/conversion/conversionFlowDeps.js\":\"562d2b7b1e25de90\",\"/knowledge-medium/pr-preview/pr-1937/src/components/workspace/conversion/conversionFlowStore.js\":\"83f713a01566f691\",\"/knowledge-medium/pr-preview/pr-1937/src/components/workspace/conversion/flowUi.js\":\"c818c0a754366f34\",\"/knowledge-medium/pr-preview/pr-1937/src/components/workspace/conversion/useConversionRun.js\":\"988a8624baeb8d96\",\"/knowledge-medium/pr-preview/pr-1937/src/components/workspace/keyUi.js\":\"f7961a6025b8b5cd\",\"/knowledge-medium/pr-preview/pr-1937/src/components/workspace/useCloseOnKeyLoss.js\":\"7dd654b5fa29b987\",\"/knowledge-medium/pr-preview/pr-1937/src/components/workspace/useCloseOnServerE2ee.js\":\"042a2cb819e2542d\",\"/knowledge-medium/pr-preview/pr-1937/src/components/workspace/workspaceUnlocked.js\":\"5a538a7677edd03d\",\"/knowledge-medium/pr-preview/pr-1937/src/context/backgroundSubtree.js\":\"96fbfa2837aaff7b\",\"/knowledge-medium/pr-preview/pr-1937/src/context/block.js\":\"a2276b468bf73ab8\",\"/knowledge-medium/pr-preview/pr-1937/src/context/layoutWsContext.js\":\"5494d72f36a6bf05\",\"/knowledge-medium/pr-preview/pr-1937/src/context/propertyDisplay.js\":\"a95c60be212bea0a\",\"/knowledge-medium/pr-preview/pr-1937/src/context/repo.js\":\"4c6d31e4f87ecedc\",\"/knowledge-medium/pr-preview/pr-1937/src/data/aliasClaim.js\":\"2448c402a1fd9580\",\"/knowledge-medium/pr-preview/pr-1937/src/data/aliasSeatNamespace.js\":\"7461a7c8f9da6608\",\"/knowledge-medium/pr-preview/pr-1937/src/data/api/blockData.js\":\"2abddb5a36303283\",\"/knowledge-medium/pr-preview/pr-1937/src/data/api/blockType.js\":\"b87a28d3ecb74317\",\"/knowledge-medium/pr-preview/pr-1937/src/data/api/changeScope.js\":\"4931ddabfa4292ac\",\"/knowledge-medium/pr-preview/pr-1937/src/data/api/codecs.js\":\"b3b2de2d3b47f65c\",\"/knowledge-medium/pr-preview/pr-1937/src/data/api/derivedData.js\":\"d8872b635bc6d9df\",\"/knowledge-medium/pr-preview/pr-1937/src/data/api/errors.js\":\"31c5ff0ec63ea80d\",\"/knowledge-medium/pr-preview/pr-1937/src/data/api/events.js\":\"a51e752ebecc97a1\",\"/knowledge-medium/pr-preview/pr-1937/src/data/api/handle.js\":\"1c63e013ef2d2862\",\"/knowledge-medium/pr-preview/pr-1937/src/data/api/index.js\":\"ec6ec16a9e13e3b8\",\"/knowledge-medium/pr-preview/pr-1937/src/data/api/mutator.js\":\"d90d633bd7225481\",\"/knowledge-medium/pr-preview/pr-1937/src/data/api/processor.js\":\"cd9155f7c0f4fad5\",\"/knowledge-medium/pr-preview/pr-1937/src/data/api/propertySchema.js\":\"e27d302b8d5a4294\",\"/knowledge-medium/pr-preview/pr-1937/src/data/api/query.js\":\"9dd0c5a4716b3c5a\",\"/knowledge-medium/pr-preview/pr-1937/src/data/api/sameTxProcessor.js\":\"751d903f1d4e07bd\",\"/knowledge-medium/pr-preview/pr-1937/src/data/api/schema.js\":\"1c63e013ef2d2862\",\"/knowledge-medium/pr-preview/pr-1937/src/data/api/tx.js\":\"1c63e013ef2d2862\",\"/knowledge-medium/pr-preview/pr-1937/src/data/api/typedBlockQuery.js\":\"5d47fc1154aefbc2\",\"/knowledge-medium/pr-preview/pr-1937/src/data/api/user.js\":\"eb03d6da732576f9\",\"/knowledge-medium/pr-preview/pr-1937/src/data/api/valuePresetCore.js\":\"0a50140864b1e9a6\",\"/knowledge-medium/pr-preview/pr-1937/src/data/api/valuePresets.js\":\"87505d66eff7da38\",\"/knowledge-medium/pr-preview/pr-1937/src/data/attachmentCleanerIOVerb.js\":\"1e7eed780575df74\",\"/knowledge-medium/pr-preview/pr-1937/src/data/block.js\":\"e98a09cad2c907b4\",\"/knowledge-medium/pr-preview/pr-1937/src/data/blockCache.js\":\"2a05019a4a19d476\",\"/knowledge-medium/pr-preview/pr-1937/src/data/blockId.js\":\"bac2161ffe15c74c\",\"/knowledge-medium/pr-preview/pr-1937/src/data/blockLiveness.js\":\"19b72295227502fd\",\"/knowledge-medium/pr-preview/pr-1937/src/data/blockMerge.js\":\"68c816ae126671e1\",\"/knowledge-medium/pr-preview/pr-1937/src/data/blockSchema.js\":\"dad86c3b41742c8d\",\"/knowledge-medium/pr-preview/pr-1937/src/data/blockTypeLookup.js\":\"b966a21e6895f60f\",\"/knowledge-medium/pr-preview/pr-1937/src/data/blockTypes.js\":\"1ae91ad688175ce2\",\"/knowledge-medium/pr-preview/pr-1937/src/data/childrenView.js\":\"734a474d94691562\",\"/knowledge-medium/pr-preview/pr-1937/src/data/clientContext.js\":\"2729d4ee52476bed\",\"/knowledge-medium/pr-preview/pr-1937/src/data/dbFileSiblings.js\":\"30296accbd8656fc\",\"/knowledge-medium/pr-preview/pr-1937/src/data/definitionSeeds.js\":\"e18b5cfbdb8b3d54\",\"/knowledge-medium/pr-preview/pr-1937/src/data/derivedIds.js\":\"0e7a8ac62bc1fcd4\",\"/knowledge-medium/pr-preview/pr-1937/src/data/drawnSubtree.js\":\"84e7b7e0a4c0101f\",\"/knowledge-medium/pr-preview/pr-1937/src/data/facetBridge.js\":\"adf45878f18b8937\",\"/knowledge-medium/pr-preview/pr-1937/src/data/facets.js\":\"1a38b645a949d886\",\"/knowledge-medium/pr-preview/pr-1937/src/data/globalState.js\":\"82a61b072558e153\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/aliasClaimRederiveProcessor.js\":\"93062fd700152dc7\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/ancestorBatch.js\":\"b2ab40ab7213de8e\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/blockTypeTypeifyProcessor.js\":\"4f77b3bd70d0208e\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/clientSchema.js\":\"fbb57317b51d67a9\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/commitPipeline.js\":\"bf78cf1e32b478f3\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/devAssertions.js\":\"5ebc96b5628d5a52\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/firstSync.js\":\"fcaa9a6d09e8736e\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/freshInitialLoad.js\":\"d4179d621aa5759f\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/graphBackfillClaim.js\":\"4c7ef2b63acf40fa\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/handleStore.js\":\"db79c6c5b47f3b37\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/idleMarkerJobs.js\":\"28137554bf285131\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/initialDownload.js\":\"0b673c32bd43d5aa\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/initializeClientDatabase.js\":\"55fc62e0d7993060\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/jsonCanonical.js\":\"4f241e034e1f8006\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/kernelInvalidation.js\":\"0dedd41514d6af85\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/kernelProcessors.js\":\"00622c5b2782d6e8\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/kernelQueries.js\":\"a7ed634d56018324\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/mergeTypeMembershipProcessor.js\":\"1ff6f65f17b608a4\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/normalizeReferencesProcessor.js\":\"c797458bf0e9ae22\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/poolInstrumentation.js\":\"6c764018dab4f9c0\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/processorRunner.js\":\"2924d3489b9d3089\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/propertyCellBackfill.js\":\"aa812597144f62bc\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/propertyChildMint.js\":\"ff02df4a74c5b8a1\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/propertyChildrenProcessor.js\":\"85ee2008c48ae0e0\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/propertyDefinitionChangeProcessor.js\":\"6e98233c5a5c6279\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/propertyDefinitionSynthesis.js\":\"b1f556a247a2ceea\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/propertyKeyScan.js\":\"546d6d353bc88264\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/propertySchemaResolution.js\":\"2411387137520d7b\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/propertyValueEdits.js\":\"ff2b31fe1fc5d056\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/raiseProtocol.js\":\"b15cfc9331a42dcc\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/readBatch.js\":\"b56a2c4207e9bc6d\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/refProjection.js\":\"a3587a4071104b0f\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/referenceTargetLookups.js\":\"bddf13a4a5101ff9\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/referenceTargetProcessor.js\":\"71e9f6a96c0b2e0b\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/replayMerge.js\":\"651dfc73fba1a9a7\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/sqlBinds.js\":\"29d141a9a80c2ea0\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"4caceb86c01d6f37\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/syncObserver/arrivalProcessors.js\":\"c26e8e1e241535f2\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/syncObserver/invalidate.js\":\"10e288c6d179db3e\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/syncObserver/materialize.js\":\"4b3b82e697a1d923\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/syncObserver/observer.js\":\"f422607063a6c622\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/syncObserver/reconcile.js\":\"4decb894def1ae1f\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/timingMetrics.js\":\"ac45e172ece98479\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/treeQueries.js\":\"0ba0c3e0a85ea012\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/txEngine.js\":\"8d035ad34284afe2\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/txSnapshots.js\":\"573de07d61d6f931\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/typedBlockQuery.js\":\"042fee7b2675c7f6\",\"/knowledge-medium/pr-preview/pr-1937/src/data/internals/undoManager.js\":\"0b62827471b74b71\",\"/knowledge-medium/pr-preview/pr-1937/src/data/invalidation.js\":\"70bd8a0b430eb32b\",\"/knowledge-medium/pr-preview/pr-1937/src/data/kernelDataExtension.js\":\"9db0d7d86a73a725\",\"/knowledge-medium/pr-preview/pr-1937/src/data/kernelPage.js\":\"759c4eec0e376b4e\",\"/knowledge-medium/pr-preview/pr-1937/src/data/kernelValuePresetCores.js\":\"5cfd673fbe7ed9ec\",\"/knowledge-medium/pr-preview/pr-1937/src/data/localDbCorruptionSignal.js\":\"2e0129128f24736d\",\"/knowledge-medium/pr-preview/pr-1937/src/data/localDbStorage.js\":\"974166965321d646\",\"/knowledge-medium/pr-preview/pr-1937/src/data/localDbVfs.js\":\"f2e0f367e5aec048\",\"/knowledge-medium/pr-preview/pr-1937/src/data/localSchema.js\":\"1e9a4048f456521e\",\"/knowledge-medium/pr-preview/pr-1937/src/data/maintenance.js\":\"e44e3ce010ee2548\",\"/knowledge-medium/pr-preview/pr-1937/src/data/mergeProperties.js\":\"e6b1fabc2d632172\",\"/knowledge-medium/pr-preview/pr-1937/src/data/metricsConsoleHook.js\":\"ef7a8e1028afa629\",\"/knowledge-medium/pr-preview/pr-1937/src/data/migrationsPage.js\":\"dc758d512f8aaba8\",\"/knowledge-medium/pr-preview/pr-1937/src/data/mutators.js\":\"d20eb57f6aa7fa35\",\"/knowledge-medium/pr-preview/pr-1937/src/data/orderKey.js\":\"b0bd7fae93edeb6b\",\"/knowledge-medium/pr-preview/pr-1937/src/data/orderKeyPlacement.js\":\"4794dd86fa912310\",\"/knowledge-medium/pr-preview/pr-1937/src/data/outlineSurface.js\":\"745bd93313ed364a\",\"/knowledge-medium/pr-preview/pr-1937/src/data/pendingEditorContent.js\":\"5e73d23525b578da\",\"/knowledge-medium/pr-preview/pr-1937/src/data/pendingUploadsSql.js\":\"03a7475aca867b6c\",\"/knowledge-medium/pr-preview/pr-1937/src/data/pluginStateExtensions.js\":\"986ea63f42ad8c2c\",\"/knowledge-medium/pr-preview/pr-1937/src/data/powerSyncLogger.js\":\"d7ef91b62086738d\",\"/knowledge-medium/pr-preview/pr-1937/src/data/projectorRuntime.js\":\"372bdd3068852c8d\",\"/knowledge-medium/pr-preview/pr-1937/src/data/properties.js\":\"3de7cce3dfc5b10e\",\"/knowledge-medium/pr-preview/pr-1937/src/data/propertiesPage.js\":\"23ae7f2d465bb207\",\"/knowledge-medium/pr-preview/pr-1937/src/data/propertyChildren.js\":\"09829107128a1042\",\"/knowledge-medium/pr-preview/pr-1937/src/data/propertyDefinitionFanout.js\":\"502ccf30a10175d8\",\"/knowledge-medium/pr-preview/pr-1937/src/data/propertyDefinitionMetadata.js\":\"06fac1b8aa8cc860\",\"/knowledge-medium/pr-preview/pr-1937/src/data/propertyDefinitionRegistry.js\":\"38576e22414df8f6\",\"/knowledge-medium/pr-preview/pr-1937/src/data/propertyDisplayMode.js\":\"2dac932f860b312e\",\"/knowledge-medium/pr-preview/pr-1937/src/data/propertyRowCreation.js\":\"e71910c37c25354a\",\"/knowledge-medium/pr-preview/pr-1937/src/data/propertySchemaCreation.js\":\"e88f0e1d8fb11539\",\"/knowledge-medium/pr-preview/pr-1937/src/data/propertySeeds.js\":\"c081b233c2dc8593\",\"/knowledge-medium/pr-preview/pr-1937/src/data/recentsPage.js\":\"3d6348d790a56548\",\"/knowledge-medium/pr-preview/pr-1937/src/data/refTargetComparableProperty.js\":\"c3312a67f148ce5a\",\"/knowledge-medium/pr-preview/pr-1937/src/data/referenceBlock.js\":\"b592c487f5abf093\",\"/knowledge-medium/pr-preview/pr-1937/src/data/rejectedUploads.js\":\"3958321d84240564\",\"/knowledge-medium/pr-preview/pr-1937/src/data/releasePowerSyncConnection.js\":\"93075f2c1a50321d\",\"/knowledge-medium/pr-preview/pr-1937/src/data/repo.js\":\"666dd2866ce831cd\",\"/knowledge-medium/pr-preview/pr-1937/src/data/repoProvider.js\":\"d6a8b01173087b1b\",\"/knowledge-medium/pr-preview/pr-1937/src/data/rowProperty.js\":\"de29208ab84a8036\",\"/knowledge-medium/pr-preview/pr-1937/src/data/searchFilter.js\":\"fd8f3f8ed58edc63\",\"/knowledge-medium/pr-preview/pr-1937/src/data/seedIdentityLedger.js\":\"288f72089deb7d6e\",\"/knowledge-medium/pr-preview/pr-1937/src/data/stateBlocks.js\":\"4d1635e31238d3a8\",\"/knowledge-medium/pr-preview/pr-1937/src/data/structuralEditPolicy.js\":\"5baf9226783747ba\",\"/knowledge-medium/pr-preview/pr-1937/src/data/structuralInsert.js\":\"038acb7943347bc3\",\"/knowledge-medium/pr-preview/pr-1937/src/data/subtreeDelete.js\":\"250725046da0c59a\",\"/knowledge-medium/pr-preview/pr-1937/src/data/syncStreamLock.js\":\"2925ee03fb1149b6\",\"/knowledge-medium/pr-preview/pr-1937/src/data/syncedTableSqlRecognizer.js\":\"73f7149e1e10533f\",\"/knowledge-medium/pr-preview/pr-1937/src/data/syncedTableWriteGuard.js\":\"a3a650b3b97205a9\",\"/knowledge-medium/pr-preview/pr-1937/src/data/targets.js\":\"ed6705ccec9c4e76\",\"/knowledge-medium/pr-preview/pr-1937/src/data/typeColors.js\":\"aa52c535a529f6f4\",\"/knowledge-medium/pr-preview/pr-1937/src/data/typeDefinitionMetadata.js\":\"8a2c8d4be3ac1ae2\",\"/knowledge-medium/pr-preview/pr-1937/src/data/typeDefinitionRegistry.js\":\"5c6dd1be5407f32d\",\"/knowledge-medium/pr-preview/pr-1937/src/data/typeExtraction.js\":\"e3444509f530b21e\",\"/knowledge-medium/pr-preview/pr-1937/src/data/typeInitialValues.js\":\"90f73ab63f61394f\",\"/knowledge-medium/pr-preview/pr-1937/src/data/typePropertyGroups.js\":\"a5b5a1cbc83703d3\",\"/knowledge-medium/pr-preview/pr-1937/src/data/typeSeeds.js\":\"ecd9b9fe24763b42\",\"/knowledge-medium/pr-preview/pr-1937/src/data/typeTagger.js\":\"c3a1c07ccfb982cf\",\"/knowledge-medium/pr-preview/pr-1937/src/data/typedRecords.js\":\"dce8b3ec5bf61c07\",\"/knowledge-medium/pr-preview/pr-1937/src/data/typesPage.js\":\"959bad997b13bf31\",\"/knowledge-medium/pr-preview/pr-1937/src/data/userPrefs.js\":\"f46b0b5c6a05fbac\",\"/knowledge-medium/pr-preview/pr-1937/src/data/userSchemasService.js\":\"906cd60cbfe39061\",\"/knowledge-medium/pr-preview/pr-1937/src/data/userTypesService.js\":\"c215b5aa01f2c5de\",\"/knowledge-medium/pr-preview/pr-1937/src/data/valuePresetRegistry.js\":\"5c0da366a45d99fb\",\"/knowledge-medium/pr-preview/pr-1937/src/data/visibleChildren.js\":\"79b9ed6e6766e9a2\",\"/knowledge-medium/pr-preview/pr-1937/src/data/workspaceConversion.js\":\"f6ec166b03c87f57\",\"/knowledge-medium/pr-preview/pr-1937/src/data/workspaceFirstSync.js\":\"138005f51c653e90\",\"/knowledge-medium/pr-preview/pr-1937/src/data/workspaceIdNamespace.js\":\"a1a7d81c1ad92325\",\"/knowledge-medium/pr-preview/pr-1937/src/data/workspaceSchema.js\":\"b703015cf6ad38d6\",\"/knowledge-medium/pr-preview/pr-1937/src/data/workspaces.js\":\"bac76cf9042b6d3b\",\"/knowledge-medium/pr-preview/pr-1937/src/data/writeAheadLog.js\":\"66ff61e50528f1aa\",\"/knowledge-medium/pr-preview/pr-1937/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1937/src/editor/BlockPasteShellDecorator.js\":\"54d9fe8811e208a8\",\"/knowledge-medium/pr-preview/pr-1937/src/editor/atTrigger.js\":\"23c282a7e75e0b4d\",\"/knowledge-medium/pr-preview/pr-1937/src/editor/autocomplete.js\":\"2da4667f3dedc1ea\",\"/knowledge-medium/pr-preview/pr-1937/src/editor/codeMirrorExtensions.js\":\"dd1bd93d93adc263\",\"/knowledge-medium/pr-preview/pr-1937/src/editor/contentFlush.js\":\"57843dc668a07a0b\",\"/knowledge-medium/pr-preview/pr-1937/src/editor/defaultInteractions.js\":\"c238dc8829f3fd6c\",\"/knowledge-medium/pr-preview/pr-1937/src/editor/editSettleSignal.js\":\"22bc04688b08fca1\",\"/knowledge-medium/pr-preview/pr-1937/src/editor/insertImage.js\":\"03107bd82535a753\",\"/knowledge-medium/pr-preview/pr-1937/src/editor/referenceCompletionRange.js\":\"e3fc55ecab39c286\",\"/knowledge-medium/pr-preview/pr-1937/src/editor/referenceTargetTypes.js\":\"67c218eb699b5836\",\"/knowledge-medium/pr-preview/pr-1937/src/editor/syntaxContext.js\":\"284c817d69686489\",\"/knowledge-medium/pr-preview/pr-1937/src/editor/triggerMatch.js\":\"7e3d8ff7aaecbf3b\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/AppRuntimeProvider.js\":\"5f0d524200669b40\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/BlockFocusShellDecorator.js\":\"72dda3af6b5c62c2\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/ExtensionRenderBoundary.js\":\"eb788281ffdeeb1b\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/PanelContentRecovery.js\":\"e9f7ea01a6d7bf3c\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/apiCatalog.js\":\"56cf981ca2051cfd\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/appRuntimeController.js\":\"615f81d1d3cb01d2\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/approveExtensionHere.js\":\"0892e637d28143d6\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/armedCutAppMount.js\":\"7ea7c1b2e05fd4d5\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/batchableKeyedStore.js\":\"536f9a29356fee8e\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/blockInteraction.js\":\"92c82f5df72a985d\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/blockSelectionAction.js\":\"dc02f078fe0f2e9f\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/buildApprovalRecord.js\":\"43f2b693f9afafc4\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/compileExtensionModule.js\":\"f45ad236e7d7e14d\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/compiledModuleCache.js\":\"0644a29f7372feec\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/continuousGestures.js\":\"14c5d2cbce9f3eb4\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/core.js\":\"3c14d5fa0162097a\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/defaultRenderers.js\":\"12c351c7cd9f3515\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/definitionFanoutAppMount.js\":\"e2cf6db0eb652de7\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/dialogAppMount.js\":\"29e412f3c52f4083\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/dynamicExtensionSeeds.js\":\"1d2202365e5e8d95\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/dynamicExtensions.js\":\"2c115574e3013e22\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/exampleExtensions.js\":\"d6a63e5642655582\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/extensionApprovalStatus.js\":\"0b315b7635b1e9ab\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/extensionImportPolicy.js\":\"2e824904cce67981\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/extensionLoadErrorToast.js\":\"28b44871d926ddee\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/extensionLoadErrors.js\":\"e4ef7c9c0416d239\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/extensionLookup.js\":\"342c4b331e6cb0c2\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/extensionToggles.js\":\"262e912f844c8734\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/extensionUtilitiesCss.js\":\"651efa5d67b00580\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/kernelPageDeletionGuard.js\":\"0fd82238c44ab178\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/liveRuntime.js\":\"c90b167cdc4ddba1\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/normalizeExtensionSource.js\":\"cbfac4e4f4abc021\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/openExtensionsSettings.js\":\"0bdf27778f857ce2\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/overridesCache.js\":\"43e965ca1d83aa96\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/pluginIds.js\":\"c2fccc7a82986582\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/processorRejectionToast.js\":\"0272f016fcc5f794\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/runtimeActions.js\":\"cd6298b67eedd1d4\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/runtimeContext.js\":\"bf9e0fa2658f7780\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/staticAppExtensions.js\":\"d59faba283fdee1a\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/staticDataExtensions.js\":\"87ecf84fac2cbd71\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/toastAppMount.js\":\"52b585ff85f142cb\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/transpileExtension.js\":\"99d7672dd2ac2e81\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/useOverrides.js\":\"05f7cf9cb924e870\",\"/knowledge-medium/pr-preview/pr-1937/src/extensions/useShortcutSurfaceActivations.js\":\"5792a5f3b6af08cd\",\"/knowledge-medium/pr-preview/pr-1937/src/facets/discoverToggleTree.js\":\"f950eed1cd0b266c\",\"/knowledge-medium/pr-preview/pr-1937/src/facets/facet.js\":\"984d5274bfe3b967\",\"/knowledge-medium/pr-preview/pr-1937/src/facets/resolveAppRuntime.js\":\"1917f2cdfe7754df\",\"/knowledge-medium/pr-preview/pr-1937/src/facets/runtimeEvents.js\":\"03302544ce40487d\",\"/knowledge-medium/pr-preview/pr-1937/src/facets/togglable.js\":\"a91fe5c55c298e8e\",\"/knowledge-medium/pr-preview/pr-1937/src/facets/variantFacet.js\":\"4a2a575de4daeca7\",\"/knowledge-medium/pr-preview/pr-1937/src/facets/verbFacet.js\":\"1cf67bdb8458737d\",\"/knowledge-medium/pr-preview/pr-1937/src/hooks/block.js\":\"2f89abe98cb62edd\",\"/knowledge-medium/pr-preview/pr-1937/src/hooks/focusedChild.js\":\"268bb0d58ec626c9\",\"/knowledge-medium/pr-preview/pr-1937/src/hooks/propertySchemas.js\":\"d21f92b020f263db\",\"/knowledge-medium/pr-preview/pr-1937/src/hooks/typeRegistry.js\":\"7c14d0762e650260\",\"/knowledge-medium/pr-preview/pr-1937/src/hooks/useAncestorCrumbs.js\":\"fc71c1347602ccb9\",\"/knowledge-medium/pr-preview/pr-1937/src/hooks/useAutocompleteListbox.js\":\"ef04428aefbde9a2\",\"/knowledge-medium/pr-preview/pr-1937/src/hooks/useDebouncedSearch.js\":\"d7771998061042b7\",\"/knowledge-medium/pr-preview/pr-1937/src/hooks/useDebouncedValue.js\":\"e7ba1b5cf9f165ae\",\"/knowledge-medium/pr-preview/pr-1937/src/hooks/useFacetValue.js\":\"bd87809f533be771\",\"/knowledge-medium/pr-preview/pr-1937/src/hooks/useIsFocalRender.js\":\"cb7fb8ce3af110b6\",\"/knowledge-medium/pr-preview/pr-1937/src/hooks/useIsReadOnly.js\":\"08eef83f16fc49ec\",\"/knowledge-medium/pr-preview/pr-1937/src/hooks/useMaterializeBacklog.js\":\"8faea65edfb1067d\",\"/knowledge-medium/pr-preview/pr-1937/src/hooks/useMinuteClock.js\":\"ed86cf8655671b5e\",\"/knowledge-medium/pr-preview/pr-1937/src/hooks/usePanelLayoutProjection.js\":\"be1f2722ca22f699\",\"/knowledge-medium/pr-preview/pr-1937/src/hooks/usePendingInvitations.js\":\"08c19c3274779a0b\",\"/knowledge-medium/pr-preview/pr-1937/src/hooks/useRendererRegistry.js\":\"3cf3c8897f203a0b\",\"/knowledge-medium/pr-preview/pr-1937/src/hooks/useRetainedFieldRows.js\":\"50babb7a6b0d8cbd\",\"/knowledge-medium/pr-preview/pr-1937/src/hooks/useWorkspaces.js\":\"8d386d94c401cb59\",\"/knowledge-medium/pr-preview/pr-1937/src/lib/utils.js\":\"0076589dee2639f0\",\"/knowledge-medium/pr-preview/pr-1937/src/main.js\":\"225874d6df302b88\",\"/knowledge-medium/pr-preview/pr-1937/src/markdown/MarkdownImage.js\":\"8e338b06d2f32ca5\",\"/knowledge-medium/pr-preview/pr-1937/src/markdown/blockSeparators.js\":\"2beadc2b7cf1c642\",\"/knowledge-medium/pr-preview/pr-1937/src/markdown/context.js\":\"7a561c9ffbbe03ea\",\"/knowledge-medium/pr-preview/pr-1937/src/markdown/defaultMarkdownExtension.js\":\"0e49e156702538bd\",\"/knowledge-medium/pr-preview/pr-1937/src/markdown/extensions.js\":\"8c1d97354dc09ac2\",\"/knowledge-medium/pr-preview/pr-1937/src/markdown/renderMarkdownHtml.js\":\"b3e71762857e5a4f\",\"/knowledge-medium/pr-preview/pr-1937/src/minimal-editor.js\":\"ef68febe3311d70e\",\"/knowledge-medium/pr-preview/pr-1937/src/paste/armedCut.js\":\"65d1af609629485f\",\"/knowledge-medium/pr-preview/pr-1937/src/paste/captureMediaVerb.js\":\"d5b659a354b99d01\",\"/knowledge-medium/pr-preview/pr-1937/src/paste/clipboard.js\":\"91d9809ad49f66ea\",\"/knowledge-medium/pr-preview/pr-1937/src/paste/decision.js\":\"fd28732e4db66b16\",\"/knowledge-medium/pr-preview/pr-1937/src/paste/operations.js\":\"73651851e991153c\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/account-header/AccountHeaderItem.js\":\"96d6b9883d5e4891\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/account-header/index.js\":\"27285e0d72dbef27\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"01bb04a922190307\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-dispatch-companion/askAgent.js\":\"0b8f1c5b869a1a92\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-dispatch-companion/askedStore.js\":\"8069f888d3bd4e02\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"9fb30d56279407da\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-dispatch-companion/chipState.js\":\"a3e20050b0d149f0\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-dispatch-companion/dataExtension.js\":\"19f6e1019a02de4a\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-dispatch-companion/index.js\":\"642da8aebe179213\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"45031e69a9729fe7\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-dispatch-companion/retryAgent.js\":\"8b7fa31311d26dea\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-dispatch-companion/schema.js\":\"e87afe0f09c20585\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/AgentTokensDialog.js\":\"d2e9d1e5cadebb04\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/BridgePairingDialog.js\":\"1b3a697b7bce32c5\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/addMedia.js\":\"cc5c69311b807387\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/agentViews/backlinks.js\":\"bca1033954a2ee6b\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/agentViews/block.js\":\"677b4bb608faddb4\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/agentViews/context.js\":\"8cd31e600ab39b41\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/agentViews/displayIds.js\":\"119e52dcd3572ebe\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/agentViews/index.js\":\"582f54a450788a16\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/agentViews/outline.js\":\"2775e83244f3c945\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/agentViews/properties.js\":\"1da464e76f23794f\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/agentViews/refs.js\":\"1c9ecafa03b4b5fa\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"33160cfbb9f21a05\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/agentViews/search.js\":\"9e48e56cc703618a\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/agentViews/shared.js\":\"659510b9d489d805\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"e61a48d61c7843e0\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/agentViews/text.js\":\"995128f283dd21c7\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/agentWrites.js\":\"18daa13c568ef3e6\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/authoringCatalog.js\":\"ea0f3a0430ad07b6\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/blockRefTargets.js\":\"c19b59bc338a6b37\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/bridge.js\":\"452950796dcdf63e\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/bridgeLoop.js\":\"d1b0c0cfba86599e\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/changeHistory.js\":\"5dc27054dfb9e3e0\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/commands.js\":\"89fd6bf7948712e9\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/commentsCommands.js\":\"fd7cb126e2d10f05\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/dataExtension.js\":\"f171a46a28733b89\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/dataModelGuide.js\":\"38f04526adbf03bf\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/dayPropertyInputs.js\":\"aae1b780b5dcb617\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/describeRuntime.js\":\"070fb9e86fa6bac6\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/extensionLint.js\":\"d1e37087128f77aa\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/grainAudit.js\":\"8572de28704934b0\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/healthCommand.js\":\"e9dff536fcd54471\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/index.js\":\"6264d070f10a6684\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/presetIdentity.js\":\"5cae7fb780806415\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"4153ee003ee5daeb\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/readMedia.js\":\"d2aa9675a1b86b06\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/schema.js\":\"aafe159106b8b23a\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/serialization.js\":\"db1d39267779d87a\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/targets.js\":\"bd896c3a2b4bd0b9\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/tokens.js\":\"1b5fc64661de4aef\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/watchEvents.js\":\"92d33ead086e9cb1\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/workspaceGuard.js\":\"1fb208a136f9d0c1\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/agent-runtime/writeCommands.js\":\"cec0ea90e4b3a417\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/alias/AliasCollisionToast.js\":\"122051c961f5181e\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/alias/DuplicateNameBanner.js\":\"669f6288b2741bcd\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/alias/collisionMerge.js\":\"b0c3540ebc185a3f\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/alias/dataExtension.js\":\"2dacce00f203b395\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/alias/index.js\":\"3e5a67dbc4f50120\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/alias/mergeCollisionAction.js\":\"193a70f0d248246f\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/alias/pageStyling.js\":\"59094d411331edf9\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/alias/rejectionToast.js\":\"1e210c96fd610aef\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/alias/syncProcessor.js\":\"80930a9bb3ce55a1\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/actions.js\":\"6de6e614e474f49f\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/addComment.js\":\"7645b03b6257a359\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/anchor.js\":\"57fd92f01b9190db\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/anchorState.js\":\"51f67426af726606\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/commentCard.js\":\"a0de351c0950e8db\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/commentLinks.js\":\"37782fc11555262b\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/commentMoveActions.js\":\"b70aa81355a72786\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/commentTargetPicker.js\":\"5b57fa0c7310dc8f\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/confirmThreadDeletion.js\":\"2b2a520a218a7ae7\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/container.js\":\"632f28d501452c36\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/dataExtension.js\":\"7e826183a3442571\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/deleteComment.js\":\"a3ba7f64cd200f0c\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/highlights.js\":\"88aebaab153b25f4\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/index.js\":\"a5dc34fd8a4eea4a\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/linkedCommentsPill.js\":\"88c00ecf4b67fd9a\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/margin.js\":\"cecadc2e022eafa8\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/marginAnchorLinks.js\":\"3c99116e4d6b0473\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/marginSchema.js\":\"88797e735111f309\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/newComment.js\":\"11720c620d4f8ce6\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/placement.js\":\"484cbc8c7fcdda69\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/queries.js\":\"3d3f4f69bbe4a883\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/quotePosition.js\":\"17a0c5d5e3c0a83d\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/quotedIn.js\":\"d04a0dc366524b63\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/quotedRange.js\":\"ca87dfcb97150757\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/rangeRefs.js\":\"42c477dac8393b38\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/readHighlights.js\":\"75ab43fee91fd76a\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/readSelection.js\":\"d5fa7d4c7caf82ca\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/readSelectionUi.js\":\"1dff90afa0769000\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/reanchor.js\":\"f007cb66e8961ec0\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/schema.js\":\"2b1a383ccff44e29\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/scope.js\":\"1e2cfe35ea70f1bf\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/scopeThreads.js\":\"89708d4fb8405f58\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/splitRetarget.js\":\"6f0be24fbf17f955\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/suggestionCard.js\":\"7c2ff22c57a0b627\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/suggestions.js\":\"e68d01bb3b73d563\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/summaries.js\":\"cfbcab226b613b7c\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/summaryBatch.js\":\"bd5c325bd5b982ff\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/surface.js\":\"0c696ee5bad6ad71\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/threadNavigation.js\":\"6220c0b217c264df\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/threads.js\":\"7939d776bd00f1d6\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/ui.js\":\"f5be0736267c999a\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/annotations/uiStore.js\":\"929ae2a3dfc82b21\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/app-intents/appIntents.js\":\"d973e42b5899c114\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/app-intents/index.js\":\"6bbe207bfb4258fd\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/app-update-prompt/index.js\":\"ae28d5fa858dfa09\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/app-update-prompt/status.js\":\"486ddda57f6aff84\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"bc5aad8c487080ca\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/MediaBlockRenderer.js\":\"42866ba99c48a4ae\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/MediaDownLaneReplicator.js\":\"3930ae3b8a8a1c9b\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/MediaUploadReconciler.js\":\"e7bebf217212a9eb\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/assetDownLane.js\":\"1310d10249a0ea5b\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/assetResolver.js\":\"c6a925bbe6adc09b\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/assetUpload.js\":\"e0904dbe65fd958d\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/attachmentCleanerIO.js\":\"22bcc71aea171d5f\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/audit/supabaseAuditIO.js\":\"918af75c736e42bf\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/blobStore.js\":\"b8eb2ead98f249d4\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/browserMedia.js\":\"a11e2b12fafbee2f\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/byteStore.js\":\"f8a68459eacb91b8\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/cleanerIO.js\":\"d4ba1e114c4c6ab9\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/cleanupAttachments.js\":\"99fe48f2a8f65c81\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/dataExtension.js\":\"4ec71565761b2c5a\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/downLane.js\":\"f2194a38c8d4cc0c\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/index.js\":\"1ef9bbb2ec43bfad\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/insertImageContribution.js\":\"0729a98db1591f26\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/laneArming.js\":\"5ba5600260cccccf\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/laneLock.js\":\"36288a3a3bf2ce92\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/mediaBlock.js\":\"8b55c13eab894f65\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/mediaCapture.js\":\"aff2ce72ec5dfad7\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/mediaLanes.js\":\"f8b672cd4b3621ca\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/mediaViewers.js\":\"4c96a6c45c55a820\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/mediaViewersFacet.js\":\"059738eb2c71be31\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/pasteCapture.js\":\"b98bf98d3ed2c952\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/resolver.js\":\"22002ff26f002e41\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/retryUploadsAction.js\":\"d7baf08adfd84e7f\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/storagePaths.js\":\"c29a903ed633fbab\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/uploadDrain.js\":\"ed81e17882ad631d\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/uploadLaneStatus.js\":\"6f06cd0742a43a06\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/uploadReconcile.js\":\"e59b7263fe030248\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/uploadRecovery.js\":\"af1f789aa833969e\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/uploadStore.js\":\"c2cb9527f122c4c6\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/attachments/useAssetObjectUrl.js\":\"0e429c3c21ee6316\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"6bd433bfd86e87ce\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks-view/BacklinksViewSection.js\":\"7c32f4f873771032\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks-view/facet.js\":\"85e7559316a555dd\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks-view/index.js\":\"a3c2b208dfe81268\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks-view/prop.js\":\"1500b4849337896f\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks/BacklinkFilters.js\":\"6db5e8b952d7c28b\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"7ec3e72a5649195a\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks/BlockEntry.js\":\"d6dd2a6d90c50f52\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks/LinkedReferences.js\":\"2f562b3da82a2c17\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"d90e0dd57f31d138\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks/dailyNoteDefaults.js\":\"607593ac31f6ea89\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks/dataExtension.js\":\"1372635bad6207a7\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks/edgeExclusions.js\":\"02bf4e624e6fc864\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks/filterProperty.js\":\"fccdb08a4208b863\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks/index.js\":\"e0fb88fca8e92aac\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"bf105af320de48f6\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks/inline-counts/applies.js\":\"2799be7f1e1e0cf2\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks/inline-counts/countQuery.js\":\"555c371472f448a5\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks/inline-counts/expansionStore.js\":\"72779ddefd2e7d7a\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks/inline-counts/index.js\":\"a63726a82364be26\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"444be2dd4ee4ca29\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks/presentationInvalidation.js\":\"b3a76be0da64bfaa\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks/propertyEditorOverride.js\":\"f9cb2186226fa3d2\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks/propertyFilter.js\":\"e94fd5443a51d933\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks/query.js\":\"6a236fa804769f8b\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks/resolveFilter.js\":\"410593f74f2a0dc5\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks/sourceBatch.js\":\"9b017b24c2b7b64b\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks/sources.js\":\"167569d7536dc15a\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks/useBacklinks.js\":\"5aaef86b11e22602\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"fc2d2559add9dc99\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/birthday/BirthdayCelebration.js\":\"997933f7254a4eb6\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/birthday/BirthdayOverlay.js\":\"2d45e4dfacf77bac\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/birthday/gate.js\":\"60a29553ce8c8d54\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/birthday/index.js\":\"ea96cf4c3c2d332e\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/birthday/wolfTheme.js\":\"dd454637fbed251a\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/block-drag/BlockDragLayer.js\":\"df9c59e026f250ab\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/block-drag/dragController.js\":\"579f349415dab8f3\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/block-drag/dropTarget.js\":\"33184d7d7b572513\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/block-drag/index.js\":\"7f2da468663f2c25\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/block-drag/projection.js\":\"056fc94b7821973a\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/block-info/BlockMetaCard.js\":\"07314267fbc4f980\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/block-info/index.js\":\"9c2b3491a0001b9d\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/block-tagging/AddTagDialog.js\":\"9982da41fa39f92e\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"ab9052b2769bea97\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/block-tagging/TagNameIssueHint.js\":\"8c2d4c3c0a4c617a\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/block-tagging/addTagAction.js\":\"fd434f08249ba666\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/block-tagging/appendTag.js\":\"9ee6232676dad8e5\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/block-tagging/config.js\":\"1edadd5d72dc13bd\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/block-tagging/dataExtension.js\":\"57d877adcd2488b9\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/block-tagging/index.js\":\"6d6162c148cd305e\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/block-tagging/propertyEditorOverride.js\":\"1b747156d2ac57fb\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/breadcrumbs/BreadcrumbList.js\":\"4a4c16ffd025d9f8\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"ebcb767923f6d6ac\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/breadcrumbs/Breadcrumbs.js\":\"45c86e7b59e9f839\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"4b8e93c2ea483cd9\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"6c9ca79fcb586c44\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/breadcrumbs/index.js\":\"9d2167ef323c2e4b\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"23a284dbaddd212e\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/character-counter/CharacterCountItem.js\":\"47c2977db8871772\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/character-counter/ProfilePropertyEditor.js\":\"24e5f6951505f225\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/character-counter/actions.js\":\"fbcb1c142e6c8bdb\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/character-counter/blockType.js\":\"40e513d586160565\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/character-counter/charCount.js\":\"1d11fa5c4b85ae89\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/character-counter/dataExtension.js\":\"a64c0a6854b7d7ea\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/character-counter/index.js\":\"dcaa3bca2b6fa238\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/character-counter/profiles.js\":\"7da610daa5d8b023\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/character-counter/properties.js\":\"ae5e02ea64ba4571\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/character-counter/subtree.js\":\"e14f0ba464897fea\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/character-counter/textCounts.js\":\"4c6834a5af6354ec\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/colemak-keybindings/index.js\":\"1d1b6e3ab760a509\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/command-palette/CommandPalette.js\":\"9475c0449fde0b25\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/command-palette/HeaderItem.js\":\"2ec2f8fe108a6458\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/command-palette/context.js\":\"1e23af1d2d67f942\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/command-palette/index.js\":\"990d8c67f49aeba4\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/command-palette/selection.js\":\"475eed0f8ce56ba7\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/command-palette/toggleStore.js\":\"bad034ef62ddf624\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/command-palette/useCommandPaletteActions.js\":\"4003a2898ce9c20b\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/contributors/ContributorBadges.js\":\"0b3be562883aeded\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/contributors/ProfilePicture.js\":\"5d5fa99054535c65\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/contributors/author.js\":\"07a01b52e0b23604\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/contributors/codeMirrorExtensions.js\":\"bab7cdc3713afd26\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/contributors/dataExtension.js\":\"c2dbafb493306790\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/contributors/index.js\":\"427d71b3aa9ecb6d\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/contributors/mentionAutocomplete.js\":\"6873a86a9f98a81c\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/contributors/processor.js\":\"1fe0eec0c0463ba6\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/contributors/profiles.js\":\"9e6c3e6c895e4177\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/contributors/queries.js\":\"0d8d27394f504410\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/contributors/schema.js\":\"445f7d41372ef6c1\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/contributors/useCommentAuthor.js\":\"5875771f08f4acc0\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"b4405cd857394e7a\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/cursor-follows-scroll/followOrigin.js\":\"5f7bd115bd4e456b\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/cursor-follows-scroll/index.js\":\"f393213fcd112a2b\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"83eb6c9310517b81\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"316e130d7cf565b9\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/CalendarGrid.js\":\"99bddc998660af0f\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/DailyNotePicker.js\":\"77f4659271f95bf5\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"8fdce3a09d509633\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/DateNavDecorator.js\":\"d8554d9b436e935b\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/DateScrubOverlay.js\":\"c4cbcba6615f4ccd\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/DayPropertyControl.js\":\"2ba672f0ac44f5b0\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/DayValueReferenceControl.js\":\"cfc8b52ff1f480d0\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/HeaderItem.js\":\"bf1dfdaaa086e037\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/ReschedulePicker.js\":\"bd6d83e9b16ef391\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/SpreadDatesDialog.js\":\"d7421f36e62754eb\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/actions.js\":\"e3be9d302dd5d115\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/blockDateAdapter.js\":\"9d168ee8fb98a637\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/calendar.js\":\"5781635413f168b3\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/dailyNotes.js\":\"815e390eac6d3090\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/dataExtension.js\":\"1b7d503cb31665fd\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/dateScrubActions.js\":\"186f78a330976e66\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/dateScrubGesture.js\":\"f5301b4443e4a7c1\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/dateScrubGestureActions.js\":\"3ae1926a98871c76\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/dateScrubRecognizer.js\":\"ce9dc1a6ce3ee2dd\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/dayProperty.js\":\"5d0251cc63b8c387\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"ea45d2ccce07a7bd\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/deletionGuard.js\":\"a4c31576dc0cd034\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/dueQuery.js\":\"543c01642c9f915a\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/index.js\":\"9e5093efd2c9437a\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/landing.js\":\"953e08bbc813ca83\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/localSchema.js\":\"51f2c7e974b1de4b\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/referenceDateAdapter.js\":\"cbcedc49c78d71da\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/rescheduleAction.js\":\"761a324b9b82a9f8\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/schema.js\":\"8d0017dc7b586c6a\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/spreadBlockDates.js\":\"b14b812098e12978\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/spreadDatesAction.js\":\"615efe25986a129c\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/today.js\":\"50b9d049085c8ae1\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"73dffc82d60f1dc6\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"b99cf0971401d123\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/data-integrity/audit.js\":\"01ea308a1dc230d4\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/data-integrity/auditAction.js\":\"605c741757765b5c\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/data-integrity/auditRanges.js\":\"e34ea8f327feaad9\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/data-integrity/diagnosticsSource.js\":\"8d29e9ff0d341dec\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/data-integrity/divergenceScan.js\":\"1cf977bb908be162\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/data-integrity/index.js\":\"4f69403e984408b7\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/data-integrity/propertyChildrenChecks.js\":\"2241c1bf002616a3\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/data-integrity/referencesMirror.js\":\"48f5bc8c22489657\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/data-integrity/rowJson.js\":\"7b35badf38ce1328\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/data-integrity/schedule.js\":\"4bf7ff3db331c649\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/data-integrity/store.js\":\"87118526e572093e\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/db-maintenance/action.js\":\"b5191f54ee1d995f\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/db-maintenance/index.js\":\"9bc3dbc51fac4212\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/db-maintenance/plugin.js\":\"65428405ed949f6e\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"8010f5c1b7990913\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/db-mirror/actions.js\":\"4dde91909cdf2816\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/db-mirror/changeMarker.js\":\"d361b6b1cd93dc77\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/db-mirror/diagnostics.js\":\"808eda71d61bc596\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/db-mirror/fileSystemAccess.js\":\"7f5dd824aa4ba13d\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/db-mirror/filenames.js\":\"7c08f6ebe65b75c4\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/db-mirror/index.js\":\"b4c062f6aac80cb9\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/db-mirror/mirror.js\":\"1cae10e40deb9cfa\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/db-mirror/runLock.js\":\"a6e00ad22fe947f7\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/db-mirror/runtimeHealth.js\":\"74a6c4cdf872a464\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/db-mirror/schedule.js\":\"19dc183c60c4487e\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/db-mirror/store.js\":\"a25f924c8583b98b\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/default-themes/index.js\":\"d499776740312b16\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/default-themes/themes.js\":\"6375242eff104c74\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/diagnostics/facet.js\":\"f93d53ac38517ab8\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/diagnostics/useDiagnostics.js\":\"451c3674d7086763\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/extension-prompts/dismissals.js\":\"c7146edfd4619ef3\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/extension-prompts/index.js\":\"79e2a02764c4a839\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/extension-prompts/status.js\":\"fe9a5abf55fc8f82\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/extension-prompts/store.js\":\"06901642a33c8e10\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"931b88dee44efec0\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/extensions-settings/ExtensionsSettings.js\":\"31021fa351cd6676\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/extensions-settings/actions.js\":\"cf0843344723edfa\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/extensions-settings/config.js\":\"a0e4712e52079ae1\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/extensions-settings/dataExtension.js\":\"027a958b27ed96d4\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/extensions-settings/effect.js\":\"f3a00803bc080095\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/extensions-settings/index.js\":\"5621c79999f54888\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/extensions-settings/propertyEditorOverride.js\":\"5810456ee3dd07f7\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/extensions-settings/useToggleTree.js\":\"58525606cf1e0d70\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/extract-type/ExtractTypeDialog.js\":\"dc836b24997f37aa\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"cb2fa0e64c8bd862\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/extract-type/PropertyShapePicker.js\":\"ffcce9c020ed60a6\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/extract-type/action.js\":\"7296f68c69c75aac\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/extract-type/index.js\":\"2b68e603e0de11c0\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/find-replace/FindReplaceDialog.js\":\"f9f82fb46a9fb8ca\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/find-replace/HeaderItem.js\":\"6e51a5f63cc6d3e0\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/find-replace/dataExtension.js\":\"33e222dbca611f77\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/find-replace/index.js\":\"6326fdd4a94e0399\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/find-replace/search.js\":\"5295432b96b5d32f\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/find-replace/toggleStore.js\":\"3e0e5cccf76c9f66\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/geo/LocationPropertyEditor.js\":\"95769af2b2acdc5f\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/geo/MapView.js\":\"c017798bb1f93989\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/geo/blockTypes.js\":\"753da326778dfdd2\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/geo/codeMirrorExtensions.js\":\"70ea87406087f88d\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/geo/createOrFindPlace.js\":\"8b01eb2b106bf18e\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/geo/currentLocation.js\":\"448fc5cf7bdc0d76\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/geo/dataExtension.js\":\"c69755b70eb6e14c\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/geo/geoContentDecorator.js\":\"c2b53fc95a2cadf6\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/geo/googlePlacesClient.js\":\"76fc06b98360c121\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/geo/index.js\":\"a2176f6ab124ed32\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/geo/locationsPage.js\":\"596278b9886f40cb\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/geo/mapViewport.js\":\"8392a8f49b7ab275\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/geo/pickCurrentLocation.js\":\"1a858ee43abb3501\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/geo/placeAutocomplete.js\":\"6b21517e9d20bf70\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/geo/placeNameCollision.js\":\"b50df9e405a0de17\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/geo/properties.js\":\"3f6868a2bb7d28df\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/geo/propertyEditorOverrides.js\":\"d29acd7e9a37ff1c\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/geo/query.js\":\"32bd01f43d1b3fe4\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/geo/usePlaceSearch.js\":\"de5befc1e8903d32\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"812ad1a798708c80\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"78735aecd4f8cad5\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"a6e18171dbbc392e\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/grouped-backlinks/config.js\":\"78b37f8e218785e7\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/grouped-backlinks/dataExtension.js\":\"595d6a5d845c71fd\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/grouped-backlinks/facet.js\":\"7f37ba6dbb2d8be1\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/grouped-backlinks/grouping.js\":\"8521ce30037e25c5\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/grouped-backlinks/index.js\":\"05a4c69395403b08\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"d01af1b63fcd13d2\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/grouped-backlinks/query.js\":\"afa3f0bc96d23bfa\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/grouped-backlinks/resolveConfig.js\":\"dc6f2247c53a468b\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"6412505cb272e18d\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"3ee4c28a2e9cfdec\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/html-document/HtmlDocumentContent.js\":\"d894c5fdaab5ed65\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/html-document/HtmlFrame.js\":\"a4cd6af971691086\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/html-document/actions.js\":\"c92661c89d4101a8\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/html-document/blockType.js\":\"f470dfbacd95bed8\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/html-document/confirmRunScripts.js\":\"100126c5db0eb51d\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/html-document/dataExtension.js\":\"b5fba8678668614a\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/html-document/frameAnnotations.js\":\"7bff4a7302b6fb01\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/html-document/frameDocument.js\":\"f9e65ed645752758\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/html-document/frameTheme.js\":\"0f8f0f1b470fd882\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/html-document/index.js\":\"12f2634987227dd7\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/html-document/scriptConsent.js\":\"02143174de77d463\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/html-document/sourceMap.js\":\"ff20ebe817da0d72\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/html-document/useDocumentScripts.js\":\"9efb525da95f0eda\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/interaction-metrics/index.js\":\"dc5291c25e20a68c\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/interaction-metrics/record.js\":\"6f6bde289cb43055\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/interaction-metrics/recordStore.js\":\"d66ef8ab98c9b197\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/interaction-metrics/responsiveness.js\":\"46322a4698c329d3\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/interaction-metrics/schedule.js\":\"55a72242841709b9\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/interaction-metrics/sessionContext.js\":\"008f45f386435740\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"3f774f427b45994f\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"ac3eb1f811131cc6\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/keybindings-settings/actions.js\":\"4cac7db98d27fb61\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/keybindings-settings/config.js\":\"3e0fd46500961177\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/keybindings-settings/dataExtension.js\":\"75661edeca30dd16\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/keybindings-settings/effect.js\":\"26fe42801b3f2593\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/keybindings-settings/index.js\":\"d4700efb02208750\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/keybindings-settings/keyCapture.js\":\"695c57a25d3f105f\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/keybindings-settings/overrideStore.js\":\"cbd32fb52cbd5df8\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"13779cbe537396e3\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/left-sidebar/HeaderItem.js\":\"948fe8fa9aefaefc\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/left-sidebar/LeftSidebar.js\":\"97da2c43dc4a1b26\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/left-sidebar/actions.js\":\"d64c3020b4649417\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/left-sidebar/facet.js\":\"7b81b9762487ed4f\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/left-sidebar/index.js\":\"13dc3511209a2902\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/left-sidebar/shortcuts.js\":\"b2f4d2916bcc8e5d\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/left-sidebar/toggleStore.js\":\"d2d9ffea27e0af0e\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/merge-blocks/MergePicker.js\":\"2e8b11a659004c80\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/merge-blocks/index.js\":\"32868f8189a7ac43\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/merge-blocks/mergeAction.js\":\"5844b2c832b01868\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/merge-blocks/strategy.js\":\"80c7054e16745118\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/mobile-bottom-nav/Button.js\":\"dac8b198a12294c1\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"801d86712522969c\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/mobile-bottom-nav/defaultItems.js\":\"3757625ab8c88711\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/mobile-bottom-nav/facet.js\":\"8e049bc40128d317\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/mobile-bottom-nav/index.js\":\"910e4bc0994e88ff\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"63a6c61ff781693c\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/mobile-keyboard-toolbar/actions.js\":\"7d0fef191af8f85b\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"0c5236ab189d0ae0\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/mobile-keyboard-toolbar/facet.js\":\"59c247b4b0a5dbdd\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/mobile-keyboard-toolbar/index.js\":\"89cdc073cd3d430c\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/move-blocks/MoveDestinationPicker.js\":\"a9af9e9465435645\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/move-blocks/blockSubtreeMembership.js\":\"6fdd781cdc651504\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/move-blocks/contextMenuItem.js\":\"78632d866ace207d\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/move-blocks/index.js\":\"06468614aad6aab7\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/move-blocks/moveAction.js\":\"b87f078ae7663cf6\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/move-blocks/moveBlocks.js\":\"2088010edd6acc5f\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/move-blocks/selectionAfterMove.js\":\"adef895e85eff0cb\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/onboarding/TutorialBanner.js\":\"5e8cb407c310d724\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/onboarding/action.js\":\"aaf9c5744370839b\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/onboarding/bannerDismissal.js\":\"9cfbc8718d3731de\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/onboarding/documents/cheatSheet.js\":\"b34c0dbd25a35354\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/onboarding/index.js\":\"79d764df150af3a2\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/onboarding/keys.js\":\"58d2199a6601b2d2\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/onboarding/landing.js\":\"291cff4992291002\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/onboarding/outline.js\":\"9862495b068d62af\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/onboarding/seed.js\":\"c1f052905352eee0\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/perf-monitor/PerfTrendDialog.js\":\"e7b5c20f0f045f5a\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/perf-monitor/analyze.js\":\"ae4b791d28d1bda5\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/perf-monitor/diagnosticsSource.js\":\"75aa89f48f76d4f3\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/perf-monitor/index.js\":\"0eb7991c1302278a\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/perf-monitor/load.js\":\"244af681d00da02d\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/perf-monitor/monitorRun.js\":\"631e28357072a806\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/perf-monitor/schedule.js\":\"fc2c3fe0902ffbcf\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/perf-monitor/series.js\":\"4eaf56e42f306a2d\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/perf-monitor/store.js\":\"194a2c03aa0fb853\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/perf-monitor/trendAction.js\":\"a7c37b6e1091353e\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/perf-monitor/verdict.js\":\"a89939805a6c530b\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/plain-outliner/clickToEditAction.js\":\"838dab09b78bd6a1\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/plain-outliner/index.js\":\"8ab363770c1f090b\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/plain-outliner/interactions.js\":\"3ca6bbb28530b2e6\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"de5adfe0ed4d4d35\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/properties-migration/MigrationGate.js\":\"e3a518e30c8e7b93\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/properties-migration/MigrationGateDialog.js\":\"af32d2e360bc5072\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/properties-migration/action.js\":\"a803e4e505543730\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/properties-migration/index.js\":\"7881d17ca20382bf\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/properties-migration/localRunMessage.js\":\"baa6411450b60cf3\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/properties-migration/plugin.js\":\"d2203189643bca48\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/properties-migration/progressReport.js\":\"98f4f2e4684c9035\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/properties-migration/sweepProgress.js\":\"1b15d5c4b7b8589d\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/property-rows/FieldRowRenderer.js\":\"5148c06ec2f5cb5e\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/property-rows/ValueRowRenderer.js\":\"6f836c7bd1366d01\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/property-rows/actions.js\":\"a47549ea5b9f6e64\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/property-rows/autocomplete.js\":\"a531c6ff35514960\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/property-rows/fieldRow.js\":\"6a7ef0ff44a9b5c6\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/property-rows/index.js\":\"ca33377a35fbc55e\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/property-rows/referenceWarning.js\":\"0b8ec0c3425a2384\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/property-rows/valueAutocomplete.js\":\"d51134ae21345446\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/property-rows/valueSchema.js\":\"70aebb4468e46430\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/quick-find/HeaderItem.js\":\"48ea05bdf18d4586\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/quick-find/QuickFind.js\":\"edc810a5ad810f85\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/quick-find/index.js\":\"913e282e7caa6482\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/quick-find/recents.js\":\"780be0cb4c18068a\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/quick-find/resultItems.js\":\"47d90e3df7b2b501\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/quick-find/selection.js\":\"4aa172a148f8d293\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/quick-find/toggleStore.js\":\"1b956ab5d7218b70\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/recents/HeaderItem.js\":\"bb45883b34dcbe2d\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/recents/RecentsPageBlockRenderer.js\":\"9f1e667ba86fe132\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/recents/grouping.js\":\"bf8260fcc28638ef\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/recents/index.js\":\"122d37214af3c784\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/recents/target.js\":\"2ce92fee88c67637\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/references/codeMirrorExtensions.js\":\"155a6856501884e0\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/references/contentPrefill.js\":\"f16dc850ec3d1bfe\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/references/dataExtension.js\":\"3ae4e769c732579e\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/references/index.js\":\"6341e19deb4fa584\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"0d4b774dd6dabee6\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/references/invalidation.js\":\"42d120926bae7fb2\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/references/localSchema.js\":\"cf90b6d0b018247d\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/references/markdown/blockrefs/index.js\":\"f6107aedd3e3e55a\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"fcaa2991c9b80a8b\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/references/markdown/index.js\":\"13a80faee70b4e87\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/references/markdown/referenceNode.js\":\"22e7e8ff349f5366\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/references/markdown/remark-reference-occurrences.js\":\"d60267b46744c01b\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"0e7c76b2703dced0\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/references/markdown/wikilinks/index.js\":\"dcfc7da85a365730\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"f78bb018be25e403\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"65df9c4233692648\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/references/mergeRetargetProcessor.js\":\"87728b0a7093713c\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/references/parseFence.js\":\"58002d465e47fa6d\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/references/referenceParser.js\":\"ed7126ea7f166c32\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/references/referenceProjection.js\":\"ce9eb377198fbbd7\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/references/referencesProcessor.js\":\"e56c06c30f6192fd\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/references/renameProcessor.js\":\"09b172dfb3600629\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/references/spanReplacement.js\":\"5ea5f5fa1a2fcc7f\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/rich-paste/htmlToOutline.js\":\"fa65a7d9e7d52d10\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/rich-paste/index.js\":\"105652da26c01bd8\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/rich-paste/normalizeClipboardDom.js\":\"d7ab31a99094ab41\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/rich-paste/pasteDecision.js\":\"41d95d200a2ac9d0\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/roam-import/action.js\":\"37daad374cfd209e\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/roam-import/blockIds.js\":\"cbe301f508bc4ce7\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/roam-import/content.js\":\"7f90d050aba1ea12\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/roam-import/effect.js\":\"3bc106583f52a044\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/roam-import/ids.js\":\"2479306f95faebdb\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/roam-import/import.js\":\"be5a4da6fcdda0cf\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/roam-import/index.js\":\"cd3c9f18effb3f8c\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/roam-import/plan.js\":\"41455f770caadc08\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/roam-import/plugin.js\":\"187b471853fff3fe\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/roam-import/promotion.js\":\"ac8e7d2d2f6a1264\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/roam-import/properties.js\":\"4dea76692109468e\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/roam-import/references.js\":\"e6bef9d425c40f34\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/roam-import/report.js\":\"49bca83eb8f8dbd0\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/roam-import/roamMemo.js\":\"ef7a6d62378b2a69\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/roam-import/runtime.js\":\"945ba4caf07a8f7d\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/roam-import/schemaReconciliation.js\":\"f6401500bf970b94\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/roam-import/srsMarkers.js\":\"d6bb2eca301aae91\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/roam-import/todo.js\":\"ba8189034e6d293f\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/roam-import/typeCandidates.js\":\"21bfe067b4848023\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/roam-import/types.js\":\"b525b211b9b2f6ce\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/search-health/index.js\":\"64c746f0684b9605\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/search-health/store.js\":\"89164d61f3671431\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/shortcut-help/HeaderItem.js\":\"63a01f1c0e000302\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"0107dd398d76fd86\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/shortcut-help/index.js\":\"15a5c6cfd5474524\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/shortcut-help/model.js\":\"5ab635c07384b22f\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/shortcut-help/toggleStore.js\":\"ef01ed3f8154a7de\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/shortcut-help/useKeyInspector.js\":\"01b2e303c428fa33\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"9a4ea399cdf269df\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/spatial-navigation/ShellDecorator.js\":\"c2d7adf612805e8a\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/spatial-navigation/actions.js\":\"99effb33fadc3ba5\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/spatial-navigation/exclusionsFacet.js\":\"9d24d06a3c7aca4a\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/spatial-navigation/index.js\":\"70b83f0931e9742d\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/spatial-navigation/shell.js\":\"eed9bbbe296a2e08\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/spatial-navigation/surface.js\":\"45bfeac737736dc7\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/spatial-navigation/walker.js\":\"46b8c1868e4d535c\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/srs-rescheduling/RescheduleToast.js\":\"3cdfae4ba68e9812\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/srs-rescheduling/dataExtension.js\":\"e8a3f31374ff39bc\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/srs-rescheduling/index.js\":\"7405e9cc63fc2a0d\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/srs-rescheduling/indicator.js\":\"bbef35ac581f359e\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/srs-rescheduling/moveSrsState.js\":\"75e6daaaae383ab2\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"4f8c0bd5ba01eda6\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/srs-rescheduling/scheduler.js\":\"613bcc53e5a0f02e\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/srs-rescheduling/schema.js\":\"5623fb2cd48ec566\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"166c72e4ca2abaa9\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/srs-rescheduling/srsClipboard.js\":\"1be561b554eefe58\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"df8691d6963eb9a5\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/srs-review/DailyNoteReviewHint.js\":\"60f37cbfccbf6dd2\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/srs-review/DeckPicker.js\":\"6c2107e6b9da21cd\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/srs-review/ReviewControls.js\":\"dc57bfffb9e4e827\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/srs-review/ReviewDeckRenderer.js\":\"6c1ff8621243eef8\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/srs-review/ReviewSession.js\":\"9b23900062f3f4a4\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/srs-review/actions.js\":\"d0a70009c992d1b0\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/srs-review/archive.js\":\"7e42b8c520737bd4\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/srs-review/dataExtension.js\":\"f6e3bc6d445fc300\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/srs-review/deck.js\":\"ea2d80df940738c1\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/srs-review/dueQuery.js\":\"7bce9eebfd1c3482\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/srs-review/gradeDecision.js\":\"c3250efbcb4271ec\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/srs-review/index.js\":\"844c85c14ce04e95\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/srs-review/keyHints.js\":\"bd5de19bdadeb806\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/srs-review/reviewCardLayout.js\":\"fb7ccfcfdc0e4633\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/srs-review/reviewProgress.js\":\"e05a94235faf2424\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/srs-review/schema.js\":\"e66d29309a155400\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/srs-review/useDueCards.js\":\"a0ba87fe8698a640\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/startup-metrics/index.js\":\"15f1ab8a0aa287ea\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/startup-metrics/record.js\":\"182546332f51951b\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/storage-persistence/index.js\":\"ab6cd30cf19f3e21\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/storage-persistence/persistenceStatus.js\":\"805a93b75bf93a1d\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/storage-persistence/requestAction.js\":\"b188e19cbbb1c88b\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/supertags/TypeChipsDecorator.js\":\"09c18a9b206750bf\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/supertags/codeMirrorExtensions.js\":\"8947294731026f08\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/supertags/index.js\":\"f99a6b06c7452c8d\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/supertags/typeAutocomplete.js\":\"7c46f0011e4c69f8\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"ec92232ef9bf2b84\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/swipe-quick-actions/actions.js\":\"d8116eaaced5d912\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/swipe-quick-actions/anchor.js\":\"eb3b0aedcba97066\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/swipe-quick-actions/events.js\":\"4d5979844bffd4d8\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/swipe-quick-actions/gestureActions.js\":\"55f1d70021b8a35b\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/swipe-quick-actions/index.js\":\"6266523687c04308\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"32906012388ceb31\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/sync-metrics/collect.js\":\"8d8b888e757178cd\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/sync-metrics/index.js\":\"039a5e910405af43\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/sync-metrics/record.js\":\"e1dd6d81debffb49\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/system-status/RejectionDialog.js\":\"e98d40f86f0fcf30\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/system-status/SystemStatusHeaderItem.js\":\"10acfb470addcb40\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/system-status/index.js\":\"d3635dfbf082b757\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/system-status/model.js\":\"7924b5e381ca2ed5\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/system-status/queueCounts.js\":\"de99b33ed7e43c18\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/system-status/rejectedHelpers.js\":\"bbc182ba3044cc77\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/system-status/rematerializeAction.js\":\"31101c4c59139f1c\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/system-status/useHysteresis.js\":\"ceff9c85f19a9e77\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/tables/ColumnHeaders.js\":\"e69638638af2608f\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/tables/QueryUi.js\":\"06274e8b328d0704\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/tables/TableLayout.js\":\"ef8c95f7c179c042\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/tables/actions.js\":\"479fea32bee16727\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/tables/cellEdits.js\":\"291b218fe5381df1\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/tables/childrenViews.js\":\"0dacac33fe76056d\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/tables/columns.js\":\"79c19556f045a3df\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/tables/controller.js\":\"ce172ad7aefd0d6d\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/tables/convert.js\":\"8afc3ba09e45a726\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/tables/dataExtension.js\":\"92e6f1af119d7014\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/tables/index.js\":\"56540f0828a2f251\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/tables/keys.js\":\"d7fd0430c3f4c7e9\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/tables/model.js\":\"a37695a03d46d241\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/tables/query/QueryText.js\":\"a99c222a21cf38ea\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/tables/query/backfill.js\":\"cbfee61da5afd465\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/tables/query/completion.js\":\"1d46b60fe79b5f45\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/tables/query/format.js\":\"b4d1588dda29da6e\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/tables/query/parse.js\":\"eff80c4a36847eb1\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/tables/query/queryValue.js\":\"9db6ff655abdf052\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/tables/query/registrations.js\":\"9906a46a7f464a00\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/tables/query/source.js\":\"5885fd78e10a22fa\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/tables/registry.js\":\"1c37776ee64f7609\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/tables/rowGutter.js\":\"2b8bd8ba6d5495eb\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/tables/rowVerbs.js\":\"1dfb979b2c4ee225\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/tables/schema.js\":\"e22ac4e50ffa44a4\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/tables/sort.js\":\"ebfa9c32ae19c393\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/theme-toggle/effect.js\":\"1bb178cb5ff3399d\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/theme-toggle/index.js\":\"ad011b0b23b270bd\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/theme-toggle/theme.js\":\"aef2a8992bc968f1\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/todo/actions.js\":\"75c21ca03648ed4c\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/todo/dataExtension.js\":\"26510b13444fcfba\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/todo/index.js\":\"e315c36e4a024599\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/todo/schema.js\":\"9ab3ae0afdb36e7b\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/touch-selection/TouchSelectionLayer.js\":\"c6ca87acfc5207f9\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/touch-selection/actions.js\":\"8a9e56f6c61dac5c\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/touch-selection/defaultItems.js\":\"0097882411ab4c25\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/touch-selection/facet.js\":\"9e2e8318eb7ab507\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/touch-selection/holdRecognizer.js\":\"d9b436699d45d86a\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/touch-selection/index.js\":\"77a3d3b1fa2e70b6\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/update-indicator/UpdateIndicator.js\":\"abdcd1d255a8897d\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/update-indicator/index.js\":\"bb6408de0278b8f8\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/update-indicator/loadTimes.js\":\"1f35c48684491b28\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/video-player/VideoNotesRenderer.js\":\"97fb073845004db8\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/video-player/VideoPlayerRenderer.js\":\"818b1c436ca4a6e2\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/video-player/VideoTimeStamp.js\":\"6496f738be44a3fc\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/video-player/actions.js\":\"7630d8ccbdd03715\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/video-player/index.js\":\"ff2747dc8ed7a48f\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/video-player/markdown.js\":\"bfe141b592ba0f13\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/video-player/notes.js\":\"30f06bd0ef9c5b68\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/video-player/registry.js\":\"9f9145755700019a\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/video-player/remark-timestamps.js\":\"16eb2f78a81846d2\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/video-player/view.js\":\"bc686bba29274479\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/vim-link-hints/LinkHints.js\":\"e329b060aafb9dcc\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/vim-link-hints/index.js\":\"05b2e178d84c35fd\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/vim-link-hints/model.js\":\"b1d5b7498462d2ca\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/vim-link-hints/settings.js\":\"14ad9051f99fbc89\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/vim-normal-mode/actions.js\":\"6a6ce3c4fecd96df\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/vim-normal-mode/index.js\":\"627444813b843acf\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/vim-normal-mode/interactions.js\":\"9903f8724482f72d\",\"/knowledge-medium/pr-preview/pr-1937/src/plugins/workspace-header/index.js\":\"a9316933041f7c6b\",\"/knowledge-medium/pr-preview/pr-1937/src/registerServiceWorker.js\":\"8b3b42a0270cc7c0\",\"/knowledge-medium/pr-preview/pr-1937/src/requestPersistentStorage.js\":\"50187d24ba3b8228\",\"/knowledge-medium/pr-preview/pr-1937/src/services/authRequestDeadline.js\":\"dc195a813a2eda80\",\"/knowledge-medium/pr-preview/pr-1937/src/services/authStorage.js\":\"9a9353b5dcf4d315\",\"/knowledge-medium/pr-preview/pr-1937/src/services/powersync.js\":\"2b52e568aa658277\",\"/knowledge-medium/pr-preview/pr-1937/src/services/supabase.js\":\"9566e71d6b6d0040\",\"/knowledge-medium/pr-preview/pr-1937/src/services/uploadErrorClassifier.js\":\"24a2a849c276a9dd\",\"/knowledge-medium/pr-preview/pr-1937/src/shortcuts/ActiveContexts.js\":\"f559a80e1667a7f6\",\"/knowledge-medium/pr-preview/pr-1937/src/shortcuts/HotkeyReconciler.js\":\"a35914a57b9e6fc4\",\"/knowledge-medium/pr-preview/pr-1937/src/shortcuts/WipeLocalDataDialog.js\":\"cbd658a55dda949a\",\"/knowledge-medium/pr-preview/pr-1937/src/shortcuts/actionDispatch.js\":\"f1088cb251fe2684\",\"/knowledge-medium/pr-preview/pr-1937/src/shortcuts/actionKeyHints.js\":\"6726b563afd269f1\",\"/knowledge-medium/pr-preview/pr-1937/src/shortcuts/actionRefItems.js\":\"233905aaa1d36755\",\"/knowledge-medium/pr-preview/pr-1937/src/shortcuts/applyKeybindingOverrides.js\":\"fdec33ddc3515fe4\",\"/knowledge-medium/pr-preview/pr-1937/src/shortcuts/blockActions.js\":\"fe630f353ea8ed08\",\"/knowledge-medium/pr-preview/pr-1937/src/shortcuts/blockMergeGesture.js\":\"3a706f8931e7bd91\",\"/knowledge-medium/pr-preview/pr-1937/src/shortcuts/canonicalizeChord.js\":\"15600264c4807bd0\",\"/knowledge-medium/pr-preview/pr-1937/src/shortcuts/defaultContexts.js\":\"baf73e4871d876b9\",\"/knowledge-medium/pr-preview/pr-1937/src/shortcuts/defaultShortcuts.js\":\"eca9bbeff9cf3e31\",\"/knowledge-medium/pr-preview/pr-1937/src/shortcuts/effectiveActions.js\":\"bd858df9662f7dbb\",\"/knowledge-medium/pr-preview/pr-1937/src/shortcuts/formatChord.js\":\"deb9ea0397828b48\",\"/knowledge-medium/pr-preview/pr-1937/src/shortcuts/gestureAction.js\":\"5a1caabaad373af3\",\"/knowledge-medium/pr-preview/pr-1937/src/shortcuts/gestureBinding.js\":\"5ca53f5f8cf61cc5\",\"/knowledge-medium/pr-preview/pr-1937/src/shortcuts/holdRegistry.js\":\"f60383b23d404dd9\",\"/knowledge-medium/pr-preview/pr-1937/src/shortcuts/keybindingConflicts.js\":\"2eacbb8f3c28f772\",\"/knowledge-medium/pr-preview/pr-1937/src/shortcuts/keybindingOverrides.js\":\"d712f2046f9ee4e8\",\"/knowledge-medium/pr-preview/pr-1937/src/shortcuts/pointerAction.js\":\"cedbbbf892885538\",\"/knowledge-medium/pr-preview/pr-1937/src/shortcuts/resolve.js\":\"e2350d1cdddada92\",\"/knowledge-medium/pr-preview/pr-1937/src/shortcuts/runAction.js\":\"3bc32a6e0f6a76c2\",\"/knowledge-medium/pr-preview/pr-1937/src/shortcuts/sequenceMatcher.js\":\"3a9f65388a9e85f9\",\"/knowledge-medium/pr-preview/pr-1937/src/shortcuts/types.js\":\"e265a67a00f96c69\",\"/knowledge-medium/pr-preview/pr-1937/src/shortcuts/useActionContext.js\":\"1c4640fa8ce6b3cb\",\"/knowledge-medium/pr-preview/pr-1937/src/shortcuts/useActionDiscovery.js\":\"f474572283495d51\",\"/knowledge-medium/pr-preview/pr-1937/src/shortcuts/utils.js\":\"089b76199df1739c\",\"/knowledge-medium/pr-preview/pr-1937/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1937/src/sw/bootStore.js\":\"934794428d11f264\",\"/knowledge-medium/pr-preview/pr-1937/src/sw/previewDatabases.js\":\"43ca6881baad9fd9\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/byteTransform.js\":\"2565015f345c496e\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/conversion/attachmentCleaner.js\":\"48494e5a2e8e0c5e\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/conversion/bundle/attachmentParts.js\":\"a6fb39493fef754b\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/conversion/bundle/bundleParts.js\":\"30d5142ef7aec04b\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/conversion/bundle/bundleRecord.js\":\"75c8e45ba61e74d4\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/conversion/bundle/manifest.js\":\"addf33f57781f379\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/conversion/bundle/takeBundle.js\":\"a3c434177dd34a29\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/conversion/bundle/verifyBundle.js\":\"93595dfb5da04a16\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/conversion/cleaningStage.js\":\"a485574674efa5c1\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/conversion/conversionKey.js\":\"b062d8e4c5bead9b\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/conversion/conversionServer.js\":\"a3c9f2b0ce45b599\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/conversion/flip.js\":\"f4751108cacba565\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/conversion/flipAttempts.js\":\"45fe9a80daa4fe95\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/conversion/pages.js\":\"6c5b1aaeb0af27a4\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/conversion/preflight.js\":\"56277a9a1a62fd4f\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/conversion/reseal.js\":\"b619e796f6eb8367\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/conversion/runConversion.js\":\"09acb6f48fdb5775\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/conversion/runLock.js\":\"4f716ee09bc62ce1\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/conversion/sealing.js\":\"4e3a2f5df7b87a7e\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/conversion/sealingStage.js\":\"b01ece28433d184b\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/conversion/stage.js\":\"501c37bee2650463\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/conversion/verifyReseal.js\":\"5476191ffa90551a\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/crypto/aad.js\":\"ee52c11183506da8\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/crypto/aead.js\":\"794f9f4d7a2200d3\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/crypto/base32.js\":\"eb006a37509df953\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/crypto/base64url.js\":\"91b4aed833044b65\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/crypto/binaryEnvelope.js\":\"3badb0fb8a925355\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/crypto/byteAead.js\":\"9e3c86d193c0daa3\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/crypto/canary.js\":\"c71fd36a0466bd04\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/crypto/contentHash.js\":\"aeb0a0ef0eb5d4f6\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/crypto/contentKey.js\":\"9c2cd8037bc29c6e\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/crypto/derivedIdNamespace.js\":\"157bebe4badb4e87\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/crypto/envelope.js\":\"0f078179637a4171\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/crypto/hex.js\":\"f7f370e40cad52c5\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/crypto/sha256Hex.js\":\"338684858e92cb53\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/crypto/workspaceKey.js\":\"7042bf99f075e5b8\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/keys/conversionState.js\":\"0adb7c74877b0744\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/keys/flows/createEncryptedWorkspace.js\":\"534394ca73c4f2e2\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/keys/flows/pastedKey.js\":\"3326a520167eada4\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"ed4a8e5b30151962\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/keys/flows/upgradeWorkspacePin.js\":\"1b34cdbd05693141\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/keys/keyStore.js\":\"5021e10328ce10d7\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/keys/mintWorkspaceKey.js\":\"56c475692af8a159\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/keys/modePin.js\":\"bee2fb08dca5ad15\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/keys/openWorkspaceKeys.js\":\"0321621663c74aca\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/keys/resolveWorkspaceEntry.js\":\"b24f3c3f925bd13a\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/keys/resolver.js\":\"29a4e09e95a40c68\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/keys/workspaceAccess.js\":\"533462d6abb5ced6\",\"/knowledge-medium/pr-preview/pr-1937/src/sync/transform.js\":\"1584c5309449831a\",\"/knowledge-medium/pr-preview/pr-1937/src/themeBootDefaults.js\":\"69e8479d2e84d5c5\",\"/knowledge-medium/pr-preview/pr-1937/src/types.js\":\"2d332560563f323b\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/ClientLocalSettings.js\":\"9321b228db7f6456\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/abortableSleep.js\":\"ea764f9e6c357940\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/array.js\":\"89ee2f9d8dd49b2a\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/backlinkAutocomplete.js\":\"1800035f51252d1d\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/blockCrumbs.js\":\"46b57aa370d2a8a4\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/blockrefAutocomplete.js\":\"0e97735e61e79042\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/cadencedIdleJob.js\":\"eab6d09668825833\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/callbackSet.js\":\"aa81011266aa2866\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/clientId.js\":\"f8b55431a3542db6\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/codemirror.js\":\"b6acc4c83a9c6bb1\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/codemirrorCompletion.js\":\"d5f2e1bfe4ab93ad\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/copy.js\":\"0b03f671c2f2713b\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/dailyPage.js\":\"71eeb788860b9d71\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/dbForensics.js\":\"e756f42c224f76bd\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/dbForensicsHooks.js\":\"1ca1bb2c759b8a45\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/deleteBlockThroughUi.js\":\"0e509b0a871a47f6\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/dialogs.js\":\"284960d9d6aa3b0d\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/dom.js\":\"399bbb5099beb041\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/downloadBlob.js\":\"2c3531cf9b0128e8\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/drawnWalk.js\":\"18795df1ca1deb78\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/exportSqliteDb.js\":\"9682e9fe8b5a0502\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/fileSystemAccess.js\":\"0239d5f84db17a58\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/flipSlide.js\":\"1c01b0f16a3919af\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/fnv1a.js\":\"c19ba04e53a66fe0\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/formatBytes.js\":\"71db519e7675b092\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/fuzzyRank.js\":\"1773ca72262896db\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/idbKeyedStore.js\":\"1cab62581b851394\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/idleCallbackPolyfill.js\":\"6992f5575130279f\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/keyboardAwareScroll.js\":\"e95e5dc3254bc636\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/keyboardViewport.js\":\"b6afeb045e576132\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/lastWorkspace.js\":\"abc90fafef836064\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/layoutColumns.js\":\"de7238aa5895cb26\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/layoutSessionDom.js\":\"ee01c2727a559bf5\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/layoutSessionId.js\":\"392608b06414837d\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/linkClickGestures.js\":\"27986c69deaa8a0a\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/linkTargetAutocomplete.js\":\"c11373963ea327b4\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/localDbCorruption.js\":\"bb421254e6cb7143\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/localDbRecovery.js\":\"721b955a21511416\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/markdownParser.js\":\"48a434b53655112a\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/memoize.js\":\"fc351da9b90a7c5b\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/nameFieldCommit.js\":\"35bf6d081e6ca1ed\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/nameList.js\":\"2224d25cb957dbb2\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/navigation.js\":\"f664f767b595c27a\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/omnilinerNamespace.js\":\"a1f75bb14999c40a\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/opfsPageScan.js\":\"b7eb8e77b9e005c3\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/panelClearance.js\":\"9e5d73d95685c7d5\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/panelHistory.js\":\"9822c888f17678d0\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/panelLanes.js\":\"efceb305a2c5189d\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/panelLayoutProjection.js\":\"10d47c4cef5e1c20\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/panelScrollAnchor.js\":\"bc2943c6a608def8\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/panelUrlFlags.js\":\"5e4b76b133adc55e\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/platform.js\":\"619af17f125153c4\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/pluralize.js\":\"e5f6438463d086eb\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/propertyCreation.js\":\"21cd6729aba139c4\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/propertyNavigation.js\":\"780a5d90b778823c\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/propertyValueContext.js\":\"9e3cee9fb296c19e\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/react.js\":\"ebf28ba3e77cf075\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/relativeDate.js\":\"fdb772f889b9224c\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/relativeTime.js\":\"78b41743b0449a26\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/renderScope.js\":\"bad33b838b0c8a71\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/resolvedThenable.js\":\"5658ba6a75d51d37\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/routing.js\":\"ce6102d5e1b3a007\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/safeMode.js\":\"4784df1f4c092b1e\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/scheduleIdle.js\":\"106c92c3db94db2b\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/screenWakeLock.js\":\"61874ef829a0f841\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/selection.js\":\"f64a30ddc2f4b02a\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/softKeyboardGrab.js\":\"42a62492292e3417\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/startupTimeline.js\":\"5c96f9dd8a8b7cd0\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/state.js\":\"4e3864e7b688d0a9\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/string.js\":\"73886a39d0228bc5\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/surfaceZoom.js\":\"26ac43a94acf036d\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/time.js\":\"adb7790f1aa38e30\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/toast.js\":\"a334cd6912c53fcf\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/toggleStore.js\":\"611d9075d6b264fe\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/untilStopped.js\":\"e5e48a83c04bc5f8\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/userActivity.js\":\"abd3e654ba7f6a27\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/viewTransition.js\":\"84f14c95610ce61c\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/viewport.js\":\"f5199f1a10ccec54\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/webLock.js\":\"dc5f9240795768c6\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/workspaceRecovery.js\":\"6d9969d558899787\",\"/knowledge-medium/pr-preview/pr-1937/src/utils/workspaceSnapshotStore.js\":\"2bb1be412c1feffa\",\"/knowledge-medium/pr-preview/pr-1937/src/vendor/react-compiler-runtime.js\":\"0b86c2ba62d31521\",\"/knowledge-medium/pr-preview/pr-1937/src/vendor/react-dom-client.js\":\"3e02a38b6780d195\",\"/knowledge-medium/pr-preview/pr-1937/src/vendor/react-dom-server-edge.js\":\"8d73018b409bd8dc\",\"/knowledge-medium/pr-preview/pr-1937/src/vendor/react-dom-server.js\":\"385e97a2a5521bba\",\"/knowledge-medium/pr-preview/pr-1937/src/vendor/react-dom-static-edge.js\":\"9d17e5a6a61789da\",\"/knowledge-medium/pr-preview/pr-1937/src/vendor/react-dom-static.js\":\"1844138b18371c1f\",\"/knowledge-medium/pr-preview/pr-1937/src/vendor/react-dom-test-utils.js\":\"b16719c08203760c\",\"/knowledge-medium/pr-preview/pr-1937/src/vendor/react-dom.js\":\"16629c124f822414\",\"/knowledge-medium/pr-preview/pr-1937/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1937/src/vendor/react-jsx-runtime.js\":\"7d90e03231b9d729\",\"/knowledge-medium/pr-preview/pr-1937/src/vendor/react.js\":\"bf8ea96eaf5c2bd0\",\"/knowledge-medium/pr-preview/pr-1937/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1937/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1937/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

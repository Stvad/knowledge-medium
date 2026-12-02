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
		buildId: "0c03f27b3651-49c15ce6",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1938/\":\"8d3c4fcd061d3a1e\",\"/knowledge-medium/pr-preview/pr-1938/index.html\":\"8d3c4fcd061d3a1e\",\"/knowledge-medium/pr-preview/pr-1938/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1938/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1938/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1938/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1938/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1938/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1938/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1938/assets/FacadeVFS-SZASJnWq.js\":\"0940b72946cc0c36\",\"/knowledge-medium/pr-preview/pr-1938/assets/OPFSCoopSyncVFS-CSEz23UD.js\":\"be0e626d4f60deed\",\"/knowledge-medium/pr-preview/pr-1938/assets/OPFSWriteAheadVFS-B2vx1Ztn.js\":\"440c4ceef10d5fca\",\"/knowledge-medium/pr-preview/pr-1938/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1938/assets/wa-sqlite-Dvoq5LfN.js\":\"5f20d551c9f5c5d5\",\"/knowledge-medium/pr-preview/pr-1938/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1938/assets/wa-sqlite-async-BzSYTR42.js\":\"16e01786a4fcfcf2\",\"/knowledge-medium/pr-preview/pr-1938/assets/worker-BUthtCVP.js\":\"ee6ae36ae47340a4\",\"/knowledge-medium/pr-preview/pr-1938/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1938/chunks/app-DA23AA8y.js\":\"fefb18a45f7000ab\",\"/knowledge-medium/pr-preview/pr-1938/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1938/index.js\":\"8651b74faae38794\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1938/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1938/assets/AccessHandlePoolVFS-CwLjUIgm.js\":\"3263ee27c8c940d6\",\"/knowledge-medium/pr-preview/pr-1938/assets/IDBBatchAtomicVFS-BX14LKMK.js\":\"89b090a1c94786f2\",\"/knowledge-medium/pr-preview/pr-1938/assets/MemoryVFS-Rx0A4gfS.js\":\"611f9b370ee5f4d3\",\"/knowledge-medium/pr-preview/pr-1938/assets/SimpleOpfsFileSystem-C9AiUhZw.js\":\"29ea3d372436dfe5\",\"/knowledge-medium/pr-preview/pr-1938/assets/mc-wa-sqlite-C7M5NHW9.js\":\"32c4e9d9a1d08ccc\",\"/knowledge-medium/pr-preview/pr-1938/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1938/assets/mc-wa-sqlite-async-0zYA25CJ.js\":\"d2a52eb265335f32\",\"/knowledge-medium/pr-preview/pr-1938/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1938/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1938/chunks/AccessHandlePoolVFS-C8Tuvc6P.js\":\"16e8751360cc9409\",\"/knowledge-medium/pr-preview/pr-1938/chunks/FacadeVFS-C9MIJVpp.js\":\"77baa716496f3880\",\"/knowledge-medium/pr-preview/pr-1938/chunks/IDBBatchAtomicVFS-BVtWtKlZ.js\":\"2dfe5832e3076050\",\"/knowledge-medium/pr-preview/pr-1938/chunks/MemoryVFS-CJlaUMgk.js\":\"9e0c0d462abf9c9b\",\"/knowledge-medium/pr-preview/pr-1938/chunks/OPFSCoopSyncVFS-uL3LbnRH.js\":\"4cdca3b58ddda5bb\",\"/knowledge-medium/pr-preview/pr-1938/chunks/OPFSWriteAheadVFS-DszxlMAA.js\":\"b4294a0469ae9fde\",\"/knowledge-medium/pr-preview/pr-1938/chunks/Preview-BoIFfvle.js\":\"e9af719c253c2f0d\",\"/knowledge-medium/pr-preview/pr-1938/chunks/SimpleOpfsFileSystem-mc8tJWuk.js\":\"99fdcd7e11e1ea23\",\"/knowledge-medium/pr-preview/pr-1938/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1938/chunks/card-E48QKyNO.js\":\"2f0ca73783007619\",\"/knowledge-medium/pr-preview/pr-1938/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1938/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1938/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1938/chunks/dist-DoJmL38x.js\":\"852c7724d577a63e\",\"/knowledge-medium/pr-preview/pr-1938/chunks/freezeExtensionImports-CG_lFVY8.js\":\"f0f58c190ecd5346\",\"/knowledge-medium/pr-preview/pr-1938/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1938/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1938/chunks/mc-wa-sqlite-async-DGokhymF.js\":\"9ee88a7ce94ae7f9\",\"/knowledge-medium/pr-preview/pr-1938/chunks/mc-wa-sqlite-xUhI4CM8.js\":\"195db1d034224366\",\"/knowledge-medium/pr-preview/pr-1938/chunks/react-BGqyuvfK.js\":\"298ecbe5481dcf52\",\"/knowledge-medium/pr-preview/pr-1938/chunks/react-BsqxucQZ.js\":\"8c8299b43af8a63f\",\"/knowledge-medium/pr-preview/pr-1938/chunks/react-BvQuStcN.js\":\"83a23c47b39f723d\",\"/knowledge-medium/pr-preview/pr-1938/chunks/react-Bve6cLFV.js\":\"5634cc7dfe447d63\",\"/knowledge-medium/pr-preview/pr-1938/chunks/react-C0Z_iGWE.js\":\"6e99e1a560c05a32\",\"/knowledge-medium/pr-preview/pr-1938/chunks/react-D44CQB1m.js\":\"c22219dfe1488d40\",\"/knowledge-medium/pr-preview/pr-1938/chunks/react-DHXdNRfG.js\":\"5bc1b40765604466\",\"/knowledge-medium/pr-preview/pr-1938/chunks/react-dom-server-legacy.browser.production-CHFVOtdP.js\":\"a044ab5747f54325\",\"/knowledge-medium/pr-preview/pr-1938/chunks/react-dom-server.browser.production-CriAJI09.js\":\"b99e18c327ec07ed\",\"/knowledge-medium/pr-preview/pr-1938/chunks/react-dom-server.edge.production-SXt17VcZ.js\":\"d94becf677dac2ee\",\"/knowledge-medium/pr-preview/pr-1938/chunks/react-e7u7B0Wh.js\":\"d6940e80a5e2dd47\",\"/knowledge-medium/pr-preview/pr-1938/chunks/server.browser-B26k-UM6.js\":\"880d9c027b21eff0\",\"/knowledge-medium/pr-preview/pr-1938/chunks/textarea-BTMa8zqN.js\":\"0ef76484816ea0ae\",\"/knowledge-medium/pr-preview/pr-1938/chunks/ui-cSK2ErX2.js\":\"8e9109e134cd3c43\",\"/knowledge-medium/pr-preview/pr-1938/chunks/wa-sqlite-6eK4D9Uy.js\":\"7f7ef01ddc28911d\",\"/knowledge-medium/pr-preview/pr-1938/chunks/wa-sqlite-async-DKvJM9pu.js\":\"46c8d67e282aca09\",\"/knowledge-medium/pr-preview/pr-1938/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1938/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1938/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1938/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1938/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1938/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1938/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1938/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1938/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1938/src/App.js\":\"c7b46e524b4888e2\",\"/knowledge-medium/pr-preview/pr-1938/src/appUpdate.js\":\"5f94de6bc32b2256\",\"/knowledge-medium/pr-preview/pr-1938/src/appVersion.js\":\"d67e776af336b630\",\"/knowledge-medium/pr-preview/pr-1938/src/bootstrap/initialLayout.js\":\"81564de6031c113d\",\"/knowledge-medium/pr-preview/pr-1938/src/bootstrap/openWorkspaceData.js\":\"8af8c812d3ffa718\",\"/knowledge-medium/pr-preview/pr-1938/src/bootstrap/resolveWorkspace.js\":\"1dcf6011b4799be5\",\"/knowledge-medium/pr-preview/pr-1938/src/bootstrap/workspaceBootstrap.js\":\"7d82427725fe5976\",\"/knowledge-medium/pr-preview/pr-1938/src/components/BlockComponent.js\":\"43d7ba68e167c10f\",\"/knowledge-medium/pr-preview/pr-1938/src/components/BlockCrumbs.js\":\"84f14419c6a01e80\",\"/knowledge-medium/pr-preview/pr-1938/src/components/BlockEditor.js\":\"4c9a7b6aa6020501\",\"/knowledge-medium/pr-preview/pr-1938/src/components/BlockLoadingPlaceholder.js\":\"023cdd0a0876616e\",\"/knowledge-medium/pr-preview/pr-1938/src/components/BlockProperties.js\":\"1572ebfbbaab6191\",\"/knowledge-medium/pr-preview/pr-1938/src/components/BlockSearchPicker.js\":\"953f5bdbe2d54204\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ConfirmBulkDeleteDialog.js\":\"70ef6d9db4997dca\",\"/knowledge-medium/pr-preview/pr-1938/src/components/DividerHandle.js\":\"1ffa280f9ba6a9f6\",\"/knowledge-medium/pr-preview/pr-1938/src/components/DraftEditor.js\":\"89ef6a703e512a0b\",\"/knowledge-medium/pr-preview/pr-1938/src/components/GutterPill.js\":\"0105f2cc2fbddfb7\",\"/knowledge-medium/pr-preview/pr-1938/src/components/Header.js\":\"c6a2be4b10ff7b5e\",\"/knowledge-medium/pr-preview/pr-1938/src/components/LazyBlockComponent.js\":\"847f3b932fcb45de\",\"/knowledge-medium/pr-preview/pr-1938/src/components/Login.js\":\"433a30217f91e3ce\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ZoomableSurface.js\":\"456da4c3d055fe52\",\"/knowledge-medium/pr-preview/pr-1938/src/components/editModeKeepalive.js\":\"36780fd311aadae7\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyDisplay/PropertyDisplayScope.js\":\"e069fb2d2ab62ccd\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"cc836fb50e8f1d74\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyEditors/RefPropertyEditor.js\":\"ffe29ac0af8eeabe\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyEditors/RefTargetTypePicker.js\":\"ee1e27d0924c53ac\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyEditors/SelectPropertyEditor.js\":\"b4f4d048ebac2ac3\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyEditors/TypesPropertyEditor.js\":\"6fbd1d8cf1b501fb\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyEditors/defaults.js\":\"1cbda0d0432c6704\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyEditors/kernelValuePresets.js\":\"54ad10ecf9ac5686\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyEditors/selectablePresets.js\":\"3bdcb821ece02300\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyEditors/typesPropertyUi.js\":\"4575f06e20303de8\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyPanel/AddPropertyForm.js\":\"deeb0cd0558f758a\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyPanel/PropertyPicker.js\":\"bfd4a0a856df5942\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyPanel/PropertyRow.js\":\"527429d8a80213d5\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyPanel/Rows.js\":\"16f45fbd87e23379\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyPanel/actions.js\":\"eef39502a8dd59d6\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyPanel/declarationOnly.js\":\"f326eb33b46a5ab2\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyPanel/layout.js\":\"0be22a6451a8454e\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyPanel/model.js\":\"eee12957c2e434d9\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyPanel/shapeUi.js\":\"ce023e6d473abc49\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyPanel/shapes.js\":\"3ffa0cfa605b663f\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyPanel/usePropertyEditingActivation.js\":\"e65eac9f4af0cc16\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyPanel/visibility.js\":\"e7279f38cdf4cab1\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyPanelSections.js\":\"6c5deba3f4422276\",\"/knowledge-medium/pr-preview/pr-1938/src/components/references/BlockEmbed.js\":\"91cdb01b40a19734\",\"/knowledge-medium/pr-preview/pr-1938/src/components/references/BlockLink.js\":\"ce37d65949dbfcdb\",\"/knowledge-medium/pr-preview/pr-1938/src/components/references/BlockRef.js\":\"e72645bbac833830\",\"/knowledge-medium/pr-preview/pr-1938/src/components/references/CompactReferenceLink.js\":\"824efda42cdae8b8\",\"/knowledge-medium/pr-preview/pr-1938/src/components/references/ReferenceLink.js\":\"6f953bb3aee4e33b\",\"/knowledge-medium/pr-preview/pr-1938/src/components/references/cycleGuard.js\":\"7e708eb6962f1432\",\"/knowledge-medium/pr-preview/pr-1938/src/components/references/cycleGuardContext.js\":\"9c9183c3475d1901\",\"/knowledge-medium/pr-preview/pr-1938/src/components/references/linkInteraction.js\":\"c67176a4a4e3526d\",\"/knowledge-medium/pr-preview/pr-1938/src/components/references/referenceLayout.js\":\"8e029c08bab9bfe0\",\"/knowledge-medium/pr-preview/pr-1938/src/components/references/useBlockRefAncestors.js\":\"5ac9ae9c673374a5\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/BlockGutter.js\":\"2afd74bdc2bbdddd\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/BlockInfoDialog.js\":\"810a3162ef3d7374\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/BlockReadText.js\":\"09f138ec8d0dca36\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/BlockTypeBlockRenderer.js\":\"d9a2a601010a8f70\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/BulletHoverCard.js\":\"fbd37dbe203f1ba2\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/CodeMirrorContentRenderer.js\":\"ecfee92c46b9da6b\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"09c9951777336f40\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/ColumnResizeHandles.js\":\"681f898a1f6481f3\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"eb8a8bf8232fc8a7\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/DefaultBlockRenderer.js\":\"f86007933089ba00\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/LayoutRenderer.js\":\"6677612b1b64070b\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/MarkdownContentRenderer.js\":\"374a2e63de059da7\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/MissingDataRenderer.js\":\"5bceec9ff4de2ef3\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/PanelRenderer.js\":\"a2417351c9f9de2e\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/PropertySchemaBlockRenderer.js\":\"7d990c249683133f\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/TopLevelRenderer.js\":\"5e9edc70c345d8db\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/blockGutterMode.js\":\"d87efab53cab0280\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/blockTitleText.js\":\"041daf64604957b7\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/fieldCreationKeydown.js\":\"5571015631c10858\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/layoutRootContext.js\":\"b2386c254637f284\",\"/knowledge-medium/pr-preview/pr-1938/src/components/typeChip/TypeChip.js\":\"55d19f64b8471d2d\",\"/knowledge-medium/pr-preview/pr-1938/src/components/typeChip/chipStyle.js\":\"af4682179f2c953e\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/anchored-floating.js\":\"1ec6a4a244909216\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/button.js\":\"5e3d0ca483c23350\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/card.js\":\"7dfc18c357d013e7\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/checkbox.js\":\"2b277bb588cf8015\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/collapsible.js\":\"d7d0d3127b954153\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/command.js\":\"ecfeef16b843d2d4\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/context-menu.js\":\"6316ab5195e88556\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/dialog.js\":\"41851ab9f5a5e4c1\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/dropdown-menu.js\":\"5a4780e3baa011c8\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/floating-listbox.js\":\"d6449c49ca5a40de\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/index.js\":\"337632f4055fbaf6\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/input.js\":\"54762f09e5718502\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/kbd.js\":\"6a2acc45623699bd\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/label.js\":\"769a0b536b2fa745\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/textarea.js\":\"391e1fff776f29bb\",\"/knowledge-medium/pr-preview/pr-1938/src/components/useEditModeYieldKeepalive.js\":\"d6c38a919ac21012\",\"/knowledge-medium/pr-preview/pr-1938/src/components/util/BootFallback.js\":\"f01cbc08a15005a7\",\"/knowledge-medium/pr-preview/pr-1938/src/components/util/FocusedRowLazyMount.js\":\"be3b35d544a05305\",\"/knowledge-medium/pr-preview/pr-1938/src/components/util/LazyViewportMount.js\":\"67a44c97f616a146\",\"/knowledge-medium/pr-preview/pr-1938/src/components/util/LocalDbCorruptionFallback.js\":\"a3f2baa48f95b900\",\"/knowledge-medium/pr-preview/pr-1938/src/components/util/error.js\":\"d6695fd5128cb236\",\"/knowledge-medium/pr-preview/pr-1938/src/components/util/lazyMountRegistry.js\":\"0a44f5ffc18bcef2\",\"/knowledge-medium/pr-preview/pr-1938/src/components/util/suspense.js\":\"638f009afd78eca2\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/CreateWorkspaceDialog.js\":\"cf1f61577121d65c\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/PendingInvitations.js\":\"2c3f4d4d0f117e19\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/SyncProgress.js\":\"c9efce5bc40b4d0e\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/UnlockProgress.js\":\"50f604bd7496999f\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/WorkspaceKeyGate.js\":\"76954b9b76f4b2dd\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/WorkspaceSettingsDialog.js\":\"1e48f608b9b492de\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/WorkspaceSwitcher.js\":\"4d50aea5520438f5\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/WorkspaceSyncGate.js\":\"55ec048eeeed2f3b\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/conversion/ConversionFlow.js\":\"aa150d14b10adab7\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/conversion/ConversionFlowHost.js\":\"d1318c5c07f01e4e\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/conversion/EncryptionSection.js\":\"4c003d8eb0af0e3b\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/conversion/attachmentPrompts.js\":\"0f3a1cf820a8833d\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/conversion/bundleFolderPrompts.js\":\"b2ebd5c9a7dc3fe8\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/conversion/conversionFlowDeps.js\":\"c8d67db304384753\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/conversion/conversionFlowStore.js\":\"42c1e8a613ca6738\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/conversion/flowUi.js\":\"7c9757c10ee873d0\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/conversion/useConversionRun.js\":\"f4cc5f8516009fc2\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/keyUi.js\":\"93b377369c19508d\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/useCloseOnKeyLoss.js\":\"88cff0c2526e76cf\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/useCloseOnServerE2ee.js\":\"1ea51679a0477626\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/workspaceUnlocked.js\":\"b8f9fff2362c413c\",\"/knowledge-medium/pr-preview/pr-1938/src/context/backgroundSubtree.js\":\"7d46d7d7ece18b3a\",\"/knowledge-medium/pr-preview/pr-1938/src/context/block.js\":\"0b25639cfcc31f98\",\"/knowledge-medium/pr-preview/pr-1938/src/context/layoutWsContext.js\":\"ff929e8c5c8d154e\",\"/knowledge-medium/pr-preview/pr-1938/src/context/propertyDisplay.js\":\"bb9947a58a9dcdb1\",\"/knowledge-medium/pr-preview/pr-1938/src/context/repo.js\":\"7970dcdb433448dd\",\"/knowledge-medium/pr-preview/pr-1938/src/data/aliasClaim.js\":\"e19cd2799fe2e63e\",\"/knowledge-medium/pr-preview/pr-1938/src/data/aliasSeatNamespace.js\":\"0162ceae3bd4139f\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/blockData.js\":\"fa9621f5f0aa7ed4\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/blockType.js\":\"dde6360c7481bd72\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/changeScope.js\":\"c8c6d92eb4eca900\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/codecs.js\":\"8618ce1c51dce415\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/derivedData.js\":\"9f543f19ec4a3b57\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/errors.js\":\"b2a0a20136c38c31\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/events.js\":\"8b945636242a7d61\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/handle.js\":\"49da1cb91f4c7278\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/index.js\":\"3617f723bbf51712\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/mutator.js\":\"7b7776a1d8935718\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/processor.js\":\"e378402eac82d8c8\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/propertySchema.js\":\"2332e4bd5a6fbcbc\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/query.js\":\"3eae5fac1e58cd10\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/sameTxProcessor.js\":\"bb4321a70dd2e6a3\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/schema.js\":\"49da1cb91f4c7278\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/tx.js\":\"49da1cb91f4c7278\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/typedBlockQuery.js\":\"9cbc0230d94d5665\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/user.js\":\"8151240c92daf71e\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/valuePresetCore.js\":\"7fe7505110824e13\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/valuePresets.js\":\"1318a73187c80a7e\",\"/knowledge-medium/pr-preview/pr-1938/src/data/attachmentCleanerIOVerb.js\":\"e1921aec49fcbe81\",\"/knowledge-medium/pr-preview/pr-1938/src/data/block.js\":\"a7fc6446275cd1df\",\"/knowledge-medium/pr-preview/pr-1938/src/data/blockCache.js\":\"b816965ef54f605a\",\"/knowledge-medium/pr-preview/pr-1938/src/data/blockId.js\":\"df37e91817b164b3\",\"/knowledge-medium/pr-preview/pr-1938/src/data/blockLiveness.js\":\"07da07a2eb86e4db\",\"/knowledge-medium/pr-preview/pr-1938/src/data/blockMerge.js\":\"4f4b13fb81593938\",\"/knowledge-medium/pr-preview/pr-1938/src/data/blockSchema.js\":\"8dcf49d6a91f51f3\",\"/knowledge-medium/pr-preview/pr-1938/src/data/blockTypeLookup.js\":\"394aa67215adc789\",\"/knowledge-medium/pr-preview/pr-1938/src/data/blockTypes.js\":\"5e2025f6dc6a97f9\",\"/knowledge-medium/pr-preview/pr-1938/src/data/childrenView.js\":\"39ecea9eef3ef505\",\"/knowledge-medium/pr-preview/pr-1938/src/data/clientContext.js\":\"fd6bbcf87fb5e29c\",\"/knowledge-medium/pr-preview/pr-1938/src/data/dbFileSiblings.js\":\"a39f06f98496ffaa\",\"/knowledge-medium/pr-preview/pr-1938/src/data/definitionSeeds.js\":\"7b3b081b4a34fa5c\",\"/knowledge-medium/pr-preview/pr-1938/src/data/derivedIds.js\":\"b16c6c2e559ca09d\",\"/knowledge-medium/pr-preview/pr-1938/src/data/drawnSubtree.js\":\"7f9d54f7068c94e9\",\"/knowledge-medium/pr-preview/pr-1938/src/data/facetBridge.js\":\"8fdb4269823c6b8c\",\"/knowledge-medium/pr-preview/pr-1938/src/data/facets.js\":\"fae4a91c14d069cf\",\"/knowledge-medium/pr-preview/pr-1938/src/data/globalState.js\":\"30a461b42f5e1049\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/aliasClaimRederiveProcessor.js\":\"46ddd009fd8af3b6\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/ancestorBatch.js\":\"c755c69bd0d194a5\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/blockTypeTypeifyProcessor.js\":\"ae22eeb723a77b6c\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/clientSchema.js\":\"c276fe37b1a6466d\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/commitPipeline.js\":\"dab03d86453aec4c\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/devAssertions.js\":\"038e85612aee6e76\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/firstSync.js\":\"bf6fbaf05e951034\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/freshInitialLoad.js\":\"b6dd23dd9cbd7ca7\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/graphBackfillClaim.js\":\"2b03e42eef66d383\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/handleStore.js\":\"d0e68260efb60830\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/idleMarkerJobs.js\":\"75f294e6e66f2567\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/initialDownload.js\":\"8114178010a528af\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/initializeClientDatabase.js\":\"cac01d4a29daadf1\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/jsonCanonical.js\":\"a6ff7de817c08689\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/kernelInvalidation.js\":\"c793f6ba005c8cc8\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/kernelProcessors.js\":\"5929b70e95517716\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/kernelQueries.js\":\"c749f26ced2e5e23\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/mergeTypeMembershipProcessor.js\":\"38a61d762d85e75f\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/normalizeReferencesProcessor.js\":\"6e14ea9c08fd0d2d\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/poolInstrumentation.js\":\"afb1bc559571c31a\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/processorRunner.js\":\"be50761bbe377e7f\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/propertyCellBackfill.js\":\"23a0924aaf09b0fc\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/propertyChildMint.js\":\"5fbafff8f23782a5\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/propertyChildrenProcessor.js\":\"21a3b3052951cb47\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/propertyDefinitionChangeProcessor.js\":\"24cc2f87c8b0ed35\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/propertyDefinitionSynthesis.js\":\"6def2f57182b9121\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/propertyKeyScan.js\":\"748616ae66b0e4fe\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/propertySchemaResolution.js\":\"afaae7e9d78c2c68\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/propertyValueEdits.js\":\"d91108acfa568e39\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/raiseProtocol.js\":\"5bb2a0117a098d36\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/readBatch.js\":\"fad071d369d3f62f\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/refProjection.js\":\"643eae5339cb98af\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/referenceTargetLookups.js\":\"92bacfa67eecc69a\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/referenceTargetProcessor.js\":\"cc5c1345e0920782\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/replayMerge.js\":\"38cec65dc25ffae5\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/sqlBinds.js\":\"4aec5676dd3938c9\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"6b970a049488e5d4\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/syncObserver/arrivalProcessors.js\":\"c79fb306d85604de\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/syncObserver/invalidate.js\":\"0bfd73f8acf6fab6\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/syncObserver/materialize.js\":\"ff3b5ae0312a5af3\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/syncObserver/observer.js\":\"3814fe57cce7cdc6\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/syncObserver/reconcile.js\":\"01dfd449643091d7\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/timingMetrics.js\":\"2f51c7dfc7d72262\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/treeQueries.js\":\"43895c6216e17acb\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/txEngine.js\":\"d190332f63937461\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/txSnapshots.js\":\"fb91feb1f26db989\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/typedBlockQuery.js\":\"f4bf3270202af08c\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/undoManager.js\":\"d4ded9f6d3acb742\",\"/knowledge-medium/pr-preview/pr-1938/src/data/invalidation.js\":\"4e83cf4870068389\",\"/knowledge-medium/pr-preview/pr-1938/src/data/kernelDataExtension.js\":\"93ee8b36e540ef77\",\"/knowledge-medium/pr-preview/pr-1938/src/data/kernelPage.js\":\"065463c09c6fcc82\",\"/knowledge-medium/pr-preview/pr-1938/src/data/kernelValuePresetCores.js\":\"cc077df58a249e18\",\"/knowledge-medium/pr-preview/pr-1938/src/data/localDbCorruptionSignal.js\":\"75eae804458b94b0\",\"/knowledge-medium/pr-preview/pr-1938/src/data/localDbStorage.js\":\"503cd2837dbed254\",\"/knowledge-medium/pr-preview/pr-1938/src/data/localDbVfs.js\":\"e32282faab6f30a8\",\"/knowledge-medium/pr-preview/pr-1938/src/data/localSchema.js\":\"d4d23290d63b3e66\",\"/knowledge-medium/pr-preview/pr-1938/src/data/maintenance.js\":\"fbc60579a383d326\",\"/knowledge-medium/pr-preview/pr-1938/src/data/mergeProperties.js\":\"325dd39264a16d68\",\"/knowledge-medium/pr-preview/pr-1938/src/data/metricsConsoleHook.js\":\"ec1789f97503f4b6\",\"/knowledge-medium/pr-preview/pr-1938/src/data/migrationsPage.js\":\"640ad62c90fe4b1b\",\"/knowledge-medium/pr-preview/pr-1938/src/data/mutators.js\":\"e48cab364073b44e\",\"/knowledge-medium/pr-preview/pr-1938/src/data/orderKey.js\":\"087120c7e7c5b57b\",\"/knowledge-medium/pr-preview/pr-1938/src/data/orderKeyPlacement.js\":\"70209e13af7cd3bf\",\"/knowledge-medium/pr-preview/pr-1938/src/data/outlineSurface.js\":\"3f599f0d09cdbda1\",\"/knowledge-medium/pr-preview/pr-1938/src/data/pendingEditorContent.js\":\"b7c7711c85d797b1\",\"/knowledge-medium/pr-preview/pr-1938/src/data/pendingUploadsSql.js\":\"5e6b63f4ced74c74\",\"/knowledge-medium/pr-preview/pr-1938/src/data/pluginStateExtensions.js\":\"312bd29586bbe0ed\",\"/knowledge-medium/pr-preview/pr-1938/src/data/powerSyncLogger.js\":\"2131cb2b6609b322\",\"/knowledge-medium/pr-preview/pr-1938/src/data/projectorRuntime.js\":\"e0f479e0fbc1f262\",\"/knowledge-medium/pr-preview/pr-1938/src/data/properties.js\":\"93510e7bece743f8\",\"/knowledge-medium/pr-preview/pr-1938/src/data/propertiesPage.js\":\"c39f7b82d48782d4\",\"/knowledge-medium/pr-preview/pr-1938/src/data/propertyChildren.js\":\"ca6024f24d22fb3d\",\"/knowledge-medium/pr-preview/pr-1938/src/data/propertyDefinitionFanout.js\":\"fc38d59494f199fb\",\"/knowledge-medium/pr-preview/pr-1938/src/data/propertyDefinitionMetadata.js\":\"34b38068adccf06d\",\"/knowledge-medium/pr-preview/pr-1938/src/data/propertyDefinitionRegistry.js\":\"425e8774b92a2503\",\"/knowledge-medium/pr-preview/pr-1938/src/data/propertyDisplayMode.js\":\"c249de30feec4e61\",\"/knowledge-medium/pr-preview/pr-1938/src/data/propertyRowCreation.js\":\"4bf0b136b549b3af\",\"/knowledge-medium/pr-preview/pr-1938/src/data/propertySchemaCreation.js\":\"6595316d7c02262d\",\"/knowledge-medium/pr-preview/pr-1938/src/data/propertySeeds.js\":\"554b35e24c5f8555\",\"/knowledge-medium/pr-preview/pr-1938/src/data/recentsPage.js\":\"8b2fbe680afaabd9\",\"/knowledge-medium/pr-preview/pr-1938/src/data/refTargetComparableProperty.js\":\"381c74224dfa0427\",\"/knowledge-medium/pr-preview/pr-1938/src/data/referenceBlock.js\":\"b6b93d6cf8d5b395\",\"/knowledge-medium/pr-preview/pr-1938/src/data/rejectedUploads.js\":\"a3ce73b5a56a3f00\",\"/knowledge-medium/pr-preview/pr-1938/src/data/releasePowerSyncConnection.js\":\"92900639bab23220\",\"/knowledge-medium/pr-preview/pr-1938/src/data/repo.js\":\"6773083a9430a319\",\"/knowledge-medium/pr-preview/pr-1938/src/data/repoProvider.js\":\"b83e6faae798e150\",\"/knowledge-medium/pr-preview/pr-1938/src/data/rowProperty.js\":\"722848be31312794\",\"/knowledge-medium/pr-preview/pr-1938/src/data/searchFilter.js\":\"268ec2b2ec73e3d4\",\"/knowledge-medium/pr-preview/pr-1938/src/data/seedIdentityLedger.js\":\"790f8b176ade7b15\",\"/knowledge-medium/pr-preview/pr-1938/src/data/stateBlocks.js\":\"e5aeef24c6f68277\",\"/knowledge-medium/pr-preview/pr-1938/src/data/structuralEditPolicy.js\":\"3c9480d36c395721\",\"/knowledge-medium/pr-preview/pr-1938/src/data/structuralInsert.js\":\"4f3442696da6d8ae\",\"/knowledge-medium/pr-preview/pr-1938/src/data/subtreeDelete.js\":\"5f97ebcd811e5c5e\",\"/knowledge-medium/pr-preview/pr-1938/src/data/syncStreamLock.js\":\"7f5e66b55a15360b\",\"/knowledge-medium/pr-preview/pr-1938/src/data/syncedTableSqlRecognizer.js\":\"fabfbf8b617a7ec4\",\"/knowledge-medium/pr-preview/pr-1938/src/data/syncedTableWriteGuard.js\":\"6f2507d1e6d61136\",\"/knowledge-medium/pr-preview/pr-1938/src/data/targets.js\":\"3975c8f70689ac47\",\"/knowledge-medium/pr-preview/pr-1938/src/data/typeColors.js\":\"0bb0bdfd51184c5f\",\"/knowledge-medium/pr-preview/pr-1938/src/data/typeDefinitionMetadata.js\":\"abc3fa2e3df3b12b\",\"/knowledge-medium/pr-preview/pr-1938/src/data/typeDefinitionRegistry.js\":\"a60c6f1ece5594f3\",\"/knowledge-medium/pr-preview/pr-1938/src/data/typeExtraction.js\":\"5a27413cd2310966\",\"/knowledge-medium/pr-preview/pr-1938/src/data/typeInitialValues.js\":\"910dda3465ee8003\",\"/knowledge-medium/pr-preview/pr-1938/src/data/typePropertyGroups.js\":\"272b857e6f526070\",\"/knowledge-medium/pr-preview/pr-1938/src/data/typeSeeds.js\":\"fa1d0e0e599ed5b4\",\"/knowledge-medium/pr-preview/pr-1938/src/data/typeTagger.js\":\"e6c40886b8e5556e\",\"/knowledge-medium/pr-preview/pr-1938/src/data/typedRecords.js\":\"0153f76218bf5785\",\"/knowledge-medium/pr-preview/pr-1938/src/data/typesPage.js\":\"4e8c0d4d979fe8d7\",\"/knowledge-medium/pr-preview/pr-1938/src/data/userPrefs.js\":\"b461a7559339d10b\",\"/knowledge-medium/pr-preview/pr-1938/src/data/userSchemasService.js\":\"61061ea822338a76\",\"/knowledge-medium/pr-preview/pr-1938/src/data/userTypesService.js\":\"1cd17823e0bd09bf\",\"/knowledge-medium/pr-preview/pr-1938/src/data/valuePresetRegistry.js\":\"1159694624fa0f74\",\"/knowledge-medium/pr-preview/pr-1938/src/data/visibleChildren.js\":\"32ec66000a049890\",\"/knowledge-medium/pr-preview/pr-1938/src/data/workspaceConversion.js\":\"f0ed8b8bfbab52b4\",\"/knowledge-medium/pr-preview/pr-1938/src/data/workspaceFirstSync.js\":\"e6cda3b0cb070a42\",\"/knowledge-medium/pr-preview/pr-1938/src/data/workspaceIdNamespace.js\":\"35079fb777aae723\",\"/knowledge-medium/pr-preview/pr-1938/src/data/workspaceSchema.js\":\"8697eee478d0defa\",\"/knowledge-medium/pr-preview/pr-1938/src/data/workspaces.js\":\"855dd3949641bf2b\",\"/knowledge-medium/pr-preview/pr-1938/src/data/writeAheadLog.js\":\"e60da5e9d6c6ed26\",\"/knowledge-medium/pr-preview/pr-1938/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1938/src/editor/BlockPasteShellDecorator.js\":\"63e2b4c83639fca5\",\"/knowledge-medium/pr-preview/pr-1938/src/editor/atTrigger.js\":\"7fdaf999132b17f9\",\"/knowledge-medium/pr-preview/pr-1938/src/editor/autocomplete.js\":\"746ba554274de31a\",\"/knowledge-medium/pr-preview/pr-1938/src/editor/codeMirrorExtensions.js\":\"08986a62236b10b8\",\"/knowledge-medium/pr-preview/pr-1938/src/editor/contentFlush.js\":\"776ffabcac866d6d\",\"/knowledge-medium/pr-preview/pr-1938/src/editor/defaultInteractions.js\":\"0d97c930ae717bf3\",\"/knowledge-medium/pr-preview/pr-1938/src/editor/editSettleSignal.js\":\"a63fdc1595ce7c69\",\"/knowledge-medium/pr-preview/pr-1938/src/editor/insertImage.js\":\"b4c9790cff518abc\",\"/knowledge-medium/pr-preview/pr-1938/src/editor/referenceCompletionRange.js\":\"3a977115ed23790f\",\"/knowledge-medium/pr-preview/pr-1938/src/editor/referenceTargetTypes.js\":\"e0e35555a4402850\",\"/knowledge-medium/pr-preview/pr-1938/src/editor/syntaxContext.js\":\"8beae399ba9ec62b\",\"/knowledge-medium/pr-preview/pr-1938/src/editor/triggerMatch.js\":\"13c383266f6a1612\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/AppRuntimeProvider.js\":\"e1610cb257b1cad0\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/BlockFocusShellDecorator.js\":\"c09b84c3b0581578\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/ExtensionRenderBoundary.js\":\"7cf62c20440c1dac\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/PanelContentRecovery.js\":\"fc8a94128225ebd6\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/apiCatalog.js\":\"d59e86a33f56e73b\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/appRuntimeController.js\":\"8912fbedd15458e6\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/approveExtensionHere.js\":\"505956e8ca5839fd\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/armedCutAppMount.js\":\"8ba740ac784dd7cc\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/batchableKeyedStore.js\":\"c907a40dc5cbd67c\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/blockInteraction.js\":\"08127fc2226f05a7\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/blockSelectionAction.js\":\"b372de18404ee734\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/buildApprovalRecord.js\":\"11f8eba903d64c3f\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/compileExtensionModule.js\":\"591b09dc9fe335ce\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/compiledModuleCache.js\":\"7636a3dd952532d5\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/continuousGestures.js\":\"e6e80a2141b7b6e3\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/core.js\":\"5654c4430da3935b\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/defaultRenderers.js\":\"346963bf4a387262\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/definitionFanoutAppMount.js\":\"cc2ab2da40b2d652\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/dialogAppMount.js\":\"ee441119349cc4fc\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/dynamicExtensionSeeds.js\":\"438defa20f94ccc4\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/dynamicExtensions.js\":\"3bb85c8b09d6f58a\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/exampleExtensions.js\":\"99bbedcd7c7d18ea\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/extensionApprovalStatus.js\":\"3bf58cbc58431511\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/extensionImportPolicy.js\":\"b924f8b18cd8de09\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/extensionLoadErrorToast.js\":\"779e062d6bf7c764\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/extensionLoadErrors.js\":\"c531f37c32e52bae\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/extensionLookup.js\":\"8149e7c48a6161b5\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/extensionToggles.js\":\"35898a99db9bd266\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/extensionUtilitiesCss.js\":\"b88f4c0fa9a3e5e6\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/kernelPageDeletionGuard.js\":\"ef0f34c3873b1da6\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/liveRuntime.js\":\"2ad1cca213f81227\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/normalizeExtensionSource.js\":\"15522e0471a8f2d3\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/openExtensionsSettings.js\":\"993b649c3058c4af\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/overridesCache.js\":\"40b545c646b0fdad\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/pluginIds.js\":\"730d6da0e808f97c\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/processorRejectionToast.js\":\"e97b4818754779fc\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/runtimeActions.js\":\"382f25a49e86a1c3\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/runtimeContext.js\":\"a5b44e0aafe7f5a3\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/staticAppExtensions.js\":\"5667bd5c8c937da7\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/staticDataExtensions.js\":\"9302051176889288\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/toastAppMount.js\":\"ce212a36f36e6254\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/transpileExtension.js\":\"28ac24415803c870\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/useOverrides.js\":\"b168bfb126b205e5\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/useShortcutSurfaceActivations.js\":\"a3543fa80ba566a8\",\"/knowledge-medium/pr-preview/pr-1938/src/facets/discoverToggleTree.js\":\"1dcbf5ae2ec7819e\",\"/knowledge-medium/pr-preview/pr-1938/src/facets/facet.js\":\"8552c74628ab6f01\",\"/knowledge-medium/pr-preview/pr-1938/src/facets/resolveAppRuntime.js\":\"8afef3fbbbe29787\",\"/knowledge-medium/pr-preview/pr-1938/src/facets/runtimeEvents.js\":\"b053da2781c130c7\",\"/knowledge-medium/pr-preview/pr-1938/src/facets/togglable.js\":\"adbfce5da39f3168\",\"/knowledge-medium/pr-preview/pr-1938/src/facets/variantFacet.js\":\"cb666a87291613b2\",\"/knowledge-medium/pr-preview/pr-1938/src/facets/verbFacet.js\":\"15c0b776e017a49d\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/block.js\":\"be59fb1453dfc3fb\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/focusedChild.js\":\"d8b57ba92d435eca\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/propertySchemas.js\":\"a6f893f4c1f42d86\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/typeRegistry.js\":\"81da37a68b08b8ca\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/useAncestorCrumbs.js\":\"c01ebc9faf1146fd\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/useAutocompleteListbox.js\":\"ce9a3ab66bb344a7\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/useDebouncedSearch.js\":\"df80e307fd93a1a3\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/useDebouncedValue.js\":\"51001e7415d66683\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/useFacetValue.js\":\"229a4a0b3f272d91\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/useIsFocalRender.js\":\"aaede53eb34cdb60\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/useIsReadOnly.js\":\"94b4fd495a9faf6d\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/useMaterializeBacklog.js\":\"ab5493c1b442a499\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/useMinuteClock.js\":\"7db7aaba72d498ea\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/usePanelLayoutProjection.js\":\"a706d355d9c6562c\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/usePendingInvitations.js\":\"c6d10449df9fb711\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/useRendererRegistry.js\":\"1cc10a1d4096ba59\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/useRetainedFieldRows.js\":\"696903cc283c8103\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/useWorkspaces.js\":\"ff2dc68a23eab133\",\"/knowledge-medium/pr-preview/pr-1938/src/lib/utils.js\":\"4ca7aeb0ba0d61df\",\"/knowledge-medium/pr-preview/pr-1938/src/main.js\":\"90b10d8e1491de86\",\"/knowledge-medium/pr-preview/pr-1938/src/markdown/MarkdownImage.js\":\"e5856a5dc4105248\",\"/knowledge-medium/pr-preview/pr-1938/src/markdown/blockSeparators.js\":\"0fb8ffad7599e564\",\"/knowledge-medium/pr-preview/pr-1938/src/markdown/context.js\":\"386eb24b11cf237c\",\"/knowledge-medium/pr-preview/pr-1938/src/markdown/defaultMarkdownExtension.js\":\"64c9cdfc4295ef7d\",\"/knowledge-medium/pr-preview/pr-1938/src/markdown/extensions.js\":\"66223380970e645f\",\"/knowledge-medium/pr-preview/pr-1938/src/markdown/renderMarkdownHtml.js\":\"b8ee1547419e18e3\",\"/knowledge-medium/pr-preview/pr-1938/src/minimal-editor.js\":\"54a693a90bbb175d\",\"/knowledge-medium/pr-preview/pr-1938/src/paste/armedCut.js\":\"c183fdd0c015738c\",\"/knowledge-medium/pr-preview/pr-1938/src/paste/captureMediaVerb.js\":\"c7a47286d51be8ec\",\"/knowledge-medium/pr-preview/pr-1938/src/paste/clipboard.js\":\"ed401b7ab59d3b8b\",\"/knowledge-medium/pr-preview/pr-1938/src/paste/decision.js\":\"eb5cbdf55efa60f8\",\"/knowledge-medium/pr-preview/pr-1938/src/paste/operations.js\":\"baecff07a483e24b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/account-header/AccountHeaderItem.js\":\"89906295509d0327\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/account-header/index.js\":\"35d50b73eaa96a51\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"b1beba3546d0d184\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-dispatch-companion/askAgent.js\":\"3b58705ad81f3a9f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-dispatch-companion/askedStore.js\":\"608a307a42c1c406\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"9f76a60a863001de\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-dispatch-companion/chipState.js\":\"3c38f981377c4c03\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-dispatch-companion/dataExtension.js\":\"4fb9af8ee47c58dd\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-dispatch-companion/index.js\":\"668134aa2ce7eb52\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"c7447d0de4a854a2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-dispatch-companion/retryAgent.js\":\"e0b6847ed0a25d34\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-dispatch-companion/schema.js\":\"eb049ca9eed541f7\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/AgentTokensDialog.js\":\"e7b5ca7e0af6583c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/BridgePairingDialog.js\":\"ee77115102c7db89\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/addMedia.js\":\"8e102761c1a133d5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/agentViews/backlinks.js\":\"9ed7d88a244b27cd\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/agentViews/block.js\":\"e46cfc2477fd3d5a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/agentViews/context.js\":\"04d43d4d9adcf65c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/agentViews/displayIds.js\":\"da1a803adfa9fb83\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/agentViews/index.js\":\"bf176a8428700f45\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/agentViews/outline.js\":\"db280ab9d901adcf\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/agentViews/properties.js\":\"73d423e842b37906\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/agentViews/refs.js\":\"ce421505ffee5c58\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"4b273482a542b33f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/agentViews/search.js\":\"9df1409224a47ef9\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/agentViews/shared.js\":\"faa0f7eab592feba\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"0121777256219455\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/agentViews/text.js\":\"121d6d3f6ad08fa7\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/agentWrites.js\":\"ec81ad1536c44ec1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/authoringCatalog.js\":\"60a23cb82882a2ba\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/blockRefTargets.js\":\"11a5f63f0b56c223\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/bridge.js\":\"8a052fa7a1f8ed16\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/bridgeLoop.js\":\"b25cedc7d09c63b0\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/changeHistory.js\":\"86ef9985fe32bb73\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/commands.js\":\"f26ab910289be804\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/commentsCommands.js\":\"89962f0ee6c5de5d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/dataExtension.js\":\"5d4b5e4c934662b6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/dataModelGuide.js\":\"fec094480634e042\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/dayPropertyInputs.js\":\"dde467e2d436ddf1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/describeRuntime.js\":\"e7b1f94db388d134\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/extensionLint.js\":\"ee32341cb3038f75\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/grainAudit.js\":\"480905ceb6f62cd0\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/healthCommand.js\":\"013982d760083ea6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/index.js\":\"ef045813ef0a675d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/presetIdentity.js\":\"c12058ef33b00358\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"f6ebc4c468d89876\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/readMedia.js\":\"e025f5d9c9391e20\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/schema.js\":\"455b52f2bedb827b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/serialization.js\":\"4e2d9ff783ab44cf\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/targets.js\":\"35658512381f39c2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/tokens.js\":\"0533f9b104bb7138\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/watchEvents.js\":\"63cd0917386b5b56\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/workspaceGuard.js\":\"519f967e05f0cc6b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/writeCommands.js\":\"4910c25539c3323c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/alias/AliasCollisionToast.js\":\"0dd3a0817bfbb804\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/alias/DuplicateNameBanner.js\":\"3ca4fab0feba48af\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/alias/collisionMerge.js\":\"ca138f74e02871a3\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/alias/dataExtension.js\":\"4aa194c89a6266a2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/alias/index.js\":\"2c69b76062abc24f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/alias/mergeCollisionAction.js\":\"dafe1cc7fb0b9ae7\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/alias/pageStyling.js\":\"f757a2468c966575\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/alias/rejectionToast.js\":\"051b2d6c094b71f3\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/alias/syncProcessor.js\":\"6e3a4aad61a0cbd3\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/actions.js\":\"575430beaba10f53\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/addComment.js\":\"ba85c2525dfb6d72\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/anchor.js\":\"44c37687d6344c08\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/anchorState.js\":\"36c18e4405c75afd\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/commentCard.js\":\"3ec010a73e949c58\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/commentLinks.js\":\"afd362cd1f4eddc5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/commentMoveActions.js\":\"970b4ae910e1c78a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/commentTargetPicker.js\":\"76c890ef96f7a1b1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/confirmThreadDeletion.js\":\"d410140fcf35f3f3\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/container.js\":\"bfd0f13f906c5224\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/dataExtension.js\":\"7e7e24638bffe2bf\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/deleteComment.js\":\"c41f59c6446e6335\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/highlights.js\":\"d2a63ac0c612f28a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/index.js\":\"098165b55cd82ddc\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/linkedCommentsPill.js\":\"3ce5699b1604f198\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/margin.js\":\"9203356dc4ba2a8a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/marginAnchorLinks.js\":\"d69e7ff3af9a02a7\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/marginSchema.js\":\"669e3361827eebe9\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/newComment.js\":\"3702c2b464fdf2c8\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/placement.js\":\"e08d6d92677d9e24\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/queries.js\":\"6525b981f0440eab\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/quotePosition.js\":\"067e08d7aae54106\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/quotedIn.js\":\"8a2cd08dceced5bb\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/quotedRange.js\":\"160a998dcee80e35\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/rangeRefs.js\":\"d4b2090ba6632f25\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/readHighlights.js\":\"13bc202fdcf5c4dd\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/readSelection.js\":\"cb6d7899a5f18ac5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/readSelectionUi.js\":\"7e47669ca8770292\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/reanchor.js\":\"942f0f7249ba5552\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/schema.js\":\"fa561f129df11eb8\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/scope.js\":\"a4d7a143c0638116\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/scopeThreads.js\":\"3c7462289f980a34\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/splitRetarget.js\":\"01a34d4699775cbf\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/suggestionCard.js\":\"d465118946498f98\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/suggestions.js\":\"35216c75c53c7eba\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/summaries.js\":\"5a563a2b5b3a8d9a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/summaryBatch.js\":\"8603ea29ad1cde30\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/surface.js\":\"3ca6f499494da281\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/threadNavigation.js\":\"667b57d21a56cd4a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/threads.js\":\"9374e533f3ec1fca\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/ui.js\":\"4dfe1d1d5199d394\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/uiStore.js\":\"2eaa10901f10e92c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/app-intents/appIntents.js\":\"dcc0944b77e0f81e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/app-intents/index.js\":\"d74174cde5887916\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/app-update-prompt/index.js\":\"8699fd407833b054\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/app-update-prompt/status.js\":\"586c83ce23490272\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"ff430aa752a4fd57\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/MediaBlockRenderer.js\":\"67e37cd24b72076d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/MediaDownLaneReplicator.js\":\"f44aad47d8962822\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/MediaUploadReconciler.js\":\"6f8eaafa04207f60\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/assetDownLane.js\":\"dcde4ca381496cea\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/assetResolver.js\":\"53c9f6d66dfb0fd0\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/assetUpload.js\":\"048e8f03b1786443\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/attachmentCleanerIO.js\":\"3cfa3941d5f28553\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/audit/supabaseAuditIO.js\":\"e7fc34fa095d6750\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/blobStore.js\":\"ba0b07953ca6c939\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/browserMedia.js\":\"52a39825138ccfc0\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/byteStore.js\":\"5e771741f544dba6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/cleanerIO.js\":\"248d90685879a811\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/cleanupAttachments.js\":\"52e9426454ff445d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/dataExtension.js\":\"15e5d596e618eb3b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/downLane.js\":\"6899e53d7e1520a6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/index.js\":\"b362446b86fd7f80\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/insertImageContribution.js\":\"874f775912b7b553\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/laneArming.js\":\"1008a4b5cbc1465b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/laneLock.js\":\"bbc65d429a908439\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/mediaBlock.js\":\"64a9e579c3dcf35b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/mediaCapture.js\":\"029580a2e4ebc12c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/mediaLanes.js\":\"30c74df86c1ccf4f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/mediaViewers.js\":\"d7ca01e927808c69\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/mediaViewersFacet.js\":\"c63ecc450ad07175\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/pasteCapture.js\":\"013d0059b4dbd300\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/resolver.js\":\"7270268b284bf678\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/retryUploadsAction.js\":\"5230634c2ae87d86\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/storagePaths.js\":\"5dd540bfca42373b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/uploadDrain.js\":\"57a293b3d397a6c7\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/uploadLaneStatus.js\":\"d7810189610b7c7a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/uploadReconcile.js\":\"b058ac4cd51f69fa\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/uploadRecovery.js\":\"b2887eaceeaf8958\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/uploadStore.js\":\"0f742325f53c17f4\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/useAssetObjectUrl.js\":\"22fc61148459aeb5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"6243c4f1865d09d2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks-view/BacklinksViewSection.js\":\"18f67c255a00056b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks-view/facet.js\":\"c69c4e61de1e2c6c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks-view/index.js\":\"2ef999a7d6fb1831\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks-view/prop.js\":\"298b472a3ba9fdcf\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/BacklinkFilters.js\":\"f14abb72daf307ee\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"e5e3eadad4e302bd\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/BlockEntry.js\":\"955e5fc2c44af317\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/LinkedReferences.js\":\"673a2bf24346e2ae\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"cfaa6cb6323742de\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/dailyNoteDefaults.js\":\"46abc671bc4b966d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/dataExtension.js\":\"f32ea67b413f9cd4\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/edgeExclusions.js\":\"34602c1ef8f30634\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/filterProperty.js\":\"0d8f7b1d6e8edd54\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/index.js\":\"6fe78f6c2ab4a8e7\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"afae52497daa0838\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/inline-counts/applies.js\":\"72be7a609e94aa08\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/inline-counts/countQuery.js\":\"6338b53b6e918a26\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/inline-counts/expansionStore.js\":\"3a120e5c20f55b2c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/inline-counts/index.js\":\"244a151c6893c9ff\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"cff695e92bd92247\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/presentationInvalidation.js\":\"dd2f8093670b1f91\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/propertyEditorOverride.js\":\"1893f8fb46e7951a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/propertyFilter.js\":\"1c779c240ad2d465\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/query.js\":\"6368529e66b2972b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/resolveFilter.js\":\"ff3d07b381c7ed53\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/sourceBatch.js\":\"2a888e2d94223431\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/sources.js\":\"5bf4b43e47f1ab3e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/useBacklinks.js\":\"c05a0f5f44ab9743\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"80c9a55f7ba4f332\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/birthday/BirthdayCelebration.js\":\"31d4318dfe6a42b2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/birthday/BirthdayOverlay.js\":\"26daf690b9366b68\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/birthday/gate.js\":\"5cf866a5c42a14e2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/birthday/index.js\":\"70229f311aa066d4\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/birthday/wolfTheme.js\":\"1a618ca536d79baa\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-drag/BlockDragLayer.js\":\"ef4b506e98cf6abe\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-drag/dragController.js\":\"637416bc512ff06f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-drag/dropTarget.js\":\"729dd1af28b35626\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-drag/index.js\":\"c781abb2617675ed\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-drag/projection.js\":\"2b42c2b645d21573\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-info/BlockMetaCard.js\":\"22a2d8d0bf3f0920\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-info/index.js\":\"07346ca6e33b0903\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-tagging/AddTagDialog.js\":\"ab2c81a904e502bd\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"822ede4ffc059034\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-tagging/TagNameIssueHint.js\":\"88881ccb61988bb3\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-tagging/addTagAction.js\":\"8ccb301f2f0309cc\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-tagging/appendTag.js\":\"fbace75d7b223ec0\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-tagging/config.js\":\"98f13de7f4aff949\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-tagging/dataExtension.js\":\"2e354bbed9d2fb38\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-tagging/index.js\":\"78cba187dcd9948b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-tagging/propertyEditorOverride.js\":\"d92b6a6010f15bc2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/breadcrumbs/BreadcrumbList.js\":\"7fcaa0300ccad19c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"f18708cad5ed4fc0\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/breadcrumbs/Breadcrumbs.js\":\"5267a0dfff015303\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"b8bd4b2fbbe00bd2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"30301b323121f6a2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/breadcrumbs/index.js\":\"dc8e0186fca3b384\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"b9197bf893c7cf45\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/character-counter/CharacterCountItem.js\":\"4acb2a5373cdcba6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/character-counter/ProfilePropertyEditor.js\":\"95081025b4772e0e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/character-counter/actions.js\":\"0192b76b1157868b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/character-counter/blockType.js\":\"67db7ad199f21276\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/character-counter/charCount.js\":\"4fde5bda885f1a5e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/character-counter/dataExtension.js\":\"f00ca3d1f44d3772\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/character-counter/index.js\":\"f66db247e4f05afb\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/character-counter/profiles.js\":\"071acc972a87556e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/character-counter/properties.js\":\"2890cdbcd98e7ce2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/character-counter/subtree.js\":\"4ea3dbe4ec4e08ed\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/character-counter/textCounts.js\":\"da9e7d8c9e1e8596\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/colemak-keybindings/index.js\":\"b9db94fb1a227756\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/command-palette/CommandPalette.js\":\"05c48da369df9c57\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/command-palette/HeaderItem.js\":\"89c2ebc26901f541\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/command-palette/context.js\":\"b17713d0ebea6c40\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/command-palette/index.js\":\"fb5572cbbb9709ab\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/command-palette/selection.js\":\"36fb70e95bcb5c67\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/command-palette/toggleStore.js\":\"db76d6d8d32e529e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/command-palette/useCommandPaletteActions.js\":\"28541d3655f05d6c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/contributors/ContributorBadges.js\":\"8aed11de93c4b490\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/contributors/ProfilePicture.js\":\"deb5e0d21418e120\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/contributors/author.js\":\"3937fc948864b4e6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/contributors/codeMirrorExtensions.js\":\"71cfa9f9d2c65964\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/contributors/dataExtension.js\":\"73e36eb6ef74354a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/contributors/index.js\":\"7e641777049b5adb\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/contributors/mentionAutocomplete.js\":\"d08e535bcef49e87\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/contributors/processor.js\":\"f3cb491f0a49ed0c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/contributors/profiles.js\":\"40870d4df445c6a3\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/contributors/queries.js\":\"901f13644a5fde2e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/contributors/schema.js\":\"642ef2504dcc1239\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/contributors/useCommentAuthor.js\":\"f4dbcc6226d9e70c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"de4658af8f735065\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/cursor-follows-scroll/followOrigin.js\":\"bcf6511b0ac588ec\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/cursor-follows-scroll/index.js\":\"ab628e190841bec1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"44fa12f37e994527\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"d4af30a1861b91dc\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/CalendarGrid.js\":\"01f415fb5adeb524\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/DailyNotePicker.js\":\"93a992ebdd399a64\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"8147ff2d6f17efef\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/DateNavDecorator.js\":\"10ad164974e2870a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/DateScrubOverlay.js\":\"f2594b0dfe880b79\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/DayPropertyControl.js\":\"e32ead6cced5043c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/DayValueReferenceControl.js\":\"0f02db7d2d389814\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/HeaderItem.js\":\"3187c016418c8324\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/ReschedulePicker.js\":\"776e8f7600a08fd2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/SpreadDatesDialog.js\":\"a66c89a961da6d6f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/actions.js\":\"92c4439c335c9693\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/blockDateAdapter.js\":\"bee5429f7d266da5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/calendar.js\":\"e6d93959d9d9e1a5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/dailyNotes.js\":\"3bbf75bb510a23b6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/dataExtension.js\":\"255df735e08da19e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/dateScrubActions.js\":\"cd92c861bfd4d5c9\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/dateScrubGesture.js\":\"665a218dd9b232bd\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/dateScrubGestureActions.js\":\"74abce98a2eea809\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/dateScrubRecognizer.js\":\"d93fffc008010a7b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/dayProperty.js\":\"3f369fab9662837d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"2851f10ba00fb8b9\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/deletionGuard.js\":\"aa39038871e8a0bf\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/dueQuery.js\":\"985199219f1e253f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/index.js\":\"7dece05d80568d8b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/landing.js\":\"4d1734f6116a07fe\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/localSchema.js\":\"18567daa3b10a0fa\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/referenceDateAdapter.js\":\"e769ac91b8110ae9\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/rescheduleAction.js\":\"885b3c6f17f6a09e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/schema.js\":\"7190c2d4d84af073\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/spreadBlockDates.js\":\"1290965d2205039d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/spreadDatesAction.js\":\"420a37e43a369a79\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/today.js\":\"8812bf27d974c127\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"6ad9c153dc330d9e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"a6b97acfd1e06dda\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/data-integrity/audit.js\":\"5d14fc4c379c8b71\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/data-integrity/auditAction.js\":\"954bf54a6e593bf7\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/data-integrity/auditRanges.js\":\"68f2c53ff4849c2b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/data-integrity/diagnosticsSource.js\":\"70066c71f0f1d522\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/data-integrity/divergenceScan.js\":\"049a4ec8397c1a5c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/data-integrity/index.js\":\"b2126d64e9b1428a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/data-integrity/propertyChildrenChecks.js\":\"df4e617fa3ec1dcf\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/data-integrity/referencesMirror.js\":\"80f421a2ca61baad\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/data-integrity/rowJson.js\":\"5518eba83ccf688c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/data-integrity/schedule.js\":\"42526de8d54dca61\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/data-integrity/store.js\":\"03cf47f6e83f0f63\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-maintenance/action.js\":\"7d69605d2d85be89\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-maintenance/index.js\":\"4698e041a31a8dd5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-maintenance/plugin.js\":\"873d854ed8f2a558\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"4e4579c0191f934a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-mirror/actions.js\":\"b6afb6611add110a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-mirror/changeMarker.js\":\"ab1876a50cbcc153\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-mirror/diagnostics.js\":\"09b146b4de53b86d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-mirror/fileSystemAccess.js\":\"be7fabdd59fac826\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-mirror/filenames.js\":\"b31a969168ee1794\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-mirror/index.js\":\"bc8c960e3903b8dc\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-mirror/mirror.js\":\"1d284c8250665726\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-mirror/runLock.js\":\"d6db9489dccd3a68\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-mirror/runtimeHealth.js\":\"63cb46c2713718c0\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-mirror/schedule.js\":\"dcb98fe728821e07\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-mirror/store.js\":\"fe9e40676e1faf5b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/default-themes/index.js\":\"13482ef1561dc3ef\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/default-themes/themes.js\":\"bb6c02bbcd2d7264\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/diagnostics/facet.js\":\"c63bbd13a1c7cf63\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/diagnostics/useDiagnostics.js\":\"ba33095501f052eb\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extension-prompts/dismissals.js\":\"cf32ed4dfccb2ea9\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extension-prompts/index.js\":\"3ae956bcda4a6e68\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extension-prompts/status.js\":\"174f60500c94b672\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extension-prompts/store.js\":\"b5d6513a0e2d0f58\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"0f4486346812a3d8\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extensions-settings/ExtensionsSettings.js\":\"779ee1244ea98833\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extensions-settings/actions.js\":\"c7ab2c344cc8065d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extensions-settings/config.js\":\"37594e3e0a41b1bb\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extensions-settings/dataExtension.js\":\"75687114716db763\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extensions-settings/effect.js\":\"10bc9f359ecb5700\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extensions-settings/index.js\":\"b2f8eba7074d95fd\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extensions-settings/propertyEditorOverride.js\":\"cf9165d6b828abad\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extensions-settings/useToggleTree.js\":\"bf414f33aa7c6fa4\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extract-type/ExtractTypeDialog.js\":\"0bc65854c6857b93\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"6be7d813aadec055\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extract-type/PropertyShapePicker.js\":\"1ead897575375a78\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extract-type/action.js\":\"029133a648219ff1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extract-type/index.js\":\"f807398c63c4c1c5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/find-replace/FindReplaceDialog.js\":\"709a8dff1bb00b65\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/find-replace/HeaderItem.js\":\"25e06373d0378c05\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/find-replace/dataExtension.js\":\"4732caea6d1d26d5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/find-replace/index.js\":\"75de8f96167ee798\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/find-replace/search.js\":\"9cde93ad86135635\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/find-replace/toggleStore.js\":\"76a90c09629aca29\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/LocationPropertyEditor.js\":\"dac95e796d69cb62\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/MapView.js\":\"ab09e7e977c06f63\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/blockTypes.js\":\"460255982466e0a5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/codeMirrorExtensions.js\":\"bbd8dad7cfe63cab\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/createOrFindPlace.js\":\"b26235f717293103\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/currentLocation.js\":\"a0e89b2a33472a49\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/dataExtension.js\":\"b88365180dd16a92\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/geoContentDecorator.js\":\"bc4e827d78c2d19b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/googlePlacesClient.js\":\"2b2e9e885dabe8d5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/index.js\":\"9d1d1018f3129117\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/locationsPage.js\":\"6a759e1bf1d8bf1c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/mapViewport.js\":\"2ad8c9b88b6c3522\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/pickCurrentLocation.js\":\"2bae5178865494ef\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/placeAutocomplete.js\":\"5e3fdfab0b3197bb\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/placeNameCollision.js\":\"3204b032ddbd8b96\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/properties.js\":\"552be7ad33378e4c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/propertyEditorOverrides.js\":\"a412d3e59f59d321\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/query.js\":\"6c3d4a36866e3079\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/usePlaceSearch.js\":\"6dada07ce97bd7ee\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"dc823aaf9749b4ba\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"680be91867f46854\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"c39b2090a721a3cd\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/grouped-backlinks/config.js\":\"79ec7c0bbd5f9ac1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/grouped-backlinks/dataExtension.js\":\"5042e977003a26ae\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/grouped-backlinks/facet.js\":\"32b711c8d1856cc4\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/grouped-backlinks/grouping.js\":\"a86377a967ea9743\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/grouped-backlinks/index.js\":\"5566fcbd3aadcc14\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"5cc1905e8f54a33c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/grouped-backlinks/query.js\":\"fcb72bb075a72a14\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/grouped-backlinks/resolveConfig.js\":\"2fc2cdb79c805ecf\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"cdefff64adc46169\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"77f464639bc19498\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/html-document/HtmlDocumentContent.js\":\"ec4b12c2a4250c5b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/html-document/HtmlFrame.js\":\"6753f3e5dcbeb616\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/html-document/actions.js\":\"b54a4ed152a83542\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/html-document/blockType.js\":\"7aa96f2a58e229f4\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/html-document/confirmRunScripts.js\":\"8da7e9da9ed41ce5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/html-document/dataExtension.js\":\"b66610eea0e68f77\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/html-document/frameAnnotations.js\":\"5dfc3d8163297036\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/html-document/frameDocument.js\":\"0867f100d5ccfbef\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/html-document/frameTheme.js\":\"7af95de7120a6b9e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/html-document/index.js\":\"8c6929d9f5f94095\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/html-document/scriptConsent.js\":\"6421173eabbca419\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/html-document/sourceMap.js\":\"d270ac8328355134\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/html-document/useDocumentScripts.js\":\"cb63b64ac501e735\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/interaction-metrics/index.js\":\"44ebb7e95d5740d4\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/interaction-metrics/record.js\":\"93a5deb2a639fb10\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/interaction-metrics/recordStore.js\":\"25a155c1dc53a851\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/interaction-metrics/responsiveness.js\":\"7c82fba763e4f8b1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/interaction-metrics/schedule.js\":\"887d4a079a39909c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/interaction-metrics/sessionContext.js\":\"172e31e72c0cc998\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"d90eb7a8402a287a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"e9ab0db3105c6336\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/keybindings-settings/actions.js\":\"6743249c50d24686\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/keybindings-settings/config.js\":\"bc2a430800dc87e6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/keybindings-settings/dataExtension.js\":\"e77d78306876e36b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/keybindings-settings/effect.js\":\"66a76de7e0167237\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/keybindings-settings/index.js\":\"434d6f5d8289e2b1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/keybindings-settings/keyCapture.js\":\"78f391a4ace68601\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/keybindings-settings/overrideStore.js\":\"5f683c55be3f4de5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"dfbaacd58f4a85cd\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/left-sidebar/HeaderItem.js\":\"dd9259d3dd278300\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/left-sidebar/LeftSidebar.js\":\"c83f682d03e37334\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/left-sidebar/actions.js\":\"3afd7a244606264d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/left-sidebar/facet.js\":\"efc62ddb712aca5f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/left-sidebar/index.js\":\"810be72508705103\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/left-sidebar/shortcuts.js\":\"d4d146b37a1e06ed\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/left-sidebar/toggleStore.js\":\"ff2eea6f85b61786\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/merge-blocks/MergePicker.js\":\"cf2a16b27aaf37d8\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/merge-blocks/index.js\":\"9b7f72e6b6c4d6c7\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/merge-blocks/mergeAction.js\":\"d59fd70494e97ad2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/merge-blocks/strategy.js\":\"a73dee44921386a4\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/mobile-bottom-nav/Button.js\":\"e368ae9219f17c28\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"69f1a5ee3836e292\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/mobile-bottom-nav/defaultItems.js\":\"a3d76d94f0e4fc35\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/mobile-bottom-nav/facet.js\":\"e393eb4d3d422bb9\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/mobile-bottom-nav/index.js\":\"bdd397d5c06765a9\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"ed8b38eb954a9a40\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/mobile-keyboard-toolbar/actions.js\":\"d04e9a8fcb3da625\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"faeb77145b1262fb\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/mobile-keyboard-toolbar/facet.js\":\"5b15a411ba52fa4f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/mobile-keyboard-toolbar/index.js\":\"808acee81c11cb9c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/move-blocks/MoveDestinationPicker.js\":\"b7dc504d3326497d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/move-blocks/blockSubtreeMembership.js\":\"969e469603990afa\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/move-blocks/contextMenuItem.js\":\"b80cdebbe1822f67\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/move-blocks/index.js\":\"a9ec0f917ee98d07\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/move-blocks/moveAction.js\":\"4f69197953383d9f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/move-blocks/moveBlocks.js\":\"e365498eb72826d5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/move-blocks/selectionAfterMove.js\":\"041f0d3d764255bb\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/onboarding/TutorialBanner.js\":\"0e0ce899173f65ef\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/onboarding/action.js\":\"4c8c6d65be6f676b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/onboarding/bannerDismissal.js\":\"e58880066b5e3f44\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/onboarding/documents/cheatSheet.js\":\"788601100a16ceb8\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/onboarding/index.js\":\"19605630de95feb2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/onboarding/keys.js\":\"5472c1f41a9ab792\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/onboarding/landing.js\":\"c34c86ac97dcad39\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/onboarding/outline.js\":\"a439df8fb0dc9a92\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/onboarding/seed.js\":\"0e48740a9bcd7e2e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/perf-monitor/PerfTrendDialog.js\":\"195ace5c3e8c292a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/perf-monitor/analyze.js\":\"1acca895ae81a894\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/perf-monitor/diagnosticsSource.js\":\"9d4551e8b34752d8\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/perf-monitor/index.js\":\"bc8cee5e5a0a0506\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/perf-monitor/load.js\":\"5bcf6881f5c758bb\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/perf-monitor/monitorRun.js\":\"6b067152a2826b7f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/perf-monitor/schedule.js\":\"74322b60ca813f47\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/perf-monitor/series.js\":\"8e847313be5e4bd0\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/perf-monitor/store.js\":\"bca35e9a9af593a4\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/perf-monitor/trendAction.js\":\"c8a80dd77df5dcc9\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/perf-monitor/verdict.js\":\"d31a50d5ac523029\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/plain-outliner/clickToEditAction.js\":\"b606137768b97c25\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/plain-outliner/index.js\":\"b4fd0d6552bfe3b3\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/plain-outliner/interactions.js\":\"76011823af50315e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"c97154844334c53f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/properties-migration/MigrationGate.js\":\"3c12bc0074687f33\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/properties-migration/MigrationGateDialog.js\":\"70ea625140ac6029\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/properties-migration/action.js\":\"d058f82cf9ec94a2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/properties-migration/index.js\":\"f4f29292d58bd3a5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/properties-migration/localRunMessage.js\":\"a876ff7d4eb220dd\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/properties-migration/plugin.js\":\"9a47dbcbc532385f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/properties-migration/progressReport.js\":\"a5e0518ab1a13662\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/properties-migration/sweepProgress.js\":\"88ad5e57dc99c214\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/property-rows/FieldRowRenderer.js\":\"0d238a217d7f7f07\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/property-rows/ValueRowRenderer.js\":\"6ea366eef027e038\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/property-rows/actions.js\":\"3c8a937ef1622317\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/property-rows/autocomplete.js\":\"e04cd17b4236a66a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/property-rows/fieldRow.js\":\"cfb274d5cf5c12e6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/property-rows/index.js\":\"4cc38b8fd2c763dc\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/property-rows/referenceWarning.js\":\"8362bf038e62d830\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/property-rows/valueAutocomplete.js\":\"1d09c908a9fdc635\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/property-rows/valueSchema.js\":\"6e2725df723de83c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/quick-find/HeaderItem.js\":\"388bcfc264f216e2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/quick-find/QuickFind.js\":\"26c440f1d687897e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/quick-find/index.js\":\"8f5931693ad5a667\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/quick-find/recents.js\":\"946259f0073d31fb\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/quick-find/resultItems.js\":\"21001183e7da6e50\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/quick-find/selection.js\":\"405e82c7eb10c17b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/quick-find/toggleStore.js\":\"a505342776c3a6f3\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/recents/HeaderItem.js\":\"82fb4fc90ad54947\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/recents/RecentsPageBlockRenderer.js\":\"befa93428a84af9d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/recents/grouping.js\":\"4facf1c8bd74d362\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/recents/index.js\":\"1f1184ce3775ca8f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/recents/target.js\":\"d43add2ad915a261\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/codeMirrorExtensions.js\":\"72eab479f1315ba6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/contentPrefill.js\":\"0cd6b937f71c2e6f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/dataExtension.js\":\"3e287377d2320818\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/index.js\":\"21a81034bd6a412b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"7e9193ce9b2a4159\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/invalidation.js\":\"3ae5a14e1f1effad\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/localSchema.js\":\"8094877d550d0917\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/markdown/blockrefs/index.js\":\"247cdb3b39d4a963\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"c47d177cb3ca17e9\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/markdown/index.js\":\"4c3e6448c98ac747\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/markdown/referenceNode.js\":\"14ae78dfe435fb16\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/markdown/remark-reference-occurrences.js\":\"eeeeac0b0b130c99\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"2adcef240ebd0bfd\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/markdown/wikilinks/index.js\":\"b55a9fb86d8d1ba2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"2e700218a1a65f16\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"4ba64871ae14c21b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/mergeRetargetProcessor.js\":\"337a7be74bdcce0c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/parseFence.js\":\"74eb7a5f6fdabf80\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/referenceParser.js\":\"704e27b41be1620b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/referenceProjection.js\":\"355a34097b9d95a7\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/referencesProcessor.js\":\"caf95807d829af29\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/renameProcessor.js\":\"6f57f37697b64b52\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/spanReplacement.js\":\"8df37dcdd934f109\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/rich-paste/htmlToOutline.js\":\"a00893b5703954af\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/rich-paste/index.js\":\"e2eabf885e772e91\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/rich-paste/normalizeClipboardDom.js\":\"afb63d34273709ac\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/rich-paste/pasteDecision.js\":\"05b3e39f0b88a6ae\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/action.js\":\"fe80a9c321fc50af\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/blockIds.js\":\"cb3c2e709fba2080\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/content.js\":\"b6d8ab79263dd09a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/effect.js\":\"63ee062956b03ac1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/ids.js\":\"f7cb76eb157fa9df\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/import.js\":\"54db0aae13200bde\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/index.js\":\"3239603a1a3c4e82\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/plan.js\":\"6b1293cc3cef4f6d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/plugin.js\":\"7f1f9b67a0633e26\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/promotion.js\":\"e0a2ad7b76e4deb7\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/properties.js\":\"dfcbbc2c84d99578\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/references.js\":\"218bd24bf4a92964\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/report.js\":\"affbe7e32db2a865\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/roamMemo.js\":\"bd234014c0e577ec\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/runtime.js\":\"85afe956bff30037\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/schemaReconciliation.js\":\"7728ca1c660410ff\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/srsMarkers.js\":\"e40ca97d18aadef8\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/todo.js\":\"57236062f54c3b98\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/typeCandidates.js\":\"20528faf5b8201dc\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/types.js\":\"1a141bbbf32b12e3\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/search-health/index.js\":\"c231b02ed707076c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/search-health/store.js\":\"514dea958777c362\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/shortcut-help/HeaderItem.js\":\"51540da42392f56d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"e0fb10b4488d3c5f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/shortcut-help/index.js\":\"c9426f2fa060b8c8\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/shortcut-help/model.js\":\"0602513b88150fe1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/shortcut-help/toggleStore.js\":\"01aa5becd1ff5074\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/shortcut-help/useKeyInspector.js\":\"fc7ba2bd1c6bf876\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"cb51caccdc283d06\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/spatial-navigation/ShellDecorator.js\":\"a1adc6a83c5d2045\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/spatial-navigation/actions.js\":\"b34d3f33870438b6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/spatial-navigation/exclusionsFacet.js\":\"221821d6cece24eb\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/spatial-navigation/index.js\":\"0d7db26969420d07\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/spatial-navigation/shell.js\":\"06dccc7b609e0ee7\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/spatial-navigation/surface.js\":\"16f6c40d8fe397ec\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/spatial-navigation/walker.js\":\"5b54bce7f2ac9e8c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-rescheduling/RescheduleToast.js\":\"4864162fb7b295ee\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-rescheduling/dataExtension.js\":\"e29ebd9c56a4f48e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-rescheduling/index.js\":\"4402dd3c1db38e28\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-rescheduling/indicator.js\":\"5d1e187ce9fec1bd\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-rescheduling/moveSrsState.js\":\"844ad6c4b4992b5e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"17255a163393adb5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-rescheduling/scheduler.js\":\"133ee9e732383744\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-rescheduling/schema.js\":\"7ecfb9d5426d6966\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"a632626f600ad53f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-rescheduling/srsClipboard.js\":\"6548dfcc666fd07f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"4f1601e463bbba5f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/DailyNoteReviewHint.js\":\"8e3b3c8881af44fa\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/DeckPicker.js\":\"f812d5acb711fa56\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/ReviewControls.js\":\"9dcef6abcdf15061\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/ReviewDeckRenderer.js\":\"cecf96f4072d46cf\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/ReviewSession.js\":\"d5d7ea7c5199a6d4\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/actions.js\":\"7d16fe2c5d26b0e1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/archive.js\":\"7318c8be0279911f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/dataExtension.js\":\"2c137e1eaf4f4243\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/deck.js\":\"da43ee42ba4051b7\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/dueQuery.js\":\"1eb19623a8446dc5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/gradeDecision.js\":\"34d635eae161e9b4\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/index.js\":\"e516fa57b13267bf\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/keyHints.js\":\"f4e84e9327168faa\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/reviewCardLayout.js\":\"cfaf4e74513ad110\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/reviewProgress.js\":\"3e4b653dd087d23c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/schema.js\":\"79ff2f53dca3f518\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/useDueCards.js\":\"b7c18d9339a49691\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/startup-metrics/index.js\":\"11956062088b20d6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/startup-metrics/record.js\":\"f6999f2e03026021\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/storage-persistence/index.js\":\"80a11c023f240fec\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/storage-persistence/persistenceStatus.js\":\"fb0027881660d675\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/storage-persistence/requestAction.js\":\"bf5fd9bb278dd3ee\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/supertags/TypeChipsDecorator.js\":\"e72d44a05cb56f1f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/supertags/codeMirrorExtensions.js\":\"72fe56dd6174a952\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/supertags/index.js\":\"96403b076160aad9\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/supertags/typeAutocomplete.js\":\"e3d4c23fa46cc716\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"9e34ecccbf01ac38\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/swipe-quick-actions/actions.js\":\"69d2dbfb521a992c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/swipe-quick-actions/anchor.js\":\"335865006d50c2d0\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/swipe-quick-actions/events.js\":\"4fb2a770e37976b4\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/swipe-quick-actions/gestureActions.js\":\"aa2005936c465910\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/swipe-quick-actions/index.js\":\"0e606e7550fe02d3\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"2f2d3f66d6ef7065\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/sync-metrics/collect.js\":\"c6f23a8d9b3ad3e6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/sync-metrics/index.js\":\"7aa4134230445e55\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/sync-metrics/record.js\":\"f114222ec3be7932\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/system-status/RejectionDialog.js\":\"e867523ea4bff369\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/system-status/SystemStatusHeaderItem.js\":\"bc7250ed3a019867\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/system-status/index.js\":\"31a014ed393c56c6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/system-status/model.js\":\"661a159dd83b6b09\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/system-status/queueCounts.js\":\"c17270790f68dd6a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/system-status/rejectedHelpers.js\":\"63480dfcc28813ea\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/system-status/rematerializeAction.js\":\"5160255f6d0c55c1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/system-status/useHysteresis.js\":\"31a4f109a4372425\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/ColumnHeaders.js\":\"19547d3adfffc6f5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/QueryUi.js\":\"8eb56805d7b567d7\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/TableLayout.js\":\"ce0f6d866475fb83\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/actions.js\":\"0fc0d4e70bbe44ed\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/cellEdits.js\":\"5c4f1fad069dccaa\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/childrenViews.js\":\"55058d3de92fb79b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/columns.js\":\"1bfba28aa3760cb1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/controller.js\":\"950f55e59a3dae87\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/convert.js\":\"bb3b22d1200d4ea6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/dataExtension.js\":\"e73d30e217c9f8eb\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/index.js\":\"64f9f0ba5a969b9f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/keys.js\":\"4e35033b646fc64e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/model.js\":\"e6d28b84f2abe0ed\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/query/QueryText.js\":\"d089efdbb036833b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/query/backfill.js\":\"88ca8e78a2fac72f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/query/completion.js\":\"1abdb65978bd6165\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/query/format.js\":\"f6647be7a68977c9\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/query/parse.js\":\"2dd3775052699c86\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/query/queryValue.js\":\"cb833be6be1e4900\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/query/registrations.js\":\"dbe5a3741150feb3\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/query/source.js\":\"f8974aa70a60732e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/registry.js\":\"f77498dce63479fe\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/rowGutter.js\":\"751ec5aee4c605f5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/rowVerbs.js\":\"d4f0a6935796791a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/schema.js\":\"1509ece38b892e8e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/sort.js\":\"3404c5d40bf3977c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/theme-toggle/effect.js\":\"0d022ada80ecd05d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/theme-toggle/index.js\":\"8167e05a56d1c6ee\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/theme-toggle/theme.js\":\"ec37238f0c45f3b3\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/todo/actions.js\":\"4638be58dbcf7774\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/todo/dataExtension.js\":\"20fc1d30a78942bf\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/todo/index.js\":\"f9afeb73d3e1dd29\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/todo/schema.js\":\"5272117e683ab906\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/touch-selection/TouchSelectionLayer.js\":\"88f3b4b1f6851e90\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/touch-selection/actions.js\":\"e0ca40d62be6bf54\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/touch-selection/defaultItems.js\":\"ad45b2f7b2f9c076\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/touch-selection/facet.js\":\"d6a34173e2b2eef6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/touch-selection/holdRecognizer.js\":\"dd81efb034055ffc\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/touch-selection/index.js\":\"d375d26bc6227e4d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/update-indicator/UpdateIndicator.js\":\"113420ed0d3b57c3\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/update-indicator/index.js\":\"dd3c088a7c64d62a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/update-indicator/loadTimes.js\":\"94871bd4b24e2de5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/video-player/VideoNotesRenderer.js\":\"6c821363cd4d25cb\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/video-player/VideoPlayerRenderer.js\":\"80024191a0ac3745\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/video-player/VideoTimeStamp.js\":\"0040cd915657a699\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/video-player/actions.js\":\"d372f0146a285208\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/video-player/index.js\":\"d840a7fc0103cee6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/video-player/markdown.js\":\"45619993c4a4ea57\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/video-player/notes.js\":\"aac20d1d2a2162e8\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/video-player/registry.js\":\"72ef671869e1b6e4\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/video-player/remark-timestamps.js\":\"7844f6c0ed68dae0\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/video-player/view.js\":\"b33d0066e70f40d8\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/vim-link-hints/LinkHints.js\":\"a44fe3f002859783\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/vim-link-hints/index.js\":\"479e6aefa91a572f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/vim-link-hints/model.js\":\"271529535cf5ae51\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/vim-link-hints/settings.js\":\"9170b14fa965ddcc\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/vim-normal-mode/actions.js\":\"82c2b87b653f7a86\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/vim-normal-mode/index.js\":\"f7d688d008b76bfe\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/vim-normal-mode/interactions.js\":\"bd55651b3a2e8134\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/workspace-header/index.js\":\"fb23042139ff6320\",\"/knowledge-medium/pr-preview/pr-1938/src/registerServiceWorker.js\":\"2a593767bf8ffd28\",\"/knowledge-medium/pr-preview/pr-1938/src/requestPersistentStorage.js\":\"080e037b13b569b2\",\"/knowledge-medium/pr-preview/pr-1938/src/services/authRequestDeadline.js\":\"28ab9a726467a8a9\",\"/knowledge-medium/pr-preview/pr-1938/src/services/authStorage.js\":\"36f553e78206800e\",\"/knowledge-medium/pr-preview/pr-1938/src/services/powersync.js\":\"88455a271515c0df\",\"/knowledge-medium/pr-preview/pr-1938/src/services/supabase.js\":\"72eb2d0f34e958fb\",\"/knowledge-medium/pr-preview/pr-1938/src/services/uploadErrorClassifier.js\":\"d60742c9755a88df\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/ActiveContexts.js\":\"fc91d9c127e929b0\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/HotkeyReconciler.js\":\"36fc4a397fc50c1a\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/WipeLocalDataDialog.js\":\"f8ec8cd4507832e4\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/actionDispatch.js\":\"d1c9b4022257d5d6\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/actionKeyHints.js\":\"552ced8f82066e2e\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/actionRefItems.js\":\"3f0207e269c9d276\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/applyKeybindingOverrides.js\":\"9e50b2b0c78cfd5c\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/blockActions.js\":\"fc25aae9ad5ebc1c\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/blockMergeGesture.js\":\"4cd82148a5febfa1\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/canonicalizeChord.js\":\"11eb22c8cf2ed01f\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/defaultContexts.js\":\"c0510e3d7893b00d\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/defaultShortcuts.js\":\"795c3cb062afb26e\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/effectiveActions.js\":\"99cf0108eead8f4b\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/formatChord.js\":\"8f140c748ed2bb7d\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/gestureAction.js\":\"eb16a9e95e84ff8a\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/gestureBinding.js\":\"0bedf2f4293a70ca\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/holdRegistry.js\":\"f3d4da3c18456c8d\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/keybindingConflicts.js\":\"d4f7726ebecc60a0\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/keybindingOverrides.js\":\"49e2d21d22359d43\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/pointerAction.js\":\"995961e14a9b4341\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/resolve.js\":\"f707b745c1a10502\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/runAction.js\":\"379c0abab1c405fc\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/sequenceMatcher.js\":\"77b54aa2e3720170\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/types.js\":\"415221169e69a26f\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/useActionContext.js\":\"ad3af7519cb0369a\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/useActionDiscovery.js\":\"fedfd89a577e5182\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/utils.js\":\"6ae0d58346ac2c39\",\"/knowledge-medium/pr-preview/pr-1938/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1938/src/sw/bootStore.js\":\"116e2bad9057d0e0\",\"/knowledge-medium/pr-preview/pr-1938/src/sw/previewDatabases.js\":\"a3cd36623230e6f4\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/byteTransform.js\":\"f6fca2d59cd82e13\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/attachmentCleaner.js\":\"2e38ee61c176b28d\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/bundle/attachmentParts.js\":\"fabf619f0bc5dc22\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/bundle/bundleParts.js\":\"902b12f51771baa9\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/bundle/bundleRecord.js\":\"343a10b655fff74a\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/bundle/manifest.js\":\"4963da58f8b81515\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/bundle/takeBundle.js\":\"1d295abe7959ee09\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/bundle/verifyBundle.js\":\"4d2c05fe422372ce\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/cleaningStage.js\":\"b3bb7df9ccb134f8\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/conversionKey.js\":\"a1493227d236b283\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/conversionServer.js\":\"34e8c6555f03237c\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/flip.js\":\"fc5f16b126da09ff\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/flipAttempts.js\":\"8ebdd096b733fd3e\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/pages.js\":\"409e94b484ce4e13\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/preflight.js\":\"f252f664edb8ea7b\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/reseal.js\":\"46eee1fa17aa1a9a\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/runConversion.js\":\"50dd303895d1e759\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/runLock.js\":\"5c8712a8d8ee209f\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/sealing.js\":\"be74045939214eed\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/sealingStage.js\":\"b8f9cc9776f96126\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/stage.js\":\"15eae83bee6a7d29\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/verifyReseal.js\":\"477026c9ed126607\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/crypto/aad.js\":\"039b7399037ace59\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/crypto/aead.js\":\"a22880693e3b846f\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/crypto/base32.js\":\"2bead22e7b573350\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/crypto/base64url.js\":\"5bebcd058ebec836\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/crypto/binaryEnvelope.js\":\"3f9f763892b256e2\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/crypto/byteAead.js\":\"6014635eeb35d7dc\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/crypto/canary.js\":\"ab8aaae002bfef64\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/crypto/contentHash.js\":\"34b844e23272da00\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/crypto/contentKey.js\":\"75701f3dd8fe5e4e\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/crypto/derivedIdNamespace.js\":\"6e384a72b569a046\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/crypto/envelope.js\":\"f618afbaf0036c7f\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/crypto/hex.js\":\"d131fe68fa3204be\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/crypto/sha256Hex.js\":\"a64eadb88b62032b\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/crypto/workspaceKey.js\":\"dd58ec6806494bd7\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/keys/conversionState.js\":\"608e506322fc6d72\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/keys/flows/createEncryptedWorkspace.js\":\"e8c560729a15a6a5\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/keys/flows/pastedKey.js\":\"ef796445a01afa6c\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"119ad990e303f4a2\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/keys/flows/upgradeWorkspacePin.js\":\"b8a01a7bb3c00b7c\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/keys/keyStore.js\":\"82f7309829fe2840\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/keys/mintWorkspaceKey.js\":\"194dd14d10f689a9\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/keys/modePin.js\":\"11d7769efd2fc494\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/keys/openWorkspaceKeys.js\":\"c465374b6ebf85a2\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/keys/resolveWorkspaceEntry.js\":\"407e3742179288e1\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/keys/resolver.js\":\"20b17fb75e56922d\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/keys/workspaceAccess.js\":\"46b3621285db871f\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/transform.js\":\"0ebebb7761083426\",\"/knowledge-medium/pr-preview/pr-1938/src/themeBootDefaults.js\":\"9f939ec0b061516d\",\"/knowledge-medium/pr-preview/pr-1938/src/types.js\":\"8501c58219a3bc59\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/ClientLocalSettings.js\":\"8729164600704612\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/abortableSleep.js\":\"2d075ba93f0c6399\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/array.js\":\"7464a966685a66f5\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/backlinkAutocomplete.js\":\"b1dea37f543c1bbf\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/blockCrumbs.js\":\"efde9a18f4974c46\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/blockrefAutocomplete.js\":\"30f0bfb999e21735\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/cadencedIdleJob.js\":\"080c5b16082ce4ff\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/callbackSet.js\":\"69b05020bee7db35\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/clientId.js\":\"0d2951c70f5fb573\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/codemirror.js\":\"fe45b7559d87b684\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/codemirrorCompletion.js\":\"a061dee338bcca6b\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/copy.js\":\"f8116599f57ebbe9\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/dailyPage.js\":\"d217e782ba285556\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/dbForensics.js\":\"88bde9596ed3fec8\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/dbForensicsHooks.js\":\"9ed9e33ee7b8570d\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/deleteBlockThroughUi.js\":\"530fb317cd4b9db3\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/dialogs.js\":\"07d12fd377eb186c\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/dom.js\":\"4170ff281cacfe52\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/downloadBlob.js\":\"1dea78c959299ed3\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/drawnWalk.js\":\"7222ee4dfa786715\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/exportSqliteDb.js\":\"54dd33f94c61ff02\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/fileSystemAccess.js\":\"641dc04c0f516cb3\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/flipSlide.js\":\"05142425c1c53ffc\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/fnv1a.js\":\"b595831a26bd43aa\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/formatBytes.js\":\"12199c5abe172210\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/fuzzyRank.js\":\"b49743746e3a250a\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/idbKeyedStore.js\":\"5116b1293b95770b\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/idleCallbackPolyfill.js\":\"4ecde2acc263a3ab\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/keyboardAwareScroll.js\":\"c0f3542bc58996f2\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/keyboardViewport.js\":\"ea9bb68bfea97e44\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/lastWorkspace.js\":\"7ee5281ae5522b99\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/layoutColumns.js\":\"7a88e968dca16694\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/layoutSessionDom.js\":\"225254b6210b3440\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/layoutSessionId.js\":\"4ef1ef49ae1ab4f6\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/linkClickGestures.js\":\"0f2251f56436d3c6\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/linkTargetAutocomplete.js\":\"e08912cb1538463a\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/localDbCorruption.js\":\"bb725fb29aa6118a\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/localDbRecovery.js\":\"f383d56ce8448823\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/markdownParser.js\":\"6d6d86605f50e152\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/memoize.js\":\"9be541884ce40cd2\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/nameFieldCommit.js\":\"9d5a66ef0ad6372c\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/nameList.js\":\"a970f08a7d3efff2\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/navigation.js\":\"4844c0a0c3b79d6e\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/omnilinerNamespace.js\":\"ccd3b4e55f0895e1\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/opfsPageScan.js\":\"0518ef6f6d9b37a1\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/panelClearance.js\":\"44eaec3ff37e9f8a\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/panelHistory.js\":\"6a274150d230bd1f\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/panelLanes.js\":\"a3e946ee710fd304\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/panelLayoutProjection.js\":\"449d320e54dae3cd\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/panelScrollAnchor.js\":\"9c2515180efc2973\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/panelUrlFlags.js\":\"1fb16ed1df5a9ff2\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/platform.js\":\"100635a065e28491\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/pluralize.js\":\"d8e1d75a225aa9e6\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/propertyCreation.js\":\"f9c4e6a67fa3951f\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/propertyNavigation.js\":\"a132eef82b1defb2\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/propertyValueContext.js\":\"515f0022bd0428c1\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/react.js\":\"92516db408fc197a\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/relativeDate.js\":\"ab3a73168b6f4867\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/relativeTime.js\":\"f809365bddf7c278\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/renderScope.js\":\"2ce8fe00dcff492d\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/resolvedThenable.js\":\"51559b052d9a6e63\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/routing.js\":\"647ab68fb1ae4876\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/safeMode.js\":\"ab7b59e394cb3c8a\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/scheduleIdle.js\":\"6adcc4150ec81d49\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/screenWakeLock.js\":\"ac61fe97188f3963\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/selection.js\":\"88bcb04ef5b53e8a\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/softKeyboardGrab.js\":\"bf55749ed3db16d6\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/startupTimeline.js\":\"ed8b933a73228f68\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/state.js\":\"fb7d8d98a098b551\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/string.js\":\"69a62235c0c656f0\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/surfaceZoom.js\":\"50d0d50990e38ec2\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/time.js\":\"65d1c3d1172e96c1\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/toast.js\":\"cf01fcf2ad7eade2\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/toggleStore.js\":\"a6246873ac59a85e\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/untilStopped.js\":\"aefe1c71c0ad6602\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/userActivity.js\":\"2d4b4ceb534d80c6\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/viewTransition.js\":\"122086d1ae7a316d\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/viewport.js\":\"3ff1131a949ebc84\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/webLock.js\":\"44c32980be7cbfe9\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/workspaceRecovery.js\":\"1017e3613e504734\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/workspaceSnapshotStore.js\":\"7fd8035efba3a4fc\",\"/knowledge-medium/pr-preview/pr-1938/src/vendor/react-compiler-runtime.js\":\"fde47730409eb8c4\",\"/knowledge-medium/pr-preview/pr-1938/src/vendor/react-dom-client.js\":\"832ab97346f95223\",\"/knowledge-medium/pr-preview/pr-1938/src/vendor/react-dom-server-edge.js\":\"e50324f107a6ff63\",\"/knowledge-medium/pr-preview/pr-1938/src/vendor/react-dom-server.js\":\"8d088ae6ce5d5b2a\",\"/knowledge-medium/pr-preview/pr-1938/src/vendor/react-dom-static-edge.js\":\"38ec5f50fc8777ea\",\"/knowledge-medium/pr-preview/pr-1938/src/vendor/react-dom-static.js\":\"9ff132ae734614ab\",\"/knowledge-medium/pr-preview/pr-1938/src/vendor/react-dom-test-utils.js\":\"24659ad9f78da719\",\"/knowledge-medium/pr-preview/pr-1938/src/vendor/react-dom.js\":\"10bcaf4411700901\",\"/knowledge-medium/pr-preview/pr-1938/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1938/src/vendor/react-jsx-runtime.js\":\"0612f7ba4bdbc335\",\"/knowledge-medium/pr-preview/pr-1938/src/vendor/react.js\":\"4c0b49ac111b228d\",\"/knowledge-medium/pr-preview/pr-1938/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1938/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1938/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

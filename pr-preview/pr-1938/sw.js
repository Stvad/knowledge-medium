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
		buildId: "20387b72c2af-a354e2d1",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1938/\":\"abf473ea44e00469\",\"/knowledge-medium/pr-preview/pr-1938/index.html\":\"abf473ea44e00469\",\"/knowledge-medium/pr-preview/pr-1938/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1938/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1938/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1938/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1938/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1938/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1938/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1938/assets/FacadeVFS-SZASJnWq.js\":\"0940b72946cc0c36\",\"/knowledge-medium/pr-preview/pr-1938/assets/OPFSCoopSyncVFS-CSEz23UD.js\":\"be0e626d4f60deed\",\"/knowledge-medium/pr-preview/pr-1938/assets/OPFSWriteAheadVFS-B2vx1Ztn.js\":\"440c4ceef10d5fca\",\"/knowledge-medium/pr-preview/pr-1938/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1938/assets/wa-sqlite-Dvoq5LfN.js\":\"5f20d551c9f5c5d5\",\"/knowledge-medium/pr-preview/pr-1938/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1938/assets/wa-sqlite-async-BzSYTR42.js\":\"16e01786a4fcfcf2\",\"/knowledge-medium/pr-preview/pr-1938/assets/worker-BUthtCVP.js\":\"ee6ae36ae47340a4\",\"/knowledge-medium/pr-preview/pr-1938/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1938/chunks/app-tT8AwadN.js\":\"71476c943cd50755\",\"/knowledge-medium/pr-preview/pr-1938/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1938/index.js\":\"e434129c2c83ffbb\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1938/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1938/assets/AccessHandlePoolVFS-CwLjUIgm.js\":\"3263ee27c8c940d6\",\"/knowledge-medium/pr-preview/pr-1938/assets/IDBBatchAtomicVFS-BX14LKMK.js\":\"89b090a1c94786f2\",\"/knowledge-medium/pr-preview/pr-1938/assets/MemoryVFS-Rx0A4gfS.js\":\"611f9b370ee5f4d3\",\"/knowledge-medium/pr-preview/pr-1938/assets/SimpleOpfsFileSystem-C9AiUhZw.js\":\"29ea3d372436dfe5\",\"/knowledge-medium/pr-preview/pr-1938/assets/mc-wa-sqlite-C7M5NHW9.js\":\"32c4e9d9a1d08ccc\",\"/knowledge-medium/pr-preview/pr-1938/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1938/assets/mc-wa-sqlite-async-0zYA25CJ.js\":\"d2a52eb265335f32\",\"/knowledge-medium/pr-preview/pr-1938/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1938/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1938/chunks/AccessHandlePoolVFS-DUBznmMv.js\":\"ae89218e7a19becf\",\"/knowledge-medium/pr-preview/pr-1938/chunks/FacadeVFS-DR4L5LTD.js\":\"8fcd943de455bfa8\",\"/knowledge-medium/pr-preview/pr-1938/chunks/IDBBatchAtomicVFS-D6ztCKjY.js\":\"049c3725f4e0040e\",\"/knowledge-medium/pr-preview/pr-1938/chunks/MemoryVFS-1OwIZw_S.js\":\"9c6c605b4c23f549\",\"/knowledge-medium/pr-preview/pr-1938/chunks/OPFSCoopSyncVFS-1b6uFwPL.js\":\"361610e253a93285\",\"/knowledge-medium/pr-preview/pr-1938/chunks/OPFSWriteAheadVFS-zUaFR238.js\":\"41c9d7f2557f7eda\",\"/knowledge-medium/pr-preview/pr-1938/chunks/Preview-C43jRsIR.js\":\"1cb8ee69c388cdc7\",\"/knowledge-medium/pr-preview/pr-1938/chunks/SimpleOpfsFileSystem-9s2GYrTO.js\":\"4712f3d7fb6a4270\",\"/knowledge-medium/pr-preview/pr-1938/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1938/chunks/card-DFnmaZYL.js\":\"f45a2d5f908d4507\",\"/knowledge-medium/pr-preview/pr-1938/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1938/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1938/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1938/chunks/dist-CLQ7DinT.js\":\"21a618f123b4aae6\",\"/knowledge-medium/pr-preview/pr-1938/chunks/freezeExtensionImports-xdUYStil.js\":\"aa3a9fa39fbb4ddc\",\"/knowledge-medium/pr-preview/pr-1938/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1938/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1938/chunks/mc-wa-sqlite-async-DGokhymF.js\":\"9ee88a7ce94ae7f9\",\"/knowledge-medium/pr-preview/pr-1938/chunks/mc-wa-sqlite-xUhI4CM8.js\":\"195db1d034224366\",\"/knowledge-medium/pr-preview/pr-1938/chunks/react--T1zn1y8.js\":\"d3d95122fe670157\",\"/knowledge-medium/pr-preview/pr-1938/chunks/react-B6Qv32bE.js\":\"dce1c654d0530e7c\",\"/knowledge-medium/pr-preview/pr-1938/chunks/react-BS8pocfn.js\":\"08a51edf73369417\",\"/knowledge-medium/pr-preview/pr-1938/chunks/react-CErLvn3-.js\":\"4e6fa8efc9203138\",\"/knowledge-medium/pr-preview/pr-1938/chunks/react-CThYBr1a.js\":\"dc666c1acf7f0606\",\"/knowledge-medium/pr-preview/pr-1938/chunks/react-DIkiVvZr.js\":\"ed67d74d6bd984b9\",\"/knowledge-medium/pr-preview/pr-1938/chunks/react-DWmWcLG_.js\":\"0db36fe47b69e717\",\"/knowledge-medium/pr-preview/pr-1938/chunks/react-DyGNoXJA.js\":\"a4f5d88caf4487b6\",\"/knowledge-medium/pr-preview/pr-1938/chunks/react-dom-server-legacy.browser.production-B2LLfa3s.js\":\"bfcdfa2e7ae6d4c7\",\"/knowledge-medium/pr-preview/pr-1938/chunks/react-dom-server.browser.production-BrHPB7XS.js\":\"92c5dde315b412c8\",\"/knowledge-medium/pr-preview/pr-1938/chunks/react-dom-server.edge.production-Dgi7jmbp.js\":\"b4b56404c4d5c112\",\"/knowledge-medium/pr-preview/pr-1938/chunks/server.browser-BADZnpUf.js\":\"a6fecb00061f4871\",\"/knowledge-medium/pr-preview/pr-1938/chunks/textarea-Ba-DTw9j.js\":\"77ee4457e7734b51\",\"/knowledge-medium/pr-preview/pr-1938/chunks/ui-Chy2F4Zz.js\":\"707aa5be7c8f52b0\",\"/knowledge-medium/pr-preview/pr-1938/chunks/wa-sqlite-6eK4D9Uy.js\":\"7f7ef01ddc28911d\",\"/knowledge-medium/pr-preview/pr-1938/chunks/wa-sqlite-async-DKvJM9pu.js\":\"46c8d67e282aca09\",\"/knowledge-medium/pr-preview/pr-1938/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1938/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1938/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1938/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1938/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1938/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1938/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1938/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1938/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1938/src/App.js\":\"759451ef6ddc2c69\",\"/knowledge-medium/pr-preview/pr-1938/src/appUpdate.js\":\"0a047283bbdca47d\",\"/knowledge-medium/pr-preview/pr-1938/src/appVersion.js\":\"df10e842da83da53\",\"/knowledge-medium/pr-preview/pr-1938/src/bootstrap/initialLayout.js\":\"c2e1e1818beb30e0\",\"/knowledge-medium/pr-preview/pr-1938/src/bootstrap/openWorkspaceData.js\":\"ee3df14cf2f8660a\",\"/knowledge-medium/pr-preview/pr-1938/src/bootstrap/resolveWorkspace.js\":\"633a8bfc9ffe8c04\",\"/knowledge-medium/pr-preview/pr-1938/src/bootstrap/workspaceBootstrap.js\":\"e4f91c35c55272f6\",\"/knowledge-medium/pr-preview/pr-1938/src/components/BlockComponent.js\":\"29fd60bc7de9ad12\",\"/knowledge-medium/pr-preview/pr-1938/src/components/BlockCrumbs.js\":\"eb5ed9ce5234b7b6\",\"/knowledge-medium/pr-preview/pr-1938/src/components/BlockEditor.js\":\"5bf949d56631660c\",\"/knowledge-medium/pr-preview/pr-1938/src/components/BlockLoadingPlaceholder.js\":\"03c477d687389689\",\"/knowledge-medium/pr-preview/pr-1938/src/components/BlockProperties.js\":\"c56ae77cd8bcc09d\",\"/knowledge-medium/pr-preview/pr-1938/src/components/BlockSearchPicker.js\":\"531fd0ca13d55e7d\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ConfirmBulkDeleteDialog.js\":\"37114cbe35e7639d\",\"/knowledge-medium/pr-preview/pr-1938/src/components/DividerHandle.js\":\"e35a1d9d0bff9087\",\"/knowledge-medium/pr-preview/pr-1938/src/components/DraftEditor.js\":\"5724d53828183afd\",\"/knowledge-medium/pr-preview/pr-1938/src/components/GutterPill.js\":\"1e25a5cb39fb2ccc\",\"/knowledge-medium/pr-preview/pr-1938/src/components/Header.js\":\"436e35452e104838\",\"/knowledge-medium/pr-preview/pr-1938/src/components/LazyBlockComponent.js\":\"59192e27a5b97d11\",\"/knowledge-medium/pr-preview/pr-1938/src/components/Login.js\":\"4196817cfbbd84ad\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ZoomableSurface.js\":\"127ce88307e9babf\",\"/knowledge-medium/pr-preview/pr-1938/src/components/editModeKeepalive.js\":\"5f6834319151b0e4\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyDisplay/PropertyDisplayScope.js\":\"4831ba80af11eabf\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"d929fd16b532f8f7\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyEditors/RefPropertyEditor.js\":\"a6438f708bc6f7e7\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyEditors/RefTargetTypePicker.js\":\"87cd70895e7a852f\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyEditors/SelectPropertyEditor.js\":\"7fb319abaddc9651\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyEditors/TypesPropertyEditor.js\":\"3ba2d5ab2542abf1\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyEditors/defaults.js\":\"1ca163d15800ee75\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyEditors/kernelValuePresets.js\":\"67a17ae433322f29\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyEditors/selectablePresets.js\":\"b4c757fa77870bb0\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyEditors/typesPropertyUi.js\":\"b66a43a7041a840b\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyPanel/AddPropertyForm.js\":\"375f5975701f79f4\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyPanel/PropertyPicker.js\":\"218c15e7a0115269\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyPanel/PropertyRow.js\":\"c50af30e5b11b446\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyPanel/Rows.js\":\"3c27befc05a6efcd\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyPanel/actions.js\":\"c67831218b31638a\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyPanel/declarationOnly.js\":\"7d27c26550c340cb\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyPanel/layout.js\":\"11c0a86239555368\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyPanel/model.js\":\"0d04432f26d233cf\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyPanel/shapeUi.js\":\"65cf5a4b5ce78a77\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyPanel/shapes.js\":\"268632575b1eff92\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyPanel/usePropertyEditingActivation.js\":\"59eddf401f087921\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyPanel/visibility.js\":\"f4b0bd45d858eb8c\",\"/knowledge-medium/pr-preview/pr-1938/src/components/propertyPanelSections.js\":\"5d270867bec8cbe8\",\"/knowledge-medium/pr-preview/pr-1938/src/components/references/BlockEmbed.js\":\"642d0f02b14cfef5\",\"/knowledge-medium/pr-preview/pr-1938/src/components/references/BlockLink.js\":\"61aeea608e956c0a\",\"/knowledge-medium/pr-preview/pr-1938/src/components/references/BlockRef.js\":\"e56d01323c357912\",\"/knowledge-medium/pr-preview/pr-1938/src/components/references/CompactReferenceLink.js\":\"96d8dcb03fb0b8ad\",\"/knowledge-medium/pr-preview/pr-1938/src/components/references/ReferenceLink.js\":\"7ca3838bc45a393c\",\"/knowledge-medium/pr-preview/pr-1938/src/components/references/cycleGuard.js\":\"cd9a8dea5659798c\",\"/knowledge-medium/pr-preview/pr-1938/src/components/references/cycleGuardContext.js\":\"3934789b98fa607b\",\"/knowledge-medium/pr-preview/pr-1938/src/components/references/linkInteraction.js\":\"3823eb476b9768eb\",\"/knowledge-medium/pr-preview/pr-1938/src/components/references/referenceLayout.js\":\"541aa4c238002162\",\"/knowledge-medium/pr-preview/pr-1938/src/components/references/useBlockRefAncestors.js\":\"e38b3fed1535ec9d\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/BlockGutter.js\":\"4701fc7ddb86f3dc\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/BlockInfoDialog.js\":\"0e4193d0fb863f24\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/BlockReadText.js\":\"64c0e5b0f187a729\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/BlockTypeBlockRenderer.js\":\"136a2bdff7e438fe\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/BulletHoverCard.js\":\"f414f3718a17fae6\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/CodeMirrorContentRenderer.js\":\"dd739c86882534ec\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"0725316735f9503e\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/ColumnResizeHandles.js\":\"308a30081b5b7413\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"00fbc3e35e05d3f9\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/DefaultBlockRenderer.js\":\"f2d7539f0e054ba4\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/LayoutRenderer.js\":\"925f1ed095a3fff2\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/MarkdownContentRenderer.js\":\"160f39fca99af732\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/MissingDataRenderer.js\":\"a129470ea604a4c3\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/PanelRenderer.js\":\"b43cc1e804cbc77a\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/PropertySchemaBlockRenderer.js\":\"d0e8aee2c5ff3a57\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/TopLevelRenderer.js\":\"75be1f79e141e13e\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/blockGutterMode.js\":\"e310cfb6c2ce30c5\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/blockTitleText.js\":\"2e43d2b068d1eeda\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/fieldCreationKeydown.js\":\"8c81ece8c17c1a3b\",\"/knowledge-medium/pr-preview/pr-1938/src/components/renderer/layoutRootContext.js\":\"cff796af98c1dca2\",\"/knowledge-medium/pr-preview/pr-1938/src/components/typeChip/TypeChip.js\":\"7bdc304cc25440db\",\"/knowledge-medium/pr-preview/pr-1938/src/components/typeChip/chipStyle.js\":\"93a6cf82baa54cfe\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/anchored-floating.js\":\"09a1107913101d9a\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/button.js\":\"ef9938958cf6ce9d\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/card.js\":\"6aefb725f37ac3e8\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/checkbox.js\":\"22e7b93c6013c7af\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/collapsible.js\":\"d8df5b94f632efd5\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/command.js\":\"5870980b61ebdba0\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/context-menu.js\":\"8c12652e53ba4b0f\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/dialog.js\":\"65b364a8f60ff43a\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/dropdown-menu.js\":\"96ab4ac64461a0d5\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/floating-listbox.js\":\"3059dc5d5e4e3219\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/index.js\":\"57c5bae9d327318b\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/input.js\":\"6222d4529652fec9\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/kbd.js\":\"2d73cc5cc3b3bb72\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/label.js\":\"86ee6fd9c8d263a4\",\"/knowledge-medium/pr-preview/pr-1938/src/components/ui/textarea.js\":\"fb9088e027e3ab94\",\"/knowledge-medium/pr-preview/pr-1938/src/components/useEditModeYieldKeepalive.js\":\"57e5075e20fd2f48\",\"/knowledge-medium/pr-preview/pr-1938/src/components/util/BootFallback.js\":\"86991a93d0387987\",\"/knowledge-medium/pr-preview/pr-1938/src/components/util/FocusedRowLazyMount.js\":\"0a50e1aeee7c3de5\",\"/knowledge-medium/pr-preview/pr-1938/src/components/util/LazyViewportMount.js\":\"f9f69757f4347961\",\"/knowledge-medium/pr-preview/pr-1938/src/components/util/LocalDbCorruptionFallback.js\":\"6c537c2489b61f65\",\"/knowledge-medium/pr-preview/pr-1938/src/components/util/error.js\":\"206fe6fff70e3c5c\",\"/knowledge-medium/pr-preview/pr-1938/src/components/util/lazyMountRegistry.js\":\"997bd943d71c6c2d\",\"/knowledge-medium/pr-preview/pr-1938/src/components/util/suspense.js\":\"d850c349ff901f44\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/CreateWorkspaceDialog.js\":\"5b63e95c45688ec0\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/PendingInvitations.js\":\"ce1c16a1134d37de\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/SyncProgress.js\":\"2d6b8f44a5c17136\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/UnlockProgress.js\":\"ad3a9f8662364468\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/WorkspaceKeyGate.js\":\"2615908292c870bb\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/WorkspaceSettingsDialog.js\":\"786f3eff99f79251\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/WorkspaceSwitcher.js\":\"f2dba398cbd15b0a\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/WorkspaceSyncGate.js\":\"1c9eb12d598036d4\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/conversion/ConversionFlow.js\":\"132dda9fcde314f9\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/conversion/ConversionFlowHost.js\":\"f797a19eda8693d4\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/conversion/EncryptionSection.js\":\"9d112a798d03c19e\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/conversion/attachmentPrompts.js\":\"de080234cc1f0769\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/conversion/bundleFolderPrompts.js\":\"dc7452b387a44e73\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/conversion/conversionFlowDeps.js\":\"1805c906cf5414d6\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/conversion/conversionFlowStore.js\":\"240b3bbd803b3fce\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/conversion/flowUi.js\":\"954c5800ca2482c0\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/conversion/useConversionRun.js\":\"c60af789b0dcce88\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/keyUi.js\":\"a975df3dfceef66b\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/useCloseOnKeyLoss.js\":\"c0964409049123e6\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/useCloseOnServerE2ee.js\":\"000a6ef77d2510c0\",\"/knowledge-medium/pr-preview/pr-1938/src/components/workspace/workspaceUnlocked.js\":\"9fa578ad8287a324\",\"/knowledge-medium/pr-preview/pr-1938/src/context/backgroundSubtree.js\":\"cf458a56bc62f997\",\"/knowledge-medium/pr-preview/pr-1938/src/context/block.js\":\"11530e2f1b532047\",\"/knowledge-medium/pr-preview/pr-1938/src/context/layoutWsContext.js\":\"207181eba40f558f\",\"/knowledge-medium/pr-preview/pr-1938/src/context/propertyDisplay.js\":\"fd6bbe4db03b1050\",\"/knowledge-medium/pr-preview/pr-1938/src/context/repo.js\":\"eb2838352adf239f\",\"/knowledge-medium/pr-preview/pr-1938/src/data/aliasClaim.js\":\"c3eecedefff04aa3\",\"/knowledge-medium/pr-preview/pr-1938/src/data/aliasSeatNamespace.js\":\"c5f97115fe0db7d6\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/blockData.js\":\"23caa4ebf6a1a31f\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/blockType.js\":\"ec5d608b60623aff\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/changeScope.js\":\"439262f34f97ca86\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/codecs.js\":\"9d58d29746c0bf67\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/derivedData.js\":\"5cdc152f53833482\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/errors.js\":\"2cbee7a1ca30b775\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/events.js\":\"ff8487659f93feff\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/handle.js\":\"4d587907d10511d9\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/index.js\":\"0e400380b16153f0\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/mutator.js\":\"65423f0c5a2cbd6c\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/processor.js\":\"ad3df4dd18499537\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/propertySchema.js\":\"a4dd546d9c3a30c3\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/query.js\":\"21ebdf7128cf8459\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/sameTxProcessor.js\":\"4b97d02df570bbef\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/schema.js\":\"4d587907d10511d9\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/tx.js\":\"4d587907d10511d9\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/typedBlockQuery.js\":\"dfc420ac40588146\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/user.js\":\"8a70e3a098aef5ac\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/valuePresetCore.js\":\"859c105ba3abbf5c\",\"/knowledge-medium/pr-preview/pr-1938/src/data/api/valuePresets.js\":\"5c0747ee8676a179\",\"/knowledge-medium/pr-preview/pr-1938/src/data/attachmentCleanerIOVerb.js\":\"5ef0d0c0b1d21b14\",\"/knowledge-medium/pr-preview/pr-1938/src/data/block.js\":\"84fc15207cffd308\",\"/knowledge-medium/pr-preview/pr-1938/src/data/blockCache.js\":\"ed22bdcd21844651\",\"/knowledge-medium/pr-preview/pr-1938/src/data/blockId.js\":\"e1c6f9ac0348b3a4\",\"/knowledge-medium/pr-preview/pr-1938/src/data/blockLiveness.js\":\"c0108a4bfca1f2d1\",\"/knowledge-medium/pr-preview/pr-1938/src/data/blockMerge.js\":\"7777c1bc41c7720b\",\"/knowledge-medium/pr-preview/pr-1938/src/data/blockSchema.js\":\"b5d1dc19d32e9071\",\"/knowledge-medium/pr-preview/pr-1938/src/data/blockTypeLookup.js\":\"97f5cea9ed732ca7\",\"/knowledge-medium/pr-preview/pr-1938/src/data/blockTypes.js\":\"981c3c77c5dd60c0\",\"/knowledge-medium/pr-preview/pr-1938/src/data/childrenView.js\":\"d35054f9b0f50d19\",\"/knowledge-medium/pr-preview/pr-1938/src/data/clientContext.js\":\"24375dac7641c249\",\"/knowledge-medium/pr-preview/pr-1938/src/data/dbFileSiblings.js\":\"2b22fd9153df7a90\",\"/knowledge-medium/pr-preview/pr-1938/src/data/definitionSeeds.js\":\"34208e6b782f5098\",\"/knowledge-medium/pr-preview/pr-1938/src/data/derivedIds.js\":\"09faa317c0cf987c\",\"/knowledge-medium/pr-preview/pr-1938/src/data/drawnSubtree.js\":\"9efc7af5d20ca43e\",\"/knowledge-medium/pr-preview/pr-1938/src/data/facetBridge.js\":\"d044f72e4227cb57\",\"/knowledge-medium/pr-preview/pr-1938/src/data/facets.js\":\"5fccf54e358d240a\",\"/knowledge-medium/pr-preview/pr-1938/src/data/globalState.js\":\"bda82da012117897\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/aliasClaimRederiveProcessor.js\":\"d21da5a791a57293\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/ancestorBatch.js\":\"d84ac2c88031b4f7\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/blockTypeTypeifyProcessor.js\":\"2be3ffe505d34ff1\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/clientSchema.js\":\"760f8c0728384474\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/commitPipeline.js\":\"d07626e6bcd259ea\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/devAssertions.js\":\"32a6f4187fee1e0f\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/firstSync.js\":\"f5db63ba4b920404\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/freshInitialLoad.js\":\"e8d9359c72b74461\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/graphBackfillClaim.js\":\"ba050e5652e10584\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/handleStore.js\":\"14f7d3cc1ac1d562\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/idleMarkerJobs.js\":\"a4d187f86027ea1e\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/initialDownload.js\":\"5212193f920ffad6\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/initializeClientDatabase.js\":\"566d0d5705f944c4\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/jsonCanonical.js\":\"457217750061b307\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/kernelInvalidation.js\":\"ada396fad2d3e0bd\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/kernelProcessors.js\":\"f8dd9fc0c7f8e14d\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/kernelQueries.js\":\"058e322bc92e7d6c\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/mergeTypeMembershipProcessor.js\":\"93814ed722fbe36f\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/normalizeReferencesProcessor.js\":\"4950dda396d0e558\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/poolInstrumentation.js\":\"f2f3e39ce7564a4c\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/processorRunner.js\":\"1bbbef4c7c74dcb5\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/propertyCellBackfill.js\":\"2c97868584f6f1c7\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/propertyChildMint.js\":\"fc412475ff7e44d5\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/propertyChildrenProcessor.js\":\"4c5ff6873aad3741\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/propertyDefinitionChangeProcessor.js\":\"3bcceb47a0ef25f6\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/propertyDefinitionSynthesis.js\":\"ccbede92beccd8e5\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/propertyKeyScan.js\":\"ede3737b6938f835\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/propertySchemaResolution.js\":\"e2ca16779d094e31\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/propertyValueEdits.js\":\"5180f16532567415\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/raiseProtocol.js\":\"729d7b34a1bb7be0\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/readBatch.js\":\"cf6dc8dd7e5bc89b\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/refProjection.js\":\"5106c01a5120d95e\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/referenceTargetLookups.js\":\"9487f48a422e5ed5\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/referenceTargetProcessor.js\":\"2dad7697fa4bead7\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/replayMerge.js\":\"d80c83ab1cb44d1f\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/sqlBinds.js\":\"3f075c184846a134\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"37e97a44209a3338\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/syncObserver/arrivalProcessors.js\":\"5d714fe10ac1729f\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/syncObserver/invalidate.js\":\"477839936dd2b7c2\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/syncObserver/materialize.js\":\"3ef4ce0d6cfc9dc4\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/syncObserver/observer.js\":\"06fa6758e732cbeb\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/syncObserver/reconcile.js\":\"0c84e341d68f9001\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/timingMetrics.js\":\"11af104089076e89\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/treeQueries.js\":\"9a0da077c322993b\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/txEngine.js\":\"477331b93f653e12\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/txSnapshots.js\":\"aa93fd4911561796\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/typedBlockQuery.js\":\"79e00bc64ee6a71d\",\"/knowledge-medium/pr-preview/pr-1938/src/data/internals/undoManager.js\":\"9f9e781d8c01503e\",\"/knowledge-medium/pr-preview/pr-1938/src/data/invalidation.js\":\"cff7e2d8a6499f87\",\"/knowledge-medium/pr-preview/pr-1938/src/data/kernelDataExtension.js\":\"7852ce28710e5c09\",\"/knowledge-medium/pr-preview/pr-1938/src/data/kernelPage.js\":\"f426670e64c6d778\",\"/knowledge-medium/pr-preview/pr-1938/src/data/kernelValuePresetCores.js\":\"1a81dde59ec4f87a\",\"/knowledge-medium/pr-preview/pr-1938/src/data/localDbCorruptionSignal.js\":\"23c18d03f708a8c8\",\"/knowledge-medium/pr-preview/pr-1938/src/data/localDbStorage.js\":\"de9ad339dacb1d2e\",\"/knowledge-medium/pr-preview/pr-1938/src/data/localDbVfs.js\":\"8933d0dd58ad9121\",\"/knowledge-medium/pr-preview/pr-1938/src/data/localSchema.js\":\"79145a8ba1a455a4\",\"/knowledge-medium/pr-preview/pr-1938/src/data/maintenance.js\":\"77757f9a2c02a7d7\",\"/knowledge-medium/pr-preview/pr-1938/src/data/mergeProperties.js\":\"fab7e25c6d4b49c8\",\"/knowledge-medium/pr-preview/pr-1938/src/data/metricsConsoleHook.js\":\"f9fc9c9431a02a3d\",\"/knowledge-medium/pr-preview/pr-1938/src/data/migrationsPage.js\":\"a448f4b95e677acb\",\"/knowledge-medium/pr-preview/pr-1938/src/data/mutators.js\":\"53c13ac749939c06\",\"/knowledge-medium/pr-preview/pr-1938/src/data/orderKey.js\":\"945113c6741b13cd\",\"/knowledge-medium/pr-preview/pr-1938/src/data/orderKeyPlacement.js\":\"03c3ed8f674f9266\",\"/knowledge-medium/pr-preview/pr-1938/src/data/outlineSurface.js\":\"25ffedc89bfa3929\",\"/knowledge-medium/pr-preview/pr-1938/src/data/pendingEditorContent.js\":\"f099da7e32db5af9\",\"/knowledge-medium/pr-preview/pr-1938/src/data/pendingUploadsSql.js\":\"01e814f983a4bbcc\",\"/knowledge-medium/pr-preview/pr-1938/src/data/pluginStateExtensions.js\":\"6ebb7f1dbd624668\",\"/knowledge-medium/pr-preview/pr-1938/src/data/powerSyncLogger.js\":\"af9aa5e072134cd0\",\"/knowledge-medium/pr-preview/pr-1938/src/data/projectorRuntime.js\":\"0c81286eefcc7511\",\"/knowledge-medium/pr-preview/pr-1938/src/data/properties.js\":\"6b381bcd2dc15bdb\",\"/knowledge-medium/pr-preview/pr-1938/src/data/propertiesPage.js\":\"8b016b30de1fdb00\",\"/knowledge-medium/pr-preview/pr-1938/src/data/propertyChildren.js\":\"8b536ee9348cd3b4\",\"/knowledge-medium/pr-preview/pr-1938/src/data/propertyDefinitionFanout.js\":\"aaaf44e591952388\",\"/knowledge-medium/pr-preview/pr-1938/src/data/propertyDefinitionMetadata.js\":\"3a583668be96404c\",\"/knowledge-medium/pr-preview/pr-1938/src/data/propertyDefinitionRegistry.js\":\"a83b4ffa9071406e\",\"/knowledge-medium/pr-preview/pr-1938/src/data/propertyDisplayMode.js\":\"3940ece5d1bbcf9b\",\"/knowledge-medium/pr-preview/pr-1938/src/data/propertyRowCreation.js\":\"0e50bb36e3186e5d\",\"/knowledge-medium/pr-preview/pr-1938/src/data/propertySchemaCreation.js\":\"459da2acdfe79246\",\"/knowledge-medium/pr-preview/pr-1938/src/data/propertySeeds.js\":\"52d779fc94bba093\",\"/knowledge-medium/pr-preview/pr-1938/src/data/recentsPage.js\":\"a21835b8d618899f\",\"/knowledge-medium/pr-preview/pr-1938/src/data/refTargetComparableProperty.js\":\"da57877dcbec73ad\",\"/knowledge-medium/pr-preview/pr-1938/src/data/referenceBlock.js\":\"3d057c338d1b6dda\",\"/knowledge-medium/pr-preview/pr-1938/src/data/rejectedUploads.js\":\"86c11ebff55f056e\",\"/knowledge-medium/pr-preview/pr-1938/src/data/releasePowerSyncConnection.js\":\"31b955d209fde9bc\",\"/knowledge-medium/pr-preview/pr-1938/src/data/repo.js\":\"775de83595b2470a\",\"/knowledge-medium/pr-preview/pr-1938/src/data/repoProvider.js\":\"acadaf631a8952b5\",\"/knowledge-medium/pr-preview/pr-1938/src/data/rowProperty.js\":\"8ed8d586405adfc7\",\"/knowledge-medium/pr-preview/pr-1938/src/data/searchFilter.js\":\"e2174b00d610aa9a\",\"/knowledge-medium/pr-preview/pr-1938/src/data/seedIdentityLedger.js\":\"3c34388e24b4ef4c\",\"/knowledge-medium/pr-preview/pr-1938/src/data/stateBlocks.js\":\"bf4f74274847233a\",\"/knowledge-medium/pr-preview/pr-1938/src/data/structuralEditPolicy.js\":\"73da9bbe33b5a85c\",\"/knowledge-medium/pr-preview/pr-1938/src/data/structuralInsert.js\":\"d1f770ae6d948b9e\",\"/knowledge-medium/pr-preview/pr-1938/src/data/subtreeDelete.js\":\"2eef8afb6421d4f7\",\"/knowledge-medium/pr-preview/pr-1938/src/data/syncStreamLock.js\":\"1679e72c83833e77\",\"/knowledge-medium/pr-preview/pr-1938/src/data/syncedTableSqlRecognizer.js\":\"5482fc7429ec3110\",\"/knowledge-medium/pr-preview/pr-1938/src/data/syncedTableWriteGuard.js\":\"157f4e2da8ed3fa7\",\"/knowledge-medium/pr-preview/pr-1938/src/data/targets.js\":\"94a450dcb5a5c0bb\",\"/knowledge-medium/pr-preview/pr-1938/src/data/typeColors.js\":\"6e2da8f4492dfd46\",\"/knowledge-medium/pr-preview/pr-1938/src/data/typeDefinitionMetadata.js\":\"5d95a316ef6b18ba\",\"/knowledge-medium/pr-preview/pr-1938/src/data/typeDefinitionRegistry.js\":\"04f4ba634e7cc155\",\"/knowledge-medium/pr-preview/pr-1938/src/data/typeExtraction.js\":\"67a458eaa4f4e721\",\"/knowledge-medium/pr-preview/pr-1938/src/data/typeInitialValues.js\":\"4519090ccbf617f7\",\"/knowledge-medium/pr-preview/pr-1938/src/data/typePropertyGroups.js\":\"6c815ad1b0d0b59a\",\"/knowledge-medium/pr-preview/pr-1938/src/data/typeSeeds.js\":\"6eb308dd53111d25\",\"/knowledge-medium/pr-preview/pr-1938/src/data/typeTagger.js\":\"7ead4c0f8b606d7f\",\"/knowledge-medium/pr-preview/pr-1938/src/data/typedRecords.js\":\"b22c7f93898d9097\",\"/knowledge-medium/pr-preview/pr-1938/src/data/typesPage.js\":\"47e132f9f2d88645\",\"/knowledge-medium/pr-preview/pr-1938/src/data/userPrefs.js\":\"015670eead22ae19\",\"/knowledge-medium/pr-preview/pr-1938/src/data/userSchemasService.js\":\"b0a0fb5811386b2d\",\"/knowledge-medium/pr-preview/pr-1938/src/data/userTypesService.js\":\"42112a1cb3690d36\",\"/knowledge-medium/pr-preview/pr-1938/src/data/valuePresetRegistry.js\":\"e757b05222e06697\",\"/knowledge-medium/pr-preview/pr-1938/src/data/visibleChildren.js\":\"1b007af384be93d8\",\"/knowledge-medium/pr-preview/pr-1938/src/data/workspaceConversion.js\":\"b17855da9bef383d\",\"/knowledge-medium/pr-preview/pr-1938/src/data/workspaceFirstSync.js\":\"bf440a3c9a5f0a18\",\"/knowledge-medium/pr-preview/pr-1938/src/data/workspaceIdNamespace.js\":\"e411a6fb9ad80844\",\"/knowledge-medium/pr-preview/pr-1938/src/data/workspaceSchema.js\":\"90827acc1f4b2fa2\",\"/knowledge-medium/pr-preview/pr-1938/src/data/workspaces.js\":\"d87a55c26d24cff6\",\"/knowledge-medium/pr-preview/pr-1938/src/data/writeAheadLog.js\":\"e7314eed8c0081a8\",\"/knowledge-medium/pr-preview/pr-1938/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1938/src/editor/BlockPasteShellDecorator.js\":\"8a6258612382f40a\",\"/knowledge-medium/pr-preview/pr-1938/src/editor/atTrigger.js\":\"168249a1d5208230\",\"/knowledge-medium/pr-preview/pr-1938/src/editor/autocomplete.js\":\"0dd538e5af8012fb\",\"/knowledge-medium/pr-preview/pr-1938/src/editor/codeMirrorExtensions.js\":\"b5587d30b80609e6\",\"/knowledge-medium/pr-preview/pr-1938/src/editor/contentFlush.js\":\"69d95082e25285b5\",\"/knowledge-medium/pr-preview/pr-1938/src/editor/defaultInteractions.js\":\"a9c44bd164196c7a\",\"/knowledge-medium/pr-preview/pr-1938/src/editor/editSettleSignal.js\":\"e0d17a535c390fa8\",\"/knowledge-medium/pr-preview/pr-1938/src/editor/insertImage.js\":\"7a68c8561f3d0c90\",\"/knowledge-medium/pr-preview/pr-1938/src/editor/referenceCompletionRange.js\":\"106de7946e4364dd\",\"/knowledge-medium/pr-preview/pr-1938/src/editor/referenceTargetTypes.js\":\"8897d74bdd6f240c\",\"/knowledge-medium/pr-preview/pr-1938/src/editor/syntaxContext.js\":\"da2cc77c711ec589\",\"/knowledge-medium/pr-preview/pr-1938/src/editor/triggerMatch.js\":\"581e2a90c09b771e\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/AppRuntimeProvider.js\":\"8fdc498843c115c2\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/BlockFocusShellDecorator.js\":\"cc5eb0623a2639d5\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/ExtensionRenderBoundary.js\":\"8db241ed6070361b\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/PanelContentRecovery.js\":\"371fe0cfa3a19c1f\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/apiCatalog.js\":\"4def11618b65e7e4\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/appRuntimeController.js\":\"b398a59874e95194\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/approveExtensionHere.js\":\"688ed7073468b759\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/armedCutAppMount.js\":\"2cc0d009e75986fb\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/batchableKeyedStore.js\":\"f14f919c88cb1108\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/blockInteraction.js\":\"7e0991d1f570704f\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/blockSelectionAction.js\":\"796694a4608974ad\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/buildApprovalRecord.js\":\"2ae7ec6d3eb25bc5\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/compileExtensionModule.js\":\"d9b20e69bf9d5d8b\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/compiledModuleCache.js\":\"53690de93ba0a9ed\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/continuousGestures.js\":\"617575097519719e\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/core.js\":\"364ab05924e130f6\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/defaultRenderers.js\":\"ffb567eec033cbf6\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/definitionFanoutAppMount.js\":\"7b10d4ffd81bce08\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/dialogAppMount.js\":\"06394cb2b848310f\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/dynamicExtensionSeeds.js\":\"f2e2de65379c7326\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/dynamicExtensions.js\":\"0b3de3224263bebe\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/exampleExtensions.js\":\"6e23b4662b4b0048\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/extensionApprovalStatus.js\":\"2591fb9969c6fcb1\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/extensionImportPolicy.js\":\"37a9bf0a7032676b\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/extensionLoadErrorToast.js\":\"f0ea9334e8bd1c42\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/extensionLoadErrors.js\":\"983b6b338a2aebd4\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/extensionLookup.js\":\"2ed5544d62e1621d\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/extensionToggles.js\":\"edf019267bb12f1e\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/extensionUtilitiesCss.js\":\"f75b2f7db7890c13\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/kernelPageDeletionGuard.js\":\"05cccef67d9998c6\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/liveRuntime.js\":\"3184c22db92f5ca2\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/normalizeExtensionSource.js\":\"cbdf3ff046afd36c\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/openExtensionsSettings.js\":\"f57be120a6ce0331\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/overridesCache.js\":\"89f3785bc52a10fa\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/pluginIds.js\":\"291664c864482336\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/processorRejectionToast.js\":\"1ab2da3923548dff\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/runtimeActions.js\":\"bc95b5175d43bff2\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/runtimeContext.js\":\"fb62a3aab9e577b7\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/staticAppExtensions.js\":\"feb743528a003396\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/staticDataExtensions.js\":\"46b3cd66e7b6f369\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/toastAppMount.js\":\"8310aa14970d5df8\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/transpileExtension.js\":\"66cac7d5565cf27e\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/useOverrides.js\":\"855d87d9e8c1d17a\",\"/knowledge-medium/pr-preview/pr-1938/src/extensions/useShortcutSurfaceActivations.js\":\"4d5c1cc8ca979f0b\",\"/knowledge-medium/pr-preview/pr-1938/src/facets/discoverToggleTree.js\":\"d2f03c2e5acccaf3\",\"/knowledge-medium/pr-preview/pr-1938/src/facets/facet.js\":\"85269697c0d781a5\",\"/knowledge-medium/pr-preview/pr-1938/src/facets/resolveAppRuntime.js\":\"c45e5211ecd49c27\",\"/knowledge-medium/pr-preview/pr-1938/src/facets/runtimeEvents.js\":\"dde54aedce89ed6f\",\"/knowledge-medium/pr-preview/pr-1938/src/facets/togglable.js\":\"8b750323f95a652f\",\"/knowledge-medium/pr-preview/pr-1938/src/facets/variantFacet.js\":\"17c8ea0c106200f3\",\"/knowledge-medium/pr-preview/pr-1938/src/facets/verbFacet.js\":\"4607a4721d8070fc\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/block.js\":\"dddf2bc069bc4884\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/focusedChild.js\":\"010d80f3d626723c\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/propertySchemas.js\":\"8417ba2ce8ee7fdd\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/typeRegistry.js\":\"9bddfb64896128c1\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/useAncestorCrumbs.js\":\"b397323776b01df0\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/useAutocompleteListbox.js\":\"e692fbc913776a81\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/useDebouncedSearch.js\":\"615041cfa8c22dd6\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/useDebouncedValue.js\":\"a624ef8d66151db5\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/useFacetValue.js\":\"88b6f40080af8e95\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/useIsFocalRender.js\":\"501ae4b5e1dc685d\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/useIsReadOnly.js\":\"43ce47a77d6ee039\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/useMaterializeBacklog.js\":\"c48281b7e0d21b38\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/useMinuteClock.js\":\"4ac6a56441fb2c48\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/usePanelLayoutProjection.js\":\"1fa221c7ef729aef\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/usePendingInvitations.js\":\"87943455d16043d1\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/useRendererRegistry.js\":\"9323b22f44322ae3\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/useRetainedFieldRows.js\":\"69bbe590296874b6\",\"/knowledge-medium/pr-preview/pr-1938/src/hooks/useWorkspaces.js\":\"f46f62467e30bc5e\",\"/knowledge-medium/pr-preview/pr-1938/src/lib/utils.js\":\"69b3478e3cb2509c\",\"/knowledge-medium/pr-preview/pr-1938/src/main.js\":\"cdd18a071be40a19\",\"/knowledge-medium/pr-preview/pr-1938/src/markdown/MarkdownImage.js\":\"08d3956962d6717c\",\"/knowledge-medium/pr-preview/pr-1938/src/markdown/blockSeparators.js\":\"fe3e9821eda39e23\",\"/knowledge-medium/pr-preview/pr-1938/src/markdown/context.js\":\"d3e5c1cf8bca1b93\",\"/knowledge-medium/pr-preview/pr-1938/src/markdown/defaultMarkdownExtension.js\":\"079c504930359266\",\"/knowledge-medium/pr-preview/pr-1938/src/markdown/extensions.js\":\"998d0f3da953fc89\",\"/knowledge-medium/pr-preview/pr-1938/src/markdown/renderMarkdownHtml.js\":\"f292942b0d81b25c\",\"/knowledge-medium/pr-preview/pr-1938/src/minimal-editor.js\":\"8dfc4f8945eab8b9\",\"/knowledge-medium/pr-preview/pr-1938/src/paste/armedCut.js\":\"3aad9e82c3d0c547\",\"/knowledge-medium/pr-preview/pr-1938/src/paste/captureMediaVerb.js\":\"97b8144d7f115d51\",\"/knowledge-medium/pr-preview/pr-1938/src/paste/clipboard.js\":\"05b66ab22951ce16\",\"/knowledge-medium/pr-preview/pr-1938/src/paste/decision.js\":\"8e29abf38c7d9832\",\"/knowledge-medium/pr-preview/pr-1938/src/paste/operations.js\":\"a4c38dfeadf4d00c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/account-header/AccountHeaderItem.js\":\"ecb5ba864ced6d9c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/account-header/index.js\":\"eef8f9beec190446\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"dbf646e38b29abc6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-dispatch-companion/askAgent.js\":\"1091b41ac3f01180\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-dispatch-companion/askedStore.js\":\"447cc4dbcd7446c3\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"1b9d7f9f9d9610cf\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-dispatch-companion/chipState.js\":\"a823e2c5a442324b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-dispatch-companion/dataExtension.js\":\"965670beff34e557\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-dispatch-companion/index.js\":\"ebb1060a2084786f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"da518b1f4d5a889f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-dispatch-companion/retryAgent.js\":\"a972c05d528618ca\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-dispatch-companion/schema.js\":\"243aec61c99cb03f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/AgentTokensDialog.js\":\"affaac73b2961703\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/BridgePairingDialog.js\":\"2c1d2d5074f9cce7\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/addMedia.js\":\"1d065f1e0a19dbef\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/agentViews/backlinks.js\":\"38c73180fc60b1a5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/agentViews/block.js\":\"4a809bc075a2c46b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/agentViews/context.js\":\"4a6012f4224518a3\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/agentViews/displayIds.js\":\"e74aea136710921e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/agentViews/index.js\":\"3644f2126c9dde25\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/agentViews/outline.js\":\"d2b4f27bd6b229b2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/agentViews/properties.js\":\"5295b7c455f743da\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/agentViews/refs.js\":\"4aca79dc5fe357c9\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"f23c436f91a1fc0b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/agentViews/search.js\":\"adaa6d9d47de0768\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/agentViews/shared.js\":\"b92df529f97c277f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"1d912541ee39ad7a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/agentViews/text.js\":\"7cdb2db772b8424a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/agentWrites.js\":\"20f9fef2741aacb2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/authoringCatalog.js\":\"f23de2ce09e555e5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/blockRefTargets.js\":\"20925f055e1fef5a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/bridge.js\":\"32d70089cb6b3a1f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/bridgeLoop.js\":\"180cb91cc382e375\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/changeHistory.js\":\"c53086b3ea5b0755\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/commands.js\":\"cce0a6165d0bde59\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/commentsCommands.js\":\"c32308fd9b16d2af\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/dataExtension.js\":\"aadd7fc12128a9d7\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/dataModelGuide.js\":\"917169015987c4d8\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/dayPropertyInputs.js\":\"e9f3478d5195f9e3\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/describeRuntime.js\":\"584715ee9c61cfd0\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/extensionLint.js\":\"36fad47d3b18f8e6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/grainAudit.js\":\"5ad16820e04468b3\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/healthCommand.js\":\"f3b4415ec2328a39\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/index.js\":\"bdc71936110996eb\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/presetIdentity.js\":\"05690d5f742aa58a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"47792c9d878a969a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/readMedia.js\":\"d5d256dacd9ab3b6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/schema.js\":\"15fe39d1a073306c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/serialization.js\":\"b94d77e8011d637f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/targets.js\":\"12d22884b8c4bb02\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/tokens.js\":\"0f09ad0577d719ff\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/watchEvents.js\":\"cfaf6be1aaf0076c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/workspaceGuard.js\":\"b574abd5c4aac076\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/agent-runtime/writeCommands.js\":\"6ccb77990658a6aa\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/alias/AliasCollisionToast.js\":\"5d6fd30b6100e73c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/alias/DuplicateNameBanner.js\":\"dc55d2f15a830c9a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/alias/collisionMerge.js\":\"8ffacc082aa859cb\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/alias/dataExtension.js\":\"b15c9ccda6f8d518\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/alias/index.js\":\"746a6d8897bf31ed\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/alias/mergeCollisionAction.js\":\"e12b346397cc18d6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/alias/pageStyling.js\":\"afc0ffd21c28a99e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/alias/rejectionToast.js\":\"69f6d93d04f9fbd7\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/alias/syncProcessor.js\":\"fe04219278c5734e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/actions.js\":\"472b1b565522f3a6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/addComment.js\":\"ffc154eaa1516474\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/anchor.js\":\"d043fd9eb6d64815\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/anchorState.js\":\"d16c8b61876aa678\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/commentCard.js\":\"192121627de7c01d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/commentLinks.js\":\"cb2c0eca3a9263b5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/commentMoveActions.js\":\"506ad58027da7f2b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/commentTargetPicker.js\":\"b6a41361abb1a76e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/confirmThreadDeletion.js\":\"90fb0f941355f2d2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/container.js\":\"9eb1c426a5e81bb2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/dataExtension.js\":\"b298066998690766\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/deleteComment.js\":\"9371bedbef995fc9\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/highlights.js\":\"23d2ba3aacac762b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/index.js\":\"1f1c8bb2d7f21a66\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/linkedCommentsPill.js\":\"417f7a06927068d1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/margin.js\":\"24ec29d5c35945cb\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/marginAnchorLinks.js\":\"612eb299771f423e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/marginSchema.js\":\"07fc96a2fdb7da11\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/newComment.js\":\"6728ce21fadbcfb8\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/placement.js\":\"9b7872fe652d8eed\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/queries.js\":\"7d06bc5321dd6767\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/quotePosition.js\":\"6aeabac6bb525f51\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/quotedIn.js\":\"03fac5c676e1692c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/quotedRange.js\":\"37693bc988725e47\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/rangeRefs.js\":\"3f49ec7c004241bd\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/readHighlights.js\":\"97a85eccba06ced2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/readSelection.js\":\"27ba5162ac4aadde\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/readSelectionUi.js\":\"7c6639db91988e30\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/reanchor.js\":\"9d65dbb380d06410\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/schema.js\":\"02c5681ee1e0a8b7\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/scope.js\":\"fd0f754f34c8693a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/scopeThreads.js\":\"81b17217f5c64f5f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/splitRetarget.js\":\"fbf7b2a6db3b3a78\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/suggestionCard.js\":\"a4dbff20ffcb7bbb\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/suggestions.js\":\"cbe0bc81196b5795\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/summaries.js\":\"b4a9c713b4d03b2e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/summaryBatch.js\":\"c62794cf0843b442\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/surface.js\":\"e49e1db6d2af8c69\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/threadNavigation.js\":\"ce0dc17b0ce8789b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/threads.js\":\"cc6bfcfbf6b2f5cd\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/ui.js\":\"d3f6c5f58a5b9d01\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/annotations/uiStore.js\":\"7b0df29876f886af\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/app-intents/appIntents.js\":\"3fab2cfa9f4c61b4\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/app-intents/index.js\":\"f65209e3ab7af8e0\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/app-update-prompt/index.js\":\"65985bff5917d795\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/app-update-prompt/status.js\":\"fca5721261cca6cb\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"84c9bc432c385f23\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/MediaBlockRenderer.js\":\"bbc6025bda3df966\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/MediaDownLaneReplicator.js\":\"a9b1de56c1cb355a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/MediaUploadReconciler.js\":\"2d1da44bf5d4c16c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/assetDownLane.js\":\"732fc5a15fc61503\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/assetResolver.js\":\"98569cb884ad5c17\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/assetUpload.js\":\"db58592a7ea62393\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/attachmentCleanerIO.js\":\"505b4bd12fa1fa4e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/audit/supabaseAuditIO.js\":\"738c478c2604d9e4\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/blobStore.js\":\"63dcaa37e55e784f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/browserMedia.js\":\"134cc7b317752b3f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/byteStore.js\":\"809c9a5839fdda1d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/cleanerIO.js\":\"4cc56232b5d48336\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/cleanupAttachments.js\":\"64cdc73db3ac63a6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/dataExtension.js\":\"222cca79666c132e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/downLane.js\":\"6688f3707fa69e80\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/index.js\":\"00db9edf42d71d25\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/insertImageContribution.js\":\"5da975f61b84c441\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/laneArming.js\":\"3748fd13a9dbeaec\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/laneLock.js\":\"b04d5b30dd59fe8a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/mediaBlock.js\":\"bcca0168c7942aa5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/mediaCapture.js\":\"6f8332a2a7b51c9e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/mediaLanes.js\":\"94e3ca2660dbf35b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/mediaViewers.js\":\"49627d1aebd1e18b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/mediaViewersFacet.js\":\"9682d113457c8a96\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/pasteCapture.js\":\"1cfaa92bbdb285c5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/resolver.js\":\"c9f08bf5627a67d8\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/retryUploadsAction.js\":\"6aa5543821737b2e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/storagePaths.js\":\"8393791b548b7dec\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/uploadDrain.js\":\"ecdc89468618f706\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/uploadLaneStatus.js\":\"7587dc6449829950\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/uploadReconcile.js\":\"bec3aa10de3fb29a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/uploadRecovery.js\":\"f77a9ee76d5f0cea\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/uploadStore.js\":\"e649aa84e0b99bcf\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/attachments/useAssetObjectUrl.js\":\"d126497503617703\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"12df158266fe4968\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks-view/BacklinksViewSection.js\":\"7af4453f06cebd81\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks-view/facet.js\":\"e0eaaac736d6ac3c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks-view/index.js\":\"de319f1bd03e187e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks-view/prop.js\":\"e9c4577908ad97ba\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/BacklinkFilters.js\":\"58fc34d871ae1a92\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"a6478ab53740de28\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/BlockEntry.js\":\"be921694d9b30da3\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/LinkedReferences.js\":\"c0e496d5520c2742\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"d5c7b52bcc4653a7\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/dailyNoteDefaults.js\":\"77f18a077923ea42\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/dataExtension.js\":\"cdb8ddb45c9e85a9\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/edgeExclusions.js\":\"a01a90ab17af40c3\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/filterProperty.js\":\"7ce4f78cacd70f65\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/index.js\":\"0cf049858b22e32a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"89ae7c6ed5246beb\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/inline-counts/applies.js\":\"0dcbda060a90e4ef\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/inline-counts/countQuery.js\":\"a6ff475c09af3ae9\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/inline-counts/expansionStore.js\":\"45da7b8a2d871dad\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/inline-counts/index.js\":\"7c11d0e3e2306d24\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"c3e9420cef9c8de2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/presentationInvalidation.js\":\"ad171018a9b98430\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/propertyEditorOverride.js\":\"6caa7bffcc16ead7\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/propertyFilter.js\":\"c5a7b64cdd2eb6f4\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/query.js\":\"633acac7bd6328df\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/resolveFilter.js\":\"6481f5532ed929a8\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/sourceBatch.js\":\"010c9f5aa80db2bb\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/sources.js\":\"4eaf39886bbf73ae\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/useBacklinks.js\":\"83124a9d1fa8744d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"0b3b4958d2af5705\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/birthday/BirthdayCelebration.js\":\"f25c9e9fe2940af6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/birthday/BirthdayOverlay.js\":\"a855e27498e7aded\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/birthday/gate.js\":\"8de934dd8fe85f6f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/birthday/index.js\":\"a12fb519187517cd\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/birthday/wolfTheme.js\":\"5babf06cc084a220\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-drag/BlockDragLayer.js\":\"3761ee42573e151f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-drag/dragController.js\":\"48f94c352e571e44\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-drag/dropTarget.js\":\"1c6c5feba3ee5f3f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-drag/index.js\":\"f76b3f0e3d8c06c7\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-drag/projection.js\":\"405863c9410f3cb6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-info/BlockMetaCard.js\":\"d08fd4ef2034470a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-info/index.js\":\"d140e1be8b8c816a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-tagging/AddTagDialog.js\":\"6f0812ced5ff0d7d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"9263864595c9c6c1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-tagging/TagNameIssueHint.js\":\"9e70e1dcb158dbff\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-tagging/addTagAction.js\":\"d9ef386485bc1d02\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-tagging/appendTag.js\":\"df315d55cb1d8f61\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-tagging/config.js\":\"ffd7c63f115d4f03\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-tagging/dataExtension.js\":\"49aac25f426099f3\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-tagging/index.js\":\"f53d0e4358849618\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/block-tagging/propertyEditorOverride.js\":\"7cf47409706f78cc\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/breadcrumbs/BreadcrumbList.js\":\"704d0d78d8407c3d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"ae823f6651779b5f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/breadcrumbs/Breadcrumbs.js\":\"13f975e2d80ecf12\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"e11a0d4477cdb41e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"5d4ea8cf07383663\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/breadcrumbs/index.js\":\"f64e239713288e3c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"1169ee59444d1f71\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/character-counter/CharacterCountItem.js\":\"efa21925ddd00aec\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/character-counter/ProfilePropertyEditor.js\":\"a21602e3ae41fe4e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/character-counter/actions.js\":\"387cd98ab19e47e6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/character-counter/blockType.js\":\"29b68b8cc7f16319\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/character-counter/charCount.js\":\"7c4ec8ead2e22227\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/character-counter/dataExtension.js\":\"54c599b07ce93bcd\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/character-counter/index.js\":\"e64f2b05b72c439e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/character-counter/profiles.js\":\"0ff053c32f4c8053\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/character-counter/properties.js\":\"c9c90e3067b60051\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/character-counter/subtree.js\":\"0262daa21f59b202\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/character-counter/textCounts.js\":\"e878fa067975eded\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/colemak-keybindings/index.js\":\"41463475380b7f53\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/command-palette/CommandPalette.js\":\"1f011f88d94017dd\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/command-palette/HeaderItem.js\":\"9af9afe9dbd19983\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/command-palette/context.js\":\"5497948f00e0de52\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/command-palette/index.js\":\"fe2256640a2cc08a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/command-palette/selection.js\":\"d00dcdc79d2561b5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/command-palette/toggleStore.js\":\"c5328c43866897f8\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/command-palette/useCommandPaletteActions.js\":\"02a66ff55b8fbddd\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/contributors/ContributorBadges.js\":\"0fb037602abe240a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/contributors/ProfilePicture.js\":\"b201579f264a53e4\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/contributors/author.js\":\"58ec2d694d73e613\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/contributors/codeMirrorExtensions.js\":\"6f08afda78395a74\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/contributors/dataExtension.js\":\"4aa3797d456f086c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/contributors/index.js\":\"b53c55cdbd0628e9\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/contributors/mentionAutocomplete.js\":\"8cb737c6f314bc6e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/contributors/processor.js\":\"833982ead546e35c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/contributors/profiles.js\":\"b7dc580a8bc01340\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/contributors/queries.js\":\"52d4a3c0401683b5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/contributors/schema.js\":\"bb48acdfccc5c335\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/contributors/useCommentAuthor.js\":\"16dbc948f90c03f6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"03c236d1aad8f0ba\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/cursor-follows-scroll/followOrigin.js\":\"74667140f2ba3f4e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/cursor-follows-scroll/index.js\":\"c1cf4d686b8a6234\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"f2dc0a5c04020490\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"6bcd6284a58c9810\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/CalendarGrid.js\":\"6f0c2925810a564a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/DailyNotePicker.js\":\"08f4b5f3025946ca\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"f82377f20d09d0dd\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/DateNavDecorator.js\":\"ffda468d94844520\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/DateScrubOverlay.js\":\"56f59011f0d1e911\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/DayPropertyControl.js\":\"d074d786c6b3fb4b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/DayValueReferenceControl.js\":\"c405726c1b340f90\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/HeaderItem.js\":\"5d00187fa68c3f25\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/ReschedulePicker.js\":\"9f4784599f3fa0cd\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/SpreadDatesDialog.js\":\"e9bfe1a871b8922b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/actions.js\":\"6f679a4dff7fb5f9\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/blockDateAdapter.js\":\"73cee73ee6aff446\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/calendar.js\":\"e4c2b2db5299312b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/dailyNotes.js\":\"8ceceb20dfc69aaa\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/dataExtension.js\":\"a3b6504b7b783e50\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/dateScrubActions.js\":\"af0549092be334ca\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/dateScrubGesture.js\":\"f8e14ea4d8a76ee1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/dateScrubGestureActions.js\":\"0071004172888ac4\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/dateScrubRecognizer.js\":\"c91d1e76519b8c81\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/dayProperty.js\":\"0dae8f9d0e015fda\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"33102ebb9f0b0feb\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/deletionGuard.js\":\"b318986ba1223384\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/dueQuery.js\":\"f9afa5b9f737f1b1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/index.js\":\"1e7a0846a0694ae6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/landing.js\":\"2ad9acea68d8e4fa\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/localSchema.js\":\"f497f188cf0b75da\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/referenceDateAdapter.js\":\"7eb8fcf184446952\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/rescheduleAction.js\":\"5bab5f43fb387465\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/schema.js\":\"04e02f80ae1acadd\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/spreadBlockDates.js\":\"ee4798c35d88a5fd\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/spreadDatesAction.js\":\"d1e1a73ef05f8bd6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/today.js\":\"2f37b4d24e1efa8a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"16a1dfb6e6ad96a1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"5877c59ef88de486\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/data-integrity/audit.js\":\"78eeb438d4814521\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/data-integrity/auditAction.js\":\"a2e6723c457c53a1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/data-integrity/auditRanges.js\":\"1f4aaf7b6b07bfbf\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/data-integrity/diagnosticsSource.js\":\"10eddc23732ceb87\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/data-integrity/divergenceScan.js\":\"1093c85017bb175a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/data-integrity/index.js\":\"3a75ed8906109279\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/data-integrity/propertyChildrenChecks.js\":\"545e618ac10b115e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/data-integrity/referencesMirror.js\":\"d2ff2da35dd58626\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/data-integrity/rowJson.js\":\"d488fbcd88871c48\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/data-integrity/schedule.js\":\"7341a10b928f17ea\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/data-integrity/store.js\":\"6e9088c405eace67\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-maintenance/action.js\":\"fe49f999193ae64f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-maintenance/index.js\":\"baa61ad7ffa5ba76\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-maintenance/plugin.js\":\"865344d197401dd1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"5c418a9220bf2a90\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-mirror/actions.js\":\"a16af28e898d9761\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-mirror/changeMarker.js\":\"2cc1006c68c034c6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-mirror/diagnostics.js\":\"5a18c5598d823e7c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-mirror/fileSystemAccess.js\":\"464684801d8c063e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-mirror/filenames.js\":\"d68daa101de7d667\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-mirror/index.js\":\"5350a34e55769314\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-mirror/mirror.js\":\"02a74aa22224612f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-mirror/runLock.js\":\"f424ade50c1c3404\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-mirror/runtimeHealth.js\":\"2ee46b2077a79299\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-mirror/schedule.js\":\"d95e5bc4fc396cad\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/db-mirror/store.js\":\"1c3ba49b345b9ef8\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/default-themes/index.js\":\"f8ca0380d89060ee\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/default-themes/themes.js\":\"9ba8ea42b675d6bf\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/diagnostics/facet.js\":\"fce0e799aff32fd5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/diagnostics/useDiagnostics.js\":\"5930aa9172b7f228\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extension-prompts/dismissals.js\":\"747bef965a31eb3d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extension-prompts/index.js\":\"1b45679e811a4d99\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extension-prompts/status.js\":\"5100dd7723d77c5c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extension-prompts/store.js\":\"54c54903d1c130ad\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"22923bffde20d7e7\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extensions-settings/ExtensionsSettings.js\":\"b376a87f0fae9e09\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extensions-settings/actions.js\":\"8e48f95b3e218854\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extensions-settings/config.js\":\"ba63a29285abfd14\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extensions-settings/dataExtension.js\":\"38f3d16b78b8d52e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extensions-settings/effect.js\":\"1d32c24ad9c49ecd\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extensions-settings/index.js\":\"551c8a45ef7c2f44\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extensions-settings/propertyEditorOverride.js\":\"94ac9fe63ffa16d2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extensions-settings/useToggleTree.js\":\"4190d67f8eec595d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extract-type/ExtractTypeDialog.js\":\"1055eaf20b8f8461\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"919653271541ae5a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extract-type/PropertyShapePicker.js\":\"17ef95c586c2dbc0\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extract-type/action.js\":\"e024a5db0f1cd5ef\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/extract-type/index.js\":\"8923a74b8acbc594\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/find-replace/FindReplaceDialog.js\":\"9cb35ee3d2b49dd9\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/find-replace/HeaderItem.js\":\"bdce3a0e571ff657\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/find-replace/dataExtension.js\":\"70fc762018a922fd\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/find-replace/index.js\":\"afe99034c075a826\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/find-replace/search.js\":\"310849ab55cd87b8\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/find-replace/toggleStore.js\":\"8385c9e7b8aa41d1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/LocationPropertyEditor.js\":\"01499227ded8bada\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/MapView.js\":\"d7556852569f4ba2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/blockTypes.js\":\"98b8d3c3ed667223\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/codeMirrorExtensions.js\":\"caac994f61ef3c26\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/createOrFindPlace.js\":\"41aae0a69d3d161a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/currentLocation.js\":\"18ea793350697a74\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/dataExtension.js\":\"d6f69b720875d4cb\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/geoContentDecorator.js\":\"01dbf2f7702b74da\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/googlePlacesClient.js\":\"8efebb247213d194\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/index.js\":\"1f79a14904aa7031\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/locationsPage.js\":\"b36e07ace335c035\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/mapViewport.js\":\"1a4d1f1d7c56763c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/pickCurrentLocation.js\":\"7f6ab94274e76b1a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/placeAutocomplete.js\":\"34b2d58b3aba630f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/placeNameCollision.js\":\"3cd30ec7e799aa33\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/properties.js\":\"d41e5ad3bbe35bce\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/propertyEditorOverrides.js\":\"bf77598b4560c627\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/query.js\":\"f95301a98c192f5f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/geo/usePlaceSearch.js\":\"e9b7963e46acd57c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"5267b386fa3742ab\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"fed3df1cd5466a29\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"798124701069c2bd\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/grouped-backlinks/config.js\":\"a6bc880a4b7b3fc8\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/grouped-backlinks/dataExtension.js\":\"85f84d407b8b183d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/grouped-backlinks/facet.js\":\"c6a7bc3847ae629e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/grouped-backlinks/grouping.js\":\"4ce1b13470fb2ff1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/grouped-backlinks/index.js\":\"a12f749d713961c9\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"5c8096bd81783b74\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/grouped-backlinks/query.js\":\"5a13b323df04e73f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/grouped-backlinks/resolveConfig.js\":\"7d77f999ce14b4c6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"419a04996524d014\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"02ead1ba2297eecf\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/html-document/HtmlDocumentContent.js\":\"1b276b26d48f0b56\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/html-document/HtmlFrame.js\":\"a758fb189ede7e42\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/html-document/actions.js\":\"d09a518c8eac85bc\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/html-document/blockType.js\":\"e6d1afee8c6a0a79\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/html-document/confirmRunScripts.js\":\"97ca58b587f6ecdc\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/html-document/dataExtension.js\":\"e1785d997b9bfaa5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/html-document/frameAnnotations.js\":\"444cdcaab9119275\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/html-document/frameDocument.js\":\"923f8719f71082eb\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/html-document/frameTheme.js\":\"0002d637712ab3be\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/html-document/index.js\":\"1accd2efb248bebf\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/html-document/scriptConsent.js\":\"5c3856808bcdeccf\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/html-document/sourceMap.js\":\"cf8d94db56a46def\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/html-document/useDocumentScripts.js\":\"ca77941dc329334d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/interaction-metrics/index.js\":\"6bb9d1d0574612ff\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/interaction-metrics/record.js\":\"17f3adb228eaa6fe\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/interaction-metrics/recordStore.js\":\"e7d9398df40f9091\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/interaction-metrics/responsiveness.js\":\"2c8f637add136382\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/interaction-metrics/schedule.js\":\"e66f8a8bddaef265\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/interaction-metrics/sessionContext.js\":\"f2eafe3d3baa1edc\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"221939fdc2052dec\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"4460e41aec65a2b6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/keybindings-settings/actions.js\":\"a3b35230416c1a95\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/keybindings-settings/config.js\":\"d1ca3b280db7c6dc\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/keybindings-settings/dataExtension.js\":\"0f656c1364fa3465\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/keybindings-settings/effect.js\":\"b543e7fbc1eb282a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/keybindings-settings/index.js\":\"2924c82f651c19b7\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/keybindings-settings/keyCapture.js\":\"db13d92a3d6880f2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/keybindings-settings/overrideStore.js\":\"90797bcb4fcb3502\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"50ef55fcb7cf6e43\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/left-sidebar/HeaderItem.js\":\"4bce18025aebeee6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/left-sidebar/LeftSidebar.js\":\"b7162910dc2c9a02\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/left-sidebar/actions.js\":\"99fe29d4deddee27\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/left-sidebar/facet.js\":\"d438bca92a4d2190\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/left-sidebar/index.js\":\"66016ff90e3d4307\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/left-sidebar/shortcuts.js\":\"e5e5db3fd88fb748\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/left-sidebar/toggleStore.js\":\"ae21564def46788f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/merge-blocks/MergePicker.js\":\"69b527c8d634bbe8\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/merge-blocks/index.js\":\"079fcf0beaedaa98\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/merge-blocks/mergeAction.js\":\"53d07cd5ac1981f9\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/merge-blocks/strategy.js\":\"454f83a41c4949e1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/mobile-bottom-nav/Button.js\":\"de573e1dfa5f0507\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"ea54328e5adcc094\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/mobile-bottom-nav/defaultItems.js\":\"215c0cbee29f4945\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/mobile-bottom-nav/facet.js\":\"5105c6435c89c80b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/mobile-bottom-nav/index.js\":\"7230e10127661050\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"608c0935fe6a312a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/mobile-keyboard-toolbar/actions.js\":\"98c45bb87696c64e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"f61d5f56ea72b90e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/mobile-keyboard-toolbar/facet.js\":\"033b55137242cd20\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/mobile-keyboard-toolbar/index.js\":\"57b3a6830c2455f7\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/move-blocks/MoveDestinationPicker.js\":\"b55530077917d1ab\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/move-blocks/blockSubtreeMembership.js\":\"2f9d11973856f741\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/move-blocks/contextMenuItem.js\":\"6da7325e60a75221\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/move-blocks/index.js\":\"d51b81cbd3638e59\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/move-blocks/moveAction.js\":\"6d3eb20369fd9d42\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/move-blocks/moveBlocks.js\":\"3661c0cd4a045a02\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/move-blocks/selectionAfterMove.js\":\"b18e2c347c431b25\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/onboarding/TutorialBanner.js\":\"1ab0514db470d751\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/onboarding/action.js\":\"3c6927dce027554f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/onboarding/bannerDismissal.js\":\"5c1acf0cfe0586ea\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/onboarding/documents/cheatSheet.js\":\"fa242dac0ad52f1d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/onboarding/index.js\":\"f80c9942375549c2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/onboarding/keys.js\":\"b14ca400596a4450\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/onboarding/landing.js\":\"c2250c2e922ae91a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/onboarding/outline.js\":\"997de82abe0a0f60\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/onboarding/seed.js\":\"84dfa39b4a748e77\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/perf-monitor/PerfTrendDialog.js\":\"222479d19b212741\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/perf-monitor/analyze.js\":\"edae2b0fa20ac273\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/perf-monitor/diagnosticsSource.js\":\"7cc9f6940b6e146e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/perf-monitor/index.js\":\"92fa55e11c3ec14b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/perf-monitor/load.js\":\"7b3dbaeb048f9dca\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/perf-monitor/monitorRun.js\":\"c7dd330970e09cfa\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/perf-monitor/schedule.js\":\"068dfe98dcf29cdd\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/perf-monitor/series.js\":\"6c660559a2d4ae6d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/perf-monitor/store.js\":\"a44279123e3623ce\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/perf-monitor/trendAction.js\":\"8b218cd77947a56e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/perf-monitor/verdict.js\":\"946ab9fc6d7e18fb\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/plain-outliner/clickToEditAction.js\":\"f9b7416bd038ff83\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/plain-outliner/index.js\":\"88e1aff9c500c95e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/plain-outliner/interactions.js\":\"4cac41918d183b6f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"c173dbe92ab92e7c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/properties-migration/MigrationGate.js\":\"6fad356a7fb1f780\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/properties-migration/MigrationGateDialog.js\":\"cc6b996eeea4be6c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/properties-migration/action.js\":\"77b3479e846bc956\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/properties-migration/index.js\":\"58474f2b03129360\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/properties-migration/localRunMessage.js\":\"eb7b2553bf9d1c84\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/properties-migration/plugin.js\":\"ed88e6f0137edbe1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/properties-migration/progressReport.js\":\"e1e2457fbc5eac1b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/properties-migration/sweepProgress.js\":\"47ea32b6a1c3ef25\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/property-rows/FieldRowRenderer.js\":\"0299533b7cc7aba6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/property-rows/ValueRowRenderer.js\":\"f78d91a818d74ea5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/property-rows/actions.js\":\"e6d3760edb970fcd\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/property-rows/autocomplete.js\":\"c800f0fcd2cffa1d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/property-rows/fieldRow.js\":\"fa6e265006357815\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/property-rows/index.js\":\"7509476d1a6d4408\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/property-rows/referenceWarning.js\":\"9fbc454f6079c645\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/property-rows/valueAutocomplete.js\":\"589b6189be115ae0\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/property-rows/valueSchema.js\":\"ee13bb8034ae0204\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/quick-find/HeaderItem.js\":\"5e3f7ab0b2a25685\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/quick-find/QuickFind.js\":\"a57595a708decb67\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/quick-find/index.js\":\"9ebff1bfaf54f667\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/quick-find/recents.js\":\"c83e921a2268c236\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/quick-find/resultItems.js\":\"f6b351d513733e06\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/quick-find/selection.js\":\"c98ae8282550270f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/quick-find/toggleStore.js\":\"8e088840936f77d2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/recents/HeaderItem.js\":\"d71f30d11a9a51cf\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/recents/RecentsPageBlockRenderer.js\":\"376b1cec382f0be4\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/recents/grouping.js\":\"2a086278e0a8c44a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/recents/index.js\":\"48125d3fd9665125\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/recents/target.js\":\"5166077f44e259e2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/codeMirrorExtensions.js\":\"f07474cea7ce375e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/contentPrefill.js\":\"d4b630246bfbcf88\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/dataExtension.js\":\"1459af4de62d56f1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/index.js\":\"3cc82253846e7a0d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"f6dec4483c9c8e38\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/invalidation.js\":\"b9a6b239fdab8b0f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/localSchema.js\":\"8d2f2dba6a02ea3b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/markdown/blockrefs/index.js\":\"dd3d253e388a445a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"8022c3428f23d20d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/markdown/index.js\":\"a3d78f4ee3fcaf22\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/markdown/referenceNode.js\":\"b3f1b7bde753e262\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/markdown/remark-reference-occurrences.js\":\"ddb5c4c4af917591\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"464fc615bc18f279\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/markdown/wikilinks/index.js\":\"b0e18ad1fdb726fb\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"809ecb5ca77fe62c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"d0a0c071785b7551\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/mergeRetargetProcessor.js\":\"ece30dc84bf5741b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/parseFence.js\":\"609cdf00bb317131\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/referenceParser.js\":\"2bd8964b07cb112e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/referenceProjection.js\":\"64b31a1d97556b70\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/referencesProcessor.js\":\"a275a219efb90c71\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/renameProcessor.js\":\"d24d36259f6f1afa\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/references/spanReplacement.js\":\"6325695f3bcd67e9\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/rich-paste/htmlToOutline.js\":\"dfa84cf5296793be\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/rich-paste/index.js\":\"0bb3ffe91e33a1f4\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/rich-paste/normalizeClipboardDom.js\":\"262664b3555deb26\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/rich-paste/pasteDecision.js\":\"f5fc2911d3332ede\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/action.js\":\"59e7b1df3f47d512\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/blockIds.js\":\"bc5da3ce3f53f05a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/content.js\":\"e2e18d41651e82d9\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/effect.js\":\"1162399761aa5a9a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/ids.js\":\"13a1cd9ab3a8707f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/import.js\":\"5c2363be9952d7d1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/index.js\":\"de7b0e1fd7d0e321\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/plan.js\":\"addc2de3b29895da\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/plugin.js\":\"6813d16e852e3a0e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/promotion.js\":\"04795ead90fb8ef8\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/properties.js\":\"3ae031356774a0f7\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/references.js\":\"187ef443c7dea6ab\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/report.js\":\"24f003bab410d739\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/roamMemo.js\":\"c71d2df8fb67de70\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/runtime.js\":\"371abdd4f9088c9b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/schemaReconciliation.js\":\"f7899ae902cb50c0\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/srsMarkers.js\":\"5e7e9e7e0ae40228\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/todo.js\":\"dea052df38d24db0\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/typeCandidates.js\":\"070113e9de5e6a5e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/roam-import/types.js\":\"f3a1a3b675e51200\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/search-health/index.js\":\"88c05f43ec4a19a1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/search-health/store.js\":\"3a29e8059a68f5d8\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/shortcut-help/HeaderItem.js\":\"8b0c796277e879f9\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"919bba8f5e8c4e12\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/shortcut-help/index.js\":\"5fc6a892dc225f57\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/shortcut-help/model.js\":\"2ad9bfd37ade9c6f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/shortcut-help/toggleStore.js\":\"5f6ede4c476885a2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/shortcut-help/useKeyInspector.js\":\"839120d6f009c391\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"fd0ced5002e0d221\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/spatial-navigation/ShellDecorator.js\":\"63d26a514edb5d9a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/spatial-navigation/actions.js\":\"ef69ecf12878cdb1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/spatial-navigation/exclusionsFacet.js\":\"f95c3d4618ae637d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/spatial-navigation/index.js\":\"8d4c7d92a84f7203\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/spatial-navigation/shell.js\":\"4265ba8b62147981\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/spatial-navigation/surface.js\":\"c5143191fd35c220\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/spatial-navigation/walker.js\":\"213f50c1f04419be\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-rescheduling/RescheduleToast.js\":\"73b7ce6b7b629d1c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-rescheduling/dataExtension.js\":\"e8add5a8d079032e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-rescheduling/index.js\":\"516cbf41b05451a5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-rescheduling/indicator.js\":\"ac95575d6be3d4bc\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-rescheduling/moveSrsState.js\":\"dd73965e14ff0e8b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"e698caf491187b9a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-rescheduling/scheduler.js\":\"8526085410586fc9\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-rescheduling/schema.js\":\"a0dfd51eedad76e6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"45e4e177142ef062\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-rescheduling/srsClipboard.js\":\"6c302bf1ff0a3af3\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"cb5d1fccb24448f0\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/DailyNoteReviewHint.js\":\"8c1593bfeb4bc57c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/DeckPicker.js\":\"116fe863b7a805e3\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/ReviewControls.js\":\"89f19350f23afbaa\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/ReviewDeckRenderer.js\":\"0610298a5ecc58f8\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/ReviewSession.js\":\"00b0c6f46679a6d6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/actions.js\":\"63b15afc39f47804\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/archive.js\":\"98ac4d438f8fdbbe\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/dataExtension.js\":\"5eec79db5301e5dc\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/deck.js\":\"fa15b4752acc62eb\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/dueQuery.js\":\"b7e253a86fb53d11\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/gradeDecision.js\":\"1aa9fa07164ebcc1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/index.js\":\"121727bff51bacf7\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/keyHints.js\":\"2c4219cbf9711283\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/reviewCardLayout.js\":\"95e2f5f9692d123e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/reviewProgress.js\":\"fa8dcddb9916f688\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/schema.js\":\"431b5fb5cce7097f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/srs-review/useDueCards.js\":\"1a7fd692559e317b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/startup-metrics/index.js\":\"3826d342d4fbe96a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/startup-metrics/record.js\":\"37e4e1a1c917ed02\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/storage-persistence/index.js\":\"208d2a16f57e900c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/storage-persistence/persistenceStatus.js\":\"8b0e151f12488cc0\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/storage-persistence/requestAction.js\":\"d6cc200eb276385e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/supertags/TypeChipsDecorator.js\":\"848df14875a38ceb\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/supertags/codeMirrorExtensions.js\":\"d966e3551acf1e7e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/supertags/index.js\":\"c37ac54e0441f96f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/supertags/typeAutocomplete.js\":\"23b274daf60e2209\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"8f0c4f864aba3f78\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/swipe-quick-actions/actions.js\":\"c79dd18bbd7a6707\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/swipe-quick-actions/anchor.js\":\"d5f49ab6e4bc401b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/swipe-quick-actions/events.js\":\"f781b9f202cd874e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/swipe-quick-actions/gestureActions.js\":\"1037793fd496b353\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/swipe-quick-actions/index.js\":\"ef96abe38789083e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"322f28fd5bfdffbc\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/sync-metrics/collect.js\":\"8871b8802f28ecba\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/sync-metrics/index.js\":\"0c48ed444e3ef92f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/sync-metrics/record.js\":\"16acc249a7b261d3\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/system-status/RejectionDialog.js\":\"98959e9027502208\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/system-status/SystemStatusHeaderItem.js\":\"bb48a943026e3d6c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/system-status/index.js\":\"28c08d17a94cedc4\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/system-status/model.js\":\"813b685382a33055\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/system-status/queueCounts.js\":\"753d08f63552b028\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/system-status/rejectedHelpers.js\":\"8d4e20dd7c72c13b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/system-status/rematerializeAction.js\":\"caa15334d6a48506\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/system-status/useHysteresis.js\":\"9b691874c5d59c5c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/ColumnHeaders.js\":\"82a0127900d81158\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/QueryUi.js\":\"23af0e4dee4077fb\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/TableLayout.js\":\"7353eda15d78ca56\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/actions.js\":\"0681a98020529e1d\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/cellEdits.js\":\"b2c08260ee37c58f\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/childrenViews.js\":\"614c831dc94738e0\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/columns.js\":\"5a9d7e2b8a2cb98c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/controller.js\":\"f3d33a0aee644087\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/convert.js\":\"bb507ba19f219f43\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/dataExtension.js\":\"bad6fa83559fa9c2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/index.js\":\"57858475d900a178\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/keys.js\":\"ab455a4bf7136f1e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/model.js\":\"61bb6e29f9c13f56\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/query/QueryText.js\":\"59788211c47aeb5b\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/query/backfill.js\":\"abc3d9640333cde8\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/query/completion.js\":\"4f768fb1f7fc64e7\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/query/format.js\":\"96767d7a11240163\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/query/parse.js\":\"45697a8b503d0298\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/query/queryValue.js\":\"812dddbecae617b6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/query/registrations.js\":\"6d9dcf257e8f9d17\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/query/source.js\":\"fbbc01ed774f4fb1\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/registry.js\":\"e6c5e1cd3c4dfd4a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/rowGutter.js\":\"690cebbad2f3d1ba\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/rowVerbs.js\":\"4aa7c801fdcc0d14\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/schema.js\":\"567e4cc3aeea1ca9\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/tables/sort.js\":\"7dd7be8114e785fe\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/theme-toggle/effect.js\":\"268243b0274ec033\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/theme-toggle/index.js\":\"ad50fa8a5a7e85f5\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/theme-toggle/theme.js\":\"6b9bdebcdc1d435a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/todo/actions.js\":\"1082c2924376973c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/todo/dataExtension.js\":\"7261683ba3ed37f2\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/todo/index.js\":\"7cb52ea907e56789\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/todo/schema.js\":\"fa880b95836e6767\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/touch-selection/TouchSelectionLayer.js\":\"ce5b7093a1d4c6a4\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/touch-selection/actions.js\":\"38b5ba98aadfea5e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/touch-selection/defaultItems.js\":\"05948afb5c8bcb1a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/touch-selection/facet.js\":\"237fd7de2e9c7659\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/touch-selection/holdRecognizer.js\":\"f1268ccfa49d57ea\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/touch-selection/index.js\":\"779e12cf33d871ee\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/update-indicator/UpdateIndicator.js\":\"e5d4def965cd242c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/update-indicator/index.js\":\"7577b1e8dfb7842a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/update-indicator/loadTimes.js\":\"7a31ff7bf0ce401c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/video-player/VideoNotesRenderer.js\":\"462fa7fe24673644\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/video-player/VideoPlayerRenderer.js\":\"fbec8a5946d0269a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/video-player/VideoTimeStamp.js\":\"8b6bd8f2663e5244\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/video-player/actions.js\":\"d757e5a60d4e8e61\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/video-player/index.js\":\"f1b7537d65f7a59a\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/video-player/markdown.js\":\"6ad17d3c1ff666ad\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/video-player/notes.js\":\"e364774a0e6bf39c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/video-player/registry.js\":\"03ef5789ebb45d08\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/video-player/remark-timestamps.js\":\"36f86825fd6ff7d6\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/video-player/view.js\":\"443d98588e008362\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/vim-link-hints/LinkHints.js\":\"d7ae7a8ea0337715\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/vim-link-hints/index.js\":\"81845d45182f5790\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/vim-link-hints/model.js\":\"a091068a405c435e\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/vim-link-hints/settings.js\":\"b3e8cd6fb95111d9\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/vim-normal-mode/actions.js\":\"46d163717d13d40c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/vim-normal-mode/index.js\":\"aecbe7a355369402\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/vim-normal-mode/interactions.js\":\"7e3b55c3eb4bf09c\",\"/knowledge-medium/pr-preview/pr-1938/src/plugins/workspace-header/index.js\":\"74ebeb8e7cd24c70\",\"/knowledge-medium/pr-preview/pr-1938/src/registerServiceWorker.js\":\"c394c58e5dcb48a3\",\"/knowledge-medium/pr-preview/pr-1938/src/requestPersistentStorage.js\":\"c63b1f61f0d0651b\",\"/knowledge-medium/pr-preview/pr-1938/src/services/authRequestDeadline.js\":\"5d0164cacbcbe0f1\",\"/knowledge-medium/pr-preview/pr-1938/src/services/authStorage.js\":\"6bbd52caf56ba2c8\",\"/knowledge-medium/pr-preview/pr-1938/src/services/powersync.js\":\"fbe2082f68e11197\",\"/knowledge-medium/pr-preview/pr-1938/src/services/supabase.js\":\"7542bc25ae0f6c01\",\"/knowledge-medium/pr-preview/pr-1938/src/services/uploadErrorClassifier.js\":\"e0cb88984a95a32d\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/ActiveContexts.js\":\"15d69bee19beb784\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/HotkeyReconciler.js\":\"6c0fb96093a83c12\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/WipeLocalDataDialog.js\":\"d6949bedf762b48d\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/actionDispatch.js\":\"8717f4911b2aa043\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/actionKeyHints.js\":\"91aa5387da9f0442\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/actionRefItems.js\":\"4041b3f1ad940293\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/applyKeybindingOverrides.js\":\"0110943db69cf4d7\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/blockActions.js\":\"5d53c9d0ced44881\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/blockMergeGesture.js\":\"a0521f1069d8e0e0\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/canonicalizeChord.js\":\"6a8079cb604c0750\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/defaultContexts.js\":\"dfcb60c06b152ba4\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/defaultShortcuts.js\":\"aa4bbb251dbdf6a3\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/effectiveActions.js\":\"4e31c710cfb66776\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/formatChord.js\":\"d3721c8407d80fa4\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/gestureAction.js\":\"1b2353d70dde2568\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/gestureBinding.js\":\"b37e923477efceb9\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/holdRegistry.js\":\"45342aa1cd2de0bc\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/keybindingConflicts.js\":\"2e7fba5ed6fa5135\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/keybindingOverrides.js\":\"be55fe8d96d0eb48\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/pointerAction.js\":\"e8a28a185a34b392\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/resolve.js\":\"d939a39ad37376cd\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/runAction.js\":\"f9fbd42dac6b68c3\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/sequenceMatcher.js\":\"4f4b9b08a4c6b645\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/types.js\":\"3eda7470dec57dc6\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/useActionContext.js\":\"e9af8454b0f9d9f5\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/useActionDiscovery.js\":\"86e14ee359fcb882\",\"/knowledge-medium/pr-preview/pr-1938/src/shortcuts/utils.js\":\"2d611668dea558c3\",\"/knowledge-medium/pr-preview/pr-1938/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1938/src/sw/bootStore.js\":\"0421e256ee053558\",\"/knowledge-medium/pr-preview/pr-1938/src/sw/previewDatabases.js\":\"54afc49e74718a32\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/byteTransform.js\":\"be314f6fae98b1b7\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/attachmentCleaner.js\":\"872f4480ecd7a21a\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/bundle/attachmentParts.js\":\"fc99659081b9f24b\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/bundle/bundleParts.js\":\"3cd6f63211f1c4f0\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/bundle/bundleRecord.js\":\"d9730a18c8b183a8\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/bundle/manifest.js\":\"6c7cfcea5685df1e\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/bundle/takeBundle.js\":\"20752a965564eae1\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/bundle/verifyBundle.js\":\"b56cc75404d2b071\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/cleaningStage.js\":\"2320208f41dc75ec\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/conversionKey.js\":\"7e50a67b0052295f\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/conversionServer.js\":\"17ef5fbc9758ae6b\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/flip.js\":\"4a6d282aca57837c\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/flipAttempts.js\":\"a047b7f017e68a7c\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/pages.js\":\"6ff59149b290e883\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/preflight.js\":\"0d69afd90dfa94c0\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/reseal.js\":\"671f1f64eebbb5bc\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/runConversion.js\":\"d06613a3afa8350c\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/runLock.js\":\"b4aed3c1c17f628f\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/sealing.js\":\"24a418e97e02a991\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/sealingStage.js\":\"0fc3dabebb0554ba\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/stage.js\":\"8b12cf27eb4571d9\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/conversion/verifyReseal.js\":\"b9e159aa46ad204f\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/crypto/aad.js\":\"ab98ac7c93f2eb7c\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/crypto/aead.js\":\"f17ef6e88a104a6e\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/crypto/base32.js\":\"d810f1a7ab29571f\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/crypto/base64url.js\":\"3e997f20ad43e062\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/crypto/binaryEnvelope.js\":\"e20b7e074cda754e\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/crypto/byteAead.js\":\"82cf22934f46ce12\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/crypto/canary.js\":\"2fd1dd452ea1a546\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/crypto/contentHash.js\":\"339b9dc9ef0096e2\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/crypto/contentKey.js\":\"304737096277cf6a\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/crypto/derivedIdNamespace.js\":\"76e1dd99ba860d03\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/crypto/envelope.js\":\"617a34283acb9a12\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/crypto/hex.js\":\"152eaab1a01158d5\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/crypto/sha256Hex.js\":\"721d77d3ad8cba75\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/crypto/workspaceKey.js\":\"029ea1a218874df0\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/keys/conversionState.js\":\"23e409689d5dd6ef\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/keys/flows/createEncryptedWorkspace.js\":\"dcbb0760a8ef42ec\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/keys/flows/pastedKey.js\":\"0b5ee016d25190d7\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"360fbe45295a1b22\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/keys/flows/upgradeWorkspacePin.js\":\"72c70b08de682c17\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/keys/keyStore.js\":\"b3815f161ebe44b1\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/keys/mintWorkspaceKey.js\":\"d389b162fdd79d2c\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/keys/modePin.js\":\"a80ace76b47c8a8f\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/keys/openWorkspaceKeys.js\":\"27a70d1e57d1bbf2\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/keys/resolveWorkspaceEntry.js\":\"c916a222f8d7c0fa\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/keys/resolver.js\":\"7d8ea9482b2d5592\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/keys/workspaceAccess.js\":\"53aa73d9c697884b\",\"/knowledge-medium/pr-preview/pr-1938/src/sync/transform.js\":\"04df3ee91a803051\",\"/knowledge-medium/pr-preview/pr-1938/src/themeBootDefaults.js\":\"7bc874c4f7ba3828\",\"/knowledge-medium/pr-preview/pr-1938/src/types.js\":\"662a9fa544aeb2f9\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/ClientLocalSettings.js\":\"218a1c807866d883\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/abortableSleep.js\":\"190e295f9d10cce2\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/array.js\":\"38f13efef57bc73a\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/backlinkAutocomplete.js\":\"b0c15689af83ae62\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/blockCrumbs.js\":\"1cea65acf554cc87\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/blockrefAutocomplete.js\":\"687cb084f7144dc2\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/cadencedIdleJob.js\":\"020db42a5aec2e23\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/callbackSet.js\":\"7f36f739f6992611\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/clientId.js\":\"e0978c5a1b0565b4\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/codemirror.js\":\"11cbfe003ce18c7a\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/codemirrorCompletion.js\":\"b9a435a6e6562505\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/copy.js\":\"954bc159b3fe5b63\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/dailyPage.js\":\"20e718ebc187c81d\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/dbForensics.js\":\"73f867fe20500c88\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/dbForensicsHooks.js\":\"77e506ebf4ea38d0\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/deleteBlockThroughUi.js\":\"5dca7d72c9d0531c\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/dialogs.js\":\"fb6f5c61e0d92f75\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/dom.js\":\"2a57429740cc59e4\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/downloadBlob.js\":\"cd0815e722ac6df2\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/drawnWalk.js\":\"a141b1f644dac616\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/exportSqliteDb.js\":\"01af33c8a16f907f\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/fileSystemAccess.js\":\"87f9e119a4258ebc\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/flipSlide.js\":\"3fb1ebe89f4e9b83\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/fnv1a.js\":\"e88c731f3a0dd1c1\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/formatBytes.js\":\"e17398e37cb39a88\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/fuzzyRank.js\":\"224dfb7205617da4\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/idbKeyedStore.js\":\"79f44bfc7f1d2bcf\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/idleCallbackPolyfill.js\":\"39eea6a910414c18\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/keyboardAwareScroll.js\":\"b805052b2f9f6350\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/keyboardViewport.js\":\"c12373575f30d76d\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/lastWorkspace.js\":\"d0dbd049e54ccba3\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/layoutColumns.js\":\"d735d8f8d1e33cbc\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/layoutSessionDom.js\":\"8e5c1921ddc48767\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/layoutSessionId.js\":\"aa52dd32709cf538\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/linkClickGestures.js\":\"b03b40ccfe5a32ec\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/linkTargetAutocomplete.js\":\"090c76fcaf81b3a0\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/localDbCorruption.js\":\"7349f309e7557bd9\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/localDbRecovery.js\":\"14306e1c4b82af5c\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/markdownParser.js\":\"37b448766b236be1\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/memoize.js\":\"1b107fb82ee8eb08\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/nameFieldCommit.js\":\"574b8801c49a2bfd\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/nameList.js\":\"9cbd24b5db22c020\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/navigation.js\":\"e843d80c42132cd3\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/omnilinerNamespace.js\":\"e1070f3f704213ab\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/opfsPageScan.js\":\"6911494d4e83bbd6\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/panelClearance.js\":\"dd84a9e7073b6c0c\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/panelHistory.js\":\"002c2611975220b0\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/panelLanes.js\":\"c62d83f79876edb5\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/panelLayoutProjection.js\":\"42acefcd637e7390\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/panelScrollAnchor.js\":\"3602d32c1183423f\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/panelUrlFlags.js\":\"8a060e7300d6a143\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/platform.js\":\"291ae24195c22cfb\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/pluralize.js\":\"45ef05e9277e3bc0\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/propertyCreation.js\":\"2986edee2cd6071f\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/propertyNavigation.js\":\"33e2493ef3f7bedb\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/propertyValueContext.js\":\"cc72ebb373379c04\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/react.js\":\"6d2731dce4bdd54b\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/relativeDate.js\":\"ca5239046476f7b7\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/relativeTime.js\":\"64947d75a401d0b9\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/renderScope.js\":\"4372d85c8476d3f2\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/resolvedThenable.js\":\"829be171978a0c78\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/routing.js\":\"8c073809a3c7a800\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/safeMode.js\":\"d532f661f86790ad\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/scheduleIdle.js\":\"387b73244ddcc7e4\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/screenWakeLock.js\":\"6d4de605f0bf96b7\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/selection.js\":\"4f75cd0496b0ed1b\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/softKeyboardGrab.js\":\"cb98ce607b4d1be0\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/startupTimeline.js\":\"5f211526630747a8\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/state.js\":\"893ab9f0ac2db6f1\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/string.js\":\"dc5527f335d90761\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/surfaceZoom.js\":\"f454266d1f572238\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/time.js\":\"3d13228825f091e1\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/toast.js\":\"cc8921568bfb409b\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/toggleStore.js\":\"0a653901f8971623\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/untilStopped.js\":\"e2204eab131943cb\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/userActivity.js\":\"46f05a5215aef0a3\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/viewTransition.js\":\"ed1370b825bd86d0\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/viewport.js\":\"966723a3bc8e7a92\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/webLock.js\":\"7fcf82df36faacca\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/workspaceRecovery.js\":\"7129b546df6339bc\",\"/knowledge-medium/pr-preview/pr-1938/src/utils/workspaceSnapshotStore.js\":\"1c57b4a90c04b561\",\"/knowledge-medium/pr-preview/pr-1938/src/vendor/react-compiler-runtime.js\":\"71d7e1e4b643f154\",\"/knowledge-medium/pr-preview/pr-1938/src/vendor/react-dom-client.js\":\"c56f952455d1a289\",\"/knowledge-medium/pr-preview/pr-1938/src/vendor/react-dom-server-edge.js\":\"37dbb93721bbb29a\",\"/knowledge-medium/pr-preview/pr-1938/src/vendor/react-dom-server.js\":\"3542bb59cd5b48ee\",\"/knowledge-medium/pr-preview/pr-1938/src/vendor/react-dom-static-edge.js\":\"b19ed08b376479f6\",\"/knowledge-medium/pr-preview/pr-1938/src/vendor/react-dom-static.js\":\"c83896671c936a0c\",\"/knowledge-medium/pr-preview/pr-1938/src/vendor/react-dom-test-utils.js\":\"0f63546c6857f7a0\",\"/knowledge-medium/pr-preview/pr-1938/src/vendor/react-dom.js\":\"0b6a24ed53609d3c\",\"/knowledge-medium/pr-preview/pr-1938/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1938/src/vendor/react-jsx-runtime.js\":\"9a420f306a6f1825\",\"/knowledge-medium/pr-preview/pr-1938/src/vendor/react.js\":\"5f58a53f88a7872a\",\"/knowledge-medium/pr-preview/pr-1938/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1938/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1938/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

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
		buildId: "f10a5c224ce1-816d1608",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1941/\":\"829e0e46ebc68eea\",\"/knowledge-medium/pr-preview/pr-1941/index.html\":\"829e0e46ebc68eea\",\"/knowledge-medium/pr-preview/pr-1941/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1941/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1941/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1941/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1941/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1941/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1941/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1941/assets/FacadeVFS-DFuy8ge5.js\":\"2b0b305a848f91ff\",\"/knowledge-medium/pr-preview/pr-1941/assets/OPFSCoopSyncVFS-Ei4RtiCX.js\":\"6492069f901ace78\",\"/knowledge-medium/pr-preview/pr-1941/assets/OPFSWriteAheadVFS-C65NLisZ.js\":\"0569d30bfd531019\",\"/knowledge-medium/pr-preview/pr-1941/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1941/assets/wa-sqlite-DEr4ov9P.js\":\"3bd811088a7faaa3\",\"/knowledge-medium/pr-preview/pr-1941/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1941/assets/wa-sqlite-async-BK2ISvTq.js\":\"0b6de4674d978919\",\"/knowledge-medium/pr-preview/pr-1941/assets/worker-CbgHW88K.js\":\"048b2340aff8d326\",\"/knowledge-medium/pr-preview/pr-1941/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1941/chunks/app-CsBgQyI8.js\":\"78f88a66f8714ec0\",\"/knowledge-medium/pr-preview/pr-1941/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1941/index.js\":\"2e2aece95a0701bd\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1941/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1941/assets/AccessHandlePoolVFS-BrXJpVRC.js\":\"7644e4c82750c947\",\"/knowledge-medium/pr-preview/pr-1941/assets/IDBBatchAtomicVFS-DQFhM61d.js\":\"fb3d278dcb3c4cab\",\"/knowledge-medium/pr-preview/pr-1941/assets/MemoryVFS-BsU43ShQ.js\":\"04100e0a91eb0b74\",\"/knowledge-medium/pr-preview/pr-1941/assets/SimpleOpfsFileSystem-BCNbqp-2.js\":\"37b77b17d8154faf\",\"/knowledge-medium/pr-preview/pr-1941/assets/mc-wa-sqlite-BADScE2f.js\":\"8c37363205b905b4\",\"/knowledge-medium/pr-preview/pr-1941/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1941/assets/mc-wa-sqlite-async-BGnZhPAr.js\":\"917aa6bf2929a7f6\",\"/knowledge-medium/pr-preview/pr-1941/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1941/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1941/chunks/AccessHandlePoolVFS-DE5GZP0D.js\":\"0e00ae6470866d09\",\"/knowledge-medium/pr-preview/pr-1941/chunks/FacadeVFS-IOg2KoYu.js\":\"f2b1067821255fe5\",\"/knowledge-medium/pr-preview/pr-1941/chunks/IDBBatchAtomicVFS-gvDr_WHq.js\":\"f8f37dd986482244\",\"/knowledge-medium/pr-preview/pr-1941/chunks/MemoryVFS-6pQPvrzS.js\":\"8cb0ab3d03e32c25\",\"/knowledge-medium/pr-preview/pr-1941/chunks/OPFSCoopSyncVFS-DzyaQmXG.js\":\"8a035fbfb84edaf1\",\"/knowledge-medium/pr-preview/pr-1941/chunks/OPFSWriteAheadVFS-p4Nnq-Kk.js\":\"3155a4c56247184c\",\"/knowledge-medium/pr-preview/pr-1941/chunks/Preview-DsazDhbq.js\":\"0cedd7616a68cf83\",\"/knowledge-medium/pr-preview/pr-1941/chunks/SimpleOpfsFileSystem-BGjiQdhe.js\":\"c30394efc62ea01f\",\"/knowledge-medium/pr-preview/pr-1941/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1941/chunks/card-D0Ea12sh.js\":\"b906e1e858a00d45\",\"/knowledge-medium/pr-preview/pr-1941/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1941/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1941/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1941/chunks/dist-CtNnD5Gg.js\":\"14b01c260782dd02\",\"/knowledge-medium/pr-preview/pr-1941/chunks/freezeExtensionImports-BTT-4bLf.js\":\"29243780ae2ff735\",\"/knowledge-medium/pr-preview/pr-1941/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1941/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1941/chunks/mc-wa-sqlite-CkIk7LUU.js\":\"edb30351699aaa6c\",\"/knowledge-medium/pr-preview/pr-1941/chunks/mc-wa-sqlite-async-Bmdagnz6.js\":\"bb8b1d5cc614caf2\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-B9Ma7KIl.js\":\"76d412034825998a\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-CbNLDzhb.js\":\"5f414decf75fb6c6\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-CgAsg8x5.js\":\"99325e805d8ea94e\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-CkBWexHa.js\":\"7fb3676425c01853\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-CrMxou3B.js\":\"edccb12a08ed259e\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-DkkxGKrl.js\":\"e4cc812a37a7929a\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-DyX9zGpm.js\":\"c4be27ddaec0ffd7\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-dom-server-legacy.browser.production-cOaBy7GJ.js\":\"c6f256d99afb93fd\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-dom-server.browser.production-BWhuW-05.js\":\"171df94412cee42a\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-dom-server.edge.production-CJxyiG9k.js\":\"a9585657cf5e4f51\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-wmN_nxWt.js\":\"4b21facdd2eaf6bc\",\"/knowledge-medium/pr-preview/pr-1941/chunks/server.browser-DZlwht00.js\":\"4199552a6c102f57\",\"/knowledge-medium/pr-preview/pr-1941/chunks/textarea-BddImMCn.js\":\"4ad78f8834087eb9\",\"/knowledge-medium/pr-preview/pr-1941/chunks/ui-B9WBpjXD.js\":\"e2cad9ae8a7f9d54\",\"/knowledge-medium/pr-preview/pr-1941/chunks/wa-sqlite-W5HL3fm7.js\":\"59392c1339ef7dd3\",\"/knowledge-medium/pr-preview/pr-1941/chunks/wa-sqlite-async-Q_8B3L9v.js\":\"838d7dee725e778a\",\"/knowledge-medium/pr-preview/pr-1941/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1941/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1941/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1941/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1941/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1941/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1941/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1941/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1941/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1941/src/App.js\":\"1ca2c62c09c8747a\",\"/knowledge-medium/pr-preview/pr-1941/src/appUpdate.js\":\"889fe715b9efa649\",\"/knowledge-medium/pr-preview/pr-1941/src/appVersion.js\":\"db157bf743d4b8a3\",\"/knowledge-medium/pr-preview/pr-1941/src/bootstrap/initialLayout.js\":\"91ddf5bf43ba1716\",\"/knowledge-medium/pr-preview/pr-1941/src/bootstrap/openWorkspaceData.js\":\"061447994783aa48\",\"/knowledge-medium/pr-preview/pr-1941/src/bootstrap/resolveWorkspace.js\":\"26a51a671605d98a\",\"/knowledge-medium/pr-preview/pr-1941/src/bootstrap/workspaceBootstrap.js\":\"b45bf67313e731fa\",\"/knowledge-medium/pr-preview/pr-1941/src/components/BlockComponent.js\":\"b1198dba5dcaf368\",\"/knowledge-medium/pr-preview/pr-1941/src/components/BlockCrumbs.js\":\"843d03ba5395d86e\",\"/knowledge-medium/pr-preview/pr-1941/src/components/BlockEditor.js\":\"aef4476da49eff24\",\"/knowledge-medium/pr-preview/pr-1941/src/components/BlockLoadingPlaceholder.js\":\"6dcc6b704c48e7f4\",\"/knowledge-medium/pr-preview/pr-1941/src/components/BlockProperties.js\":\"42b2f848d745b5c9\",\"/knowledge-medium/pr-preview/pr-1941/src/components/BlockSearchPicker.js\":\"4419ab12076668b4\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ConfirmBulkDeleteDialog.js\":\"7d48f9a31e6e0c62\",\"/knowledge-medium/pr-preview/pr-1941/src/components/DividerHandle.js\":\"d7cc9fa4fe7ddeec\",\"/knowledge-medium/pr-preview/pr-1941/src/components/DraftEditor.js\":\"108760fbc03e142a\",\"/knowledge-medium/pr-preview/pr-1941/src/components/GutterPill.js\":\"5a44abc09751fafb\",\"/knowledge-medium/pr-preview/pr-1941/src/components/Header.js\":\"6e1537c23e219a6e\",\"/knowledge-medium/pr-preview/pr-1941/src/components/LazyBlockComponent.js\":\"cd7c96ea4b2baa65\",\"/knowledge-medium/pr-preview/pr-1941/src/components/Login.js\":\"b0e79a7960084648\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ZoomableSurface.js\":\"57151a9afe4e3847\",\"/knowledge-medium/pr-preview/pr-1941/src/components/editModeKeepalive.js\":\"baa54a7ca4c1a9e7\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyDisplay/PropertyDisplayScope.js\":\"3e113dbc10255ffb\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"d62ff5b01c270d0d\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyEditors/RefPropertyEditor.js\":\"9c703488d62e8d0f\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyEditors/RefTargetTypePicker.js\":\"fc46b484e4a837b9\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyEditors/SelectPropertyEditor.js\":\"7f5e0ef1a66dafae\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyEditors/TypesPropertyEditor.js\":\"ca1c6ba851682409\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyEditors/defaults.js\":\"664f5929f1f5478e\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyEditors/kernelValuePresets.js\":\"bb120b35e0ba7a2b\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyEditors/selectablePresets.js\":\"422e6961bab127ea\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyEditors/typesPropertyUi.js\":\"84bfb3f963a0ee48\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/AddPropertyForm.js\":\"cf2b84805a3cfc4a\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/PropertyPicker.js\":\"eddf478217d9b7c5\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/PropertyRow.js\":\"0eb2d75a526bcde6\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/Rows.js\":\"6e0fb81daf842f23\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/actions.js\":\"6759f158d4d20008\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/declarationOnly.js\":\"bd064c7b23f883e2\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/layout.js\":\"dce8b1c6671d248f\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/model.js\":\"cac4f7dda004f6fe\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/shapeUi.js\":\"76a799ca131aa578\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/shapes.js\":\"bb211daeadcd1f26\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/usePropertyEditingActivation.js\":\"43669fc616bc7f39\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/visibility.js\":\"33321297d9bbdb72\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanelSections.js\":\"01660a2760dee116\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/BlockEmbed.js\":\"d53f29463b56db1d\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/BlockLink.js\":\"46119ce3176befc4\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/BlockRef.js\":\"78c0c6d418ea7dd2\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/CompactReferenceLink.js\":\"e5c28866ddc2fcad\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/ReferenceLink.js\":\"4bfaeb2cf0d944f7\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/cycleGuard.js\":\"aeb76785bb443c77\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/cycleGuardContext.js\":\"6228b0fa0dd6de28\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/linkInteraction.js\":\"de0a47adc6454774\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/referenceLayout.js\":\"96a55ebd918947dc\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/useBlockRefAncestors.js\":\"e3cad4458eaaf1c8\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/BlockGutter.js\":\"89d2f720f781babe\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/BlockInfoDialog.js\":\"30d14ac30265aedf\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/BlockReadText.js\":\"05d9618cd836acee\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/BlockTypeBlockRenderer.js\":\"af63de5f35ee1268\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/BulletHoverCard.js\":\"f6c2d414720f9954\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/CodeMirrorContentRenderer.js\":\"bd753df5e7b83452\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"9919d5ff97d7bfd6\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/ColumnResizeHandles.js\":\"ff11c9cf4caebe90\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"d29d3b81b60ae1ff\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/DefaultBlockRenderer.js\":\"cc40eb4933703083\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/LayoutRenderer.js\":\"55bf7327fe4f08ea\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/MarkdownContentRenderer.js\":\"c7a160dea54278b2\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/MissingDataRenderer.js\":\"c32e65181db19bc1\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/PanelRenderer.js\":\"4244a08f7829d1d8\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/PropertySchemaBlockRenderer.js\":\"ba2734e1d8f38b32\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/TopLevelRenderer.js\":\"00f268c75f0f7d79\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/blockGutterMode.js\":\"ef4eb084ae2f3eb9\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/blockTitleText.js\":\"6c1a191b186d77ed\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/fieldCreationKeydown.js\":\"3eb14a7c2fc0ca4b\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/layoutRootContext.js\":\"79c08e953c28a1bb\",\"/knowledge-medium/pr-preview/pr-1941/src/components/typeChip/TypeChip.js\":\"21fb701453597865\",\"/knowledge-medium/pr-preview/pr-1941/src/components/typeChip/chipStyle.js\":\"aff646f3c382cbd3\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/anchored-floating.js\":\"38803490966c1d0c\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/button.js\":\"f4e6308f368865fa\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/card.js\":\"274bdadfbeae4591\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/checkbox.js\":\"1fd30244147d95e9\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/collapsible.js\":\"e3d49973f9d7d515\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/command.js\":\"ecad90ab07b83410\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/context-menu.js\":\"c4c09743c19de9b7\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/dialog.js\":\"e5b0044c281943e5\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/dropdown-menu.js\":\"d5bd725a1e03b803\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/floating-listbox.js\":\"df12db0922a5808d\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/index.js\":\"31bb81a28d68174e\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/input.js\":\"9a95e81ae598fac2\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/kbd.js\":\"ea74c866d49ae86d\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/label.js\":\"8b8f74b3d8425e83\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/textarea.js\":\"af0358c52fbe41c2\",\"/knowledge-medium/pr-preview/pr-1941/src/components/useEditModeYieldKeepalive.js\":\"0f06f7b642445fe2\",\"/knowledge-medium/pr-preview/pr-1941/src/components/util/BootFallback.js\":\"0c211ce20b9d6190\",\"/knowledge-medium/pr-preview/pr-1941/src/components/util/FocusedRowLazyMount.js\":\"7e4e8b85abd8134f\",\"/knowledge-medium/pr-preview/pr-1941/src/components/util/LazyViewportMount.js\":\"d1ba871170c51064\",\"/knowledge-medium/pr-preview/pr-1941/src/components/util/LocalDbCorruptionFallback.js\":\"b398c7a2266c93c0\",\"/knowledge-medium/pr-preview/pr-1941/src/components/util/error.js\":\"0b9776069912154d\",\"/knowledge-medium/pr-preview/pr-1941/src/components/util/lazyMountRegistry.js\":\"64ae5a048d609288\",\"/knowledge-medium/pr-preview/pr-1941/src/components/util/suspense.js\":\"a9e628c3f04738f3\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/CreateWorkspaceDialog.js\":\"5fb83dea34eb026f\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/PendingInvitations.js\":\"31db59cdef490511\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/SyncProgress.js\":\"e8a8d03a7501450f\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/UnlockProgress.js\":\"4e6e5f4014c03d3e\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/WorkspaceKeyGate.js\":\"8e4401d931f13d67\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/WorkspaceSettingsDialog.js\":\"92f74d53aae64215\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/WorkspaceSwitcher.js\":\"947843f95c00a7dc\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/WorkspaceSyncGate.js\":\"31482204a44c5192\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/conversion/ConversionFlow.js\":\"03a3d1b1ffd65f16\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/conversion/ConversionFlowHost.js\":\"4175d9033a516fb6\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/conversion/EncryptionSection.js\":\"fc39d624936d2a71\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/conversion/attachmentPrompts.js\":\"9b3dec678cc4cedc\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/conversion/bundleFolderPrompts.js\":\"27c40fcd0bd23e1b\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/conversion/conversionFlowDeps.js\":\"dfa3499411e14b1f\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/conversion/conversionFlowStore.js\":\"dc6e239b10544e80\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/conversion/flowUi.js\":\"6c0d5e4baf1e1f0c\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/conversion/useConversionRun.js\":\"2e085d2d08c1dd77\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/keyUi.js\":\"aa0ad6fcc672a43f\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/useCloseOnKeyLoss.js\":\"94d44bd2b90ae366\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/useCloseOnServerE2ee.js\":\"d1338307ee37d0d1\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/workspaceUnlocked.js\":\"37c3e4eb01e95b8d\",\"/knowledge-medium/pr-preview/pr-1941/src/context/backgroundSubtree.js\":\"be2b605bc010063d\",\"/knowledge-medium/pr-preview/pr-1941/src/context/block.js\":\"7248aa5579c57c61\",\"/knowledge-medium/pr-preview/pr-1941/src/context/layoutWsContext.js\":\"45833ed60fe7a7cd\",\"/knowledge-medium/pr-preview/pr-1941/src/context/propertyDisplay.js\":\"e874da771d27aa83\",\"/knowledge-medium/pr-preview/pr-1941/src/context/repo.js\":\"0a7531a7dbdb1870\",\"/knowledge-medium/pr-preview/pr-1941/src/data/aliasClaim.js\":\"cf2f170f889eee9d\",\"/knowledge-medium/pr-preview/pr-1941/src/data/aliasSeatNamespace.js\":\"fc1bc79fef831319\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/blockData.js\":\"40ce9ac2fd27c480\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/blockType.js\":\"2176f8474b693066\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/changeScope.js\":\"be46755260fbf9ea\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/codecs.js\":\"5ea29adcbc9427a7\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/derivedData.js\":\"8523d0d2ca601c65\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/errors.js\":\"517803fb15febb6f\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/events.js\":\"e5b5077abd5c4cfe\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/handle.js\":\"c38e004ec4b3b80b\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/index.js\":\"b54ec9992cb3e79f\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/mutator.js\":\"78875a9651099b97\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/processor.js\":\"cce678b093341d44\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/propertySchema.js\":\"c070c701964576ab\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/query.js\":\"6e888641d4a5e0f6\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/sameTxProcessor.js\":\"aa6b7609c170bb45\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/schema.js\":\"c38e004ec4b3b80b\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/tx.js\":\"c38e004ec4b3b80b\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/typedBlockQuery.js\":\"db26b96e2089e3de\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/user.js\":\"f7171ab7627adaa3\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/valuePresetCore.js\":\"a4aa6458b139364e\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/valuePresets.js\":\"68e8d94d59d58c61\",\"/knowledge-medium/pr-preview/pr-1941/src/data/attachmentCleanerIOVerb.js\":\"d1bd16edd2210c9c\",\"/knowledge-medium/pr-preview/pr-1941/src/data/block.js\":\"f970dc5e85a8e0a7\",\"/knowledge-medium/pr-preview/pr-1941/src/data/blockCache.js\":\"c468bef760b9e76a\",\"/knowledge-medium/pr-preview/pr-1941/src/data/blockId.js\":\"207a470ed578ae90\",\"/knowledge-medium/pr-preview/pr-1941/src/data/blockLiveness.js\":\"7d9534c0cb245c0d\",\"/knowledge-medium/pr-preview/pr-1941/src/data/blockMerge.js\":\"cae4c3fb45bd1205\",\"/knowledge-medium/pr-preview/pr-1941/src/data/blockSchema.js\":\"7a26595038869bb6\",\"/knowledge-medium/pr-preview/pr-1941/src/data/blockTypeLookup.js\":\"991da28ae6e587b5\",\"/knowledge-medium/pr-preview/pr-1941/src/data/blockTypes.js\":\"35e266d873f35b83\",\"/knowledge-medium/pr-preview/pr-1941/src/data/childrenView.js\":\"e6fa1d1047b9ff22\",\"/knowledge-medium/pr-preview/pr-1941/src/data/clientContext.js\":\"d907bcc5669e5dbf\",\"/knowledge-medium/pr-preview/pr-1941/src/data/dbFileSiblings.js\":\"50021321d4400c79\",\"/knowledge-medium/pr-preview/pr-1941/src/data/definitionSeeds.js\":\"dfcbb92ff0e317b0\",\"/knowledge-medium/pr-preview/pr-1941/src/data/derivedIds.js\":\"a14f74941cef540a\",\"/knowledge-medium/pr-preview/pr-1941/src/data/drawnSubtree.js\":\"90c0e417ce3957ce\",\"/knowledge-medium/pr-preview/pr-1941/src/data/facetBridge.js\":\"13da78f5712367e8\",\"/knowledge-medium/pr-preview/pr-1941/src/data/facets.js\":\"d22e95a5294752c2\",\"/knowledge-medium/pr-preview/pr-1941/src/data/globalState.js\":\"945525738162dcd5\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/aliasClaimRederiveProcessor.js\":\"88621e880eec2223\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/ancestorBatch.js\":\"7b0bfefdd857a8bc\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/blockTypeTypeifyProcessor.js\":\"0d390fa0d0ca9d5e\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/clientSchema.js\":\"683ca2347b544f51\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/commitPipeline.js\":\"0585f6c324c27a02\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/devAssertions.js\":\"38b572e8cf5fbc1f\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/firstSync.js\":\"39ac8f553e70e1db\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/freshInitialLoad.js\":\"1b2883e0687f9933\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/graphBackfillClaim.js\":\"7ae217b74f222a94\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/handleStore.js\":\"3f027e6e65d84b84\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/idleMarkerJobs.js\":\"bf795654fa28afaf\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/initialDownload.js\":\"cad2b9e80ea7fd1a\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/initializeClientDatabase.js\":\"1d91103857afcb69\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/jsonCanonical.js\":\"14190e8bbd0574ce\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/kernelInvalidation.js\":\"b676e95b0eb28f72\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/kernelProcessors.js\":\"35ef47e8f38b9208\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/kernelQueries.js\":\"f7613666392fa691\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/mergeTypeMembershipProcessor.js\":\"c28504d7af695ed3\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/normalizeReferencesProcessor.js\":\"5b7e47f8365a6b73\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/poolInstrumentation.js\":\"aa36edd5938d6851\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/processorRunner.js\":\"bd1bff4d98975692\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/propertyCellBackfill.js\":\"63e74f4992bbda8f\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/propertyChildMint.js\":\"4ba3fff0c9bd7379\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/propertyChildrenProcessor.js\":\"3fef03481cc97009\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/propertyDefinitionChangeProcessor.js\":\"0708d4131f97fa95\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/propertyDefinitionSynthesis.js\":\"ed1c5b2ccf001408\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/propertyKeyScan.js\":\"a9ad6a335d75ae6c\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/propertySchemaResolution.js\":\"b67f74480eb7f9b3\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/propertyValueEdits.js\":\"5f6a9d04ff6fcfe1\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/raiseProtocol.js\":\"ffcdf00a47512214\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/readBatch.js\":\"c63f4a269d6d83b3\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/refProjection.js\":\"c77c288668dbc2c9\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/referenceTargetLookups.js\":\"897396df0e4c7b6b\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/referenceTargetProcessor.js\":\"a3be5ecc8b782b41\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/replayMerge.js\":\"59b907bd4d2ff5cc\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/sqlBinds.js\":\"9119f05ca597bcb1\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"35596a5be3eb78ba\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/syncObserver/arrivalProcessors.js\":\"74e89c8351b6cd89\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/syncObserver/invalidate.js\":\"493a4ca024fca7c0\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/syncObserver/materialize.js\":\"81d207da08f08b74\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/syncObserver/observer.js\":\"c54bc913e12f6cbc\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/syncObserver/reconcile.js\":\"68a97407e8276832\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/timingMetrics.js\":\"0d4d2e62982cc003\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/treeQueries.js\":\"68d7282117228630\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/txEngine.js\":\"edc9f2f129be8685\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/txSnapshots.js\":\"036f878152438a84\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/typedBlockQuery.js\":\"dff85e88b3a039e2\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/undoManager.js\":\"9feba443ef8b643f\",\"/knowledge-medium/pr-preview/pr-1941/src/data/invalidation.js\":\"eda5d94e6e670598\",\"/knowledge-medium/pr-preview/pr-1941/src/data/kernelDataExtension.js\":\"36b0b05a021505db\",\"/knowledge-medium/pr-preview/pr-1941/src/data/kernelPage.js\":\"485e420d338d36a7\",\"/knowledge-medium/pr-preview/pr-1941/src/data/kernelValuePresetCores.js\":\"12b983d4e200fc61\",\"/knowledge-medium/pr-preview/pr-1941/src/data/localDbCorruptionSignal.js\":\"0c6d37a90fe9dd26\",\"/knowledge-medium/pr-preview/pr-1941/src/data/localDbStorage.js\":\"29f11208873ff198\",\"/knowledge-medium/pr-preview/pr-1941/src/data/localDbVfs.js\":\"940d49ff7191025b\",\"/knowledge-medium/pr-preview/pr-1941/src/data/localSchema.js\":\"2913dded01c45baf\",\"/knowledge-medium/pr-preview/pr-1941/src/data/maintenance.js\":\"807d8a440508970e\",\"/knowledge-medium/pr-preview/pr-1941/src/data/mergeProperties.js\":\"47e30efe371def4c\",\"/knowledge-medium/pr-preview/pr-1941/src/data/metricsConsoleHook.js\":\"cc7b0d184f7c9b4a\",\"/knowledge-medium/pr-preview/pr-1941/src/data/migrationsPage.js\":\"bfa44c6542fff6be\",\"/knowledge-medium/pr-preview/pr-1941/src/data/mutators.js\":\"4f60b77289195eb4\",\"/knowledge-medium/pr-preview/pr-1941/src/data/orderKey.js\":\"0c18ad03e36f5f80\",\"/knowledge-medium/pr-preview/pr-1941/src/data/orderKeyPlacement.js\":\"745356787b2ed889\",\"/knowledge-medium/pr-preview/pr-1941/src/data/outlineSurface.js\":\"82cb8d772f19cc14\",\"/knowledge-medium/pr-preview/pr-1941/src/data/pendingEditorContent.js\":\"9716aba4ea436ebf\",\"/knowledge-medium/pr-preview/pr-1941/src/data/pendingUploadsSql.js\":\"adfbd2b36cfcdb85\",\"/knowledge-medium/pr-preview/pr-1941/src/data/pluginStateExtensions.js\":\"4bc308f2bedd36d5\",\"/knowledge-medium/pr-preview/pr-1941/src/data/powerSyncLogger.js\":\"f4f2ec347f5626da\",\"/knowledge-medium/pr-preview/pr-1941/src/data/projectorRuntime.js\":\"a2f6564dfd2c8e11\",\"/knowledge-medium/pr-preview/pr-1941/src/data/properties.js\":\"b022d3768ecd8597\",\"/knowledge-medium/pr-preview/pr-1941/src/data/propertiesPage.js\":\"55716553f8225a81\",\"/knowledge-medium/pr-preview/pr-1941/src/data/propertyChildren.js\":\"0ff65a150665b17b\",\"/knowledge-medium/pr-preview/pr-1941/src/data/propertyDefinitionFanout.js\":\"06993cb3e1d29fb9\",\"/knowledge-medium/pr-preview/pr-1941/src/data/propertyDefinitionMetadata.js\":\"49f407aeddd8cd32\",\"/knowledge-medium/pr-preview/pr-1941/src/data/propertyDefinitionRegistry.js\":\"895ab70a6b48a3da\",\"/knowledge-medium/pr-preview/pr-1941/src/data/propertyDisplayMode.js\":\"1534711f99a21b68\",\"/knowledge-medium/pr-preview/pr-1941/src/data/propertyRowCreation.js\":\"19e61662001a6c68\",\"/knowledge-medium/pr-preview/pr-1941/src/data/propertySchemaCreation.js\":\"679582b3d6360bcb\",\"/knowledge-medium/pr-preview/pr-1941/src/data/propertySeeds.js\":\"81b9b7c2dce53aa8\",\"/knowledge-medium/pr-preview/pr-1941/src/data/recentsPage.js\":\"44f94b54186dda65\",\"/knowledge-medium/pr-preview/pr-1941/src/data/refTargetComparableProperty.js\":\"d3a01509db347fdc\",\"/knowledge-medium/pr-preview/pr-1941/src/data/referenceBlock.js\":\"df10656d440f20d9\",\"/knowledge-medium/pr-preview/pr-1941/src/data/rejectedUploads.js\":\"641fd3b3694791c5\",\"/knowledge-medium/pr-preview/pr-1941/src/data/releasePowerSyncConnection.js\":\"935bf8489bbf53e2\",\"/knowledge-medium/pr-preview/pr-1941/src/data/repo.js\":\"fba45ecd7eeb2898\",\"/knowledge-medium/pr-preview/pr-1941/src/data/repoProvider.js\":\"c9f052d03cb56692\",\"/knowledge-medium/pr-preview/pr-1941/src/data/rowProperty.js\":\"b39eb2c9f8bb4d65\",\"/knowledge-medium/pr-preview/pr-1941/src/data/searchFilter.js\":\"5cea85dde3cc562e\",\"/knowledge-medium/pr-preview/pr-1941/src/data/seedIdentityLedger.js\":\"cd9bcb6bbcb44bd5\",\"/knowledge-medium/pr-preview/pr-1941/src/data/stateBlocks.js\":\"43559199c40c9f56\",\"/knowledge-medium/pr-preview/pr-1941/src/data/structuralEditPolicy.js\":\"616c225fe0b0c6bd\",\"/knowledge-medium/pr-preview/pr-1941/src/data/structuralInsert.js\":\"e327c33adfa9534d\",\"/knowledge-medium/pr-preview/pr-1941/src/data/subtreeDelete.js\":\"0fc9f29155c63c0d\",\"/knowledge-medium/pr-preview/pr-1941/src/data/syncStreamLock.js\":\"a178df52b6e29f3d\",\"/knowledge-medium/pr-preview/pr-1941/src/data/syncedTableSqlRecognizer.js\":\"84ea77877d5f1b91\",\"/knowledge-medium/pr-preview/pr-1941/src/data/syncedTableWriteGuard.js\":\"421567f55a36a34a\",\"/knowledge-medium/pr-preview/pr-1941/src/data/targets.js\":\"56dd3aeff9d76e14\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typeColors.js\":\"ca412a03b1bde184\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typeDefinitionMetadata.js\":\"644aeb7343e65b64\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typeDefinitionRegistry.js\":\"a2c8966d20e001f2\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typeExtraction.js\":\"716078d92871a957\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typeInitialValues.js\":\"69b00424b679cffa\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typePropertyGroups.js\":\"d01c23229905c780\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typeSeeds.js\":\"cf326135ff770c36\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typeTagger.js\":\"b37634a0bae28ca1\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typedRecords.js\":\"50fb2cf6317679c8\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typesPage.js\":\"e789ca41ef671509\",\"/knowledge-medium/pr-preview/pr-1941/src/data/userPrefs.js\":\"d1a81d4c17f8fbbe\",\"/knowledge-medium/pr-preview/pr-1941/src/data/userSchemasService.js\":\"268fb64f5f9f4819\",\"/knowledge-medium/pr-preview/pr-1941/src/data/userTypesService.js\":\"c1418247cd3bbb8d\",\"/knowledge-medium/pr-preview/pr-1941/src/data/valuePresetRegistry.js\":\"0e093a2b580f13b7\",\"/knowledge-medium/pr-preview/pr-1941/src/data/visibleChildren.js\":\"458454ffeaba8fc0\",\"/knowledge-medium/pr-preview/pr-1941/src/data/workspaceConversion.js\":\"bb5b10bed8b541ab\",\"/knowledge-medium/pr-preview/pr-1941/src/data/workspaceFirstSync.js\":\"a2d85a0774b72352\",\"/knowledge-medium/pr-preview/pr-1941/src/data/workspaceIdNamespace.js\":\"b3156b6212a59d41\",\"/knowledge-medium/pr-preview/pr-1941/src/data/workspaceSchema.js\":\"0c5c0937a983ec18\",\"/knowledge-medium/pr-preview/pr-1941/src/data/workspaces.js\":\"ccebbd7373af0694\",\"/knowledge-medium/pr-preview/pr-1941/src/data/writeAheadLog.js\":\"aaa9793eb4867d88\",\"/knowledge-medium/pr-preview/pr-1941/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/BlockPasteShellDecorator.js\":\"0299b21788e342fd\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/atTrigger.js\":\"07502aeebcf30f2f\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/autocomplete.js\":\"c66fa9ce8430a02e\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/codeMirrorExtensions.js\":\"eb43a4d205e2b1e4\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/contentFlush.js\":\"4e50e50a333078ad\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/defaultInteractions.js\":\"9c353e533967dd68\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/editSettleSignal.js\":\"cacce2e041de4b53\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/insertImage.js\":\"047b5b0b0580dbbf\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/referenceCompletionRange.js\":\"8fbcfd9c712a10ba\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/referenceTargetTypes.js\":\"f725e80cfbde334b\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/syntaxContext.js\":\"7d9c210f5af6653d\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/triggerMatch.js\":\"19a1414a56dda2b5\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/AppRuntimeProvider.js\":\"07bead18c6b1c8f8\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/BlockFocusShellDecorator.js\":\"37015bedc4255f26\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/ExtensionRenderBoundary.js\":\"0e6e49cb9d3e6b0b\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/PanelContentRecovery.js\":\"6f15a174d3aacdc2\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/apiCatalog.js\":\"2482965a568aea70\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/appRuntimeController.js\":\"1fdb5b69c0672d91\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/approveExtensionHere.js\":\"0561dfdf93be6186\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/armedCutAppMount.js\":\"95195cbbdf8a7f69\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/batchableKeyedStore.js\":\"ea3cd0ccae3e7631\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/blockInteraction.js\":\"bb6e026fcaa1db11\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/blockSelectionAction.js\":\"0920b139f914502e\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/buildApprovalRecord.js\":\"1d24926b4e66e8a1\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/compileExtensionModule.js\":\"234299983c2087ca\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/compiledModuleCache.js\":\"b0bb7e5e44b32e55\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/continuousGestures.js\":\"0952fe6881f5883e\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/core.js\":\"b99c231acc9bb8fc\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/defaultRenderers.js\":\"cec850e85d42fdf1\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/definitionFanoutAppMount.js\":\"4de4760a5aca76f6\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/dialogAppMount.js\":\"d952682b1c36f196\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/dynamicExtensionSeeds.js\":\"83ebc3e69b09b426\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/dynamicExtensions.js\":\"e6c79151db30604b\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/exampleExtensions.js\":\"abc980982a07af9e\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/extensionApprovalStatus.js\":\"bdaa11fbfefc4021\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/extensionImportPolicy.js\":\"90fe965f1c30f384\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/extensionLoadErrorToast.js\":\"bc3fb7a97636f8a1\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/extensionLoadErrors.js\":\"a910ad4922aa60c7\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/extensionLookup.js\":\"5f986287d2151ea5\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/extensionToggles.js\":\"22fd612b9e31fb58\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/extensionUtilitiesCss.js\":\"abbdd7c0c4d9074d\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/kernelPageDeletionGuard.js\":\"e8209c622d24e9f2\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/liveRuntime.js\":\"9031b5667b81ab4a\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/normalizeExtensionSource.js\":\"f8a6d3f167d220e9\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/openExtensionsSettings.js\":\"547682f580483328\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/overridesCache.js\":\"8ae04d864e8f96be\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/pluginIds.js\":\"982df6d1a9bfb4e0\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/processorRejectionToast.js\":\"62bcb8564521ab85\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/runtimeActions.js\":\"fe135ab7b1218494\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/runtimeContext.js\":\"01050a9d9f70ae82\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/staticAppExtensions.js\":\"fc9bde5472d73065\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/staticDataExtensions.js\":\"fe5c87491584078a\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/toastAppMount.js\":\"90d8b3bb9f8663bc\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/transpileExtension.js\":\"6ae7e20db4f0ce36\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/useOverrides.js\":\"b13a24426cd08183\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/useShortcutSurfaceActivations.js\":\"619ac516455744aa\",\"/knowledge-medium/pr-preview/pr-1941/src/facets/discoverToggleTree.js\":\"47e39a083d7da134\",\"/knowledge-medium/pr-preview/pr-1941/src/facets/facet.js\":\"663db6ff2ef69eee\",\"/knowledge-medium/pr-preview/pr-1941/src/facets/resolveAppRuntime.js\":\"4e912a043d422c8d\",\"/knowledge-medium/pr-preview/pr-1941/src/facets/runtimeEvents.js\":\"2bac3e29fccfbf90\",\"/knowledge-medium/pr-preview/pr-1941/src/facets/togglable.js\":\"f31aee984a6ac959\",\"/knowledge-medium/pr-preview/pr-1941/src/facets/variantFacet.js\":\"656a6afc81d3d84d\",\"/knowledge-medium/pr-preview/pr-1941/src/facets/verbFacet.js\":\"cdf9baa48db356f3\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/block.js\":\"55fabf602c5c80e2\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/focusedChild.js\":\"687c06072bccc59f\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/propertySchemas.js\":\"cdcdd60ef092fd55\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/typeRegistry.js\":\"f3ecf2bb278e5c32\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useAncestorCrumbs.js\":\"ad04351e1b2370e3\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useAutocompleteListbox.js\":\"5f7fa663c6d549ca\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useDebouncedSearch.js\":\"787e8c9d67aafa13\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useDebouncedValue.js\":\"dd8392995c12854e\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useFacetValue.js\":\"39a63c9a274bc435\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useIsFocalRender.js\":\"cff430ba735fbbb9\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useIsReadOnly.js\":\"16384c9c2c18f6a7\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useMaterializeBacklog.js\":\"a676ab835026748a\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useMinuteClock.js\":\"ab87a3ef7e8b4fe7\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/usePanelLayoutProjection.js\":\"0553fae0ed801063\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/usePendingInvitations.js\":\"9c5ce83b94f38604\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useRendererRegistry.js\":\"a005472eae838fd5\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useRetainedFieldRows.js\":\"fa09c8d7b99f8ce6\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useWorkspaces.js\":\"40e57d235289238e\",\"/knowledge-medium/pr-preview/pr-1941/src/lib/utils.js\":\"47ff38d16eff9657\",\"/knowledge-medium/pr-preview/pr-1941/src/main.js\":\"5b810776f02babb0\",\"/knowledge-medium/pr-preview/pr-1941/src/markdown/MarkdownImage.js\":\"a0fe3a2b08178192\",\"/knowledge-medium/pr-preview/pr-1941/src/markdown/blockSeparators.js\":\"d365c406bf9b3e11\",\"/knowledge-medium/pr-preview/pr-1941/src/markdown/context.js\":\"d84364c27e8c3a00\",\"/knowledge-medium/pr-preview/pr-1941/src/markdown/defaultMarkdownExtension.js\":\"d74ac100a9b8ad25\",\"/knowledge-medium/pr-preview/pr-1941/src/markdown/extensions.js\":\"89fb7c02999ff4f2\",\"/knowledge-medium/pr-preview/pr-1941/src/markdown/renderMarkdownHtml.js\":\"b8eb3386266c2237\",\"/knowledge-medium/pr-preview/pr-1941/src/minimal-editor.js\":\"568679056ed8879c\",\"/knowledge-medium/pr-preview/pr-1941/src/paste/armedCut.js\":\"4aad7c1bcd6e927a\",\"/knowledge-medium/pr-preview/pr-1941/src/paste/captureMediaVerb.js\":\"6175e038d083edde\",\"/knowledge-medium/pr-preview/pr-1941/src/paste/clipboard.js\":\"39656a12351f1ac1\",\"/knowledge-medium/pr-preview/pr-1941/src/paste/decision.js\":\"d35c963ca62d8e4c\",\"/knowledge-medium/pr-preview/pr-1941/src/paste/operations.js\":\"50233a0b2d916629\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/account-header/AccountHeaderItem.js\":\"9ae3c369920f130e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/account-header/index.js\":\"dac3e90e2bbe28ee\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"607b3b1d9d26e43d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/askAgent.js\":\"c5b7a6f3e0c522ea\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/askedStore.js\":\"d73edf74d2ea340b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"c14a2635250ddad3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/chipState.js\":\"816f6a8fe2b4c8c6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/dataExtension.js\":\"cae4b8b08dee47b7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/index.js\":\"9b0fb0d677f9c9a4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"8a55d140ff3fc266\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/retryAgent.js\":\"4a105d7aac1ec01a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/schema.js\":\"2c1db0d9e2b2590a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/AgentTokensDialog.js\":\"b4b6052fbd112ae4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/BridgePairingDialog.js\":\"5bba380ef3b42f21\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/addMedia.js\":\"b4a2601d908e3682\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/backlinks.js\":\"2de32f38ea5548bd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/block.js\":\"59a6453e3c4a0676\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/context.js\":\"1ced9c48d662fa41\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/displayIds.js\":\"034f10a718b4f8ce\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/index.js\":\"48b8c5a7564736ed\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/outline.js\":\"ac8e2f06ee0750d2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/properties.js\":\"f9c417e17e2e33fa\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/refs.js\":\"f7c568ce341b0d1b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"3ec606fc8a507a0d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/search.js\":\"dc3383b0c0d6a56b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/shared.js\":\"729b451f81b8cc80\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"8e4800f48e58929f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/text.js\":\"03346e1dcbf0a9a2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentWrites.js\":\"f83597d787b218b2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/authoringCatalog.js\":\"307b565ccefea116\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/blockRefTargets.js\":\"4ba6ea32bed8a787\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/bridge.js\":\"ad30521908352326\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/bridgeLoop.js\":\"6d2d2bd83c2bd2b8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/changeHistory.js\":\"ce97c953f7549090\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/commands.js\":\"de54150f7d8e1fd6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/commentsCommands.js\":\"d3611045f182d17f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/dataExtension.js\":\"c832ca2860bde09a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/dataModelGuide.js\":\"82689e288d52173c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/dayPropertyInputs.js\":\"190503840e14424f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/describeRuntime.js\":\"e5c0008b746d9ddd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/extensionLint.js\":\"7b295312ec0cadec\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/grainAudit.js\":\"677256a170681475\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/healthCommand.js\":\"691801fc366bb687\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/index.js\":\"8abef427ff2df60e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/presetIdentity.js\":\"8ebff2bcd8b2a13a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"d9c796dd31f6e1bd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/readMedia.js\":\"0a67cf13c5dd59c1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/schema.js\":\"4c0e10b496676b38\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/serialization.js\":\"0d8468854d4b8974\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/targets.js\":\"8f157fe43bb550ce\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/tokens.js\":\"d8ba6965f8070e2e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/watchEvents.js\":\"6234ee5a629a7f95\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/workspaceGuard.js\":\"c0cceb6f0e6021a6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/writeCommands.js\":\"af8e813fdcc87fbb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/alias/AliasCollisionToast.js\":\"5fb5765d065585bb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/alias/DuplicateNameBanner.js\":\"3b3efbec850186c2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/alias/collisionMerge.js\":\"56a3f98b7f072d17\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/alias/dataExtension.js\":\"86713e826b76bcf1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/alias/index.js\":\"df9f331d4bd692a8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/alias/mergeCollisionAction.js\":\"86ed1970cd087dbc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/alias/pageStyling.js\":\"d03d5f759cf1a0ea\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/alias/rejectionToast.js\":\"f5077878e131d7bf\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/alias/syncProcessor.js\":\"e77d6efd0a87058b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/actions.js\":\"42ecbc54ca5bc788\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/addComment.js\":\"a04ea615cafd63a1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/anchor.js\":\"34dc14c66ddb8370\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/anchorState.js\":\"595b081d42d8649e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/commentCard.js\":\"3a8ca721753ccf2f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/commentLinks.js\":\"8a912966a927f5ef\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/commentMoveActions.js\":\"2852be4ef4d26497\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/commentTargetPicker.js\":\"3b8940cf0b0b5990\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/confirmThreadDeletion.js\":\"dad44be15d980500\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/container.js\":\"22e31c1a3baa68ce\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/dataExtension.js\":\"24d9346fd9d94865\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/deleteComment.js\":\"8c36a5450b1a422b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/highlights.js\":\"44178647969b9c47\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/index.js\":\"676e60b8b6bf7a4a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/linkedCommentsPill.js\":\"c6639521faa3275c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/margin.js\":\"991d047a538e8ede\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/marginAnchorLinks.js\":\"074dc2d6ed98ef35\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/marginSchema.js\":\"fe194db52d3dc214\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/newComment.js\":\"b1934deabbf05377\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/placement.js\":\"e3407b0ee36376b7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/queries.js\":\"53f8010b3ff68b98\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/quotePosition.js\":\"a241a9d691629c7e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/quotedIn.js\":\"b32af8eac9137ce4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/quotedRange.js\":\"d8e00aefaf6426c9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/rangeRefs.js\":\"d5c37706e3fd7a09\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/readHighlights.js\":\"7842a624363daefa\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/readSelection.js\":\"5a1dadf48ed16e6c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/readSelectionUi.js\":\"c560e4c152f3316e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/reanchor.js\":\"b8f69be20863ed35\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/schema.js\":\"343bd42f6b112947\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/scope.js\":\"8c9a0633406f11b5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/scopeThreads.js\":\"1e559399bcc635e3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/splitRetarget.js\":\"2abd0e8c130d5090\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/suggestionCard.js\":\"ac1ae1b2d71c5190\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/suggestions.js\":\"e42f92e179139127\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/summaries.js\":\"9b244fe821ee2fc3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/summaryBatch.js\":\"5d511ae70b905f84\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/surface.js\":\"bf458426146997be\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/threadNavigation.js\":\"8fec2f4e4532a33a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/threads.js\":\"d8ec56142cc4b6ec\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/ui.js\":\"713c345333f10f3e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/uiStore.js\":\"5a6afc2e93eeb384\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/app-intents/appIntents.js\":\"f0de336d0e843037\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/app-intents/index.js\":\"8537d86b1f8163b6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/app-update-prompt/index.js\":\"a9fb0e0d201e5506\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/app-update-prompt/status.js\":\"3e4a33db88a670ff\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"9f62288108ed323d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/MediaBlockRenderer.js\":\"5d3e540df0595965\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/MediaDownLaneReplicator.js\":\"35b0e340c532794e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/MediaUploadReconciler.js\":\"614f18623c71c7dc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/assetDownLane.js\":\"29a47f1fe3f246c7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/assetResolver.js\":\"3ecbab31c17aeeee\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/assetUpload.js\":\"6c5135ce70715d62\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/attachmentCleanerIO.js\":\"6b616cb8175cb44b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/audit/supabaseAuditIO.js\":\"3a93d6ae7efb19d7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/blobStore.js\":\"8fd0ed860f4d884b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/browserMedia.js\":\"5759220abfac09ef\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/byteStore.js\":\"79dce9f84649d07b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/cleanerIO.js\":\"962347b23c4b5242\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/cleanupAttachments.js\":\"0c316b9e5720c298\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/dataExtension.js\":\"16830b7d243d9aac\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/downLane.js\":\"f0910299d4d0c5e7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/index.js\":\"1ca9a3d7c34b039a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/insertImageContribution.js\":\"71a5fd041cb9efee\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/laneArming.js\":\"22daf08e0c5f3a91\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/laneLock.js\":\"86bb1962f31d21e3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/mediaBlock.js\":\"eb4974b605ac0994\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/mediaCapture.js\":\"5d064ea4d31b8272\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/mediaLanes.js\":\"602bed92e50ede69\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/mediaViewers.js\":\"63345a8e12127a27\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/mediaViewersFacet.js\":\"500d3e2aa9025127\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/pasteCapture.js\":\"54617ebb503610e8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/resolver.js\":\"c45a33d23b1bad45\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/retryUploadsAction.js\":\"1360cfd69246a165\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/storagePaths.js\":\"738edfb7fc0baa87\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/uploadDrain.js\":\"a36d6f41775552fc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/uploadLaneStatus.js\":\"42344c096b466f2b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/uploadReconcile.js\":\"f71f6fda4e881db2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/uploadRecovery.js\":\"4dae163ac0621155\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/uploadStore.js\":\"06d3e067aeeb5358\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/useAssetObjectUrl.js\":\"0c3cf8fec7f29bff\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"505cf4e047422d23\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks-view/BacklinksViewSection.js\":\"a984c1cd7f54253f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks-view/facet.js\":\"4812c2ea75cc980d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks-view/index.js\":\"184cc36683f4bbda\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks-view/prop.js\":\"ae3638ba739d1e0e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/BacklinkFilters.js\":\"7b4d8842576a198b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"5ab021158739086d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/BlockEntry.js\":\"2efa3ef501a932ef\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/LinkedReferences.js\":\"0b7e137ee5025101\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"15ba1349e22837d1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/dailyNoteDefaults.js\":\"92232041068d318a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/dataExtension.js\":\"958f51260a9e825f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/edgeExclusions.js\":\"99fff439c9c9be4f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/filterProperty.js\":\"f6e3e5f1f0079a71\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/index.js\":\"331142ea17e8c3c3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"89febba7f2b564b1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/inline-counts/applies.js\":\"49e2432dd29dafc6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/inline-counts/countQuery.js\":\"ce94a4f1c2acffbe\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/inline-counts/expansionStore.js\":\"ca8cbe9fa4956070\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/inline-counts/index.js\":\"5ca0587c063006df\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"7a1445b6dded19ad\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/presentationInvalidation.js\":\"9e8119a2ebaa5d2f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/propertyEditorOverride.js\":\"0737f60abce4915d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/propertyFilter.js\":\"8f3d55aefad0d39f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/query.js\":\"921f94fcb84b4d6c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/resolveFilter.js\":\"b33562da11146b27\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/sourceBatch.js\":\"a0445416c7e25d44\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/sources.js\":\"81c2f35925aa0c61\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/useBacklinks.js\":\"f0965b30242dbaae\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"8132e8b7cc2c5621\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/birthday/BirthdayCelebration.js\":\"6dffd0e0af3fe477\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/birthday/BirthdayOverlay.js\":\"f9f063612078a49f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/birthday/gate.js\":\"0114d6d746836ef4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/birthday/index.js\":\"188cd14f06e954a2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/birthday/wolfTheme.js\":\"430c08abb15602bc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-drag/BlockDragLayer.js\":\"aabf23eb5b5a1d3a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-drag/dragController.js\":\"b7086d12641ef202\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-drag/dropTarget.js\":\"c80bae97dc061d36\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-drag/index.js\":\"3593c68ce54ae13e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-drag/projection.js\":\"b133f14d7798ebaf\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-info/BlockMetaCard.js\":\"2e2854862e6f8bcc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-info/index.js\":\"d9dc41d0aecc1edb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-tagging/AddTagDialog.js\":\"7db852f29ec12f52\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"e69618acd947258e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-tagging/TagNameIssueHint.js\":\"922d536e201b0368\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-tagging/addTagAction.js\":\"34443fa0dd5fb22e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-tagging/appendTag.js\":\"4009e1f2d9550f25\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-tagging/config.js\":\"2779cb554ce675b3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-tagging/dataExtension.js\":\"bb724042aa823742\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-tagging/index.js\":\"3194cc4c6f8d5f94\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-tagging/propertyEditorOverride.js\":\"4d575e46d5d037c2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/breadcrumbs/BreadcrumbList.js\":\"7f7376a5b6733ec1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"d39c1f9e886bd64c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/breadcrumbs/Breadcrumbs.js\":\"c3e7d621fc431574\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"cc45db02d0c7d71e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"d1bb99b556034f66\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/breadcrumbs/index.js\":\"95b8a757c56c796d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"0eb49e2cee7dfada\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/CharacterCountItem.js\":\"874db557fba1a205\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/ProfilePropertyEditor.js\":\"051c1a0c03f7b586\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/actions.js\":\"4858c48be911a708\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/blockType.js\":\"3c663583cfbe58b1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/charCount.js\":\"1450a461af5cf401\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/dataExtension.js\":\"3f6ad13dc61b3f32\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/index.js\":\"5f904a2a338665df\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/profiles.js\":\"bc394248ad85e5cc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/properties.js\":\"21cf7f269f7371cc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/subtree.js\":\"7cca83f180ba1def\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/textCounts.js\":\"d835e101fe9799d6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/colemak-keybindings/index.js\":\"33422baa29174968\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/command-palette/CommandPalette.js\":\"89dafe580542aa59\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/command-palette/HeaderItem.js\":\"b1f210b7594eaaf2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/command-palette/context.js\":\"b25b122f35c5f255\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/command-palette/index.js\":\"a8f86f359bf0fbb8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/command-palette/selection.js\":\"08c2b34ae656fceb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/command-palette/toggleStore.js\":\"5717cff906142c30\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/command-palette/useCommandPaletteActions.js\":\"ccb2927a5e48dcea\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/ContributorBadges.js\":\"e9d2655c1c8e83c3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/ProfilePicture.js\":\"8a8b6f10c12fac14\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/author.js\":\"8bf1fb584b025df5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/codeMirrorExtensions.js\":\"d43677d19682f48a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/dataExtension.js\":\"fe59bdecca5c3cf6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/index.js\":\"fea5d52c76922628\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/mentionAutocomplete.js\":\"750ef6b97390fe09\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/processor.js\":\"b094357cc25728bb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/profiles.js\":\"539accf5a9b46ffc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/queries.js\":\"148181d4d4133160\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/schema.js\":\"3e95c6280cf7cf5c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/useCommentAuthor.js\":\"41db3d1e20d1fb19\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"1fcc733bb089ffbb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/cursor-follows-scroll/followOrigin.js\":\"9e61928654bcb545\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/cursor-follows-scroll/index.js\":\"df512468d05ed73c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"7f417f573ed011e0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"e570e32a8810f346\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/CalendarGrid.js\":\"1de0e24a2d56bd6a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/DailyNotePicker.js\":\"821d92c84de739a3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"d1316a9668a4c4da\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/DateNavDecorator.js\":\"44d6b890a8babebf\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/DateScrubOverlay.js\":\"20d46edb68eb9f8f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/DayPropertyControl.js\":\"3597a8a0953f69ea\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/DayValueReferenceControl.js\":\"2e3cce1988607145\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/HeaderItem.js\":\"58336a20c9a0e71a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/ReschedulePicker.js\":\"320068501c1a4fa2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/SpreadDatesDialog.js\":\"1f1f0ce04736c625\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/actions.js\":\"0eafb78aed7ae961\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/blockDateAdapter.js\":\"74bd068753ed5850\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/calendar.js\":\"7cee7d9401efa4e0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/dailyNotes.js\":\"4225dbfc9bbf9c73\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/dataExtension.js\":\"4fb7f599f6896c95\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/dateScrubActions.js\":\"381cd27ed3aa747b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/dateScrubGesture.js\":\"72070848ae9de95b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/dateScrubGestureActions.js\":\"8d9658ee90decc2a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/dateScrubRecognizer.js\":\"a1e4d2fab17b37a6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/dayProperty.js\":\"108f294aa9ef5894\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"ed441c0e77eb6245\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/deletionGuard.js\":\"1c453fa48435cfb7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/dueQuery.js\":\"811035079f90cc2e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/index.js\":\"088cec35748414b9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/landing.js\":\"53b38f996a871d60\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/localSchema.js\":\"a5118f4dd474bacc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/referenceDateAdapter.js\":\"ea96e8860b1d7ac8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/rescheduleAction.js\":\"8130a9732f810ab1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/schema.js\":\"91839ba07023a775\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/spreadBlockDates.js\":\"92a1d5e5bfc688e1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/spreadDatesAction.js\":\"82c8831763fa6172\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/today.js\":\"902b85f90188666a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"89cad7691bd23328\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"c0e38d8e8968bb07\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/audit.js\":\"55e6b3e9b8e22f1c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/auditAction.js\":\"fcff0d607722ed60\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/auditRanges.js\":\"2fee7061baf6fcae\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/diagnosticsSource.js\":\"df51bd7d66c3f55d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/divergenceScan.js\":\"6bf7bd186a26aa4d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/index.js\":\"b39d8dd209a8a00d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/propertyChildrenChecks.js\":\"66a6f34c2205f945\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/referencesMirror.js\":\"8b638493d716998c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/rowJson.js\":\"6b3bc640ee1686ec\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/schedule.js\":\"e300066e69ea6db5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/store.js\":\"f4748d455aa04bec\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-maintenance/action.js\":\"1dc1e78b943d989e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-maintenance/index.js\":\"ef507f31be947c5e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-maintenance/plugin.js\":\"6b25452b253e08f8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"04dc9fcdcf2f3dee\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/actions.js\":\"3998b851dfde70ee\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/changeMarker.js\":\"12a9151de53b13d7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/diagnostics.js\":\"3aee273354bef844\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/fileSystemAccess.js\":\"c74d00dc3cb49142\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/filenames.js\":\"a53ff5a093a4f3e2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/index.js\":\"c24e64907d939429\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/mirror.js\":\"dce619396c39548c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/runLock.js\":\"1ad9fb8beb10c86e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/runtimeHealth.js\":\"5154940fa1b93cad\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/schedule.js\":\"10b8dfedd5ecf91c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/store.js\":\"052df975793d5c89\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/default-themes/index.js\":\"d91dab30d6302757\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/default-themes/themes.js\":\"6076bff5ebc34240\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/diagnostics/facet.js\":\"c5602bc7105f6b70\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/diagnostics/useDiagnostics.js\":\"cc406a2549a6b408\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extension-prompts/dismissals.js\":\"3cfb776b4c6b9eb2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extension-prompts/index.js\":\"efa8522cdb4bf29a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extension-prompts/status.js\":\"d9bfca8a858f8713\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extension-prompts/store.js\":\"92d1866108bfc8e3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"f9a2c1eaa23c83dd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extensions-settings/ExtensionsSettings.js\":\"3578591b41f17265\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extensions-settings/actions.js\":\"d42fdc9fab3b5518\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extensions-settings/config.js\":\"f4563359a0d244d2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extensions-settings/dataExtension.js\":\"519055a57f8cd0df\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extensions-settings/effect.js\":\"df0a41859c25f397\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extensions-settings/index.js\":\"6091f03787259c74\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extensions-settings/propertyEditorOverride.js\":\"9efdbd8b836b00c6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extensions-settings/useToggleTree.js\":\"0ffc2e7631c685b1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extract-type/ExtractTypeDialog.js\":\"fe856d2d7559c6e7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"554752fafd515000\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extract-type/PropertyShapePicker.js\":\"c222bf297ddc5dd4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extract-type/action.js\":\"786ab047c9d5cad0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extract-type/index.js\":\"35d450d24f8b55c4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/find-replace/FindReplaceDialog.js\":\"06eff58d64b35fc5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/find-replace/HeaderItem.js\":\"83a64a4fee39760b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/find-replace/dataExtension.js\":\"ed1262ecdb2e69b6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/find-replace/index.js\":\"bac27c1b0079b7da\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/find-replace/search.js\":\"a5271e4f1a8407b2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/find-replace/toggleStore.js\":\"0243289c2ab87603\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/LocationPropertyEditor.js\":\"d77750d1fcf851e3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/MapView.js\":\"54f60b847bb2ee97\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/blockTypes.js\":\"7a729943738dd5c3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/codeMirrorExtensions.js\":\"adead7c09dc35c61\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/createOrFindPlace.js\":\"9e4c6a08774942cd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/currentLocation.js\":\"22130cc402b95f0c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/dataExtension.js\":\"859838c6fea5becc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/geoContentDecorator.js\":\"1e4ab641d5c04dc4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/googlePlacesClient.js\":\"ed2d437fbd77662c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/index.js\":\"774d201cef896916\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/locationsPage.js\":\"56b0f5844a9f5dc2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/mapViewport.js\":\"ead7f2618b38d4da\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/pickCurrentLocation.js\":\"bd9e33fc25383ecd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/placeAutocomplete.js\":\"f3fbb18a7260b2b0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/placeNameCollision.js\":\"df8db59ac7a9198a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/properties.js\":\"26fab9b3f0766f20\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/propertyEditorOverrides.js\":\"af5fd443b9bef4cf\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/query.js\":\"8e1e311f7aee638b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/usePlaceSearch.js\":\"9c6978d95e2d480c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"b1afbd1e4f269e2f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"f9705778cf31a78c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"9c97e6293bd7204a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/config.js\":\"b7a26dfdb17a9fd1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/dataExtension.js\":\"dca9fe9c695b27c6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/facet.js\":\"e2525898bce712bb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/grouping.js\":\"f9bb479e91cf5c06\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/index.js\":\"c250fb37563a8cf4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"ecd5efa50af3080c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/query.js\":\"5dd06efe1535849f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/resolveConfig.js\":\"b330523e92d447f3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"e7e9ce0c85c43eb5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"4fd5e7b1ba208bf9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/HtmlDocumentContent.js\":\"994fbcb271f7609f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/HtmlFrame.js\":\"8093020542dd6020\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/actions.js\":\"3745081b7fd593e8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/blockType.js\":\"0240072810b7c75e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/confirmRunScripts.js\":\"ab889fcb4aae1b68\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/dataExtension.js\":\"f1ccab8de790e4f1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/frameAnnotations.js\":\"15f9fcf071316d72\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/frameDocument.js\":\"2afda380e51913fd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/frameTheme.js\":\"299d042c6ec0495d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/index.js\":\"f753a03a914412ce\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/scriptConsent.js\":\"f1ea97400717d967\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/sourceMap.js\":\"8459cf0398ea7a2a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/useDocumentScripts.js\":\"253a5c3301546041\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/interaction-metrics/index.js\":\"8dfa1ead35d94292\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/interaction-metrics/record.js\":\"75831a02311f2b95\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/interaction-metrics/recordStore.js\":\"e99632de4b133dbc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/interaction-metrics/responsiveness.js\":\"a599860643e5e2b5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/interaction-metrics/schedule.js\":\"2031d80f406f768c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/interaction-metrics/sessionContext.js\":\"b7d7f903c4470633\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"dc6d0d5a19dc6f62\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"f58c2f9f073d4034\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/actions.js\":\"9796060ad525753f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/config.js\":\"f7cc758944f7b9a3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/dataExtension.js\":\"cf5f950467ec5c61\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/effect.js\":\"f306df7e9d1bf69f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/index.js\":\"8f5c88d15c873d24\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/keyCapture.js\":\"96d3030bb8bb63f8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/overrideStore.js\":\"d82e2c80642ee507\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"b0e6db94411af75b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/left-sidebar/HeaderItem.js\":\"4783246410dfc224\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/left-sidebar/LeftSidebar.js\":\"347d29566e098120\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/left-sidebar/actions.js\":\"a34db7525c4f0935\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/left-sidebar/facet.js\":\"c41b0c8376dbef8f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/left-sidebar/index.js\":\"3a49b2d0fb78fe7e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/left-sidebar/shortcuts.js\":\"e2afd8d73372bdc7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/left-sidebar/toggleStore.js\":\"b0f5aa4d631aa472\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/merge-blocks/MergePicker.js\":\"c856f5b45fa3719b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/merge-blocks/index.js\":\"7f8f0960d2b2065f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/merge-blocks/mergeAction.js\":\"5fb32118047f59b9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/merge-blocks/strategy.js\":\"ab76501c3b7a2212\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-bottom-nav/Button.js\":\"ddafd4ecb6447ee5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"875a72a4001ace2c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-bottom-nav/defaultItems.js\":\"34ef89e599fc4e66\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-bottom-nav/facet.js\":\"f169d83a6c64ac71\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-bottom-nav/index.js\":\"b388bb9d5f95d16b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"31552ac34b88cc00\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-keyboard-toolbar/actions.js\":\"31275669d9e05ec7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"7ae31b9fd5c2cb5d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-keyboard-toolbar/facet.js\":\"a38dc59a3a0ad5f3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-keyboard-toolbar/index.js\":\"ac331f495b3f692f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/move-blocks/MoveDestinationPicker.js\":\"8113c685792c2b11\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/move-blocks/blockSubtreeMembership.js\":\"d47d6230a26b466e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/move-blocks/contextMenuItem.js\":\"070d88e075d1e835\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/move-blocks/index.js\":\"5bc8b3bb9605f871\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/move-blocks/moveAction.js\":\"216b3b576fb087ba\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/move-blocks/moveBlocks.js\":\"9b75c49898f218d6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/move-blocks/selectionAfterMove.js\":\"0d46e229518d00a8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/onboarding/TutorialBanner.js\":\"8d001416db3cea9a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/onboarding/action.js\":\"41a4555302f04592\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/onboarding/bannerDismissal.js\":\"d62c5882274a562b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/onboarding/documents/cheatSheet.js\":\"c084c6efe7016d29\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/onboarding/index.js\":\"09b48b4dc6c9306d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/onboarding/keys.js\":\"acf7a2366cdc32c3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/onboarding/landing.js\":\"95098aebb144bb83\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/onboarding/outline.js\":\"c8191f9ad22f03d1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/onboarding/seed.js\":\"c38c2267febedd81\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/PerfTrendDialog.js\":\"03800b3c9f759a8a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/analyze.js\":\"20ce4bc16435c8e3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/diagnosticsSource.js\":\"a0b2ed7e64a5700a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/index.js\":\"f67db3af0e70aa94\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/load.js\":\"5a40dc6f985c744c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/monitorRun.js\":\"e7f31d1939d2f9b6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/schedule.js\":\"6fb21fafa17507a3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/series.js\":\"30462dcd5f665800\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/store.js\":\"1b743c00b3a61c03\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/trendAction.js\":\"6929e33753f9d154\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/verdict.js\":\"114dd2df5c49b9cb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/plain-outliner/clickToEditAction.js\":\"da80d23accad1975\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/plain-outliner/index.js\":\"37039d2e69a3891f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/plain-outliner/interactions.js\":\"b9ebb6882d9b022d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"254f10176ced9e18\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/properties-migration/MigrationGate.js\":\"3549bf17af203bee\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/properties-migration/MigrationGateDialog.js\":\"232514fa9ee19231\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/properties-migration/action.js\":\"5a86ddf14fa19adc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/properties-migration/index.js\":\"b7388bb35585683a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/properties-migration/localRunMessage.js\":\"ae6edf6aa28b519c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/properties-migration/plugin.js\":\"3dd9ee9d7439e20e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/properties-migration/progressReport.js\":\"e395dcbc106388ee\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/properties-migration/sweepProgress.js\":\"415ed410254f1699\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/property-rows/FieldRowRenderer.js\":\"c42150aaf12c8af2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/property-rows/ValueRowRenderer.js\":\"b1fdf34b41e320b6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/property-rows/actions.js\":\"38003c4cdb577819\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/property-rows/autocomplete.js\":\"afa1f5f80ce0b4f9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/property-rows/fieldRow.js\":\"bc8180d5c0ff2cce\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/property-rows/index.js\":\"e67b1ff922e13352\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/property-rows/referenceWarning.js\":\"ed883f848540d008\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/property-rows/valueAutocomplete.js\":\"6ba1bf9998502864\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/property-rows/valueSchema.js\":\"7f402bfe75ccff50\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/quick-find/HeaderItem.js\":\"09a83ee016b9271c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/quick-find/QuickFind.js\":\"c0c093297fb1ed43\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/quick-find/index.js\":\"19cf1629ffbad49c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/quick-find/recents.js\":\"dbca79c8ef4ddd06\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/quick-find/resultItems.js\":\"9172be0e13d3aff7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/quick-find/selection.js\":\"5ca00f2fdacde639\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/quick-find/toggleStore.js\":\"fec371119155fdfd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/recents/HeaderItem.js\":\"467917b093e5c4b3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/recents/RecentsPageBlockRenderer.js\":\"abe0c2c031b4f615\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/recents/grouping.js\":\"6b2eb981ce2490f7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/recents/index.js\":\"8e3294a150f5d60b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/recents/target.js\":\"c2e5add247f78409\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/codeMirrorExtensions.js\":\"623df5aa441e1820\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/contentPrefill.js\":\"6dd9c70db0d4749d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/dataExtension.js\":\"4abe066daa4a8f74\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/index.js\":\"418c37513acddc41\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"c8cbbb3bbd42a1ce\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/invalidation.js\":\"23e4e63fca71c4ae\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/localSchema.js\":\"b5c9a4b1dbac7152\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/markdown/blockrefs/index.js\":\"900c2aec3f2db5a1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"c43588d6b872be65\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/markdown/index.js\":\"4727c2e3635ea276\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/markdown/referenceNode.js\":\"204828a8340e3bd8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/markdown/remark-reference-occurrences.js\":\"4ef198eaa2dff702\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"951880c6cff2fb11\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/markdown/wikilinks/index.js\":\"6d4af7705600c086\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"aa1858964391ee4c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"16b86c2eb338b7b7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/mergeRetargetProcessor.js\":\"b14b0ffce03aa89b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/parseFence.js\":\"4e4aadd049396b7e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/referenceParser.js\":\"90d3c7082f6a9937\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/referenceProjection.js\":\"afd5e732c8c9ec26\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/referencesProcessor.js\":\"3c167499adbd7e9b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/renameProcessor.js\":\"f7ed7acbeca66cdf\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/spanReplacement.js\":\"1ade3e876204b9a9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/rich-paste/htmlToOutline.js\":\"438ef06d15109b67\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/rich-paste/index.js\":\"05feb0b2edfdf8d7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/rich-paste/normalizeClipboardDom.js\":\"f4d21ccdbfebc5c8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/rich-paste/pasteDecision.js\":\"153cf51cabbf5319\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/action.js\":\"5914f9938fdc1482\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/blockIds.js\":\"a23820c15b2e707e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/content.js\":\"1c2f7395a6bee106\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/effect.js\":\"f33e00e3823a2688\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/ids.js\":\"d3868c6a41a0dc37\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/import.js\":\"36acf0ba7a8ae92c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/index.js\":\"72f6da03a699f5da\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/plan.js\":\"ca23ddd01cc1b088\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/plugin.js\":\"b1bf9d43d09d72a9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/promotion.js\":\"8d654081a0e71926\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/properties.js\":\"5dbbcd21ca734b2a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/references.js\":\"e8de1b28892b8ef4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/report.js\":\"7e864c6eacc875ab\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/roamMemo.js\":\"ec4c759be340e860\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/runtime.js\":\"3d6651aefac9e13d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/schemaReconciliation.js\":\"d2f0dd7e2781fe70\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/srsMarkers.js\":\"0727356acbb75174\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/todo.js\":\"275d17853234188c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/typeCandidates.js\":\"32d4389f1700dd0c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/types.js\":\"fe35e6f21504f6ec\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/search-health/index.js\":\"5c9d5b91397b5bbe\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/search-health/store.js\":\"441f082af60776b9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/shortcut-help/HeaderItem.js\":\"39ed41cd2643b331\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"2ded39ff355b401a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/shortcut-help/index.js\":\"f8ffc391a31088d1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/shortcut-help/model.js\":\"880065816f295d5b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/shortcut-help/toggleStore.js\":\"dbf4c3ad5b38cfe4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/shortcut-help/useKeyInspector.js\":\"7c5a21a4f7c3d8cf\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"2f408b04fd8fe9a8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/spatial-navigation/ShellDecorator.js\":\"c0f5aeb502aa04d0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/spatial-navigation/actions.js\":\"85f8800174eb8417\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/spatial-navigation/exclusionsFacet.js\":\"1e8daba418067158\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/spatial-navigation/index.js\":\"c0df701abe1c885d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/spatial-navigation/shell.js\":\"e44de1e1b82f8dc5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/spatial-navigation/surface.js\":\"c4c25b48defb651f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/spatial-navigation/walker.js\":\"adbf9307bd7253f8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/RescheduleToast.js\":\"f2f8d6b25bf3e128\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/dataExtension.js\":\"ef5eccda28de032d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/index.js\":\"ac363037b8e4bdca\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/indicator.js\":\"b43f71238867a6ed\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/moveSrsState.js\":\"399682c7396a60bb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"7c83fb43da3bd686\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/scheduler.js\":\"d12378b3fa89c2ae\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/schema.js\":\"8eafef75c5c6c8d3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"ba474604373abcab\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/srsClipboard.js\":\"f6e8e58289763b42\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"c5ddfe4337d4708f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/DailyNoteReviewHint.js\":\"bf35933c527f178d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/DeckPicker.js\":\"69122acf3429f5d4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/ReviewControls.js\":\"9c12470f00626f3a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/ReviewDeckRenderer.js\":\"5de23cc144a7526c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/ReviewSession.js\":\"5853fdedec5cb182\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/actions.js\":\"9f4f760af296c46d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/archive.js\":\"6289c04cef1978af\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/dataExtension.js\":\"d72d200aefe82b43\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/deck.js\":\"4242f428f0940bc2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/dueQuery.js\":\"1684f1f84d5f0595\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/gradeDecision.js\":\"2b162ae4e276be75\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/index.js\":\"1117e95e94ec4395\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/keyHints.js\":\"2f58a65e225eda87\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/reviewCardLayout.js\":\"abca25e1fec2bec8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/reviewProgress.js\":\"a5aa8d1c6057bd17\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/schema.js\":\"ac20e5ba7a22915c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/useDueCards.js\":\"dbd184e662132041\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/startup-metrics/index.js\":\"869da4f030342ba2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/startup-metrics/record.js\":\"95e574c4675d0fba\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/storage-persistence/index.js\":\"9cfd2730b2932c0f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/storage-persistence/persistenceStatus.js\":\"f5da2e335ed9f229\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/storage-persistence/requestAction.js\":\"db4e9b591f84dcd0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/supertags/TypeChipsDecorator.js\":\"5b4cc2fe98d4af7a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/supertags/codeMirrorExtensions.js\":\"6811f88a72293df4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/supertags/index.js\":\"1624647865d72c2c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/supertags/typeAutocomplete.js\":\"12b93543f91ccac3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"f14bb90b078436c8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/swipe-quick-actions/actions.js\":\"19bc77c5120da8c4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/swipe-quick-actions/anchor.js\":\"a8385403371651c0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/swipe-quick-actions/events.js\":\"4917098abf2bd1f2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/swipe-quick-actions/gestureActions.js\":\"0e2307fbd30a52be\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/swipe-quick-actions/index.js\":\"ddf3d4f3bc096034\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"9d36d81152e4d33f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/sync-metrics/collect.js\":\"c9c4fa8c57dbea82\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/sync-metrics/index.js\":\"8c1818f99b8297d0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/sync-metrics/record.js\":\"e43dcbf04be38cc1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/system-status/RejectionDialog.js\":\"1310284b20447eac\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/system-status/SystemStatusHeaderItem.js\":\"6c7b43ca53d9ecf0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/system-status/index.js\":\"fdb5540eb7bcce58\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/system-status/model.js\":\"ef3fcecf8dd566a5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/system-status/queueCounts.js\":\"131c1d6ac53f044c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/system-status/rejectedHelpers.js\":\"9a4e710705ded0fd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/system-status/rematerializeAction.js\":\"f1ba543ce32a2fc5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/system-status/useHysteresis.js\":\"6f9ec0328e8bc26b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/ColumnHeaders.js\":\"4dd3899187449238\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/QueryUi.js\":\"4b1e884a6da01525\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/TableLayout.js\":\"28dbb5b85dade8f3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/actions.js\":\"829ebbf1ff2434ea\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/cellEdits.js\":\"c62a336a9300e8b3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/childrenViews.js\":\"d035d173d691e9d1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/columns.js\":\"041f8d7fff92e9a2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/controller.js\":\"18484df182a31953\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/convert.js\":\"3584cc2656fa5c3f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/dataExtension.js\":\"f873990e1659ee61\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/index.js\":\"9b24d4f99756c921\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/keys.js\":\"e677e335255742f7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/model.js\":\"9a8d8faeb2a6cc11\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/query/QueryText.js\":\"1797d80e0e45dfc7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/query/backfill.js\":\"5b1601b775f2fa35\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/query/completion.js\":\"6d6c85a662214c76\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/query/format.js\":\"becdbaa1747f939e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/query/parse.js\":\"d1ebbed32533afb5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/query/queryValue.js\":\"98bbe4eb96e40819\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/query/registrations.js\":\"c77c0453e7c607a0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/query/source.js\":\"e09fd712192ca730\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/registry.js\":\"161e98c05ef9063c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/rowGutter.js\":\"7f915ed98d439c68\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/rowVerbs.js\":\"a39725c887fc4afe\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/schema.js\":\"a6c47dd6c9c4cad7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/sort.js\":\"3cae90acd79d64be\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/theme-toggle/effect.js\":\"ee6296572b77df03\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/theme-toggle/index.js\":\"c62e980f1d8f0b31\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/theme-toggle/theme.js\":\"7ebb81e80c489f0d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/todo/actions.js\":\"7716559f318fccba\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/todo/dataExtension.js\":\"1432c7d70203fb25\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/todo/index.js\":\"1a6616579a8dfa66\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/todo/schema.js\":\"47d8f95e0f398349\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/touch-selection/TouchSelectionLayer.js\":\"29ea7c0d9a322dbd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/touch-selection/actions.js\":\"aed701a8faab75da\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/touch-selection/defaultItems.js\":\"121156b7b086b26a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/touch-selection/facet.js\":\"3094d9414a8ad176\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/touch-selection/holdRecognizer.js\":\"6a5108062b0e18e3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/touch-selection/index.js\":\"bf862612e373eabf\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/update-indicator/UpdateIndicator.js\":\"a1b24b598ad43bea\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/update-indicator/index.js\":\"454a8ef1d0ffc476\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/update-indicator/loadTimes.js\":\"e4f44bb5cd88cf6e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/VideoNotesRenderer.js\":\"e289abc2537330e4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/VideoPlayerRenderer.js\":\"dc4696f123e86b49\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/VideoTimeStamp.js\":\"b0c2e6aad72ce778\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/actions.js\":\"b80e33ccb49fe270\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/index.js\":\"903e395054b80063\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/markdown.js\":\"c6ec3c89e55b7b44\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/notes.js\":\"8ee108e46b31fe1f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/registry.js\":\"584c7849ff4ebe88\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/remark-timestamps.js\":\"b77ec15a9da86066\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/view.js\":\"2cecaca38f42f98e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/vim-link-hints/LinkHints.js\":\"ad03e2cebbd04a8c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/vim-link-hints/index.js\":\"77e92ce8de47b30e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/vim-link-hints/model.js\":\"3e02bce5e7f4590f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/vim-link-hints/settings.js\":\"65f16aea91b513cf\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/vim-normal-mode/actions.js\":\"49e4ef1d73e02f4c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/vim-normal-mode/index.js\":\"0ba8be19b2ac20d5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/vim-normal-mode/interactions.js\":\"ea7a1a42def130e9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/workspace-header/index.js\":\"ccc27852d7427c6e\",\"/knowledge-medium/pr-preview/pr-1941/src/registerServiceWorker.js\":\"3523408027fbd3e2\",\"/knowledge-medium/pr-preview/pr-1941/src/requestPersistentStorage.js\":\"df3191404670da42\",\"/knowledge-medium/pr-preview/pr-1941/src/services/authRequestDeadline.js\":\"d8ae73c9c976392e\",\"/knowledge-medium/pr-preview/pr-1941/src/services/authStorage.js\":\"fb22b81d37a9c6a9\",\"/knowledge-medium/pr-preview/pr-1941/src/services/powersync.js\":\"2522b2a8cc5454c1\",\"/knowledge-medium/pr-preview/pr-1941/src/services/supabase.js\":\"824a70357f05f3f4\",\"/knowledge-medium/pr-preview/pr-1941/src/services/uploadErrorClassifier.js\":\"f88389b2081ef585\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/ActiveContexts.js\":\"0c46a49acae97d52\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/HotkeyReconciler.js\":\"9fdd8075b13b2536\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/WipeLocalDataDialog.js\":\"89f23bc63487d7e0\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/actionDispatch.js\":\"c43d851b47f34644\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/actionKeyHints.js\":\"1c268b8841a43556\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/actionRefItems.js\":\"d7a0f03c7f3bec5f\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/applyKeybindingOverrides.js\":\"a4a1eb5d64d9b7e7\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/blockActions.js\":\"cd70cf8edad897a8\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/blockMergeGesture.js\":\"6f1880e6a5d41aeb\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/canonicalizeChord.js\":\"09ed7f91da671f84\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/defaultContexts.js\":\"f51a2b4b4c07c39e\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/defaultShortcuts.js\":\"effb0ed539dc5ff2\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/effectiveActions.js\":\"3eb9d8b1b05a69fc\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/formatChord.js\":\"c4076098915836fb\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/gestureAction.js\":\"d4086cdcc3ae2e7b\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/gestureBinding.js\":\"cae1d1606df80b23\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/holdRegistry.js\":\"25cf4fa7d00ba578\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/keybindingConflicts.js\":\"7cbc1876f70ef6d1\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/keybindingOverrides.js\":\"13408146b999e41a\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/pointerAction.js\":\"4aaa7c9e41371141\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/resolve.js\":\"efe097fac43469b0\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/runAction.js\":\"6a2c99c250928dc1\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/sequenceMatcher.js\":\"a28c4b3281a06eda\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/types.js\":\"057ecd33595026e4\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/useActionContext.js\":\"9ebb4e71d7a97194\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/useActionDiscovery.js\":\"a20d53e560bc606e\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/utils.js\":\"4060c72887b30759\",\"/knowledge-medium/pr-preview/pr-1941/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1941/src/sw/bootStore.js\":\"6ed9eefaa222ce2f\",\"/knowledge-medium/pr-preview/pr-1941/src/sw/previewDatabases.js\":\"c7980d5298738cc0\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/byteTransform.js\":\"5a323af4a04083c2\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/attachmentCleaner.js\":\"dd0e497952d327f5\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/bundle/attachmentParts.js\":\"34c224d979c1232f\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/bundle/bundleParts.js\":\"51c480b944f1652c\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/bundle/bundleRecord.js\":\"6ca2ff6d98428d62\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/bundle/manifest.js\":\"f5175fb91ec76d92\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/bundle/takeBundle.js\":\"6109eb44d2a05782\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/bundle/verifyBundle.js\":\"f21b37eda0a51f09\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/cleaningStage.js\":\"d8ead44c15281dd7\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/conversionKey.js\":\"d46a9d98dcafd669\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/conversionServer.js\":\"ce294722f5e19dc4\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/flip.js\":\"ac893f2ecf1b8069\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/flipAttempts.js\":\"0585ff8fd9d671b4\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/pages.js\":\"081981c36c901cab\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/preflight.js\":\"3c0999624e4b8490\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/reseal.js\":\"30fd351130386216\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/runConversion.js\":\"3979be6fd739b8c3\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/runLock.js\":\"d8652ad50307b209\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/sealing.js\":\"ddfb8588f2b247ae\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/sealingStage.js\":\"3f3523f75f49794a\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/stage.js\":\"e2d554562c52386e\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/verifyReseal.js\":\"078966f639f4d52f\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/aad.js\":\"f57abee78b9e96b0\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/aead.js\":\"984164782f5b9ce3\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/base32.js\":\"e486dc7cb5d9b01d\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/base64url.js\":\"afa618788e6adde2\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/binaryEnvelope.js\":\"cf58dc36fd8b8d7b\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/byteAead.js\":\"495d3af38838d5da\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/canary.js\":\"a993309d5a4b5f91\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/contentHash.js\":\"b5e9b9c5480852da\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/contentKey.js\":\"1a43899f0327ef52\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/derivedIdNamespace.js\":\"4789342bb59eee21\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/envelope.js\":\"4779951abfc0a1ad\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/hex.js\":\"63b52b0b34dcd6af\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/sha256Hex.js\":\"1b8f30b1a41cc1fc\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/workspaceKey.js\":\"ecf534499f00d490\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/conversionState.js\":\"64b4c593ca06c14d\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/flows/createEncryptedWorkspace.js\":\"b4e19eba0eb7872f\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/flows/pastedKey.js\":\"a11ca08d2eab394b\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"1362495d1a60cbb3\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/flows/upgradeWorkspacePin.js\":\"4e49615c743bfe26\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/keyStore.js\":\"0abb271547a619ec\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/mintWorkspaceKey.js\":\"9b9a3b741188eacd\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/modePin.js\":\"72881472f5df4f83\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/openWorkspaceKeys.js\":\"66aa08abd3bd13a2\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/resolveWorkspaceEntry.js\":\"71540c1b33c19e2d\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/resolver.js\":\"edc5a94bcdc72370\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/workspaceAccess.js\":\"d175a0be5cf55a8c\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/transform.js\":\"c864050ff94e0a56\",\"/knowledge-medium/pr-preview/pr-1941/src/themeBootDefaults.js\":\"63c756b2fcb6dc28\",\"/knowledge-medium/pr-preview/pr-1941/src/types.js\":\"7bcd4b0dadcf047d\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/ClientLocalSettings.js\":\"4844620c2af114bb\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/abortableSleep.js\":\"fa044ae05b6f5d8a\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/array.js\":\"4d34b43afa8b4ae5\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/backlinkAutocomplete.js\":\"6c1db6470e461764\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/blockCrumbs.js\":\"6b7f0a3843fd5a60\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/blockrefAutocomplete.js\":\"41a3af498d001637\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/cadencedIdleJob.js\":\"6a393b26e8d81754\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/callbackSet.js\":\"caf2fb1c04ec2a3a\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/clientId.js\":\"995d992149791b42\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/codemirror.js\":\"e17fa1be60080455\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/codemirrorCompletion.js\":\"bbe369c2ea581e5f\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/copy.js\":\"fde17b0598d327ab\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/dailyPage.js\":\"2ff3d566d80b8e42\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/dbForensics.js\":\"9204fd1c34c44b07\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/dbForensicsHooks.js\":\"f58093ae6078d4d0\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/deleteBlockThroughUi.js\":\"2a6d2951a2a4a2ee\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/dialogs.js\":\"af84fed9b6554867\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/dom.js\":\"e8d8ada2e8521102\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/downloadBlob.js\":\"be2edf2735f7d720\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/drawnWalk.js\":\"d4796dea3085ed08\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/exportSqliteDb.js\":\"778a4ec931f33ad0\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/fileSystemAccess.js\":\"7affbb284333978a\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/flipSlide.js\":\"20e60e17769cd333\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/fnv1a.js\":\"ba9e1cb2574c9ced\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/formatBytes.js\":\"1d9e443286d665e8\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/fuzzyRank.js\":\"fa03d6d66098ac15\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/idbKeyedStore.js\":\"6e0861350e642ac6\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/idleCallbackPolyfill.js\":\"ddb2eec3f84852ed\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/keyboardAwareScroll.js\":\"b85f90b63f6ae00f\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/keyboardViewport.js\":\"a677836dc466417c\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/lastWorkspace.js\":\"5a645fb9acce46b0\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/layoutColumns.js\":\"0d525ee5458d5d34\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/layoutSessionDom.js\":\"5065e065efb150fc\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/layoutSessionId.js\":\"2e198996a8757312\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/linkClickGestures.js\":\"20527b8caa56ac17\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/linkTargetAutocomplete.js\":\"1e343d6a2b31d054\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/localDbCorruption.js\":\"a3d8e89d266be76e\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/localDbRecovery.js\":\"1301d179263e594c\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/markdownParser.js\":\"8aba43c6928c836c\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/memoize.js\":\"de32ac5e032e7346\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/nameFieldCommit.js\":\"44e85cee74bb36b1\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/nameList.js\":\"5db08e06a63ebafb\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/navigation.js\":\"b4c0c97549108f58\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/omnilinerNamespace.js\":\"745c30c18e48664e\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/opfsPageScan.js\":\"c179c1e23db4d84d\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/panelClearance.js\":\"207246326cd474d3\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/panelHistory.js\":\"fe2732a684053227\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/panelLanes.js\":\"7ab2aa67ac92830f\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/panelLayoutProjection.js\":\"957a220ccde3b3c7\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/panelScrollAnchor.js\":\"ccaf09991084a7c4\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/panelUrlFlags.js\":\"99634fe4d3d12786\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/platform.js\":\"13fbbfb0b86c4e05\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/pluralize.js\":\"eb8d3d7320ed8d54\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/propertyCreation.js\":\"95b0060e3e88fde6\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/propertyNavigation.js\":\"093ce4aad84a6eef\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/propertyValueContext.js\":\"0581645b81cfc705\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/react.js\":\"1f26c6f79453672e\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/relativeDate.js\":\"db612f3b733a1928\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/relativeTime.js\":\"d76cb2ebb1724cd1\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/renderScope.js\":\"b1e526c5f68f7416\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/resolvedThenable.js\":\"5459312ab67ed0d3\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/routing.js\":\"12dfacfdf356afcc\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/safeMode.js\":\"8848d017105e8f50\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/scheduleIdle.js\":\"ab7eb529ef9f4806\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/screenWakeLock.js\":\"69e22910d164ef0b\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/selection.js\":\"be402711a5ec76b5\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/softKeyboardGrab.js\":\"257b37233879b530\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/startupTimeline.js\":\"37c4fb2853623876\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/state.js\":\"4560a893a8dec84f\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/string.js\":\"22b90af6d24183c6\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/surfaceZoom.js\":\"65cf63ed507c7ca7\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/time.js\":\"732ec17330e3e399\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/toast.js\":\"f240e32d59953a98\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/toggleStore.js\":\"bcb93a000c3cc8f2\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/untilStopped.js\":\"78fc504f5bf657e3\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/userActivity.js\":\"386e9be7d5e73e5f\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/viewTransition.js\":\"65e85d6676c910bd\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/viewport.js\":\"528f2221d31406db\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/webLock.js\":\"7ecbbff176ba873e\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/workspaceRecovery.js\":\"ec8e9922288ddf0b\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/workspaceSnapshotStore.js\":\"27b1a50f95731e39\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-compiler-runtime.js\":\"4edf92df049803f9\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-dom-client.js\":\"569232a0df1fde39\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-dom-server-edge.js\":\"01febbe6366fd434\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-dom-server.js\":\"26ccfb061d67b1df\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-dom-static-edge.js\":\"010e78bcb37c7242\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-dom-static.js\":\"be549544e01d3fd2\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-dom-test-utils.js\":\"868234259e35d483\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-dom.js\":\"489f5af198f31083\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-jsx-runtime.js\":\"811b04bfd59702eb\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react.js\":\"77e1a3d733b388c1\",\"/knowledge-medium/pr-preview/pr-1941/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1941/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1941/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

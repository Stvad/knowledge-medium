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
		buildId: "1e140f100747-38f81b84",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1941/\":\"22bd03bd98865f65\",\"/knowledge-medium/pr-preview/pr-1941/index.html\":\"22bd03bd98865f65\",\"/knowledge-medium/pr-preview/pr-1941/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1941/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1941/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1941/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1941/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1941/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1941/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1941/assets/FacadeVFS-DFuy8ge5.js\":\"2b0b305a848f91ff\",\"/knowledge-medium/pr-preview/pr-1941/assets/OPFSCoopSyncVFS-Ei4RtiCX.js\":\"6492069f901ace78\",\"/knowledge-medium/pr-preview/pr-1941/assets/OPFSWriteAheadVFS-C65NLisZ.js\":\"0569d30bfd531019\",\"/knowledge-medium/pr-preview/pr-1941/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1941/assets/wa-sqlite-DEr4ov9P.js\":\"3bd811088a7faaa3\",\"/knowledge-medium/pr-preview/pr-1941/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1941/assets/wa-sqlite-async-BK2ISvTq.js\":\"0b6de4674d978919\",\"/knowledge-medium/pr-preview/pr-1941/assets/worker-CbgHW88K.js\":\"048b2340aff8d326\",\"/knowledge-medium/pr-preview/pr-1941/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1941/chunks/app-tdaEfsk7.js\":\"f73d63e718b74b7a\",\"/knowledge-medium/pr-preview/pr-1941/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1941/index.js\":\"d92176278ef3ab33\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1941/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1941/assets/AccessHandlePoolVFS-BrXJpVRC.js\":\"7644e4c82750c947\",\"/knowledge-medium/pr-preview/pr-1941/assets/IDBBatchAtomicVFS-DQFhM61d.js\":\"fb3d278dcb3c4cab\",\"/knowledge-medium/pr-preview/pr-1941/assets/MemoryVFS-BsU43ShQ.js\":\"04100e0a91eb0b74\",\"/knowledge-medium/pr-preview/pr-1941/assets/SimpleOpfsFileSystem-BCNbqp-2.js\":\"37b77b17d8154faf\",\"/knowledge-medium/pr-preview/pr-1941/assets/mc-wa-sqlite-BADScE2f.js\":\"8c37363205b905b4\",\"/knowledge-medium/pr-preview/pr-1941/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1941/assets/mc-wa-sqlite-async-BGnZhPAr.js\":\"917aa6bf2929a7f6\",\"/knowledge-medium/pr-preview/pr-1941/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1941/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1941/chunks/AccessHandlePoolVFS-B016SZOW.js\":\"1c9bcf078ff37c8e\",\"/knowledge-medium/pr-preview/pr-1941/chunks/FacadeVFS-B2kWybSv.js\":\"61b3e11719fe06c8\",\"/knowledge-medium/pr-preview/pr-1941/chunks/IDBBatchAtomicVFS-DpXESxuZ.js\":\"00de7c7d4fab1f81\",\"/knowledge-medium/pr-preview/pr-1941/chunks/MemoryVFS-Ccs_IrX6.js\":\"9a52136293775cd5\",\"/knowledge-medium/pr-preview/pr-1941/chunks/OPFSCoopSyncVFS-nNssYi9K.js\":\"7f0438c84f5c27c3\",\"/knowledge-medium/pr-preview/pr-1941/chunks/OPFSWriteAheadVFS-DaPoBAyk.js\":\"ec62fc076850fba6\",\"/knowledge-medium/pr-preview/pr-1941/chunks/Preview-DVuVQMlz.js\":\"3d45cc88138ef961\",\"/knowledge-medium/pr-preview/pr-1941/chunks/SimpleOpfsFileSystem-DZDEPbt9.js\":\"0a159bee3dc09dc7\",\"/knowledge-medium/pr-preview/pr-1941/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1941/chunks/card-JPWZo8u8.js\":\"d777f8b17de2e5cb\",\"/knowledge-medium/pr-preview/pr-1941/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1941/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1941/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1941/chunks/dist-DgJyO2OL.js\":\"ee44d1ae36006b10\",\"/knowledge-medium/pr-preview/pr-1941/chunks/freezeExtensionImports-NJrADkJJ.js\":\"46428bbd62a4b97b\",\"/knowledge-medium/pr-preview/pr-1941/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1941/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1941/chunks/mc-wa-sqlite-CkIk7LUU.js\":\"edb30351699aaa6c\",\"/knowledge-medium/pr-preview/pr-1941/chunks/mc-wa-sqlite-async-Bmdagnz6.js\":\"bb8b1d5cc614caf2\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-66M449kz.js\":\"70f1e63313b9bbc1\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-93jfhguY.js\":\"8c15940b0c1ece09\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-BDb6jYOe.js\":\"a49a5f175ec64989\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-Bz3r-1xO.js\":\"c230dd2ee466e6b6\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-D7jq765Y.js\":\"78b77a5f2f368a46\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-DPY-wEzp.js\":\"aab9fb8b317800ea\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-DXHKIL1T.js\":\"ad2526dc1c96d48d\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-Dnlr3Gr7.js\":\"61e2b11d21aec40d\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-dom-server-legacy.browser.production-X_rSLdjw.js\":\"f4e8db6cada11736\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-dom-server.browser.production-CgCK8Tv5.js\":\"48662e2893a81991\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-dom-server.edge.production-BuGYKAvT.js\":\"94345fb9061c83e3\",\"/knowledge-medium/pr-preview/pr-1941/chunks/server.browser-Czz0rjuZ.js\":\"26b1dce7b776bcd2\",\"/knowledge-medium/pr-preview/pr-1941/chunks/textarea-DAsEf4XP.js\":\"5886a5e06841a59f\",\"/knowledge-medium/pr-preview/pr-1941/chunks/ui-CSm_R0gq.js\":\"bcdc956170a9bffd\",\"/knowledge-medium/pr-preview/pr-1941/chunks/wa-sqlite-W5HL3fm7.js\":\"59392c1339ef7dd3\",\"/knowledge-medium/pr-preview/pr-1941/chunks/wa-sqlite-async-Q_8B3L9v.js\":\"838d7dee725e778a\",\"/knowledge-medium/pr-preview/pr-1941/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1941/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1941/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1941/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1941/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1941/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1941/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1941/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1941/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1941/src/App.js\":\"239f2d50cb79556f\",\"/knowledge-medium/pr-preview/pr-1941/src/appUpdate.js\":\"450ecc9d503faf54\",\"/knowledge-medium/pr-preview/pr-1941/src/appVersion.js\":\"e988c4d13e93fc0d\",\"/knowledge-medium/pr-preview/pr-1941/src/bootstrap/initialLayout.js\":\"7ab81412b5d50ee3\",\"/knowledge-medium/pr-preview/pr-1941/src/bootstrap/openWorkspaceData.js\":\"a0cd1fa589fd01c9\",\"/knowledge-medium/pr-preview/pr-1941/src/bootstrap/resolveWorkspace.js\":\"341a85e0d22b8f6f\",\"/knowledge-medium/pr-preview/pr-1941/src/bootstrap/workspaceBootstrap.js\":\"ce4d02e7d73217e3\",\"/knowledge-medium/pr-preview/pr-1941/src/components/BlockComponent.js\":\"aada40f0f880294c\",\"/knowledge-medium/pr-preview/pr-1941/src/components/BlockCrumbs.js\":\"b455e702cbd93aac\",\"/knowledge-medium/pr-preview/pr-1941/src/components/BlockEditor.js\":\"d32f193e37e4020e\",\"/knowledge-medium/pr-preview/pr-1941/src/components/BlockLoadingPlaceholder.js\":\"26bcbb0c82b724d8\",\"/knowledge-medium/pr-preview/pr-1941/src/components/BlockProperties.js\":\"c599b456f4095a31\",\"/knowledge-medium/pr-preview/pr-1941/src/components/BlockSearchPicker.js\":\"69a694c051578454\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ConfirmBulkDeleteDialog.js\":\"4f46ae62f3566222\",\"/knowledge-medium/pr-preview/pr-1941/src/components/DividerHandle.js\":\"a62326835bf78447\",\"/knowledge-medium/pr-preview/pr-1941/src/components/DraftEditor.js\":\"af05ebaf1fde3ddd\",\"/knowledge-medium/pr-preview/pr-1941/src/components/GutterPill.js\":\"190e7acbdeff6caa\",\"/knowledge-medium/pr-preview/pr-1941/src/components/Header.js\":\"fdabcc3129d26bf6\",\"/knowledge-medium/pr-preview/pr-1941/src/components/LazyBlockComponent.js\":\"91603bfaa80ebdcc\",\"/knowledge-medium/pr-preview/pr-1941/src/components/Login.js\":\"fa78167eec78aafb\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ZoomableSurface.js\":\"d784ada58670008d\",\"/knowledge-medium/pr-preview/pr-1941/src/components/editModeKeepalive.js\":\"adfc3afa72505056\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyDisplay/PropertyDisplayScope.js\":\"79fa64dc5b0f4d4f\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"814e2e9ce55ade2c\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyEditors/RefPropertyEditor.js\":\"6009c343e3e92077\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyEditors/RefTargetTypePicker.js\":\"400bb7e604d0f1e9\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyEditors/SelectPropertyEditor.js\":\"2c573e079ca67bb7\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyEditors/TypesPropertyEditor.js\":\"8b73fe10b480c8a0\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyEditors/defaults.js\":\"057eac0635814e1e\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyEditors/kernelValuePresets.js\":\"c93467e6ef8a78c7\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyEditors/selectablePresets.js\":\"4b57220518206fc3\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyEditors/typesPropertyUi.js\":\"54c71a4aa8cbdeb1\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/AddPropertyForm.js\":\"79eba696b55925ee\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/PropertyPicker.js\":\"2839b10040e59d45\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/PropertyRow.js\":\"4822bac4ecbbee4f\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/Rows.js\":\"1caaf1bc915d261f\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/actions.js\":\"103c00dd5b177738\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/declarationOnly.js\":\"0801d1bb77950e62\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/layout.js\":\"062d8445819373fd\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/model.js\":\"041baff80b486351\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/shapeUi.js\":\"2c58b8706d70ef28\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/shapes.js\":\"bb54610d80028cfa\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/usePropertyEditingActivation.js\":\"03d0cf0446d5754e\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/visibility.js\":\"3bcef49b8a25cf13\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanelSections.js\":\"0eca0d4e24bdb63e\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/BlockEmbed.js\":\"eaa59ed12ff81d0a\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/BlockLink.js\":\"171c34085272ad23\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/BlockRef.js\":\"a35214d2e695eee5\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/CompactReferenceLink.js\":\"d8154bc33f0ba0ea\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/ReferenceLink.js\":\"9a010cace30720aa\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/cycleGuard.js\":\"d2ba3c8d41d1385f\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/cycleGuardContext.js\":\"a460b59027bc0449\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/linkInteraction.js\":\"43e33987852104b1\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/referenceLayout.js\":\"8be3844a0319372e\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/useBlockRefAncestors.js\":\"1f8a4eb40f506ff4\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/BlockGutter.js\":\"12d78c6d0571548c\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/BlockInfoDialog.js\":\"985f3ffc361eac6f\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/BlockReadText.js\":\"2c575f5450269052\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/BlockTypeBlockRenderer.js\":\"048f88da3a8dbfbb\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/BulletHoverCard.js\":\"31be9bee1e6faa2d\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/CodeMirrorContentRenderer.js\":\"885b593e81fe86b9\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"fe1bf0c2632d9de6\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/ColumnResizeHandles.js\":\"26e00513c95d7c23\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"0b24398eda3a57ec\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/DefaultBlockRenderer.js\":\"f5339b50a85f9664\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/LayoutRenderer.js\":\"3894885e3bc7c2c9\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/MarkdownContentRenderer.js\":\"19ce987a5bf7c29c\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/MissingDataRenderer.js\":\"943c6fe95e9efa3f\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/PanelRenderer.js\":\"30fcf7c081a47965\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/PropertySchemaBlockRenderer.js\":\"3fc63921dff44298\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/TopLevelRenderer.js\":\"65c878e38cef279b\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/blockGutterMode.js\":\"9125f18d269f7fa5\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/blockTitleText.js\":\"f4957080d8967cbd\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/fieldCreationKeydown.js\":\"a1a60ef516541dc4\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/layoutRootContext.js\":\"3075acb73e3760af\",\"/knowledge-medium/pr-preview/pr-1941/src/components/typeChip/TypeChip.js\":\"17746d533afed455\",\"/knowledge-medium/pr-preview/pr-1941/src/components/typeChip/chipStyle.js\":\"02291386422397b0\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/anchored-floating.js\":\"3cf893e6a310e40b\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/button.js\":\"db8e927fc2f9819c\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/card.js\":\"6baf1a1541cb4fe9\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/checkbox.js\":\"6b8e97dd4c144f9a\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/collapsible.js\":\"10c3f053d89daa1f\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/command.js\":\"cc68e4400e900861\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/context-menu.js\":\"835c67fd72fc415b\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/dialog.js\":\"71dd8a25d14e865a\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/dropdown-menu.js\":\"396659349d852dfb\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/floating-listbox.js\":\"9629cf88eaaa2726\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/index.js\":\"88f55a3e6013535c\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/input.js\":\"2a2da2de0773f5e1\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/kbd.js\":\"5c6efca435cc42e9\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/label.js\":\"a15d73c8a2f7ebeb\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/textarea.js\":\"ca18fb2e2c41aa4f\",\"/knowledge-medium/pr-preview/pr-1941/src/components/useEditModeYieldKeepalive.js\":\"2ec124ba968d8dc0\",\"/knowledge-medium/pr-preview/pr-1941/src/components/util/BootFallback.js\":\"e44c308239ad37c3\",\"/knowledge-medium/pr-preview/pr-1941/src/components/util/FocusedRowLazyMount.js\":\"f4e45385218b49b1\",\"/knowledge-medium/pr-preview/pr-1941/src/components/util/LazyViewportMount.js\":\"da3f65dcdfb2b629\",\"/knowledge-medium/pr-preview/pr-1941/src/components/util/LocalDbCorruptionFallback.js\":\"6acbdef7f9c564a2\",\"/knowledge-medium/pr-preview/pr-1941/src/components/util/error.js\":\"8c6ecd87a33f3fb2\",\"/knowledge-medium/pr-preview/pr-1941/src/components/util/lazyMountRegistry.js\":\"f5ec00ab5faf78bf\",\"/knowledge-medium/pr-preview/pr-1941/src/components/util/suspense.js\":\"f497039a565883eb\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/CreateWorkspaceDialog.js\":\"8cf52e0b8b8590a3\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/PendingInvitations.js\":\"94029579d0c9bb01\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/SyncProgress.js\":\"95d8d82e43a6ce5b\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/UnlockProgress.js\":\"1eeb19433fd8e88c\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/WorkspaceKeyGate.js\":\"7b6a221b2c9f41a3\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/WorkspaceSettingsDialog.js\":\"564c63b3dd57fcfd\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/WorkspaceSwitcher.js\":\"b68692e004823807\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/WorkspaceSyncGate.js\":\"7ad6f8743592925d\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/conversion/ConversionFlow.js\":\"600714c98e39d72f\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/conversion/ConversionFlowHost.js\":\"3c20230651a6d8e3\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/conversion/EncryptionSection.js\":\"be9e850ee9bcc01b\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/conversion/attachmentPrompts.js\":\"cacdde03b1de15c9\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/conversion/bundleFolderPrompts.js\":\"91ab8fcfa6b76904\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/conversion/conversionFlowDeps.js\":\"075edd59b91be915\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/conversion/conversionFlowStore.js\":\"36da1c5351bfb80c\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/conversion/flowUi.js\":\"d5601b5fa3524eba\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/conversion/useConversionRun.js\":\"b28faf94abe0ee6a\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/keyUi.js\":\"15f2295425b916a8\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/useCloseOnKeyLoss.js\":\"de93a41af8b1d5cd\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/useCloseOnServerE2ee.js\":\"c0f35c9ed4bad833\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/workspaceUnlocked.js\":\"03ec6534896ab395\",\"/knowledge-medium/pr-preview/pr-1941/src/context/backgroundSubtree.js\":\"e9e6643cd9dd2f71\",\"/knowledge-medium/pr-preview/pr-1941/src/context/block.js\":\"551af5cb804e4471\",\"/knowledge-medium/pr-preview/pr-1941/src/context/layoutWsContext.js\":\"3c7fe26f02640368\",\"/knowledge-medium/pr-preview/pr-1941/src/context/propertyDisplay.js\":\"a5dc5e78141eb62d\",\"/knowledge-medium/pr-preview/pr-1941/src/context/repo.js\":\"d418ef642005de1b\",\"/knowledge-medium/pr-preview/pr-1941/src/data/aliasClaim.js\":\"eb4867fced2c1a5d\",\"/knowledge-medium/pr-preview/pr-1941/src/data/aliasSeatNamespace.js\":\"55fbb23ef6b7bcc2\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/blockData.js\":\"5538674d95597dcd\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/blockType.js\":\"804143567965d62b\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/changeScope.js\":\"e8c0bb2f1fcd4c3f\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/codecs.js\":\"b84db7139a4aec1f\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/derivedData.js\":\"2339d29f28708a29\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/errors.js\":\"bb7b876fbd7f7b51\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/events.js\":\"990eb3f691d1d838\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/handle.js\":\"7235098b64aaecce\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/index.js\":\"ce9cbbc6002a57a5\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/mutator.js\":\"2c237d490c6f6ca9\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/processor.js\":\"30dcb4a7203de7a5\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/propertySchema.js\":\"f7787ff9c7cd768a\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/query.js\":\"554c75906184301b\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/sameTxProcessor.js\":\"df6df6c1dddd0d16\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/schema.js\":\"7235098b64aaecce\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/tx.js\":\"7235098b64aaecce\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/typedBlockQuery.js\":\"1b5f30669d1e77b1\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/user.js\":\"f770f5b079565602\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/valuePresetCore.js\":\"3b930128b72b3486\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/valuePresets.js\":\"303daed7a077229f\",\"/knowledge-medium/pr-preview/pr-1941/src/data/attachmentCleanerIOVerb.js\":\"a3e3747a284e1a4c\",\"/knowledge-medium/pr-preview/pr-1941/src/data/block.js\":\"6148e1b8f6960cdd\",\"/knowledge-medium/pr-preview/pr-1941/src/data/blockCache.js\":\"d5dffdab241887e8\",\"/knowledge-medium/pr-preview/pr-1941/src/data/blockId.js\":\"bb874aee8c906bde\",\"/knowledge-medium/pr-preview/pr-1941/src/data/blockLiveness.js\":\"4ea7312aa4f23c5d\",\"/knowledge-medium/pr-preview/pr-1941/src/data/blockMerge.js\":\"952aae7b37588f25\",\"/knowledge-medium/pr-preview/pr-1941/src/data/blockSchema.js\":\"4ae05e8226960ecb\",\"/knowledge-medium/pr-preview/pr-1941/src/data/blockTypeLookup.js\":\"17f14a52057e6e6f\",\"/knowledge-medium/pr-preview/pr-1941/src/data/blockTypes.js\":\"9ba1a03f66a527ec\",\"/knowledge-medium/pr-preview/pr-1941/src/data/childrenView.js\":\"80f1e96af763cbc2\",\"/knowledge-medium/pr-preview/pr-1941/src/data/clientContext.js\":\"f4468326831443ad\",\"/knowledge-medium/pr-preview/pr-1941/src/data/dbFileSiblings.js\":\"3d06223b74bd4204\",\"/knowledge-medium/pr-preview/pr-1941/src/data/definitionSeeds.js\":\"6ba1a7aa1f57d878\",\"/knowledge-medium/pr-preview/pr-1941/src/data/derivedIds.js\":\"6f964a444650602c\",\"/knowledge-medium/pr-preview/pr-1941/src/data/drawnSubtree.js\":\"bfb8bb760ad37d7c\",\"/knowledge-medium/pr-preview/pr-1941/src/data/facetBridge.js\":\"8f920b860dcf5ae0\",\"/knowledge-medium/pr-preview/pr-1941/src/data/facets.js\":\"a3e9342f7695329a\",\"/knowledge-medium/pr-preview/pr-1941/src/data/globalState.js\":\"1dfe030c3e592936\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/aliasClaimRederiveProcessor.js\":\"aff74d4257a1cede\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/ancestorBatch.js\":\"2c571b9ce269a7d5\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/blockTypeTypeifyProcessor.js\":\"ba81444a4507e8cd\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/clientSchema.js\":\"ac897b01c336c6f4\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/commitPipeline.js\":\"9d50b03c60dc837c\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/devAssertions.js\":\"fc19d868043e770d\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/firstSync.js\":\"f40f98d11a1f864a\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/freshInitialLoad.js\":\"1aebb5e1a569e604\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/graphBackfillClaim.js\":\"21675da4bf7a3de4\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/handleStore.js\":\"dcb5f9a9e7c3da8a\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/idleMarkerJobs.js\":\"290a37f4c180b230\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/initialDownload.js\":\"71e80aba3600a710\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/initializeClientDatabase.js\":\"cbca4134c3053ff3\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/jsonCanonical.js\":\"ca1fa5468c47565a\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/kernelInvalidation.js\":\"84f753e56cd38548\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/kernelProcessors.js\":\"ccf36529f86fe87b\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/kernelQueries.js\":\"368eb1303558c9df\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/mergeTypeMembershipProcessor.js\":\"e50b49128fba97ca\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/normalizeReferencesProcessor.js\":\"c0b7259a17a4795e\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/poolInstrumentation.js\":\"575a787c39bd62c1\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/processorRunner.js\":\"2e5809872da8fb56\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/propertyCellBackfill.js\":\"7ceeeda70766bc3f\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/propertyChildMint.js\":\"8c61d0e5e7fe1f02\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/propertyChildrenProcessor.js\":\"e12cbdeac80f4f08\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/propertyDefinitionChangeProcessor.js\":\"e165d6bf9d515209\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/propertyDefinitionSynthesis.js\":\"fd3d3229387b6551\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/propertyKeyScan.js\":\"398772b639ea2b17\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/propertySchemaResolution.js\":\"2529262630e9bc28\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/propertyValueEdits.js\":\"de0d4917f0983cb9\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/raiseProtocol.js\":\"94fc4fa1250bebc6\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/readBatch.js\":\"8939f47bb5d07e4f\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/refProjection.js\":\"100ef73cd4053b43\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/referenceTargetLookups.js\":\"37d2042fcdab507b\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/referenceTargetProcessor.js\":\"98a2c7f6dc53e556\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/replayMerge.js\":\"4ff446e8f0babb32\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/sqlBinds.js\":\"d20087bc8b43297b\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"0a2d3f4ef4a52651\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/syncObserver/arrivalProcessors.js\":\"b0421754608f70a5\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/syncObserver/invalidate.js\":\"2a28af0e78f84861\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/syncObserver/materialize.js\":\"66b6bf476a39ff94\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/syncObserver/observer.js\":\"c3c465221dfdaf2d\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/syncObserver/reconcile.js\":\"0ddbbe37f22ad893\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/timingMetrics.js\":\"f921b601b5cbfd1c\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/treeQueries.js\":\"b2c0892e54562a34\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/txEngine.js\":\"853f0bc4205edd4e\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/txSnapshots.js\":\"423aa0ab4e42c2cc\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/typedBlockQuery.js\":\"f6b86502404eb84e\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/undoManager.js\":\"a496745860420d58\",\"/knowledge-medium/pr-preview/pr-1941/src/data/invalidation.js\":\"19371133c575443d\",\"/knowledge-medium/pr-preview/pr-1941/src/data/kernelDataExtension.js\":\"3f178205bf1a4111\",\"/knowledge-medium/pr-preview/pr-1941/src/data/kernelPage.js\":\"eface545d12b4210\",\"/knowledge-medium/pr-preview/pr-1941/src/data/kernelValuePresetCores.js\":\"3aa236f01e4ffe34\",\"/knowledge-medium/pr-preview/pr-1941/src/data/localDbCorruptionSignal.js\":\"2f4afc6fafc23732\",\"/knowledge-medium/pr-preview/pr-1941/src/data/localDbStorage.js\":\"e69cac8be9438608\",\"/knowledge-medium/pr-preview/pr-1941/src/data/localDbVfs.js\":\"6125b0eb95b05a0f\",\"/knowledge-medium/pr-preview/pr-1941/src/data/localSchema.js\":\"df14b9661433888c\",\"/knowledge-medium/pr-preview/pr-1941/src/data/maintenance.js\":\"ba219c6d624a537e\",\"/knowledge-medium/pr-preview/pr-1941/src/data/mergeProperties.js\":\"0e2e1775e956595b\",\"/knowledge-medium/pr-preview/pr-1941/src/data/metricsConsoleHook.js\":\"19f927f1e422c612\",\"/knowledge-medium/pr-preview/pr-1941/src/data/migrationsPage.js\":\"de0f723970d938b1\",\"/knowledge-medium/pr-preview/pr-1941/src/data/mutators.js\":\"860f55909dc90702\",\"/knowledge-medium/pr-preview/pr-1941/src/data/orderKey.js\":\"a3192cb63a413738\",\"/knowledge-medium/pr-preview/pr-1941/src/data/orderKeyPlacement.js\":\"cf1dc4b2245969bf\",\"/knowledge-medium/pr-preview/pr-1941/src/data/outlineSurface.js\":\"13b0a3b358a0e8c8\",\"/knowledge-medium/pr-preview/pr-1941/src/data/pendingEditorContent.js\":\"dac3ea6054ffe645\",\"/knowledge-medium/pr-preview/pr-1941/src/data/pendingUploadsSql.js\":\"4ac2a3df86a34a09\",\"/knowledge-medium/pr-preview/pr-1941/src/data/pluginStateExtensions.js\":\"b3d03fef2312222b\",\"/knowledge-medium/pr-preview/pr-1941/src/data/powerSyncLogger.js\":\"09d131d928d4bcba\",\"/knowledge-medium/pr-preview/pr-1941/src/data/projectorRuntime.js\":\"948314fc3e9b655c\",\"/knowledge-medium/pr-preview/pr-1941/src/data/properties.js\":\"1b30b9350fa6b970\",\"/knowledge-medium/pr-preview/pr-1941/src/data/propertiesPage.js\":\"52370bc5cb8746fe\",\"/knowledge-medium/pr-preview/pr-1941/src/data/propertyChildren.js\":\"1df1f5501db8bf0c\",\"/knowledge-medium/pr-preview/pr-1941/src/data/propertyDefinitionFanout.js\":\"a2d984efb45992c0\",\"/knowledge-medium/pr-preview/pr-1941/src/data/propertyDefinitionMetadata.js\":\"656437cabb5ece33\",\"/knowledge-medium/pr-preview/pr-1941/src/data/propertyDefinitionRegistry.js\":\"c93e415c84e08852\",\"/knowledge-medium/pr-preview/pr-1941/src/data/propertyDisplayMode.js\":\"18c7cd5cba07bbd9\",\"/knowledge-medium/pr-preview/pr-1941/src/data/propertyRowCreation.js\":\"8d2ed11443091c3e\",\"/knowledge-medium/pr-preview/pr-1941/src/data/propertySchemaCreation.js\":\"53a811d3abbc29ba\",\"/knowledge-medium/pr-preview/pr-1941/src/data/propertySeeds.js\":\"96221723c71f3f1d\",\"/knowledge-medium/pr-preview/pr-1941/src/data/recentsPage.js\":\"26f4f9eb7ac12daf\",\"/knowledge-medium/pr-preview/pr-1941/src/data/refTargetComparableProperty.js\":\"f758c765c2894431\",\"/knowledge-medium/pr-preview/pr-1941/src/data/referenceBlock.js\":\"1d732765d20b7a8c\",\"/knowledge-medium/pr-preview/pr-1941/src/data/rejectedUploads.js\":\"285e47eda7c23f45\",\"/knowledge-medium/pr-preview/pr-1941/src/data/releasePowerSyncConnection.js\":\"07f5cb5e1ecdc2fb\",\"/knowledge-medium/pr-preview/pr-1941/src/data/repo.js\":\"08ab7e8c238a47ac\",\"/knowledge-medium/pr-preview/pr-1941/src/data/repoProvider.js\":\"fc46767aea464111\",\"/knowledge-medium/pr-preview/pr-1941/src/data/rowProperty.js\":\"3e4789d6125d82d7\",\"/knowledge-medium/pr-preview/pr-1941/src/data/searchFilter.js\":\"ed31ea2eb53ce113\",\"/knowledge-medium/pr-preview/pr-1941/src/data/seedIdentityLedger.js\":\"a1b23591a30213a4\",\"/knowledge-medium/pr-preview/pr-1941/src/data/stateBlocks.js\":\"81ca860388d7e1ad\",\"/knowledge-medium/pr-preview/pr-1941/src/data/structuralEditPolicy.js\":\"261742db1b998601\",\"/knowledge-medium/pr-preview/pr-1941/src/data/structuralInsert.js\":\"73a0de7bcbf02b0a\",\"/knowledge-medium/pr-preview/pr-1941/src/data/subtreeDelete.js\":\"3c8fa2bd83e8456f\",\"/knowledge-medium/pr-preview/pr-1941/src/data/syncStreamLock.js\":\"31880706c7330aa0\",\"/knowledge-medium/pr-preview/pr-1941/src/data/syncedTableSqlRecognizer.js\":\"956f97b2e5fafed4\",\"/knowledge-medium/pr-preview/pr-1941/src/data/syncedTableWriteGuard.js\":\"613b2d0009702d07\",\"/knowledge-medium/pr-preview/pr-1941/src/data/targets.js\":\"cd46f6d735e535c6\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typeColors.js\":\"0e32f1597173bc03\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typeDefinitionMetadata.js\":\"0bae42042ca0fb6b\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typeDefinitionRegistry.js\":\"f1aa48b8585d4903\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typeExtraction.js\":\"2dd495caa4ed5031\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typeInitialValues.js\":\"3b91c4eccff49c55\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typePropertyGroups.js\":\"a21624a5259df0a7\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typeSeeds.js\":\"f8691eeb0aaedc32\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typeTagger.js\":\"d5d1aca110ea91a7\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typedRecords.js\":\"eb6728f23a1ed49f\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typesPage.js\":\"52b4377197c178e4\",\"/knowledge-medium/pr-preview/pr-1941/src/data/userPrefs.js\":\"20cb7ae163d291d2\",\"/knowledge-medium/pr-preview/pr-1941/src/data/userSchemasService.js\":\"6bc8fe78c6acf4cd\",\"/knowledge-medium/pr-preview/pr-1941/src/data/userTypesService.js\":\"25e0e57d224506b8\",\"/knowledge-medium/pr-preview/pr-1941/src/data/valuePresetRegistry.js\":\"d653fb2278b75474\",\"/knowledge-medium/pr-preview/pr-1941/src/data/visibleChildren.js\":\"935dd1186718be83\",\"/knowledge-medium/pr-preview/pr-1941/src/data/workspaceConversion.js\":\"fe087a988e5d62ed\",\"/knowledge-medium/pr-preview/pr-1941/src/data/workspaceFirstSync.js\":\"fbacfda48d718bf1\",\"/knowledge-medium/pr-preview/pr-1941/src/data/workspaceIdNamespace.js\":\"710c08be2e8146fc\",\"/knowledge-medium/pr-preview/pr-1941/src/data/workspaceSchema.js\":\"04cceb87c9508d97\",\"/knowledge-medium/pr-preview/pr-1941/src/data/workspaces.js\":\"6b93e432086488e2\",\"/knowledge-medium/pr-preview/pr-1941/src/data/writeAheadLog.js\":\"f7c8cace1ea266f3\",\"/knowledge-medium/pr-preview/pr-1941/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/BlockPasteShellDecorator.js\":\"e6e0f8371f831182\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/atTrigger.js\":\"c0d3525bca13cd55\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/autocomplete.js\":\"30665f11c7ac9260\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/codeMirrorExtensions.js\":\"d0f140f69672a77b\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/contentFlush.js\":\"26e64c8a25599dbe\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/defaultInteractions.js\":\"225d4eeefa4a5e6f\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/editSettleSignal.js\":\"e5b66a73057d279d\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/insertImage.js\":\"a0fe1220c735f706\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/referenceCompletionRange.js\":\"2968beb1111bf3e4\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/referenceTargetTypes.js\":\"56a438cc52bcf177\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/syntaxContext.js\":\"ef40ffa0100640ce\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/triggerMatch.js\":\"9df8fb05b85691c3\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/AppRuntimeProvider.js\":\"2729aa5a5b366bf0\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/BlockFocusShellDecorator.js\":\"fa053769a10d7e88\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/ExtensionRenderBoundary.js\":\"32b12857a5630225\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/PanelContentRecovery.js\":\"9a9b97c3b625cfd3\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/apiCatalog.js\":\"f01e9823596e5cf0\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/appRuntimeController.js\":\"e454c8ea8cef2484\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/approveExtensionHere.js\":\"e9917dcd471cb440\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/armedCutAppMount.js\":\"ff5277a673023e4e\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/batchableKeyedStore.js\":\"5e12e6210d490226\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/blockInteraction.js\":\"ea91d01f39a12743\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/blockSelectionAction.js\":\"07f2295992017d0b\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/buildApprovalRecord.js\":\"b52b412c0e76a9dd\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/compileExtensionModule.js\":\"e8eaed9b56418609\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/compiledModuleCache.js\":\"7f12f49ddab5cf00\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/continuousGestures.js\":\"e558202bd0a9934b\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/core.js\":\"be249a44eaf46955\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/defaultRenderers.js\":\"e6bfeb6f0d3bc69d\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/definitionFanoutAppMount.js\":\"5e0bd77c82d7fc21\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/dialogAppMount.js\":\"4df851ff27a215ba\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/dynamicExtensionSeeds.js\":\"15224a1d0c498e06\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/dynamicExtensions.js\":\"24eb34af48fa75b0\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/exampleExtensions.js\":\"d417f24757d4dd04\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/extensionApprovalStatus.js\":\"917005c29fafd792\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/extensionImportPolicy.js\":\"82ee085234e91dcd\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/extensionLoadErrorToast.js\":\"577e839a0fec0346\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/extensionLoadErrors.js\":\"a6d99f38cfbf8b66\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/extensionLookup.js\":\"7019e20e4a8a6791\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/extensionToggles.js\":\"70a1a4896f0dce76\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/extensionUtilitiesCss.js\":\"a61929174ba59cf5\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/kernelPageDeletionGuard.js\":\"264deebc369a24e6\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/liveRuntime.js\":\"4f878fe3ce376323\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/normalizeExtensionSource.js\":\"5d2702f70370de9d\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/openExtensionsSettings.js\":\"7cbb22b62f718a1f\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/overridesCache.js\":\"ce44d7c01debe1cb\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/pluginIds.js\":\"f7c1ad17decaa9a1\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/processorRejectionToast.js\":\"d6b62a56f9653da4\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/runtimeActions.js\":\"9d91e68133d29d04\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/runtimeContext.js\":\"eafdf0b611e38658\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/staticAppExtensions.js\":\"3a331efcb19d6936\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/staticDataExtensions.js\":\"64ac042ea2158c54\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/toastAppMount.js\":\"695be8beb236628c\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/transpileExtension.js\":\"d9de1955b903c95b\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/useOverrides.js\":\"0125a6730969f5a9\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/useShortcutSurfaceActivations.js\":\"3977040bf39fce87\",\"/knowledge-medium/pr-preview/pr-1941/src/facets/discoverToggleTree.js\":\"bc71834488fe5e7f\",\"/knowledge-medium/pr-preview/pr-1941/src/facets/facet.js\":\"c29ab1813448633e\",\"/knowledge-medium/pr-preview/pr-1941/src/facets/resolveAppRuntime.js\":\"247d90c96d83fa4b\",\"/knowledge-medium/pr-preview/pr-1941/src/facets/runtimeEvents.js\":\"09b3a0750bac3596\",\"/knowledge-medium/pr-preview/pr-1941/src/facets/togglable.js\":\"38ac5dbfd257d434\",\"/knowledge-medium/pr-preview/pr-1941/src/facets/variantFacet.js\":\"e4ad988cb9cc874a\",\"/knowledge-medium/pr-preview/pr-1941/src/facets/verbFacet.js\":\"cb141e259a3c6bf8\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/block.js\":\"8394ba391b8af9f0\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/focusedChild.js\":\"3ee364570ea18c81\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/propertySchemas.js\":\"aeda69a43225e98b\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/typeRegistry.js\":\"5309d0c9fc73ee27\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useAncestorCrumbs.js\":\"117d749e2fdeed7b\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useAutocompleteListbox.js\":\"ba8f053c08d7c2d9\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useDebouncedSearch.js\":\"045675a7611cfd7e\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useDebouncedValue.js\":\"7e18cbb2696489b5\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useFacetValue.js\":\"e12a3dbe47efaa8b\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useIsFocalRender.js\":\"af6d390765032d9f\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useIsReadOnly.js\":\"5e6491dd12deaa28\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useMaterializeBacklog.js\":\"49b93e9785faa0ca\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useMinuteClock.js\":\"8678b9aed9bd9251\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/usePanelLayoutProjection.js\":\"91e4ae87780aa692\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/usePendingInvitations.js\":\"1b21952d96151141\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useRendererRegistry.js\":\"68c73fcb5eaab26c\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useRetainedFieldRows.js\":\"21154a91495fb179\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useWorkspaces.js\":\"26bb64e0059ea270\",\"/knowledge-medium/pr-preview/pr-1941/src/lib/utils.js\":\"adc5c235c66441d5\",\"/knowledge-medium/pr-preview/pr-1941/src/main.js\":\"42a169f19f9c1063\",\"/knowledge-medium/pr-preview/pr-1941/src/markdown/MarkdownImage.js\":\"0d847f78b6c41d60\",\"/knowledge-medium/pr-preview/pr-1941/src/markdown/blockSeparators.js\":\"c79e309e9dc836da\",\"/knowledge-medium/pr-preview/pr-1941/src/markdown/context.js\":\"b0d883165c0a7a86\",\"/knowledge-medium/pr-preview/pr-1941/src/markdown/defaultMarkdownExtension.js\":\"203dfbbe8ca312a5\",\"/knowledge-medium/pr-preview/pr-1941/src/markdown/extensions.js\":\"9a3e07d8b3834855\",\"/knowledge-medium/pr-preview/pr-1941/src/markdown/renderMarkdownHtml.js\":\"e4d64cbcd492bef6\",\"/knowledge-medium/pr-preview/pr-1941/src/minimal-editor.js\":\"f2affe43474c8a4d\",\"/knowledge-medium/pr-preview/pr-1941/src/paste/armedCut.js\":\"fc210d760dda8b04\",\"/knowledge-medium/pr-preview/pr-1941/src/paste/captureMediaVerb.js\":\"9d95d65f619407d8\",\"/knowledge-medium/pr-preview/pr-1941/src/paste/clipboard.js\":\"2f428f9946fc9481\",\"/knowledge-medium/pr-preview/pr-1941/src/paste/decision.js\":\"ff4acb746a357682\",\"/knowledge-medium/pr-preview/pr-1941/src/paste/operations.js\":\"3ebc47ba3056982c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/account-header/AccountHeaderItem.js\":\"e3c37c3157ddafc3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/account-header/index.js\":\"d7d6aed40178929c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"f3bc524847b25de2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/askAgent.js\":\"34c6c53a425c3486\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/askedStore.js\":\"31f4094e15fc4571\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"3972586d2584f015\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/chipState.js\":\"6b337e2a9e0be002\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/dataExtension.js\":\"e76710b2de9303cd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/index.js\":\"d1f6840a4aeddbe6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"d4d91200634f07e3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/retryAgent.js\":\"7500f21aac8b70bd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/schema.js\":\"e4f86e495e54c1f8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/AgentTokensDialog.js\":\"c277e965952f4681\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/BridgePairingDialog.js\":\"76d582b963a1b5fd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/addMedia.js\":\"0ddedd8e69b07681\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/backlinks.js\":\"75f830b894557e39\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/block.js\":\"22e1edf307329bfb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/context.js\":\"8df3f6a8d1072833\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/displayIds.js\":\"cebc0fe81ae26bac\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/index.js\":\"403e6f7392e2f57c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/outline.js\":\"513c446bcd449a68\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/properties.js\":\"194f13275e20e661\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/refs.js\":\"23dd3a061d40b7dd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"308d9be8e4ad26ad\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/search.js\":\"2cb65a37d6dc395e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/shared.js\":\"e952e7f005354ccf\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"22c98fe301f1dc7d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/text.js\":\"2776199555a49a1a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentWrites.js\":\"39dbc58104775336\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/authoringCatalog.js\":\"1141d92b436a4fad\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/blockRefTargets.js\":\"46e70e45556d769f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/bridge.js\":\"5d1fcdf897618837\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/bridgeLoop.js\":\"6efbc079eb5277fe\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/changeHistory.js\":\"cdda1e7d74d881cb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/commands.js\":\"f4111d2e7d775652\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/commentsCommands.js\":\"f6ef569ee770971c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/dataExtension.js\":\"43da360a4621d711\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/dataModelGuide.js\":\"df6fde00a3080145\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/dayPropertyInputs.js\":\"71169354371448e7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/describeRuntime.js\":\"e45713db46a003f5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/extensionLint.js\":\"2c42a6ccd8234df4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/grainAudit.js\":\"84c5ff4314a74eb2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/healthCommand.js\":\"42c65a0bb8a41834\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/index.js\":\"8f1195a45fee15bd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/presetIdentity.js\":\"5fa567d5f5608aa0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"92f3fa44dd931b04\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/readMedia.js\":\"8f4e887fb4b09ebe\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/schema.js\":\"561f73ce0651b19d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/serialization.js\":\"13ca84e6926382fd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/targets.js\":\"76f6be2d67f43976\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/tokens.js\":\"ad3d3cead2cf702d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/watchEvents.js\":\"af8e4ffb1122d3c2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/workspaceGuard.js\":\"92e0ab6191ee86fb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/writeCommands.js\":\"2579f7b01b49a519\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/alias/AliasCollisionToast.js\":\"fb4031ac48789ddb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/alias/DuplicateNameBanner.js\":\"a6893a38e11d3e6e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/alias/collisionMerge.js\":\"069027e27663a90d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/alias/dataExtension.js\":\"9911e4354fb1f276\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/alias/index.js\":\"00a5d436d1985207\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/alias/mergeCollisionAction.js\":\"39025bd0069473d8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/alias/pageStyling.js\":\"4162179ce1fde859\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/alias/rejectionToast.js\":\"6db521e97a8fa0fd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/alias/syncProcessor.js\":\"73a17daed70f4450\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/actions.js\":\"3b1ceeae9ca34d48\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/addComment.js\":\"a506c0d64375b399\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/anchor.js\":\"d014db4da51ac626\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/anchorState.js\":\"75571ef501a67bb3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/commentCard.js\":\"ba80de3ae679d7bf\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/commentLinks.js\":\"ac5c6b404add3ab0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/commentMoveActions.js\":\"c561f6ab84c0d1c4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/commentTargetPicker.js\":\"d91cf6aba0705fbd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/confirmThreadDeletion.js\":\"86bc7fa82ae2cc70\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/container.js\":\"3e69908dfe3afc9e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/dataExtension.js\":\"5fce40bff9ce9b24\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/deleteComment.js\":\"280bb1a14e57f924\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/highlights.js\":\"1f875feabe24bf05\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/index.js\":\"6aa8ca24b4a52435\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/linkedCommentsPill.js\":\"3efedf0e6278da36\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/margin.js\":\"05b21ea40ce3efc8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/marginAnchorLinks.js\":\"4de16a6ee3129110\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/marginSchema.js\":\"690088e7b677282b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/newComment.js\":\"ed1f8243211b36cd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/placement.js\":\"4572153758fa68b4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/queries.js\":\"6444afe9f43d990c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/quotePosition.js\":\"4a710195931fd934\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/quotedIn.js\":\"a9821951f72abbcc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/quotedRange.js\":\"544e87fc65ccad58\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/rangeRefs.js\":\"dd14297ffc5d1b8d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/readHighlights.js\":\"8d9ad55c215585d9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/readSelection.js\":\"48ed8275a003130f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/readSelectionUi.js\":\"fbd2edb8eca4c49b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/reanchor.js\":\"b2ef37b96dddb90b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/schema.js\":\"97da04eead68d42b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/scope.js\":\"38ec82c1bd4133bb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/scopeThreads.js\":\"3f42ea47d8efeabb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/splitRetarget.js\":\"4e5a2a65aafcf94e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/suggestionCard.js\":\"5e585fc3640579a2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/suggestions.js\":\"c9460eec7ab87883\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/summaries.js\":\"11902af24148e5d7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/summaryBatch.js\":\"1b0f1a8e4765b85c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/surface.js\":\"a0a812676ee62fb8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/threadNavigation.js\":\"a38f21a4b04a06cc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/threads.js\":\"b06475a5a4a11f9e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/ui.js\":\"7454e4c619652a49\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/uiStore.js\":\"c1db351efe164c4f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/app-intents/appIntents.js\":\"ed11bf2aad8331d7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/app-intents/index.js\":\"d1c1d2fdc46ea01f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/app-update-prompt/index.js\":\"d80901a697ad609a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/app-update-prompt/status.js\":\"303a0bf75cfb4345\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"4642b76282bfeb84\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/MediaBlockRenderer.js\":\"d2b1920f021a44e2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/MediaDownLaneReplicator.js\":\"c93d7907b911ec78\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/MediaUploadReconciler.js\":\"cc4fc7ca0554910f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/assetDownLane.js\":\"d4a06233d1e51b51\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/assetResolver.js\":\"c1e6fd0bde1d6b20\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/assetUpload.js\":\"d4516b571aa7840f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/attachmentCleanerIO.js\":\"492d23259e94daca\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/audit/supabaseAuditIO.js\":\"7841aaaac9f2352c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/blobStore.js\":\"70591070dbc538c4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/browserMedia.js\":\"bcd2d65218d0ace1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/byteStore.js\":\"2e051e32b4d8e520\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/cleanerIO.js\":\"e426f3445b0c5b9f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/cleanupAttachments.js\":\"b3e0451861d4e11b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/dataExtension.js\":\"b1b7acc31713efdd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/downLane.js\":\"69296d06953e32a4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/index.js\":\"87d792804edb7d6a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/insertImageContribution.js\":\"305df015f6f795e2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/laneArming.js\":\"a06464e8c23a3308\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/laneLock.js\":\"6ecfad534dce0e7b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/mediaBlock.js\":\"be7dc0d5b5e37b27\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/mediaCapture.js\":\"266b6f8eabed145e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/mediaLanes.js\":\"873c302194d65fe2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/mediaViewers.js\":\"b045276ed37c7488\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/mediaViewersFacet.js\":\"df64e75325ce60e6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/pasteCapture.js\":\"f7c91a41da000f7c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/resolver.js\":\"7bd05440ff522dfc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/retryUploadsAction.js\":\"299be137c33cf779\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/storagePaths.js\":\"218ff59b82b43edd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/uploadDrain.js\":\"6ce7b41e426fd717\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/uploadLaneStatus.js\":\"e09b3a93ad8e9376\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/uploadReconcile.js\":\"ac324b7e7ee510c0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/uploadRecovery.js\":\"405804115f7a9dfa\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/uploadStore.js\":\"5f3c39ce2a15b660\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/useAssetObjectUrl.js\":\"7d04abc51fee7cef\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"cfa02be9a95e7e2b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks-view/BacklinksViewSection.js\":\"13bbc02236cd7125\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks-view/facet.js\":\"eb05fe98dd9641ef\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks-view/index.js\":\"68a15e9f5d352320\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks-view/prop.js\":\"97c958308ec8218f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/BacklinkFilters.js\":\"05a7d8d62fd673fb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"c4ac71cbc9aaade9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/BlockEntry.js\":\"82d786575104fe2a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/LinkedReferences.js\":\"228eb168e820812b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"298d170c08e7f913\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/dailyNoteDefaults.js\":\"f6358fe9068aa98f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/dataExtension.js\":\"b40c8845b5bac661\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/edgeExclusions.js\":\"2f6bcaacee3543b6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/filterProperty.js\":\"e41d2aa56a58b1e8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/index.js\":\"782505c2b3813e92\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"f5aacc1c7ab47b83\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/inline-counts/applies.js\":\"f7af904eb70670ad\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/inline-counts/countQuery.js\":\"1bb904b112f83a8f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/inline-counts/expansionStore.js\":\"ca698b0a4aa189d3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/inline-counts/index.js\":\"54d9a7275a14f882\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"257ff3491d6c6816\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/presentationInvalidation.js\":\"9c38d986937e6b15\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/propertyEditorOverride.js\":\"79d24c8db977abcb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/propertyFilter.js\":\"bfa882bd099054c6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/query.js\":\"2aeaec4aa29efcba\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/resolveFilter.js\":\"d262e3fed9258255\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/sourceBatch.js\":\"b7aab2e2419735c6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/sources.js\":\"25efaf01a5f60cff\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/useBacklinks.js\":\"f5d4059da804aa68\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"00be0b71f99e2546\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/birthday/BirthdayCelebration.js\":\"a51adf6aa4f4c6f9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/birthday/BirthdayOverlay.js\":\"4fb19371ed4de475\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/birthday/gate.js\":\"d688620b78d689bd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/birthday/index.js\":\"9507add13dec2cb1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/birthday/wolfTheme.js\":\"438fb161cae516a8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-drag/BlockDragLayer.js\":\"84d166919a2d7160\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-drag/dragController.js\":\"9c98144c1e236d37\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-drag/dropTarget.js\":\"a2268da203713e96\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-drag/index.js\":\"745508c8da2e8464\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-drag/projection.js\":\"22f854f785667016\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-info/BlockMetaCard.js\":\"391ce82cc80ac3fc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-info/index.js\":\"7b119346b862b1cc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-tagging/AddTagDialog.js\":\"e4a45be1772d9a50\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"3d0a75d44375cd5a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-tagging/TagNameIssueHint.js\":\"466ab4d571241c88\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-tagging/addTagAction.js\":\"f7adab125c87860e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-tagging/appendTag.js\":\"f76f3ef10313fe51\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-tagging/config.js\":\"b44cd7ad3052c202\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-tagging/dataExtension.js\":\"9f340bd6bc99fcc0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-tagging/index.js\":\"fc80b7dbdac9adc9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-tagging/propertyEditorOverride.js\":\"f2816701ff06c206\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/breadcrumbs/BreadcrumbList.js\":\"b8ba5d2ae69f811a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"6eefc02b099f8249\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/breadcrumbs/Breadcrumbs.js\":\"8c75315ea33a0154\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"adf2eb79fb798871\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"58bd66e7db402d51\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/breadcrumbs/index.js\":\"94cd33f83a31877c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"494c9779436269e6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/CharacterCountItem.js\":\"b60d5d659732c8ca\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/ProfilePropertyEditor.js\":\"37d52317020bd8c3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/actions.js\":\"ab9bcaa154b17719\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/blockType.js\":\"f9dc1886c7267c9d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/charCount.js\":\"78023778b017537a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/dataExtension.js\":\"982e5d641cb445e7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/index.js\":\"7b3512ce59049320\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/profiles.js\":\"9e8e62edd043e162\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/properties.js\":\"e8334748088f7895\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/subtree.js\":\"033c3626f582ec8f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/textCounts.js\":\"6a7b3f9ef7fccf2b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/colemak-keybindings/index.js\":\"301f1408dbbe2824\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/command-palette/CommandPalette.js\":\"c7cc3770a548dbd3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/command-palette/HeaderItem.js\":\"957e40a72baa64e6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/command-palette/context.js\":\"54e0acd036d7578e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/command-palette/index.js\":\"7ad60a882a5c514c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/command-palette/selection.js\":\"c207e1a16d541f78\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/command-palette/toggleStore.js\":\"2ed78cc460a2ce76\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/command-palette/useCommandPaletteActions.js\":\"687bf490e7df9401\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/ContributorBadges.js\":\"d1d4b6421ce117d7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/ProfilePicture.js\":\"be60ccf79ab14b8b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/author.js\":\"2dcb6b48a2fbbec4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/codeMirrorExtensions.js\":\"94075b6cf0b37fc2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/dataExtension.js\":\"bf096f0d59918d48\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/index.js\":\"98edcb0641f2d5f9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/mentionAutocomplete.js\":\"c7f646a52bf8bf0d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/processor.js\":\"dffdbf6feb0751bf\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/profiles.js\":\"b5851963edd14791\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/queries.js\":\"f693a58dd0644af0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/schema.js\":\"6f43c9195c978f30\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/useCommentAuthor.js\":\"ff57c0bf1b05ccc0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"7f04b68f32460257\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/cursor-follows-scroll/followOrigin.js\":\"8bc5cebc05d4e18b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/cursor-follows-scroll/index.js\":\"aa0068bf87b7f745\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"5421af4fd88fd3a6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"892e9a3de31d7b48\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/CalendarGrid.js\":\"7c26190146e18343\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/DailyNotePicker.js\":\"cbc5f7f7a1657503\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"9702f98460e99b0a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/DateNavDecorator.js\":\"05ef59c9c8c04aaa\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/DateScrubOverlay.js\":\"aed44c7c988ab220\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/DayPropertyControl.js\":\"ee56b35af6aa1e38\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/DayValueReferenceControl.js\":\"e20c76143088c558\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/HeaderItem.js\":\"33dc08cda6d0b987\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/ReschedulePicker.js\":\"6e195c758031cfaa\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/SpreadDatesDialog.js\":\"3a3219518cc7d021\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/actions.js\":\"8c19dc1c8146903f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/blockDateAdapter.js\":\"758b8e9b97df9998\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/calendar.js\":\"bbcc1c66d2c04601\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/dailyNotes.js\":\"9a6099fb1c8450a1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/dataExtension.js\":\"d228377099cd5ec2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/dateScrubActions.js\":\"919e61b31484e518\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/dateScrubGesture.js\":\"6882c8807f590a61\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/dateScrubGestureActions.js\":\"4c7c313bf8cdb7d9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/dateScrubRecognizer.js\":\"632f15b9f5b16eb3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/dayProperty.js\":\"3d801af8fc54a1b5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"169c58e8b149abde\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/deletionGuard.js\":\"12999d7d444fd0bd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/dueQuery.js\":\"a84207243c144c4e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/index.js\":\"ae76aceb4441842d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/landing.js\":\"1068672f81c1a425\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/localSchema.js\":\"4166429f8fd2df51\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/referenceDateAdapter.js\":\"be9ca7f496602931\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/rescheduleAction.js\":\"94b95ef0c5ffa254\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/schema.js\":\"90e054dd13e47eea\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/spreadBlockDates.js\":\"1032c16f2da11ad6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/spreadDatesAction.js\":\"2eea15b9900437ac\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/today.js\":\"dbb75ab55e1b484f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"0650a7b4256bf48f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"f14e6c9c2b47eea0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/audit.js\":\"97f486e3a98ff062\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/auditAction.js\":\"dc3bdcb30d200702\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/auditRanges.js\":\"a48b9b0e1a70152c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/diagnosticsSource.js\":\"b6d27436d31f91d9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/divergenceScan.js\":\"f266b3e869622a2a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/index.js\":\"3ee989934d86a132\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/propertyChildrenChecks.js\":\"f7447b267b619e4a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/referencesMirror.js\":\"721e94c08903e4d5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/rowJson.js\":\"3953ad7fe59512ac\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/schedule.js\":\"df2ef95e6a463a60\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/store.js\":\"66184692ba56557e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-maintenance/action.js\":\"e73f6433b9ae6f36\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-maintenance/index.js\":\"78be7bc2d2df15c1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-maintenance/plugin.js\":\"8f66fc939b064bec\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"3ed80be6ed0145bf\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/actions.js\":\"4b1c58bb1e2505f6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/changeMarker.js\":\"18f5bd2ca48ecf18\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/diagnostics.js\":\"1d9a2a69a72094bf\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/fileSystemAccess.js\":\"8582250f61fd0774\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/filenames.js\":\"a33019320b1ddf5e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/index.js\":\"e581a9281d92304e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/mirror.js\":\"d5344e896f04c4e8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/runLock.js\":\"b114bb1865cf420f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/runtimeHealth.js\":\"489fd5330b5a5981\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/schedule.js\":\"6f8d7db8d22c6edb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/store.js\":\"0bfcc919135809bf\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/default-themes/index.js\":\"85dbfb78f24323a4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/default-themes/themes.js\":\"64746f7eaae910ff\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/diagnostics/facet.js\":\"f8d845326fb40a5a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/diagnostics/useDiagnostics.js\":\"d77be109a8ba9979\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extension-prompts/dismissals.js\":\"d6720d48fc626311\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extension-prompts/index.js\":\"15461ad8f8ac0074\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extension-prompts/status.js\":\"8fe54c6f4cc1f301\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extension-prompts/store.js\":\"79f1d3aba723a76b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"ab4530a92568f9ba\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extensions-settings/ExtensionsSettings.js\":\"38cdd5d4d6d3e261\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extensions-settings/actions.js\":\"0f7070b4f9c4413f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extensions-settings/config.js\":\"466151da5e5f4205\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extensions-settings/dataExtension.js\":\"351cdc3e9fb29db0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extensions-settings/effect.js\":\"50a2f082344f5581\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extensions-settings/index.js\":\"826f6f4a2b1cc6f4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extensions-settings/propertyEditorOverride.js\":\"a9e29fe76e91270e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extensions-settings/useToggleTree.js\":\"49bad468ec5ba046\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extract-type/ExtractTypeDialog.js\":\"3a293010d28a77ec\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"d8073427f1a3980d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extract-type/PropertyShapePicker.js\":\"532bc987cd346005\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extract-type/action.js\":\"1dcc2b985e8466b1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extract-type/index.js\":\"1a5766c8d92a3ca8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/find-replace/FindReplaceDialog.js\":\"716b203e31db4737\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/find-replace/HeaderItem.js\":\"b7dcdbbbfd5de00d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/find-replace/dataExtension.js\":\"4faa9624b9541e93\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/find-replace/index.js\":\"c767206202780718\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/find-replace/search.js\":\"46560faa38f56091\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/find-replace/toggleStore.js\":\"82825a3261556c85\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/LocationPropertyEditor.js\":\"5cc2f562020c0d82\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/MapView.js\":\"cc0c6ab9464c60e8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/blockTypes.js\":\"05c9c94618eb9375\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/codeMirrorExtensions.js\":\"d6b40bc4b567d1b7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/createOrFindPlace.js\":\"c1b6eaab71545d3f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/currentLocation.js\":\"948b338b14886350\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/dataExtension.js\":\"7b2f2f8d44d429c4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/geoContentDecorator.js\":\"a7892904015ed13c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/googlePlacesClient.js\":\"08a51802ca15273d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/index.js\":\"d1a3a2f26af88ac8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/locationsPage.js\":\"a8812b2b821d7a93\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/mapViewport.js\":\"60cda77f80e08eca\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/pickCurrentLocation.js\":\"414476366b37b7a5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/placeAutocomplete.js\":\"5d824f4e72be953a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/placeNameCollision.js\":\"6b80cd1d8874a10a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/properties.js\":\"2926eec10106c00e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/propertyEditorOverrides.js\":\"2a8abb5d07b169e2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/query.js\":\"ddeece1b87924ae5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/usePlaceSearch.js\":\"85d16a3fa05dd411\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"d99939870aba9ee7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"9d028832368f1a92\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"baa3e5e8a2684cc2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/config.js\":\"34499ba55998ad93\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/dataExtension.js\":\"89d2df7c11611480\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/facet.js\":\"949ecec42c4c0254\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/grouping.js\":\"af09ae866f2641f2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/index.js\":\"f10868e8131539d5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"da0ce066c2bcac4a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/query.js\":\"f67709ca97a8b832\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/resolveConfig.js\":\"5ad9204f3a3a37f8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"aa3fdcb205b44414\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"45efd1dc92ad3509\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/HtmlDocumentContent.js\":\"37174cb74118dcd2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/HtmlFrame.js\":\"db2523bfe335d600\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/actions.js\":\"c4e52c9ab614b980\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/blockType.js\":\"deb505fa5b823060\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/confirmRunScripts.js\":\"924c65778230a6a6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/dataExtension.js\":\"4bdc69bcb3beec61\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/frameAnnotations.js\":\"2042d8b27943466b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/frameDocument.js\":\"dbc8cf11cc9396a0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/frameTheme.js\":\"14b1ad257a752074\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/index.js\":\"39d688a8b72f9351\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/scriptConsent.js\":\"150c14449419f6ce\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/sourceMap.js\":\"2dce11a8ddaeccd1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/useDocumentScripts.js\":\"7cb1ce10d84daef9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/interaction-metrics/index.js\":\"415d8480a3f895fd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/interaction-metrics/record.js\":\"d8028744653000dc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/interaction-metrics/recordStore.js\":\"aafc8ce81c9ce7f1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/interaction-metrics/responsiveness.js\":\"f5e098e5f6af3cb3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/interaction-metrics/schedule.js\":\"296568615c3e1221\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/interaction-metrics/sessionContext.js\":\"787e818a40f33b12\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"93907cd7f094f050\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"52a46a04a925b136\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/actions.js\":\"dc2b6f47175e32ad\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/config.js\":\"432d64f0acb41242\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/dataExtension.js\":\"315604ee7f23a9ce\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/effect.js\":\"826cd06ec791b49e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/index.js\":\"2ac9d3f6ac5f1b29\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/keyCapture.js\":\"1bf9425c2522077a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/overrideStore.js\":\"615f0638855fafa3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"0d55098f2ed657b8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/left-sidebar/HeaderItem.js\":\"71c9d2dd1cdf920e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/left-sidebar/LeftSidebar.js\":\"e98326f4982f2a75\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/left-sidebar/actions.js\":\"f588aef100e59247\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/left-sidebar/facet.js\":\"0351d4e6d4c77171\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/left-sidebar/index.js\":\"29504712c43f9536\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/left-sidebar/shortcuts.js\":\"7ae355c2961c979b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/left-sidebar/toggleStore.js\":\"1923a1bc9c728f2e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/merge-blocks/MergePicker.js\":\"c8158b18e46c0701\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/merge-blocks/index.js\":\"123a36146c150f97\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/merge-blocks/mergeAction.js\":\"e43bac6ee944c060\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/merge-blocks/strategy.js\":\"da8c3442475b494f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-bottom-nav/Button.js\":\"e01e07cf5f436ff3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"a0a45e38e0d4f846\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-bottom-nav/defaultItems.js\":\"101e1f419f648083\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-bottom-nav/facet.js\":\"8bbb6fd49e032a89\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-bottom-nav/index.js\":\"e5d857a976ac0582\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"ac5bb105579438b0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-keyboard-toolbar/actions.js\":\"1d05a9dcf60eccad\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"6d4cd3146800303b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-keyboard-toolbar/facet.js\":\"28a261346eb786aa\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-keyboard-toolbar/index.js\":\"dd784575184362d1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/move-blocks/MoveDestinationPicker.js\":\"f20d19e4c6cc8e69\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/move-blocks/blockSubtreeMembership.js\":\"13b54c74cb71af23\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/move-blocks/contextMenuItem.js\":\"62a4844d045c1959\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/move-blocks/index.js\":\"70ca7d7de70376da\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/move-blocks/moveAction.js\":\"211b36937b6b1159\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/move-blocks/moveBlocks.js\":\"8c0fc4f81df057b5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/move-blocks/selectionAfterMove.js\":\"f483093c9f224459\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/onboarding/TutorialBanner.js\":\"f5f87d0b25c28845\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/onboarding/action.js\":\"d9b515434426eeb3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/onboarding/bannerDismissal.js\":\"c6bb39a422183432\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/onboarding/documents/cheatSheet.js\":\"eae46302c9a604b1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/onboarding/index.js\":\"073c5362c117351e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/onboarding/keys.js\":\"17c7106ba901fd88\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/onboarding/landing.js\":\"5409a3259c42a43f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/onboarding/outline.js\":\"d22a67d1ddf745d9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/onboarding/seed.js\":\"aa5d9496aaac8be0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/PerfTrendDialog.js\":\"da3785e78648dd92\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/analyze.js\":\"4afbcc3c46e86613\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/diagnosticsSource.js\":\"4ca3e14054b4edf1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/index.js\":\"6ca02b7b94a4877b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/load.js\":\"a912afc8cdef42aa\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/monitorRun.js\":\"b873dcfd20b50b7a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/schedule.js\":\"018da7c0ee9dfa67\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/series.js\":\"447cce24b2aff069\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/store.js\":\"97560e0f14c877ac\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/trendAction.js\":\"11072d396f7d7a22\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/verdict.js\":\"b4b48b9f76e78b36\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/plain-outliner/clickToEditAction.js\":\"496d7b500c3ad293\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/plain-outliner/index.js\":\"7d692f39ea9e5edb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/plain-outliner/interactions.js\":\"398d11e681357767\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"68478bc3994561a1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/properties-migration/MigrationGate.js\":\"befd5a51733813d4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/properties-migration/MigrationGateDialog.js\":\"c4f26a89f919f7ea\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/properties-migration/action.js\":\"4102174150a0861f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/properties-migration/index.js\":\"c79caaea2358224e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/properties-migration/localRunMessage.js\":\"30f63be723469dd3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/properties-migration/plugin.js\":\"703db68e9304990e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/properties-migration/progressReport.js\":\"9d228db4b76a19e3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/properties-migration/sweepProgress.js\":\"2faea359a1a77ec4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/property-rows/FieldRowRenderer.js\":\"d9a4cc07304c3a93\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/property-rows/ValueRowRenderer.js\":\"867a9891406fb45d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/property-rows/actions.js\":\"b59d316765d140a5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/property-rows/autocomplete.js\":\"fc440d51e7a43c2a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/property-rows/fieldRow.js\":\"a084a43e3c150dbc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/property-rows/index.js\":\"fb9f5d53c5c515f2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/property-rows/referenceWarning.js\":\"fc52a8e2322b479a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/property-rows/valueAutocomplete.js\":\"a3ad699d70cfa494\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/property-rows/valueSchema.js\":\"4b2538153428510d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/quick-find/HeaderItem.js\":\"7e92e5a2cb5f8ccd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/quick-find/QuickFind.js\":\"f02d2623360013a1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/quick-find/index.js\":\"9fdd5f2c373021a1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/quick-find/recents.js\":\"45f98343935bf9ba\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/quick-find/resultItems.js\":\"ecbd45124eb663cb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/quick-find/selection.js\":\"674feeefaf27d3b6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/quick-find/toggleStore.js\":\"ef63ce38be9bff8d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/recents/HeaderItem.js\":\"bfe896faa6b7a935\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/recents/RecentsPageBlockRenderer.js\":\"d4feb06437393e82\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/recents/grouping.js\":\"af6fe5b6f94528ea\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/recents/index.js\":\"6b7b6ad54a0baba3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/recents/target.js\":\"97d25773b9504f19\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/codeMirrorExtensions.js\":\"06a6e57ef5d7b840\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/contentPrefill.js\":\"9998c2247fd23b80\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/dataExtension.js\":\"462660455ac1466e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/index.js\":\"23b14ac8c0d4f7a6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"463fccd6b50c261c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/invalidation.js\":\"a2354c8089ea8ce2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/localSchema.js\":\"3853b9d6f5d6923e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/markdown/blockrefs/index.js\":\"f061faf12449e331\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"06eb6c48d36a7903\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/markdown/index.js\":\"2dbc96594440e1a5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/markdown/referenceNode.js\":\"3fa0e24f567925fc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/markdown/remark-reference-occurrences.js\":\"728065042ceb5c17\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"e4c17d3ac427b5c5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/markdown/wikilinks/index.js\":\"f1293f93d72e161f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"edd6989bc9b4460c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"4484ed54a0e81adb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/mergeRetargetProcessor.js\":\"62f88cbda752102a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/parseFence.js\":\"3aa6614cb100ce0a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/referenceParser.js\":\"305480095d83d425\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/referenceProjection.js\":\"9eda9aa19efb3898\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/referencesProcessor.js\":\"bbe2e9bc6fb00f8f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/renameProcessor.js\":\"98b94b303c8f2b37\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/spanReplacement.js\":\"a2fad82cceeb5a56\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/rich-paste/htmlToOutline.js\":\"02411497e743d73d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/rich-paste/index.js\":\"b53183c7db1d9a79\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/rich-paste/normalizeClipboardDom.js\":\"381993d27ae5b062\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/rich-paste/pasteDecision.js\":\"832fe050a5e9d55d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/action.js\":\"d92cff6773d6f7e7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/blockIds.js\":\"fda3c26b1e326849\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/content.js\":\"04ba250f503c8429\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/effect.js\":\"589efa5004d2791d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/ids.js\":\"05741fe3dd65ff91\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/import.js\":\"df23b5029f2e67ac\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/index.js\":\"0d51fc7d6691c69f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/plan.js\":\"58b6e131ffad2528\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/plugin.js\":\"5836a0bd35b2d835\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/promotion.js\":\"432e3012652abf54\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/properties.js\":\"9a7fc1d29f7da337\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/references.js\":\"7e831de97c20ff89\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/report.js\":\"4150ddebd37b349e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/roamMemo.js\":\"5cba32baf12b7f6a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/runtime.js\":\"6f175c89a4f9cdcb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/schemaReconciliation.js\":\"11727cf11516101d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/srsMarkers.js\":\"b13a0765c6e69edb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/todo.js\":\"24386e8ada5c01e2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/typeCandidates.js\":\"d3432f4925c3581e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/types.js\":\"811eb5bbff76697b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/search-health/index.js\":\"fc527dc2c7abec09\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/search-health/store.js\":\"79011f36c51b83e3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/shortcut-help/HeaderItem.js\":\"f3f12a53d4203b15\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"f4eca19fd9772106\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/shortcut-help/index.js\":\"22f752268fd3b09b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/shortcut-help/model.js\":\"59d648d4ff195c47\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/shortcut-help/toggleStore.js\":\"ad51d699ae59b0b7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/shortcut-help/useKeyInspector.js\":\"5e60143d82e97e0c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"2c0a977fd70e5f44\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/spatial-navigation/ShellDecorator.js\":\"0a9c2c987133332c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/spatial-navigation/actions.js\":\"33bd3430f49db425\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/spatial-navigation/exclusionsFacet.js\":\"d77d6e341348d0b4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/spatial-navigation/index.js\":\"58ee9839e98ce478\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/spatial-navigation/shell.js\":\"de32194a40c3964c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/spatial-navigation/surface.js\":\"5825f79b88f25cdb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/spatial-navigation/walker.js\":\"3a417c36f0f6694f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/RescheduleToast.js\":\"825a0dde599115e6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/dataExtension.js\":\"83a3802278cb2448\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/index.js\":\"4fd4d5f20fc4219a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/indicator.js\":\"fc270a075c7d512f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/moveSrsState.js\":\"639fb6f62d8559dc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"860d8faad4cff837\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/scheduler.js\":\"fe0c9b9e94fbb645\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/schema.js\":\"afdfd84cf338399d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"ae80373bd759e437\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/srsClipboard.js\":\"fbae87d90d09d589\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"71dad1c5cf1c466d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/DailyNoteReviewHint.js\":\"dc8dc03ec6eab4e8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/DeckPicker.js\":\"456273d8ef8ee41b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/ReviewControls.js\":\"e4b98f261bf754f5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/ReviewDeckRenderer.js\":\"e011c4169d9d9b12\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/ReviewSession.js\":\"2aba099449cc8599\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/actions.js\":\"b1bf719586026cc3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/archive.js\":\"ef1ce54de208d632\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/dataExtension.js\":\"ba97c3617570198e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/deck.js\":\"b4bdcdba1be0e86e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/dueQuery.js\":\"e8ba6544c9c3d75d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/gradeDecision.js\":\"cd3597a8d2f934de\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/index.js\":\"f196ee2752e0f7d8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/keyHints.js\":\"27b945c97c54ba7b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/reviewCardLayout.js\":\"39effd5443d1cc66\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/reviewProgress.js\":\"bc5de959f2a7898c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/schema.js\":\"5480168435cfd287\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/useDueCards.js\":\"e07b9145cdb8269d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/startup-metrics/index.js\":\"9a38e95c98f2141d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/startup-metrics/record.js\":\"4ba46403589f176f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/storage-persistence/index.js\":\"e1dd5c1b16e24421\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/storage-persistence/persistenceStatus.js\":\"f7dc73316fb9c273\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/storage-persistence/requestAction.js\":\"686897b519f6eba1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/supertags/TypeChipsDecorator.js\":\"d25b0772f2dec9e7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/supertags/codeMirrorExtensions.js\":\"35871147c18b29bd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/supertags/index.js\":\"d4e77a1c7625af21\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/supertags/typeAutocomplete.js\":\"d2e8ec7b0f15bb0c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"4bc57bedac1e695a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/swipe-quick-actions/actions.js\":\"50755379a17c7cab\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/swipe-quick-actions/anchor.js\":\"080f90cbef73df58\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/swipe-quick-actions/events.js\":\"a625c971a60a7a67\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/swipe-quick-actions/gestureActions.js\":\"a210e1f15b469d70\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/swipe-quick-actions/index.js\":\"bfd916f6c221cce0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"c59d554748ac3546\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/sync-metrics/collect.js\":\"ea1e0851dc3c5ba9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/sync-metrics/index.js\":\"e969efb6dbfec724\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/sync-metrics/record.js\":\"157cea93450858cf\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/system-status/RejectionDialog.js\":\"c112e20ad8ef86e8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/system-status/SystemStatusHeaderItem.js\":\"622af18cf6d21874\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/system-status/index.js\":\"c931ffdcd013fdb6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/system-status/model.js\":\"f6c643d14626046b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/system-status/queueCounts.js\":\"a50d46fc2edc0633\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/system-status/rejectedHelpers.js\":\"c58c7de9042a8f52\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/system-status/rematerializeAction.js\":\"0e8ab4632715de9b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/system-status/useHysteresis.js\":\"88f7e644092606d5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/ColumnHeaders.js\":\"2c90410e66e8877b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/QueryUi.js\":\"787731bdf169c42d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/TableLayout.js\":\"358dc0d4c5feccb5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/actions.js\":\"bd3d4fb5a164232d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/cellEdits.js\":\"81aaf4051e9c31ac\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/childrenViews.js\":\"9195d9b37b32f31b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/columns.js\":\"9c4e05809aca26a8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/controller.js\":\"2b78b02d0e1400a0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/convert.js\":\"84943fc82b6bcceb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/dataExtension.js\":\"50626cdac861b3ca\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/index.js\":\"9c9142c072d6ca4b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/keys.js\":\"7ae01a3d77df0083\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/model.js\":\"2264915e5108ca49\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/query/QueryText.js\":\"f9f164bcc4b3cd64\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/query/backfill.js\":\"50ff5f7fc386b409\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/query/completion.js\":\"2790e27f3c259d72\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/query/format.js\":\"cd3e19f53a1aedaf\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/query/parse.js\":\"08d87be0781fca48\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/query/queryValue.js\":\"0e26119d8ee9b9bf\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/query/registrations.js\":\"78f4bdfcc0a5d3b9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/query/source.js\":\"44fefd65233af63c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/registry.js\":\"6adbb26589b8adf1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/rowGutter.js\":\"6c19201800751905\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/rowVerbs.js\":\"43469371e0e7bacf\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/schema.js\":\"883fdea5e2bbd578\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/sort.js\":\"ccdb4d6312d5deea\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/theme-toggle/effect.js\":\"d6dc6a4b5a2f9c0f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/theme-toggle/index.js\":\"153e561591b5b5db\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/theme-toggle/theme.js\":\"e4200c983d9005cb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/todo/actions.js\":\"27d5bd01213e11a6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/todo/dataExtension.js\":\"d5990c88674b4e4d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/todo/index.js\":\"4d45a033a34a8328\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/todo/schema.js\":\"1b3a92e38dcdb98f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/touch-selection/TouchSelectionLayer.js\":\"c62dbcca33c99114\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/touch-selection/actions.js\":\"bdfded4236ecf7b1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/touch-selection/defaultItems.js\":\"e94a9ad642a2bf49\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/touch-selection/facet.js\":\"2f97546294a573b3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/touch-selection/holdRecognizer.js\":\"83cf31c16217f9ba\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/touch-selection/index.js\":\"0f706346f04d9de3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/update-indicator/UpdateIndicator.js\":\"7bd2a84a4df7434f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/update-indicator/index.js\":\"31a51583c58da8d1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/update-indicator/loadTimes.js\":\"b3d0b6689d979c37\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/VideoNotesRenderer.js\":\"03b3b9e0cf8b0fe8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/VideoPlayerRenderer.js\":\"e92da170f58bcf8d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/VideoTimeStamp.js\":\"4430dceeeadfbcb5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/actions.js\":\"24775337af167061\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/index.js\":\"d810e7f6028e2b0c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/markdown.js\":\"230ed8c0ed55c98e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/notes.js\":\"6cbc85d3b24fb9be\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/registry.js\":\"10f30108210ccc17\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/remark-timestamps.js\":\"53d992947f5283cb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/view.js\":\"a8d57df2ce6e4dd1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/vim-link-hints/LinkHints.js\":\"037248cbc8ca6ffc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/vim-link-hints/index.js\":\"9c9bc31901ecff08\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/vim-link-hints/model.js\":\"7a84adc0abd74aee\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/vim-link-hints/settings.js\":\"af947da6b740e078\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/vim-normal-mode/actions.js\":\"cb768b053fc53366\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/vim-normal-mode/index.js\":\"5bb13cbcbdddce32\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/vim-normal-mode/interactions.js\":\"79f30d29b9bffc95\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/workspace-header/index.js\":\"3cea1657ded0477a\",\"/knowledge-medium/pr-preview/pr-1941/src/registerServiceWorker.js\":\"ff3e38f32357b184\",\"/knowledge-medium/pr-preview/pr-1941/src/requestPersistentStorage.js\":\"90588cf0fc95143d\",\"/knowledge-medium/pr-preview/pr-1941/src/services/authRequestDeadline.js\":\"ad8751280dd9c9f3\",\"/knowledge-medium/pr-preview/pr-1941/src/services/authStorage.js\":\"9d9330138f1a4531\",\"/knowledge-medium/pr-preview/pr-1941/src/services/powersync.js\":\"df31cd228944b3c7\",\"/knowledge-medium/pr-preview/pr-1941/src/services/supabase.js\":\"d97089340f20bb9f\",\"/knowledge-medium/pr-preview/pr-1941/src/services/uploadErrorClassifier.js\":\"bb0d6bb71dac882c\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/ActiveContexts.js\":\"2c7ae4f39522ff80\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/HotkeyReconciler.js\":\"14af1dafb758c89d\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/WipeLocalDataDialog.js\":\"6f16fec7162a80fd\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/actionDispatch.js\":\"bc2a0fa0a7b1bf04\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/actionKeyHints.js\":\"a9e733c29fce15f5\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/actionRefItems.js\":\"2e03584e6988e2cc\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/applyKeybindingOverrides.js\":\"1658f090ce9508a2\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/blockActions.js\":\"f9e72f876c8802c4\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/blockMergeGesture.js\":\"1fd2c1084f9df9cd\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/canonicalizeChord.js\":\"b3d913696f5a9d40\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/defaultContexts.js\":\"8d2126680d7f7d2e\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/defaultShortcuts.js\":\"9cc85b000f1ef874\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/effectiveActions.js\":\"566553d629414250\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/formatChord.js\":\"604b5640c841b41d\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/gestureAction.js\":\"07e381019aa78f13\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/gestureBinding.js\":\"6a2d55f55e2ee468\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/holdRegistry.js\":\"ccdac3ba1e26e531\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/keybindingConflicts.js\":\"bd1aa16261c57a80\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/keybindingOverrides.js\":\"19268a8e7e6f5f6c\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/pointerAction.js\":\"7d7ca67dfe35cb6e\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/resolve.js\":\"60221d48a80a3083\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/runAction.js\":\"fab8cac298923ec5\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/sequenceMatcher.js\":\"926e2bc6b628e005\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/types.js\":\"737efa56bc668a9f\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/useActionContext.js\":\"9639b24afb025fc4\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/useActionDiscovery.js\":\"bc27127d3118b0f7\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/utils.js\":\"18b60467a781ec2c\",\"/knowledge-medium/pr-preview/pr-1941/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1941/src/sw/bootStore.js\":\"21d86ab1aa235a95\",\"/knowledge-medium/pr-preview/pr-1941/src/sw/previewDatabases.js\":\"234d6c9f2fa8fd57\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/byteTransform.js\":\"0bc2e423b8831ad2\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/attachmentCleaner.js\":\"98d0d57ef1e0c12c\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/bundle/attachmentParts.js\":\"194eab29e8d66131\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/bundle/bundleParts.js\":\"991268d2afd25daa\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/bundle/bundleRecord.js\":\"91b64796d18d41b1\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/bundle/manifest.js\":\"369389a9df427674\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/bundle/takeBundle.js\":\"4a49c21524830f12\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/bundle/verifyBundle.js\":\"6f3925e04a5e49cf\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/cleaningStage.js\":\"6678bcdd55294373\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/conversionKey.js\":\"eb10f08ab552962e\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/conversionServer.js\":\"6527af43f1fd074f\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/flip.js\":\"0039255a1de8f35c\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/flipAttempts.js\":\"ea3c8929b3eaf840\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/pages.js\":\"0f3bc5318111abcd\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/preflight.js\":\"3005d618e3a7e9b2\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/reseal.js\":\"7c16144725890f64\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/runConversion.js\":\"eb4d571bd681b920\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/runLock.js\":\"72b4b381ac0507f4\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/sealing.js\":\"773f1864cb4c07c7\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/sealingStage.js\":\"a0c2e31401a56057\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/stage.js\":\"35b8878d61d441d8\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/verifyReseal.js\":\"9ac9d7e60c61f7ce\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/aad.js\":\"8b0514f592b9dec8\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/aead.js\":\"3636fe95dbc91155\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/base32.js\":\"7f3e509660b119f7\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/base64url.js\":\"c158ba07fc21c03e\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/binaryEnvelope.js\":\"5c997997afd391f7\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/byteAead.js\":\"82d1795fdf9df9ec\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/canary.js\":\"75d2ee60c8584484\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/contentHash.js\":\"f5a0b916f16294d3\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/contentKey.js\":\"baee6c06b4ca0558\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/derivedIdNamespace.js\":\"86a16194c3bb24b9\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/envelope.js\":\"54967c790f8eedfc\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/hex.js\":\"93bfa0f9f4650640\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/sha256Hex.js\":\"925a69dd49afb7f8\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/workspaceKey.js\":\"085399c2bfe65905\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/conversionState.js\":\"6845d7adbd3becba\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/flows/createEncryptedWorkspace.js\":\"ecaa9f933b454369\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/flows/pastedKey.js\":\"25c9a2a11bc18e50\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"a19ff48e88eadaf5\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/flows/upgradeWorkspacePin.js\":\"4f56b38704d5df73\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/keyStore.js\":\"4135016a47eae2c4\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/mintWorkspaceKey.js\":\"4dfd45b47803d85a\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/modePin.js\":\"cf54999c1d634797\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/openWorkspaceKeys.js\":\"6a82d5cbff372eee\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/resolveWorkspaceEntry.js\":\"9ca98323e3079f41\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/resolver.js\":\"723e68fb0df7eaa0\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/workspaceAccess.js\":\"37427604197146f2\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/transform.js\":\"1194990e76fd363b\",\"/knowledge-medium/pr-preview/pr-1941/src/themeBootDefaults.js\":\"cd6d8630770a9d66\",\"/knowledge-medium/pr-preview/pr-1941/src/types.js\":\"3fa1c4c2b13d3e64\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/ClientLocalSettings.js\":\"0016397bea2e972b\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/abortableSleep.js\":\"6bb8e05940991a31\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/array.js\":\"a35312b48cbf2e0e\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/backlinkAutocomplete.js\":\"e8764e3dabf64699\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/blockCrumbs.js\":\"424eefdba31af5ef\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/blockrefAutocomplete.js\":\"d520608abfb6bfe5\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/cadencedIdleJob.js\":\"a80640316238d718\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/callbackSet.js\":\"ca897ca3b0039e75\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/clientId.js\":\"a31de6562ec7db38\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/codemirror.js\":\"6d6d8cea082323a0\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/codemirrorCompletion.js\":\"3a6fd732baa20bea\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/copy.js\":\"f8722b318ad42213\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/dailyPage.js\":\"301e26872115e8c0\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/dbForensics.js\":\"851cf95c0564b07d\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/dbForensicsHooks.js\":\"af848a797eb6cc02\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/deleteBlockThroughUi.js\":\"756bce08bd340e8d\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/dialogs.js\":\"ed4cadf790b0bee7\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/dom.js\":\"4dedc7891b2f4b70\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/downloadBlob.js\":\"a250743b9c7b8812\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/drawnWalk.js\":\"923ad14d26996ca3\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/exportSqliteDb.js\":\"7a7d0a30a4908dcf\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/fileSystemAccess.js\":\"fa1147c9f8268971\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/flipSlide.js\":\"e76fcbee24785295\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/fnv1a.js\":\"dd48d676df3cecfa\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/formatBytes.js\":\"62d1fda7f5d2de51\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/fuzzyRank.js\":\"ccf165b4d8729662\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/idbKeyedStore.js\":\"0f53be000b599ed3\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/idleCallbackPolyfill.js\":\"b4ac5bb16603e2f0\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/keyboardAwareScroll.js\":\"5d15f7339c31be94\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/keyboardViewport.js\":\"200df2d2bd5919ed\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/lastWorkspace.js\":\"19c05bf3e89df9a7\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/layoutColumns.js\":\"29fc64ad2ed9c4e4\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/layoutSessionDom.js\":\"fd35e7046af2e5f1\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/layoutSessionId.js\":\"ed1240f6f1a92de3\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/linkClickGestures.js\":\"d59b0387e4f5e2ff\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/linkTargetAutocomplete.js\":\"a2549373bfecab01\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/localDbCorruption.js\":\"cf2f1aaf8d1567d7\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/localDbRecovery.js\":\"e198e47c6d11ec20\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/markdownParser.js\":\"f410b1bd31645d5e\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/memoize.js\":\"3d52717181b75faf\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/nameFieldCommit.js\":\"759d92d37f99e871\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/nameList.js\":\"f33a6ce6f5eeae3c\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/navigation.js\":\"b9335a4399eec7c6\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/omnilinerNamespace.js\":\"3325628e6294d92c\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/opfsPageScan.js\":\"d7c65fd07714fa00\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/panelClearance.js\":\"1374811a7043b33a\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/panelHistory.js\":\"14f7c856c0524b82\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/panelLanes.js\":\"8d89869fe94174bb\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/panelLayoutProjection.js\":\"b3d47160f6701efc\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/panelScrollAnchor.js\":\"dcf8b1ad197cf92f\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/panelUrlFlags.js\":\"910d07ec1adf6a58\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/platform.js\":\"169fde7df217f2fa\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/pluralize.js\":\"48d442dddeb326c1\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/propertyCreation.js\":\"667ae47b7fb6ee03\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/propertyNavigation.js\":\"efcedd2ff6afc6cc\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/propertyValueContext.js\":\"53c76a0ade0ebe4a\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/react.js\":\"9f30c8b772ba68b3\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/relativeDate.js\":\"aa9e1b9f81ede40a\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/relativeTime.js\":\"b8279ce7c32993f5\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/renderScope.js\":\"7442dad272354bd3\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/resolvedThenable.js\":\"44b18db000dcc6b9\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/routing.js\":\"f62ab6836dc25e9d\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/safeMode.js\":\"06328a0de65003a8\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/scheduleIdle.js\":\"e120c8ea850b5017\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/screenWakeLock.js\":\"ff4c12b5f9a2b8a1\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/selection.js\":\"665a5eca9048c26b\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/softKeyboardGrab.js\":\"513258a60fec6f7f\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/startupTimeline.js\":\"ffa0f669cf8ed252\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/state.js\":\"1c63a586035309c6\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/string.js\":\"c079afe522824faf\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/surfaceZoom.js\":\"21a4c466703fe548\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/time.js\":\"5a6239f85921275f\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/toast.js\":\"c35b2d4a1a955612\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/toggleStore.js\":\"5ad0db68672e017e\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/untilStopped.js\":\"60e28308fa0937e4\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/userActivity.js\":\"61d49e713b5aedcb\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/viewTransition.js\":\"e49da91c3ed6359b\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/viewport.js\":\"6f089ebbf00a05c0\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/webLock.js\":\"9e6e124d1d2e6fe2\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/workspaceRecovery.js\":\"4c1b60bd179a8a2a\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/workspaceSnapshotStore.js\":\"e111af0163f8fd14\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-compiler-runtime.js\":\"08e0a7edefed66c4\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-dom-client.js\":\"1b06dbd6df4b55ba\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-dom-server-edge.js\":\"aa4a4919ec88d68e\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-dom-server.js\":\"b336c2e994fe4e82\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-dom-static-edge.js\":\"71b644ef6431b8d1\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-dom-static.js\":\"668f4d249a51a8ae\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-dom-test-utils.js\":\"ef23fadb51610a3b\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-dom.js\":\"558b715fab38182b\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-jsx-runtime.js\":\"0c38d12b388f9bef\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react.js\":\"d246b2f20a425d4f\",\"/knowledge-medium/pr-preview/pr-1941/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1941/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1941/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

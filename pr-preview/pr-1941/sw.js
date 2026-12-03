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
		buildId: "bf49968739fc-c98730a5",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1941/\":\"d3b0bdbf1e9e778b\",\"/knowledge-medium/pr-preview/pr-1941/index.html\":\"d3b0bdbf1e9e778b\",\"/knowledge-medium/pr-preview/pr-1941/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1941/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1941/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1941/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1941/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1941/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1941/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1941/assets/FacadeVFS-DFuy8ge5.js\":\"2b0b305a848f91ff\",\"/knowledge-medium/pr-preview/pr-1941/assets/OPFSCoopSyncVFS-Ei4RtiCX.js\":\"6492069f901ace78\",\"/knowledge-medium/pr-preview/pr-1941/assets/OPFSWriteAheadVFS-C65NLisZ.js\":\"0569d30bfd531019\",\"/knowledge-medium/pr-preview/pr-1941/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1941/assets/wa-sqlite-DEr4ov9P.js\":\"3bd811088a7faaa3\",\"/knowledge-medium/pr-preview/pr-1941/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1941/assets/wa-sqlite-async-BK2ISvTq.js\":\"0b6de4674d978919\",\"/knowledge-medium/pr-preview/pr-1941/assets/worker-CbgHW88K.js\":\"048b2340aff8d326\",\"/knowledge-medium/pr-preview/pr-1941/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1941/chunks/app-Ce823TqJ.js\":\"bc8fce83149d0d79\",\"/knowledge-medium/pr-preview/pr-1941/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1941/index.js\":\"00c36bcd6f7dba10\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1941/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1941/assets/AccessHandlePoolVFS-BrXJpVRC.js\":\"7644e4c82750c947\",\"/knowledge-medium/pr-preview/pr-1941/assets/IDBBatchAtomicVFS-DQFhM61d.js\":\"fb3d278dcb3c4cab\",\"/knowledge-medium/pr-preview/pr-1941/assets/MemoryVFS-BsU43ShQ.js\":\"04100e0a91eb0b74\",\"/knowledge-medium/pr-preview/pr-1941/assets/SimpleOpfsFileSystem-BCNbqp-2.js\":\"37b77b17d8154faf\",\"/knowledge-medium/pr-preview/pr-1941/assets/mc-wa-sqlite-BADScE2f.js\":\"8c37363205b905b4\",\"/knowledge-medium/pr-preview/pr-1941/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1941/assets/mc-wa-sqlite-async-BGnZhPAr.js\":\"917aa6bf2929a7f6\",\"/knowledge-medium/pr-preview/pr-1941/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1941/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1941/chunks/AccessHandlePoolVFS-L7AIieDx.js\":\"76ae8c64a9bca58b\",\"/knowledge-medium/pr-preview/pr-1941/chunks/FacadeVFS-DGtMYrCh.js\":\"523cdddcc478f5e7\",\"/knowledge-medium/pr-preview/pr-1941/chunks/IDBBatchAtomicVFS-CwvWHf8t.js\":\"8156389c9897167b\",\"/knowledge-medium/pr-preview/pr-1941/chunks/MemoryVFS-DM5G2x1d.js\":\"085caa4762fbd32b\",\"/knowledge-medium/pr-preview/pr-1941/chunks/OPFSCoopSyncVFS-BVnGnujA.js\":\"7926ae9678ba67cb\",\"/knowledge-medium/pr-preview/pr-1941/chunks/OPFSWriteAheadVFS-CgLFdhGP.js\":\"e93efb953e9b7f7c\",\"/knowledge-medium/pr-preview/pr-1941/chunks/Preview-CQdhbEub.js\":\"d2651c9cc1e9e43d\",\"/knowledge-medium/pr-preview/pr-1941/chunks/SimpleOpfsFileSystem-BI-UzF26.js\":\"456e183e456f865f\",\"/knowledge-medium/pr-preview/pr-1941/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1941/chunks/card-B5i13WGJ.js\":\"c9fcbc3f2a6424ac\",\"/knowledge-medium/pr-preview/pr-1941/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1941/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1941/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1941/chunks/dist-ixVkgRv3.js\":\"06102398e0bd1172\",\"/knowledge-medium/pr-preview/pr-1941/chunks/freezeExtensionImports-3inhEdGC.js\":\"b97e3266f52c3354\",\"/knowledge-medium/pr-preview/pr-1941/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1941/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1941/chunks/mc-wa-sqlite-CkIk7LUU.js\":\"edb30351699aaa6c\",\"/knowledge-medium/pr-preview/pr-1941/chunks/mc-wa-sqlite-async-Bmdagnz6.js\":\"bb8b1d5cc614caf2\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-1yl8d_JJ.js\":\"6e66aa30c41f764a\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-7-XnwgJS.js\":\"7ccb2899f28ac92f\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-CfxWzZ6o.js\":\"9dd7892c1d33f26a\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-Cv7lfn4P.js\":\"3753671cdf25037d\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-DC1sNFiC.js\":\"127afb8e533749ac\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-DSSO0w8N.js\":\"7e3f057bd3ddfbd8\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-DtoevZrx.js\":\"741cc0634aba208f\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-JEbJiEhm.js\":\"230babef44c33f8a\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-dom-server-legacy.browser.production-CwPkxb8g.js\":\"45d5032d6e27e9de\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-dom-server.browser.production-CTfSB-At.js\":\"3ed952638c52b695\",\"/knowledge-medium/pr-preview/pr-1941/chunks/react-dom-server.edge.production-Cr75T84I.js\":\"198d2b56442064ba\",\"/knowledge-medium/pr-preview/pr-1941/chunks/server.browser-BcIRo7Ux.js\":\"71694f81a82466fc\",\"/knowledge-medium/pr-preview/pr-1941/chunks/textarea-lL8d_vNd.js\":\"b3dd0a84cef252c2\",\"/knowledge-medium/pr-preview/pr-1941/chunks/ui-B-gWxP7d.js\":\"4f89af926d49e8c3\",\"/knowledge-medium/pr-preview/pr-1941/chunks/wa-sqlite-W5HL3fm7.js\":\"59392c1339ef7dd3\",\"/knowledge-medium/pr-preview/pr-1941/chunks/wa-sqlite-async-Q_8B3L9v.js\":\"838d7dee725e778a\",\"/knowledge-medium/pr-preview/pr-1941/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1941/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1941/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1941/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1941/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1941/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1941/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1941/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1941/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1941/src/App.js\":\"f4b9b27af3e30bab\",\"/knowledge-medium/pr-preview/pr-1941/src/appUpdate.js\":\"b93f77d5ba2364c3\",\"/knowledge-medium/pr-preview/pr-1941/src/appVersion.js\":\"e9fd07c1007021d1\",\"/knowledge-medium/pr-preview/pr-1941/src/bootstrap/initialLayout.js\":\"9ea6b279487254de\",\"/knowledge-medium/pr-preview/pr-1941/src/bootstrap/openWorkspaceData.js\":\"b39927feced79641\",\"/knowledge-medium/pr-preview/pr-1941/src/bootstrap/resolveWorkspace.js\":\"4ed19a61bdc4b815\",\"/knowledge-medium/pr-preview/pr-1941/src/bootstrap/workspaceBootstrap.js\":\"b626092a0eef7fb5\",\"/knowledge-medium/pr-preview/pr-1941/src/components/BlockComponent.js\":\"9bba593b125927fe\",\"/knowledge-medium/pr-preview/pr-1941/src/components/BlockCrumbs.js\":\"8ff34ce78bedd2b5\",\"/knowledge-medium/pr-preview/pr-1941/src/components/BlockEditor.js\":\"c795c5ad1a86fe92\",\"/knowledge-medium/pr-preview/pr-1941/src/components/BlockLoadingPlaceholder.js\":\"f5f0a34151d25da3\",\"/knowledge-medium/pr-preview/pr-1941/src/components/BlockProperties.js\":\"9e828259f41dd9af\",\"/knowledge-medium/pr-preview/pr-1941/src/components/BlockSearchPicker.js\":\"925c2d17ab600ca5\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ConfirmBulkDeleteDialog.js\":\"89ec3d6efbed8864\",\"/knowledge-medium/pr-preview/pr-1941/src/components/DividerHandle.js\":\"a0d2b774841ccd7f\",\"/knowledge-medium/pr-preview/pr-1941/src/components/DraftEditor.js\":\"4dd69e8283420c43\",\"/knowledge-medium/pr-preview/pr-1941/src/components/GutterPill.js\":\"ba2aa7929448071d\",\"/knowledge-medium/pr-preview/pr-1941/src/components/Header.js\":\"c0ffd3f9c407e4a5\",\"/knowledge-medium/pr-preview/pr-1941/src/components/LazyBlockComponent.js\":\"15112f9e7edbc171\",\"/knowledge-medium/pr-preview/pr-1941/src/components/Login.js\":\"cc7ad3b5bc06ad30\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ZoomableSurface.js\":\"2b500c20909cdcc9\",\"/knowledge-medium/pr-preview/pr-1941/src/components/editModeKeepalive.js\":\"56e67a2d9f3b72ec\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyDisplay/PropertyDisplayScope.js\":\"86336e7ed28f9875\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"d989c23ca002dada\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyEditors/RefPropertyEditor.js\":\"acdd2b282d32b8a3\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyEditors/RefTargetTypePicker.js\":\"cf2d6b767d2e0447\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyEditors/SelectPropertyEditor.js\":\"5dfef81ce394bb0c\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyEditors/TypesPropertyEditor.js\":\"482d287bc2d6bacc\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyEditors/defaults.js\":\"28d66327364f0ca8\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyEditors/kernelValuePresets.js\":\"5935e8313e7eab74\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyEditors/selectablePresets.js\":\"ffea0d88e08be944\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyEditors/typesPropertyUi.js\":\"c09c83206745f3d2\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/AddPropertyForm.js\":\"95dbd43f27d3baaf\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/PropertyPicker.js\":\"3d03e2c8f98719fd\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/PropertyRow.js\":\"916ad61b75b248fe\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/Rows.js\":\"685be7e944b0837c\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/actions.js\":\"99d393da3ad96d57\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/declarationOnly.js\":\"caba2c72e437a895\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/layout.js\":\"a328d4606303f4ed\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/model.js\":\"fffb3356b0216d7a\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/shapeUi.js\":\"50ab1286bacf10ec\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/shapes.js\":\"c7a1f5abfd87afac\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/usePropertyEditingActivation.js\":\"684b07fd08962401\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanel/visibility.js\":\"af7d0bd20cb06801\",\"/knowledge-medium/pr-preview/pr-1941/src/components/propertyPanelSections.js\":\"37cf1e25bd455619\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/BlockEmbed.js\":\"66db3a816c5abc12\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/BlockLink.js\":\"f83d2b8d56362697\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/BlockRef.js\":\"196076acf116ac8f\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/CompactReferenceLink.js\":\"d0eb4511799559b7\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/ReferenceLink.js\":\"babf5842a44dbd11\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/cycleGuard.js\":\"e5442dca828f1542\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/cycleGuardContext.js\":\"2153a743bdb55f96\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/linkInteraction.js\":\"68daa9aeb628b276\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/referenceLayout.js\":\"ef519de4074c246c\",\"/knowledge-medium/pr-preview/pr-1941/src/components/references/useBlockRefAncestors.js\":\"9e3f752dd4175d63\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/BlockGutter.js\":\"736f0d4235c2324d\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/BlockInfoDialog.js\":\"6ca5158954df51f1\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/BlockReadText.js\":\"cf55e4a16842e4ef\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/BlockTypeBlockRenderer.js\":\"563a86e1d020f192\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/BulletHoverCard.js\":\"fc3c75fbd9f26e19\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/CodeMirrorContentRenderer.js\":\"4c4ec3a025580b0a\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"13f3c14a14c45afc\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/ColumnResizeHandles.js\":\"ad8610f359fa2eb8\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"568a72a98c36dad5\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/DefaultBlockRenderer.js\":\"5bcf2255cccaaf7b\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/LayoutRenderer.js\":\"1133cb99e8f4b1f0\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/MarkdownContentRenderer.js\":\"0dd9948232f009e3\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/MissingDataRenderer.js\":\"743a7d5c01ba1d78\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/PanelRenderer.js\":\"d8dbd88d18b5c9fb\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/PropertySchemaBlockRenderer.js\":\"de9dc8c18167359a\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/TopLevelRenderer.js\":\"ca1a5b57bdf48203\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/blockGutterMode.js\":\"cacbff872c1c841f\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/blockTitleText.js\":\"0a40589a650b0cfd\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/fieldCreationKeydown.js\":\"90086d9bcad900bb\",\"/knowledge-medium/pr-preview/pr-1941/src/components/renderer/layoutRootContext.js\":\"6bf8d9d7989fa879\",\"/knowledge-medium/pr-preview/pr-1941/src/components/typeChip/TypeChip.js\":\"d1c50de20acbff70\",\"/knowledge-medium/pr-preview/pr-1941/src/components/typeChip/chipStyle.js\":\"7a1b5e0fa1ccc4b6\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/anchored-floating.js\":\"438c6659cab65971\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/button.js\":\"90db7a86ebe05f94\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/card.js\":\"c38c78b319246bae\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/checkbox.js\":\"0aef5ca64b257304\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/collapsible.js\":\"5c7617262c383c0d\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/command.js\":\"7937291642125ed4\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/context-menu.js\":\"1980a3634d3d528f\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/dialog.js\":\"2925744c59daaf1b\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/dropdown-menu.js\":\"46b1014b16a2b97c\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/floating-listbox.js\":\"43084b6eead7e608\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/index.js\":\"4171a48adbf0595b\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/input.js\":\"9fcb599eb34a6455\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/kbd.js\":\"7d907aed0db889c9\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/label.js\":\"804a7b66d82c50a8\",\"/knowledge-medium/pr-preview/pr-1941/src/components/ui/textarea.js\":\"69911a000add318d\",\"/knowledge-medium/pr-preview/pr-1941/src/components/useEditModeYieldKeepalive.js\":\"2f22206f10ba299c\",\"/knowledge-medium/pr-preview/pr-1941/src/components/util/BootFallback.js\":\"87a4364f98d670e0\",\"/knowledge-medium/pr-preview/pr-1941/src/components/util/FocusedRowLazyMount.js\":\"8a1a9dcc8298a12a\",\"/knowledge-medium/pr-preview/pr-1941/src/components/util/LazyViewportMount.js\":\"223694eeb1a576ee\",\"/knowledge-medium/pr-preview/pr-1941/src/components/util/LocalDbCorruptionFallback.js\":\"fee86c156ff1e5ff\",\"/knowledge-medium/pr-preview/pr-1941/src/components/util/error.js\":\"87807d80a6f3b619\",\"/knowledge-medium/pr-preview/pr-1941/src/components/util/lazyMountRegistry.js\":\"d10d059c402ddd79\",\"/knowledge-medium/pr-preview/pr-1941/src/components/util/suspense.js\":\"3781bdb987aa1b4f\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/CreateWorkspaceDialog.js\":\"3a594fba3a1a7ef5\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/PendingInvitations.js\":\"503d1570af5fee03\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/SyncProgress.js\":\"15e0e2381b756458\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/UnlockProgress.js\":\"479c76b5528f20fd\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/WorkspaceKeyGate.js\":\"4c13cf2d122e4c4b\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/WorkspaceSettingsDialog.js\":\"23a68f85b9f9b92c\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/WorkspaceSwitcher.js\":\"8d76c4b2f6567edb\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/WorkspaceSyncGate.js\":\"b7110188e4f302e4\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/conversion/ConversionFlow.js\":\"e660bb0cd3a9f7dc\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/conversion/ConversionFlowHost.js\":\"447428d6787e5376\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/conversion/EncryptionSection.js\":\"b4935450087cfb30\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/conversion/attachmentPrompts.js\":\"a91798e969deca64\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/conversion/bundleFolderPrompts.js\":\"c0322d6685c41ac3\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/conversion/conversionFlowDeps.js\":\"77f18fa20d48a9e3\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/conversion/conversionFlowStore.js\":\"15909448166ee425\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/conversion/flowUi.js\":\"0d53d7073671e1cb\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/conversion/useConversionRun.js\":\"0fcb0d99cf40d008\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/keyUi.js\":\"029ce2b3ec023433\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/useCloseOnKeyLoss.js\":\"1f60e4c33bb7c662\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/useCloseOnServerE2ee.js\":\"ebf2ac7ca3644466\",\"/knowledge-medium/pr-preview/pr-1941/src/components/workspace/workspaceUnlocked.js\":\"086b6315ef3b472a\",\"/knowledge-medium/pr-preview/pr-1941/src/context/backgroundSubtree.js\":\"4f06bfe9abe878d2\",\"/knowledge-medium/pr-preview/pr-1941/src/context/block.js\":\"949f8634e4999b8a\",\"/knowledge-medium/pr-preview/pr-1941/src/context/layoutWsContext.js\":\"b010fcda78df026b\",\"/knowledge-medium/pr-preview/pr-1941/src/context/propertyDisplay.js\":\"f42ed9d7b56185ca\",\"/knowledge-medium/pr-preview/pr-1941/src/context/repo.js\":\"8ba3e382713ec6ca\",\"/knowledge-medium/pr-preview/pr-1941/src/data/aliasClaim.js\":\"298a5be459394e00\",\"/knowledge-medium/pr-preview/pr-1941/src/data/aliasSeatNamespace.js\":\"c8b51c23fc988e0f\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/blockData.js\":\"aaa80f3e4ff8c19f\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/blockType.js\":\"61a3ac48d37290a9\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/changeScope.js\":\"e8b62da55de56303\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/codecs.js\":\"f767ccbf6cd70756\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/derivedData.js\":\"853be3f9b90f890d\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/errors.js\":\"304bce35161554f8\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/events.js\":\"5fc3610374baa29c\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/handle.js\":\"2dbb8a993651cac3\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/index.js\":\"ef2a6530198bfa72\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/mutator.js\":\"2bc0b8c8ae29ceca\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/processor.js\":\"f7ae460458d77d0e\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/propertySchema.js\":\"2485445a76bc104b\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/query.js\":\"a53978e13642ec1f\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/sameTxProcessor.js\":\"d954436c47db71ec\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/schema.js\":\"2dbb8a993651cac3\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/tx.js\":\"2dbb8a993651cac3\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/typedBlockQuery.js\":\"8b6a024ee3948f9b\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/user.js\":\"24365c6a7f8271be\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/valuePresetCore.js\":\"6c39b89f6da8cc44\",\"/knowledge-medium/pr-preview/pr-1941/src/data/api/valuePresets.js\":\"b1dd84cc2eb6691f\",\"/knowledge-medium/pr-preview/pr-1941/src/data/attachmentCleanerIOVerb.js\":\"91a4e5b0b0c08a1d\",\"/knowledge-medium/pr-preview/pr-1941/src/data/block.js\":\"f826a3a59e5a494d\",\"/knowledge-medium/pr-preview/pr-1941/src/data/blockCache.js\":\"ef46ecc843658f01\",\"/knowledge-medium/pr-preview/pr-1941/src/data/blockId.js\":\"3f6569ce970272d1\",\"/knowledge-medium/pr-preview/pr-1941/src/data/blockLiveness.js\":\"25314dab3bb1c4f4\",\"/knowledge-medium/pr-preview/pr-1941/src/data/blockMerge.js\":\"f8abc8379280ca5c\",\"/knowledge-medium/pr-preview/pr-1941/src/data/blockSchema.js\":\"d853b361f660f215\",\"/knowledge-medium/pr-preview/pr-1941/src/data/blockTypeLookup.js\":\"1304af48b2faa66d\",\"/knowledge-medium/pr-preview/pr-1941/src/data/blockTypes.js\":\"46f6a75e5ff14182\",\"/knowledge-medium/pr-preview/pr-1941/src/data/childrenView.js\":\"848a81d0b68f75dc\",\"/knowledge-medium/pr-preview/pr-1941/src/data/clientContext.js\":\"a4975a280a42a3e2\",\"/knowledge-medium/pr-preview/pr-1941/src/data/dbFileSiblings.js\":\"5e4d0f68df436acf\",\"/knowledge-medium/pr-preview/pr-1941/src/data/definitionSeeds.js\":\"965f2f40004bab48\",\"/knowledge-medium/pr-preview/pr-1941/src/data/derivedIds.js\":\"0e42fb45b11c8245\",\"/knowledge-medium/pr-preview/pr-1941/src/data/drawnSubtree.js\":\"7b142c95c8f60bb7\",\"/knowledge-medium/pr-preview/pr-1941/src/data/facetBridge.js\":\"015cb1c3d439fb3d\",\"/knowledge-medium/pr-preview/pr-1941/src/data/facets.js\":\"f454e2339c5acc78\",\"/knowledge-medium/pr-preview/pr-1941/src/data/globalState.js\":\"e768cf66f776f8d4\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/aliasClaimRederiveProcessor.js\":\"a624b72bfe28960e\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/ancestorBatch.js\":\"f69baf9474a64b4a\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/blockTypeTypeifyProcessor.js\":\"44ba5f1d14af90c6\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/clientSchema.js\":\"c13a7bea5d29e6ff\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/commitPipeline.js\":\"442a715016681d09\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/devAssertions.js\":\"ce63d60507af0e9b\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/firstSync.js\":\"f30d19c457f5d370\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/freshInitialLoad.js\":\"776a6bef196d2173\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/graphBackfillClaim.js\":\"700126d13f01d9f8\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/handleStore.js\":\"86be122eb7ab7415\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/idleMarkerJobs.js\":\"782da198b9033aea\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/initialDownload.js\":\"510ed7928e08d0c0\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/initializeClientDatabase.js\":\"744eecf9cd5514f0\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/jsonCanonical.js\":\"9409c21f97d4f23b\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/kernelInvalidation.js\":\"ed5cc1a60a657477\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/kernelProcessors.js\":\"da8fc50f83bcc7b6\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/kernelQueries.js\":\"f9477eb67bf21acd\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/mergeTypeMembershipProcessor.js\":\"c3c9e3bc7cb444fe\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/normalizeReferencesProcessor.js\":\"a747ccfd9ba0acb0\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/poolInstrumentation.js\":\"f3442134f1a70a2e\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/processorRunner.js\":\"fbdd493645374272\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/propertyCellBackfill.js\":\"66739cbb412c1862\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/propertyChildMint.js\":\"35e6da3191634cbd\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/propertyChildrenProcessor.js\":\"2f798159dcc2660c\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/propertyDefinitionChangeProcessor.js\":\"cdc03835ba5b7bf1\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/propertyDefinitionSynthesis.js\":\"f509c72cf60e920c\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/propertyKeyScan.js\":\"bb0a4d917d455cec\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/propertySchemaResolution.js\":\"1cc9cdb34a74ac13\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/propertyValueEdits.js\":\"f70177c54775a781\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/raiseProtocol.js\":\"6069e7c1f24238ec\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/readBatch.js\":\"4e5a1b9d49baf6e8\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/refProjection.js\":\"57a9fb9be1441598\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/referenceTargetLookups.js\":\"8fa1868f61018bd2\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/referenceTargetProcessor.js\":\"1cd910a9c54eee7d\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/replayMerge.js\":\"2eb6a9e802c22e75\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/sqlBinds.js\":\"c7708f1a04415583\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"2ac6867ecce85eb7\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/syncObserver/arrivalProcessors.js\":\"9d10e479fb5d2594\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/syncObserver/invalidate.js\":\"73e1e22e3ba490ac\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/syncObserver/materialize.js\":\"4e10c9f02d801302\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/syncObserver/observer.js\":\"1b6dde4801a7d71d\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/syncObserver/reconcile.js\":\"8b0ff78f4bf582e3\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/timingMetrics.js\":\"a213db6e28fb0d52\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/treeQueries.js\":\"5f010c0ebaa10360\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/txEngine.js\":\"2f8ef70981218adf\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/txSnapshots.js\":\"39dc038fa45bf4f6\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/typedBlockQuery.js\":\"6a976edf4aef1f47\",\"/knowledge-medium/pr-preview/pr-1941/src/data/internals/undoManager.js\":\"acc55c7ec9b633e7\",\"/knowledge-medium/pr-preview/pr-1941/src/data/invalidation.js\":\"c0186f107b09f20a\",\"/knowledge-medium/pr-preview/pr-1941/src/data/kernelDataExtension.js\":\"2c95638500b6eb31\",\"/knowledge-medium/pr-preview/pr-1941/src/data/kernelPage.js\":\"5aa914331e96dd6e\",\"/knowledge-medium/pr-preview/pr-1941/src/data/kernelValuePresetCores.js\":\"78184bccd75b30ba\",\"/knowledge-medium/pr-preview/pr-1941/src/data/localDbCorruptionSignal.js\":\"a1db5abe7eeca9bf\",\"/knowledge-medium/pr-preview/pr-1941/src/data/localDbStorage.js\":\"05314c8c19f99377\",\"/knowledge-medium/pr-preview/pr-1941/src/data/localDbVfs.js\":\"bc4261f308bde076\",\"/knowledge-medium/pr-preview/pr-1941/src/data/localSchema.js\":\"215f5ee7718b4f37\",\"/knowledge-medium/pr-preview/pr-1941/src/data/maintenance.js\":\"63b8ab11d5940249\",\"/knowledge-medium/pr-preview/pr-1941/src/data/mergeProperties.js\":\"7721b94c0faf6944\",\"/knowledge-medium/pr-preview/pr-1941/src/data/metricsConsoleHook.js\":\"574443d3f0476a1b\",\"/knowledge-medium/pr-preview/pr-1941/src/data/migrationsPage.js\":\"d4fc2e3bdc883859\",\"/knowledge-medium/pr-preview/pr-1941/src/data/mutators.js\":\"a597fc14ca1d5e12\",\"/knowledge-medium/pr-preview/pr-1941/src/data/orderKey.js\":\"cd248a67e42217ea\",\"/knowledge-medium/pr-preview/pr-1941/src/data/orderKeyPlacement.js\":\"86de766ff6043cee\",\"/knowledge-medium/pr-preview/pr-1941/src/data/outlineSurface.js\":\"ae0f3f23e5f8ea01\",\"/knowledge-medium/pr-preview/pr-1941/src/data/pendingEditorContent.js\":\"8733e60983fd729f\",\"/knowledge-medium/pr-preview/pr-1941/src/data/pendingUploadsSql.js\":\"891c1fbf5cc264cf\",\"/knowledge-medium/pr-preview/pr-1941/src/data/pluginStateExtensions.js\":\"1ed46da86f4986c4\",\"/knowledge-medium/pr-preview/pr-1941/src/data/powerSyncLogger.js\":\"f9c9f2cab4ff1036\",\"/knowledge-medium/pr-preview/pr-1941/src/data/projectorRuntime.js\":\"fb27da5919cab952\",\"/knowledge-medium/pr-preview/pr-1941/src/data/properties.js\":\"207b9cec327e53f0\",\"/knowledge-medium/pr-preview/pr-1941/src/data/propertiesPage.js\":\"d8c07414f943357a\",\"/knowledge-medium/pr-preview/pr-1941/src/data/propertyChildren.js\":\"1003193379a395c6\",\"/knowledge-medium/pr-preview/pr-1941/src/data/propertyDefinitionFanout.js\":\"daea593f69abb06f\",\"/knowledge-medium/pr-preview/pr-1941/src/data/propertyDefinitionMetadata.js\":\"14f1d0efc19d7d97\",\"/knowledge-medium/pr-preview/pr-1941/src/data/propertyDefinitionRegistry.js\":\"0bec09335ab9a139\",\"/knowledge-medium/pr-preview/pr-1941/src/data/propertyDisplayMode.js\":\"0bdbe3e5fed048e5\",\"/knowledge-medium/pr-preview/pr-1941/src/data/propertyRowCreation.js\":\"61945f7c4445f511\",\"/knowledge-medium/pr-preview/pr-1941/src/data/propertySchemaCreation.js\":\"7d3e129dbd11c610\",\"/knowledge-medium/pr-preview/pr-1941/src/data/propertySeeds.js\":\"50f4914ebd3f039f\",\"/knowledge-medium/pr-preview/pr-1941/src/data/recentsPage.js\":\"02ab59612b9417c1\",\"/knowledge-medium/pr-preview/pr-1941/src/data/refTargetComparableProperty.js\":\"155f61359f57f1a6\",\"/knowledge-medium/pr-preview/pr-1941/src/data/referenceBlock.js\":\"5d82ba48ef06201a\",\"/knowledge-medium/pr-preview/pr-1941/src/data/rejectedUploads.js\":\"39dfd5370d95ceae\",\"/knowledge-medium/pr-preview/pr-1941/src/data/releasePowerSyncConnection.js\":\"92c61e10799f35c0\",\"/knowledge-medium/pr-preview/pr-1941/src/data/repo.js\":\"0f6daf9652158db2\",\"/knowledge-medium/pr-preview/pr-1941/src/data/repoProvider.js\":\"93965764db3eee4b\",\"/knowledge-medium/pr-preview/pr-1941/src/data/rowProperty.js\":\"3bd5dd9a607b95f9\",\"/knowledge-medium/pr-preview/pr-1941/src/data/searchFilter.js\":\"f636b2c25bf8b49f\",\"/knowledge-medium/pr-preview/pr-1941/src/data/seedIdentityLedger.js\":\"91bf931b357f2c02\",\"/knowledge-medium/pr-preview/pr-1941/src/data/stateBlocks.js\":\"6bc1606689161ad2\",\"/knowledge-medium/pr-preview/pr-1941/src/data/structuralEditPolicy.js\":\"4e7bdf585a87313f\",\"/knowledge-medium/pr-preview/pr-1941/src/data/structuralInsert.js\":\"fcd5ac2f1735346f\",\"/knowledge-medium/pr-preview/pr-1941/src/data/subtreeDelete.js\":\"1ee4aac7a87df374\",\"/knowledge-medium/pr-preview/pr-1941/src/data/syncStreamLock.js\":\"63f6e431f4d35187\",\"/knowledge-medium/pr-preview/pr-1941/src/data/syncedTableSqlRecognizer.js\":\"e4ad5cb20464c0b4\",\"/knowledge-medium/pr-preview/pr-1941/src/data/syncedTableWriteGuard.js\":\"c559d88ed277b73d\",\"/knowledge-medium/pr-preview/pr-1941/src/data/targets.js\":\"d1e5a0cd6642c180\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typeColors.js\":\"64f5d283ec11d88a\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typeDefinitionMetadata.js\":\"dc0c54cede1aefac\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typeDefinitionRegistry.js\":\"0fac190bdc23c600\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typeExtraction.js\":\"3a6b678a7e7cf105\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typeInitialValues.js\":\"1f2ecf5ede968899\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typePropertyGroups.js\":\"0df9a7483883a66e\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typeSeeds.js\":\"63e258cad73a8c79\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typeTagger.js\":\"a0470bb0e72605ff\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typedRecords.js\":\"7272dcbb93f93da1\",\"/knowledge-medium/pr-preview/pr-1941/src/data/typesPage.js\":\"cb1c9f656dc6aedf\",\"/knowledge-medium/pr-preview/pr-1941/src/data/userPrefs.js\":\"b3dd322b8ff6cfe2\",\"/knowledge-medium/pr-preview/pr-1941/src/data/userSchemasService.js\":\"7027eb19566e16ca\",\"/knowledge-medium/pr-preview/pr-1941/src/data/userTypesService.js\":\"95163f57cd362121\",\"/knowledge-medium/pr-preview/pr-1941/src/data/valuePresetRegistry.js\":\"2ead19a74a3e0c06\",\"/knowledge-medium/pr-preview/pr-1941/src/data/visibleChildren.js\":\"1f2c627523e9c524\",\"/knowledge-medium/pr-preview/pr-1941/src/data/workspaceConversion.js\":\"802e1bb9e194e707\",\"/knowledge-medium/pr-preview/pr-1941/src/data/workspaceFirstSync.js\":\"b3f113012fe597b6\",\"/knowledge-medium/pr-preview/pr-1941/src/data/workspaceIdNamespace.js\":\"83543f48c4c8c647\",\"/knowledge-medium/pr-preview/pr-1941/src/data/workspaceSchema.js\":\"1771fde3ff78e4c1\",\"/knowledge-medium/pr-preview/pr-1941/src/data/workspaces.js\":\"126c79a22f61e687\",\"/knowledge-medium/pr-preview/pr-1941/src/data/writeAheadLog.js\":\"6ce469d10a708a25\",\"/knowledge-medium/pr-preview/pr-1941/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/BlockPasteShellDecorator.js\":\"dfd608842b10de14\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/atTrigger.js\":\"efcf2a01796a6f74\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/autocomplete.js\":\"9618d8a6647e6809\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/codeMirrorExtensions.js\":\"6647d1356e239787\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/contentFlush.js\":\"0237b8711b298e27\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/defaultInteractions.js\":\"c6f68fdf43f71edd\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/editSettleSignal.js\":\"bc23630a7926e3d6\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/insertImage.js\":\"2735fd8ead34aedf\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/referenceCompletionRange.js\":\"36bf7893408b9404\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/referenceTargetTypes.js\":\"cb9529e1d2f945e1\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/syntaxContext.js\":\"bdf0f47d00de73db\",\"/knowledge-medium/pr-preview/pr-1941/src/editor/triggerMatch.js\":\"9901e5e589193a8d\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/AppRuntimeProvider.js\":\"635357b473ca30a7\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/BlockFocusShellDecorator.js\":\"c76b69bf022420eb\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/ExtensionRenderBoundary.js\":\"162b85cba7e138fc\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/PanelContentRecovery.js\":\"e8a5a523c13a8160\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/apiCatalog.js\":\"b7a241c46839a5a8\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/appRuntimeController.js\":\"c648ab4d81e9cc30\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/approveExtensionHere.js\":\"9178024a06ecce76\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/armedCutAppMount.js\":\"a2912775dcbf086a\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/batchableKeyedStore.js\":\"025c36e62e2fb6ff\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/blockInteraction.js\":\"851bacbcb73b5892\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/blockSelectionAction.js\":\"6f12ea0569892711\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/buildApprovalRecord.js\":\"dc601a5fd2045fae\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/compileExtensionModule.js\":\"d01d3455d64c5f18\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/compiledModuleCache.js\":\"827be2c733d613b0\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/continuousGestures.js\":\"46429761f5a494e9\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/core.js\":\"43399e4d45435eda\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/defaultRenderers.js\":\"4c70ab3f40ce49de\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/definitionFanoutAppMount.js\":\"d5adb192177f9d9b\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/dialogAppMount.js\":\"95ffcb33c27f1a22\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/dynamicExtensionSeeds.js\":\"69742af9fba54072\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/dynamicExtensions.js\":\"a6b1287df7dca21c\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/exampleExtensions.js\":\"11ae86a61f487756\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/extensionApprovalStatus.js\":\"10fe01f4341ebc3e\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/extensionImportPolicy.js\":\"9799547d5f20443c\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/extensionLoadErrorToast.js\":\"6bb62239dfb17bd4\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/extensionLoadErrors.js\":\"46174cfb76eecf49\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/extensionLookup.js\":\"03ac03132a1d698e\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/extensionToggles.js\":\"42e4903ad596f73f\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/extensionUtilitiesCss.js\":\"7bfbd732c4148e81\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/kernelPageDeletionGuard.js\":\"622b6069e49821b5\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/liveRuntime.js\":\"44279dea3cac6301\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/normalizeExtensionSource.js\":\"f66ec139c4515029\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/openExtensionsSettings.js\":\"c8c568234e82934a\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/overridesCache.js\":\"9cb56327237e1c66\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/pluginIds.js\":\"c47e534536c496b9\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/processorRejectionToast.js\":\"e29ec68d1e0992b3\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/runtimeActions.js\":\"01d567581061db97\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/runtimeContext.js\":\"00e137790383ca3a\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/staticAppExtensions.js\":\"4d7f1df5701e0920\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/staticDataExtensions.js\":\"5b71bdf0bb6bb795\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/toastAppMount.js\":\"b6518b517e908e76\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/transpileExtension.js\":\"038ec4c089113002\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/useOverrides.js\":\"22ef831a6e6513ff\",\"/knowledge-medium/pr-preview/pr-1941/src/extensions/useShortcutSurfaceActivations.js\":\"0ca7cf5556fd5c54\",\"/knowledge-medium/pr-preview/pr-1941/src/facets/discoverToggleTree.js\":\"aa82f45dee8a5aa0\",\"/knowledge-medium/pr-preview/pr-1941/src/facets/facet.js\":\"32af7c9453db1dd6\",\"/knowledge-medium/pr-preview/pr-1941/src/facets/resolveAppRuntime.js\":\"4ab8b09c1274aaca\",\"/knowledge-medium/pr-preview/pr-1941/src/facets/runtimeEvents.js\":\"11e9bf33502493b0\",\"/knowledge-medium/pr-preview/pr-1941/src/facets/togglable.js\":\"6fecda289c1fc58a\",\"/knowledge-medium/pr-preview/pr-1941/src/facets/variantFacet.js\":\"4418ceebe5460a3e\",\"/knowledge-medium/pr-preview/pr-1941/src/facets/verbFacet.js\":\"dfaf8319d44a0207\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/block.js\":\"3324d78711a6db7a\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/focusedChild.js\":\"8f4093d2fd4ab0d5\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/propertySchemas.js\":\"6ab275da8dfa5e61\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/typeRegistry.js\":\"35164d5fb3846aa6\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useAncestorCrumbs.js\":\"4ed6550eb64a7073\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useAutocompleteListbox.js\":\"1dcceecb7ada5db8\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useDebouncedSearch.js\":\"d5d5e17f34db0475\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useDebouncedValue.js\":\"7157ca56bfa49633\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useFacetValue.js\":\"72bae2cf54b98b41\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useIsFocalRender.js\":\"d3e8a2cdad6928c5\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useIsReadOnly.js\":\"53ff2ea3c006fef4\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useMaterializeBacklog.js\":\"aa7efa908c2d9c16\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useMinuteClock.js\":\"4cc4433ca63d402f\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/usePanelLayoutProjection.js\":\"9ce311a642170bc8\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/usePendingInvitations.js\":\"2212d585a42dad64\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useRendererRegistry.js\":\"937ca2dd3e30dd0e\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useRetainedFieldRows.js\":\"f14aa6fe564a4c6a\",\"/knowledge-medium/pr-preview/pr-1941/src/hooks/useWorkspaces.js\":\"2d895a5b53672277\",\"/knowledge-medium/pr-preview/pr-1941/src/lib/utils.js\":\"5f3fcc294d56be20\",\"/knowledge-medium/pr-preview/pr-1941/src/main.js\":\"3516dca90c2e2cad\",\"/knowledge-medium/pr-preview/pr-1941/src/markdown/MarkdownImage.js\":\"1c014a007ea68e98\",\"/knowledge-medium/pr-preview/pr-1941/src/markdown/blockSeparators.js\":\"a034d01ed56f5890\",\"/knowledge-medium/pr-preview/pr-1941/src/markdown/context.js\":\"e4f31b78bb8445ac\",\"/knowledge-medium/pr-preview/pr-1941/src/markdown/defaultMarkdownExtension.js\":\"c460e83b36b07d23\",\"/knowledge-medium/pr-preview/pr-1941/src/markdown/extensions.js\":\"333672139551d3c1\",\"/knowledge-medium/pr-preview/pr-1941/src/markdown/renderMarkdownHtml.js\":\"ef9b81e75b3e8ddf\",\"/knowledge-medium/pr-preview/pr-1941/src/minimal-editor.js\":\"3e4afed62493858c\",\"/knowledge-medium/pr-preview/pr-1941/src/paste/armedCut.js\":\"c7d294c376c49185\",\"/knowledge-medium/pr-preview/pr-1941/src/paste/captureMediaVerb.js\":\"cb56b8e46fc0d8c2\",\"/knowledge-medium/pr-preview/pr-1941/src/paste/clipboard.js\":\"7631d6f346f63d05\",\"/knowledge-medium/pr-preview/pr-1941/src/paste/decision.js\":\"b8ec69b8aeec3f04\",\"/knowledge-medium/pr-preview/pr-1941/src/paste/operations.js\":\"2f0d25aa71e78283\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/account-header/AccountHeaderItem.js\":\"9817873fe9418435\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/account-header/index.js\":\"97731146fb14e067\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"4e4665cc31a5fa8f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/askAgent.js\":\"768d37b1db1088a3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/askedStore.js\":\"02da3d8ee0fe166b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"69e23c672b70c4bd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/chipState.js\":\"b6e58578d05db5fe\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/dataExtension.js\":\"beabab6ddb99589e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/index.js\":\"70ede841975f0cc4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"4e89b25aea6a8144\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/retryAgent.js\":\"e83747d4416728cf\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-dispatch-companion/schema.js\":\"faf9fbf104228883\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/AgentTokensDialog.js\":\"a2590f8e1797f45d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/BridgePairingDialog.js\":\"dfd31e1e6b1a7441\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/addMedia.js\":\"c37b203bacbfdc37\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/backlinks.js\":\"7e867c4a813f3ffb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/block.js\":\"ee1a6521807f501d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/context.js\":\"8fab388c4ff18484\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/displayIds.js\":\"15b0336d17c1c53e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/index.js\":\"ea8a0cdb0d37b249\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/outline.js\":\"e856dd9ca68a0a76\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/properties.js\":\"64207ac1a625a782\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/refs.js\":\"d783d36213bd8d3c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"fa8e42c91984b8f2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/search.js\":\"186820ac87b3171b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/shared.js\":\"ea5f367e6174c373\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"cf6310f897f448e1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentViews/text.js\":\"af776a6a63843e30\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/agentWrites.js\":\"093431d2e66eb679\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/authoringCatalog.js\":\"04852ff9bbbbaca5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/blockRefTargets.js\":\"555d818e0cd6ef6b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/bridge.js\":\"ae9c96e8e3bf583b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/bridgeLoop.js\":\"d4af51d879df0758\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/changeHistory.js\":\"c8da3fa448c5b0f2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/commands.js\":\"743885e52c496280\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/commentsCommands.js\":\"3604e5dd59bbe916\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/dataExtension.js\":\"ec58b76a842af817\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/dataModelGuide.js\":\"267ec582b1bd6622\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/dayPropertyInputs.js\":\"8d1119524fe98eeb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/describeRuntime.js\":\"970cd3641383ded4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/extensionLint.js\":\"aa277b43b9c7cd1c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/grainAudit.js\":\"9787fab89d11ae02\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/healthCommand.js\":\"c6b4d2829021c61d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/index.js\":\"55556a65782a98a6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/presetIdentity.js\":\"7db48471f9048945\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"f78324556ed7f33d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/readMedia.js\":\"30e15248065cc395\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/schema.js\":\"0efe54e60e036d88\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/serialization.js\":\"453baf6c049b1ee6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/targets.js\":\"f8d6e7b2ba3c6e1d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/tokens.js\":\"f3d2ffa748dae556\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/watchEvents.js\":\"f44a494fa86a3945\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/workspaceGuard.js\":\"dc9bfe46f6dc8385\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/agent-runtime/writeCommands.js\":\"5dccc1453533b0b2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/alias/AliasCollisionToast.js\":\"3bad779745c7b7d5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/alias/DuplicateNameBanner.js\":\"73d9182c7c1e6de6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/alias/collisionMerge.js\":\"26fdee9ae9f9c1c5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/alias/dataExtension.js\":\"54581f2dab5bb41e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/alias/index.js\":\"9e073445f8f03f59\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/alias/mergeCollisionAction.js\":\"79c854ca2fb61e61\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/alias/pageStyling.js\":\"1fedc9b3d3b7c069\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/alias/rejectionToast.js\":\"245812c5be242ae6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/alias/syncProcessor.js\":\"c472b64ec3cdbefb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/actions.js\":\"8b78f1a5f0dccaa9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/addComment.js\":\"123ddbecc4405996\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/anchor.js\":\"92efb545acaa9bd1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/anchorState.js\":\"731e60129c1857bb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/commentCard.js\":\"1df1830812ca8587\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/commentLinks.js\":\"d5e73369afd4b075\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/commentMoveActions.js\":\"8dafcd7ed501874f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/commentTargetPicker.js\":\"823a55f750693ddb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/confirmThreadDeletion.js\":\"4067a89a62c02821\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/container.js\":\"41f5064aeee7fb26\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/dataExtension.js\":\"4cfda0c464fb13ae\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/deleteComment.js\":\"9b08461d76d4ab60\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/highlights.js\":\"e76863747d9afc44\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/index.js\":\"a60351771530a331\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/linkedCommentsPill.js\":\"6168857a4ced3e27\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/margin.js\":\"13ed2e10dbba363a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/marginAnchorLinks.js\":\"a6ca4f17b0bfeb2c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/marginSchema.js\":\"9be1b7d9968f9a82\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/newComment.js\":\"5ff0bc741c079b0b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/placement.js\":\"4539c40043cce971\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/queries.js\":\"89f6d4d052718093\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/quotePosition.js\":\"d17cef9853747910\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/quotedIn.js\":\"6da4ca86a5fe8954\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/quotedRange.js\":\"bd2798b3a9296555\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/rangeRefs.js\":\"adb57d442152a98a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/readHighlights.js\":\"6a18646d2b37a162\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/readSelection.js\":\"8f045c33a20df6f4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/readSelectionUi.js\":\"bf892e803ee4a28e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/reanchor.js\":\"a53ce7b0e607a11d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/schema.js\":\"444409f281d92b3c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/scope.js\":\"e735d962a4c6a34b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/scopeThreads.js\":\"e1a864edf45ea223\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/splitRetarget.js\":\"a6c8a7641fd2cae7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/suggestionCard.js\":\"56cf56b57b2c0519\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/suggestions.js\":\"ade27a97218e75a0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/summaries.js\":\"8edf9518f37a0819\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/summaryBatch.js\":\"befbe23d0fb3b207\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/surface.js\":\"1bba86c1bf8a41a5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/threadNavigation.js\":\"dd1861e9ef6d5a59\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/threads.js\":\"05e22bd20cf5bcf7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/ui.js\":\"8b5a7256622266c3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/annotations/uiStore.js\":\"16d2113a1b2dcb2c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/app-intents/appIntents.js\":\"a1002606423ae01f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/app-intents/index.js\":\"0d73bf7a62815dd8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/app-update-prompt/index.js\":\"0d1e14615cec912b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/app-update-prompt/status.js\":\"702baf2019e2b5b2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"31b40286311b75e2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/MediaBlockRenderer.js\":\"1e403bba6341ce26\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/MediaDownLaneReplicator.js\":\"f6b0b561a954090a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/MediaUploadReconciler.js\":\"ce18972b027758ee\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/assetDownLane.js\":\"233ca957f70e2c06\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/assetResolver.js\":\"ee714bbefc381959\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/assetUpload.js\":\"fa2f84cb0460aa56\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/attachmentCleanerIO.js\":\"6b05a17a250c7da0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/audit/supabaseAuditIO.js\":\"3ac9d25a82bc894e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/blobStore.js\":\"3722d2532d57a72c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/browserMedia.js\":\"b69744dce044e41e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/byteStore.js\":\"3c679d90077913bf\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/cleanerIO.js\":\"edb2d598ed11d08b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/cleanupAttachments.js\":\"75ff40b178a92538\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/dataExtension.js\":\"38bd719240d583cd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/downLane.js\":\"ad01a1dab2828120\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/index.js\":\"9ea65546584674db\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/insertImageContribution.js\":\"253ff9363d928ca3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/laneArming.js\":\"22c77ec53b4f41d2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/laneLock.js\":\"75d48695a827a609\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/mediaBlock.js\":\"57fb9ad4c8b46c3a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/mediaCapture.js\":\"529171eac102dae2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/mediaLanes.js\":\"a9d3c91e1d30b0ac\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/mediaViewers.js\":\"13bcbc8eff8a1d4f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/mediaViewersFacet.js\":\"0039c7968839cae9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/pasteCapture.js\":\"6076a6ad5e4df475\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/resolver.js\":\"d817b69cfc8c2de1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/retryUploadsAction.js\":\"fdca09d8b6be3755\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/storagePaths.js\":\"e50d682fee73152e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/uploadDrain.js\":\"750467cd95d084ea\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/uploadLaneStatus.js\":\"5b951abbf9364f56\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/uploadReconcile.js\":\"9fd090b6cfa08ad1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/uploadRecovery.js\":\"74f70d45c9c7069d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/uploadStore.js\":\"f7f479cd384a5806\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/attachments/useAssetObjectUrl.js\":\"ab86a437f327d610\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"4bf17e4fdff4b1b0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks-view/BacklinksViewSection.js\":\"850c41eb02ca49ea\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks-view/facet.js\":\"44af4fd155dfd6a3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks-view/index.js\":\"3c6747e9635e4912\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks-view/prop.js\":\"b1e29d78e5cfb74a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/BacklinkFilters.js\":\"aaa015ac458e1f66\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"67803e8557bdcf77\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/BlockEntry.js\":\"5f1685505e67a14a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/LinkedReferences.js\":\"6a04a3bbaa4487f0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"c0f02b6f1b528e27\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/dailyNoteDefaults.js\":\"300efd4605f9a876\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/dataExtension.js\":\"67f0e737aabd1880\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/edgeExclusions.js\":\"2dc6c707c8267567\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/filterProperty.js\":\"cd7ea448d2df280d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/index.js\":\"cecbb8970c9fcc49\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"34798f08a7756ef9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/inline-counts/applies.js\":\"450536f95c105ee9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/inline-counts/countQuery.js\":\"4290afb339958d04\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/inline-counts/expansionStore.js\":\"cca4e2421e62b530\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/inline-counts/index.js\":\"15b9b9332e384f5d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"652b7cefcb26c1a3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/presentationInvalidation.js\":\"e116d6b1bc6cac27\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/propertyEditorOverride.js\":\"225b5b614dfb757b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/propertyFilter.js\":\"901fe9810129d092\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/query.js\":\"0dec4698ceca8050\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/resolveFilter.js\":\"ba9ebff66d7d6907\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/sourceBatch.js\":\"62b4b392900a24fa\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/sources.js\":\"5b1e1f31ae7b1cf4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/useBacklinks.js\":\"9cb96eee16bf3f6d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"4f2618f38ea92ad2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/birthday/BirthdayCelebration.js\":\"05dc7177005f8e30\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/birthday/BirthdayOverlay.js\":\"726b31959fef342d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/birthday/gate.js\":\"fe18568dcbe167ea\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/birthday/index.js\":\"79d4f3067c4f8bb7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/birthday/wolfTheme.js\":\"a106d95a394952fc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-drag/BlockDragLayer.js\":\"c1a61abfe8734a34\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-drag/dragController.js\":\"060f23c3fd25ecbc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-drag/dropTarget.js\":\"b2261035a52c71a4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-drag/index.js\":\"7fe25d2a728a5541\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-drag/projection.js\":\"eb33450e584c5b62\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-info/BlockMetaCard.js\":\"26107224a0d34cd7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-info/index.js\":\"03e60fe4cd085870\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-tagging/AddTagDialog.js\":\"4ddd7c093cfce4a8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"941d2e0c45e779d1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-tagging/TagNameIssueHint.js\":\"2134d189f472a4aa\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-tagging/addTagAction.js\":\"d19e2c3ddfea9866\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-tagging/appendTag.js\":\"c00257b37b2a3078\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-tagging/config.js\":\"db3e79a8f6c72278\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-tagging/dataExtension.js\":\"be1fbea6e45f0011\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-tagging/index.js\":\"1cb9d0e4acaa0af0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/block-tagging/propertyEditorOverride.js\":\"cd7228cb2e17d3c6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/breadcrumbs/BreadcrumbList.js\":\"3003805f07c8e687\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"6a6be46aecb6ea61\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/breadcrumbs/Breadcrumbs.js\":\"47a2fc74201b33b2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"4e7e8a62b8d581b5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"0e175eaf37e493b7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/breadcrumbs/index.js\":\"3c166ec5bb39d449\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"0c0eadf19af211ab\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/CharacterCountItem.js\":\"a27ebd4f8f860370\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/ProfilePropertyEditor.js\":\"b9159aa2d2d7be7f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/actions.js\":\"9a6154f35d98cedd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/blockType.js\":\"6e701fa11b659406\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/charCount.js\":\"463479d71b392669\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/dataExtension.js\":\"460bb5adfc0a6fe7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/index.js\":\"76ee8be71cee28b6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/profiles.js\":\"f558e75bb1395f68\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/properties.js\":\"640cb3e162c4f246\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/subtree.js\":\"6ca9b7d948c0ed5b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/character-counter/textCounts.js\":\"d01cc4c92f696756\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/colemak-keybindings/index.js\":\"42e41c1b20f38680\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/command-palette/CommandPalette.js\":\"02db48e54dbf0b05\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/command-palette/HeaderItem.js\":\"85f40138917ce05f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/command-palette/context.js\":\"89dfa91f0b37bf9e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/command-palette/index.js\":\"fd12014bf79d0723\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/command-palette/selection.js\":\"c20e11ede6f748b2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/command-palette/toggleStore.js\":\"43c086ba364fb90d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/command-palette/useCommandPaletteActions.js\":\"0de036f6854a092c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/ContributorBadges.js\":\"17366f349be8cc38\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/ProfilePicture.js\":\"903fd7d50c52328c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/author.js\":\"c87402354c6081da\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/codeMirrorExtensions.js\":\"4b99f604154c6ee0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/dataExtension.js\":\"ef9559152d79901a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/index.js\":\"35bd6bbb655b5ada\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/mentionAutocomplete.js\":\"360c5c9ee45c19e0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/processor.js\":\"1939586c13139026\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/profiles.js\":\"161bcf3509d11b19\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/queries.js\":\"76d7818e93db4f6d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/schema.js\":\"a4064444da17f93b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/contributors/useCommentAuthor.js\":\"1a5b1e5d5931ee60\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"ee65decbca64da58\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/cursor-follows-scroll/followOrigin.js\":\"eb8791cae5d8f628\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/cursor-follows-scroll/index.js\":\"9d2ebc064a18b4e4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"9e14baa78bc34ffa\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"266b6c4317b84d78\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/CalendarGrid.js\":\"49b8832345d7f604\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/DailyNotePicker.js\":\"2c8bf4711c81e89b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"bcebca9a42bb59ea\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/DateNavDecorator.js\":\"84bd3b79a047ca01\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/DateScrubOverlay.js\":\"7ce6cc07f44cc94b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/DayPropertyControl.js\":\"441b28b34de4e98c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/DayValueReferenceControl.js\":\"70f32cb7e098f3e4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/HeaderItem.js\":\"9243c80d2a720250\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/ReschedulePicker.js\":\"9657c94323b74c73\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/SpreadDatesDialog.js\":\"c48ffe2aeedfa672\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/actions.js\":\"ee6aaf8844660a23\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/blockDateAdapter.js\":\"17375851679c56e1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/calendar.js\":\"3ffc08ae3c90e1bb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/dailyNotes.js\":\"acc600f32fc5ec19\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/dataExtension.js\":\"b02acdd0a3ce03c0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/dateScrubActions.js\":\"46ec0bda61baf8ad\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/dateScrubGesture.js\":\"e42facc2b2bf6385\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/dateScrubGestureActions.js\":\"191df5873b13889c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/dateScrubRecognizer.js\":\"38c610a44374b14c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/dayProperty.js\":\"9fcb5e307410f4fe\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"a01e3bd47530b654\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/deletionGuard.js\":\"b8df5a864caab3c2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/dueQuery.js\":\"7db582847d5b178c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/index.js\":\"1184235c0df40e3c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/landing.js\":\"a063708f96c814f1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/localSchema.js\":\"ee373835ae4ffad1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/referenceDateAdapter.js\":\"df1bda5cd47f5f4e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/rescheduleAction.js\":\"6a048ae9dced3210\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/schema.js\":\"18676423035e1c90\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/spreadBlockDates.js\":\"843177a8d49bc407\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/spreadDatesAction.js\":\"ac8a84d80866b36a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/today.js\":\"08e762ed1e1c0327\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"afbe7a34f7cd67d1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"ece3c567f07d72d4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/audit.js\":\"82c4d53d1435334f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/auditAction.js\":\"ef5ff5b5d4006772\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/auditRanges.js\":\"c497cf0149f6e5eb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/diagnosticsSource.js\":\"7508be2c07b196ac\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/divergenceScan.js\":\"eb653a9c219040fd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/index.js\":\"61cf856eab612bbe\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/propertyChildrenChecks.js\":\"58e3ea261c6a36bf\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/referencesMirror.js\":\"2959457263a15a6d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/rowJson.js\":\"6e34da602ee382ac\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/schedule.js\":\"ef2802a040d886cd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/data-integrity/store.js\":\"e60c6557b1ca7e9c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-maintenance/action.js\":\"3b042937f6e8aa5b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-maintenance/index.js\":\"029731a899f08489\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-maintenance/plugin.js\":\"8bb60794a060a64b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"460ed965315c96a4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/actions.js\":\"3e6fd90656da3801\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/changeMarker.js\":\"1545e2621054c4bc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/diagnostics.js\":\"b72baf7f84345af7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/fileSystemAccess.js\":\"dde022f81c424b93\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/filenames.js\":\"1f3eba0de6c23faf\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/index.js\":\"72682c68b94c22b6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/mirror.js\":\"582e6ce8e56772a3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/runLock.js\":\"7853b67c9bd3c1aa\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/runtimeHealth.js\":\"b82a5486888760c8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/schedule.js\":\"45c8e825bd1a7ab8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/db-mirror/store.js\":\"b7bc6d3741b07f41\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/default-themes/index.js\":\"5c79bf05ca25fb91\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/default-themes/themes.js\":\"07f61ef363c515ef\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/diagnostics/facet.js\":\"f6086a95ff506022\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/diagnostics/useDiagnostics.js\":\"99938c5e0ad4de51\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extension-prompts/dismissals.js\":\"e8f38f7444631e91\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extension-prompts/index.js\":\"efc0b0846a0bdb49\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extension-prompts/status.js\":\"a0a00ee4ea93b0fc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extension-prompts/store.js\":\"8af0d93426632f3f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"b3677c87d93a25e9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extensions-settings/ExtensionsSettings.js\":\"67dbd090326ba87c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extensions-settings/actions.js\":\"ec0867c22f901aa6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extensions-settings/config.js\":\"66a6332aedac9cf1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extensions-settings/dataExtension.js\":\"8fe679bcf1d073e8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extensions-settings/effect.js\":\"4b38851a510599b4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extensions-settings/index.js\":\"80fd27e3e36a830f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extensions-settings/propertyEditorOverride.js\":\"fdf4b921a7a9b81d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extensions-settings/useToggleTree.js\":\"317f45f131232b34\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extract-type/ExtractTypeDialog.js\":\"3b512e67c722c17e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"c46c829f7f42acfe\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extract-type/PropertyShapePicker.js\":\"36b5ab46265d2c76\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extract-type/action.js\":\"bfc5642dfdd07d1e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/extract-type/index.js\":\"1504742ebf45f640\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/find-replace/FindReplaceDialog.js\":\"0cd909a2b5909ac5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/find-replace/HeaderItem.js\":\"2ac50de0c09d225d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/find-replace/dataExtension.js\":\"5a6c7d256743a2c4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/find-replace/index.js\":\"8b847079b53ec15d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/find-replace/search.js\":\"9848685fd409a837\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/find-replace/toggleStore.js\":\"4fa24c1c4dd8ab61\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/LocationPropertyEditor.js\":\"be2f8d2c3d3527b4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/MapView.js\":\"f6a9243b08359a53\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/blockTypes.js\":\"6893b944296a9401\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/codeMirrorExtensions.js\":\"df661696f27dda82\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/createOrFindPlace.js\":\"84b535cad21c530b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/currentLocation.js\":\"a41b67080d0b86e2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/dataExtension.js\":\"5d58db8320e3b484\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/geoContentDecorator.js\":\"430c36c2ea21b660\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/googlePlacesClient.js\":\"5f5b8d1a3c90aeb2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/index.js\":\"d912c288548ad624\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/locationsPage.js\":\"a7863c4771d0a7b7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/mapViewport.js\":\"961ddb25175e9463\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/pickCurrentLocation.js\":\"d6d2f1523fe3cdc2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/placeAutocomplete.js\":\"246ac2bed58d1fa5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/placeNameCollision.js\":\"1f84bb80b5574931\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/properties.js\":\"70a776ed2b922151\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/propertyEditorOverrides.js\":\"c9775dcce74299bf\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/query.js\":\"c7473d8b3cfc2d8e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/geo/usePlaceSearch.js\":\"379aa67791793122\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"935651dd519b6582\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"6da24e9b01ed3c73\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"6c85000514cee954\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/config.js\":\"d2934a7ffb191da1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/dataExtension.js\":\"029d04c0a5848a7c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/facet.js\":\"8d3ea9c355565877\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/grouping.js\":\"eaecb4729003d67f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/index.js\":\"0d25102b3978b15c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"480ffd1a29c11724\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/query.js\":\"b0e0b1ece8b3d02a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/resolveConfig.js\":\"68875666dfc579b6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"ad1463c1d6936c1e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"eeb73ac948585a35\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/HtmlDocumentContent.js\":\"0866d154168dae39\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/HtmlFrame.js\":\"52916da199b487e7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/actions.js\":\"160d546964b95019\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/blockType.js\":\"422762d871208877\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/confirmRunScripts.js\":\"d00a9c469db735b8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/dataExtension.js\":\"cce7a20cb63bb41e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/frameAnnotations.js\":\"3e8f47f442a09895\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/frameDocument.js\":\"06b2a2f5a7e378bc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/frameTheme.js\":\"5dbaac61119cd615\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/index.js\":\"54b76ca99b6061b3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/scriptConsent.js\":\"734a2a47fb6e5983\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/sourceMap.js\":\"cdb72cd9cbe9503b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/html-document/useDocumentScripts.js\":\"0ab38adced355613\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/interaction-metrics/index.js\":\"e8c7c3cb03277032\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/interaction-metrics/record.js\":\"eab230bec83e5716\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/interaction-metrics/recordStore.js\":\"5c559f148a931dfc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/interaction-metrics/responsiveness.js\":\"f4ac2771754a7417\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/interaction-metrics/schedule.js\":\"0a7c3290b778cc7d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/interaction-metrics/sessionContext.js\":\"3a07ebd14ba39aee\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"8efab8f97ed87adc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"4836577f6d307e91\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/actions.js\":\"98e237ed3222c505\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/config.js\":\"77cf1a1ed7a97875\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/dataExtension.js\":\"e146fa0bf130a9f4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/effect.js\":\"7825d0f71fe3b877\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/index.js\":\"9ef4b1d7f07a8283\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/keyCapture.js\":\"5197c3d4bb88475f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/overrideStore.js\":\"25573ff73ec3a724\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"8d0ad3b8624d9152\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/left-sidebar/HeaderItem.js\":\"346d696e6495b4e1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/left-sidebar/LeftSidebar.js\":\"185ce5f02698eeaa\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/left-sidebar/actions.js\":\"f2ea7f2393a9241f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/left-sidebar/facet.js\":\"96a53a09b80256d8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/left-sidebar/index.js\":\"e45567722da67684\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/left-sidebar/shortcuts.js\":\"ebea1231d185e335\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/left-sidebar/toggleStore.js\":\"97704ca958477ed1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/merge-blocks/MergePicker.js\":\"1294cbaa7f807e56\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/merge-blocks/index.js\":\"a54d6d8178a79a26\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/merge-blocks/mergeAction.js\":\"638c8a8e6b300e3b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/merge-blocks/strategy.js\":\"a749677514c4aa48\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-bottom-nav/Button.js\":\"8fcc83511685a337\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"e76f5d8c0689cd21\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-bottom-nav/defaultItems.js\":\"ee0cc317c68940bb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-bottom-nav/facet.js\":\"3b0b60af1ac0d2c5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-bottom-nav/index.js\":\"0059182f63b9f372\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"b15acb75ce3c241d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-keyboard-toolbar/actions.js\":\"19aa65504ac7568c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"d0fde9a72bea6add\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-keyboard-toolbar/facet.js\":\"f7560a9aa831fc36\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/mobile-keyboard-toolbar/index.js\":\"6f9d99e2e5929642\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/move-blocks/MoveDestinationPicker.js\":\"0cd12fbbe550cb09\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/move-blocks/blockSubtreeMembership.js\":\"af36f8c6f00a928f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/move-blocks/contextMenuItem.js\":\"d65707d467d734cb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/move-blocks/index.js\":\"fdaf1d0d36416b5b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/move-blocks/moveAction.js\":\"db31c804ba6d0150\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/move-blocks/moveBlocks.js\":\"a489b5779ea53627\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/move-blocks/selectionAfterMove.js\":\"ff032431fd0f885b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/onboarding/TutorialBanner.js\":\"72645c289b87dc36\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/onboarding/action.js\":\"ba978ea9c7190046\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/onboarding/bannerDismissal.js\":\"843975ee7142574f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/onboarding/documents/cheatSheet.js\":\"0330767ad9cb28e6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/onboarding/index.js\":\"5b2fa9df93ffe96d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/onboarding/keys.js\":\"267261f76b86a3fa\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/onboarding/landing.js\":\"497ec8c0de852aa2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/onboarding/outline.js\":\"8a3353f742778760\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/onboarding/seed.js\":\"37f961a355b48d41\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/PerfTrendDialog.js\":\"388985bb5b00cf7b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/analyze.js\":\"a680379cfe87a49f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/diagnosticsSource.js\":\"46d8e1bb6aa83951\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/index.js\":\"dd9d6155efef8f84\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/load.js\":\"390b30feb1cf61f7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/monitorRun.js\":\"0193ea9e4cb502fc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/schedule.js\":\"e0895f091f46e029\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/series.js\":\"87ae05cde58e0c7a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/store.js\":\"0c2731a718ef7acb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/trendAction.js\":\"17f22f04c3948161\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/perf-monitor/verdict.js\":\"a96f5e70fbc605f3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/plain-outliner/clickToEditAction.js\":\"5d833227ed5886e1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/plain-outliner/index.js\":\"1f4451fda9c6a722\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/plain-outliner/interactions.js\":\"1c464a62ffdb9ce3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"efad6ea0b38794c0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/properties-migration/MigrationGate.js\":\"e77fa5aa736c01f3\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/properties-migration/MigrationGateDialog.js\":\"e8f653f13b23b55f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/properties-migration/action.js\":\"2f96693ad33bb7b6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/properties-migration/index.js\":\"a0ca79e82a321267\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/properties-migration/localRunMessage.js\":\"c22e40637046fbb6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/properties-migration/plugin.js\":\"3bf78360d71a479b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/properties-migration/progressReport.js\":\"9a3b7a05dcf4ad92\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/properties-migration/sweepProgress.js\":\"202a4ee96fa02def\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/property-rows/FieldRowRenderer.js\":\"7401bc4794444594\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/property-rows/ValueRowRenderer.js\":\"b202f63d27ae774a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/property-rows/actions.js\":\"ac4a3a74512f207c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/property-rows/autocomplete.js\":\"a4f7c4c14bbd4048\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/property-rows/fieldRow.js\":\"6b6b11363cc79119\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/property-rows/index.js\":\"f5ca80db60b35663\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/property-rows/referenceWarning.js\":\"5e88120b8377948d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/property-rows/valueAutocomplete.js\":\"09a56b00426bade7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/property-rows/valueSchema.js\":\"8ca5e36282c84a6a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/quick-find/HeaderItem.js\":\"01874ee74da4f792\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/quick-find/QuickFind.js\":\"223f47a3dd1908a2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/quick-find/index.js\":\"b9436631a471e705\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/quick-find/recents.js\":\"2b8d86683011d081\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/quick-find/resultItems.js\":\"53d147a39ed3529d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/quick-find/selection.js\":\"c3f6a7d3c66683cb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/quick-find/toggleStore.js\":\"83dec32f1026ba1c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/recents/HeaderItem.js\":\"16454b46e73a71c9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/recents/RecentsPageBlockRenderer.js\":\"a0f6ec08b2d56fcf\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/recents/grouping.js\":\"8c03ff48b514eb7d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/recents/index.js\":\"70a2c67cd4139beb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/recents/target.js\":\"da28509aeb44986e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/codeMirrorExtensions.js\":\"addaeb6650642971\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/contentPrefill.js\":\"057154285bb8cfb2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/dataExtension.js\":\"521c95bb76bc6e52\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/index.js\":\"32c655a315928e58\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"36a46b2b30391958\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/invalidation.js\":\"4d0b0c7c28c8854e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/localSchema.js\":\"eb46d7d6e11ccf01\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/markdown/blockrefs/index.js\":\"4025528b6195c8f4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"85688508e3aa66e9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/markdown/index.js\":\"8977cac85fe9d33c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/markdown/referenceNode.js\":\"92b2c2fb40d7c775\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/markdown/remark-reference-occurrences.js\":\"529a2ed8ed83f5fd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"42ecf13f23cffd96\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/markdown/wikilinks/index.js\":\"96afe4e143be74ea\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"7e907cde9cc16ced\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"3ad16570209299ef\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/mergeRetargetProcessor.js\":\"884be494a104fb7b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/parseFence.js\":\"17599ba8fdeb752b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/referenceParser.js\":\"243ca88242aa8d5d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/referenceProjection.js\":\"e92a725e5ed6cae9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/referencesProcessor.js\":\"dbafd27f7b51d969\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/renameProcessor.js\":\"9859b266753cefaf\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/references/spanReplacement.js\":\"7d74752731fa54d7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/rich-paste/htmlToOutline.js\":\"9a1cc32e0274365e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/rich-paste/index.js\":\"4c2f454222794e25\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/rich-paste/normalizeClipboardDom.js\":\"288311cd9774eb24\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/rich-paste/pasteDecision.js\":\"32138951e1019dc7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/action.js\":\"fd6d86cadf95ef8c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/blockIds.js\":\"8c3e56730fc18a5c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/content.js\":\"e09983cbd9fc6143\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/effect.js\":\"1c257d8056097dce\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/ids.js\":\"7ccdbbd67f4bf0f7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/import.js\":\"6dff5189e4500a33\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/index.js\":\"807997a039646296\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/plan.js\":\"8bf4e4ba5560c72d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/plugin.js\":\"b09acc01678e64b1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/promotion.js\":\"bc1e97cf516fffd6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/properties.js\":\"082c77c1c2cd597d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/references.js\":\"618160cb591a3cce\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/report.js\":\"be5acb22f475840a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/roamMemo.js\":\"52ddf87f20957fe8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/runtime.js\":\"35dd4a5736eac1aa\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/schemaReconciliation.js\":\"502e5d2fb8032365\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/srsMarkers.js\":\"264a83127e0f7429\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/todo.js\":\"7d3ee89aee91f1f7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/typeCandidates.js\":\"5b4f6866739df43d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/roam-import/types.js\":\"1d4cffde954c7d61\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/search-health/index.js\":\"2540edc7d49912cb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/search-health/store.js\":\"24eed59d27ca485d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/shortcut-help/HeaderItem.js\":\"c559dbe35d362f9a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"08fc8e535ef9df75\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/shortcut-help/index.js\":\"a7da59a744f2322b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/shortcut-help/model.js\":\"4aace263c0093b09\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/shortcut-help/toggleStore.js\":\"33f0d1bb928a618f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/shortcut-help/useKeyInspector.js\":\"b9a1169e64c02ddb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"3ac805042be23b68\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/spatial-navigation/ShellDecorator.js\":\"6b574f1ff97f862d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/spatial-navigation/actions.js\":\"5d2189324eac9a09\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/spatial-navigation/exclusionsFacet.js\":\"47e456c185bc5dd7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/spatial-navigation/index.js\":\"b34178579769cfab\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/spatial-navigation/shell.js\":\"8e27cb4f76f7ed9c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/spatial-navigation/surface.js\":\"f133cfbae7dd78d9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/spatial-navigation/walker.js\":\"173bffe4f111d7b7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/RescheduleToast.js\":\"d5a9cb67778387ba\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/dataExtension.js\":\"49996f41a96dd2ff\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/index.js\":\"cddfb6230686531c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/indicator.js\":\"0737cb012f9028d6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/moveSrsState.js\":\"ff15d5d5b013291f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"2578d6e4dec05fad\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/scheduler.js\":\"8774092e62f5c8d2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/schema.js\":\"573105dd021993fc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"73485cdabc19d34d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/srsClipboard.js\":\"74cf486eadee549b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"ae07c0ed6d543694\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/DailyNoteReviewHint.js\":\"bda9f6d55de368e5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/DeckPicker.js\":\"50995658507fdc58\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/ReviewControls.js\":\"76858c1bb3914eaf\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/ReviewDeckRenderer.js\":\"85ceb49ca14fa941\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/ReviewSession.js\":\"dd111b141e1127f8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/actions.js\":\"a7541a785b04a13f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/archive.js\":\"52abc8b748af9dbb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/dataExtension.js\":\"833342523d593950\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/deck.js\":\"f020ff1e9c6a30a6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/dueQuery.js\":\"612753a18ab01294\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/gradeDecision.js\":\"0493e4e5b9a4a5a6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/index.js\":\"c6f7c5271490bf4c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/keyHints.js\":\"d407b79d13281591\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/reviewCardLayout.js\":\"9b7c3117234978eb\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/reviewProgress.js\":\"7d911c3519660a07\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/schema.js\":\"5ec3814c5cc01d46\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/srs-review/useDueCards.js\":\"b8570020ab7cea0e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/startup-metrics/index.js\":\"0c12282998cb45fc\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/startup-metrics/record.js\":\"18cd601147310c87\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/storage-persistence/index.js\":\"5fd699c47f58d47a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/storage-persistence/persistenceStatus.js\":\"0348ccf7c61f514a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/storage-persistence/requestAction.js\":\"c8b6d5d1a7090804\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/supertags/TypeChipsDecorator.js\":\"bf34005a56d852f0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/supertags/codeMirrorExtensions.js\":\"8a08de6e6ab1e4b2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/supertags/index.js\":\"0851cfad10671632\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/supertags/typeAutocomplete.js\":\"80ec2caa775cea1b\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"6434094aa49e997d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/swipe-quick-actions/actions.js\":\"67033e312312ef28\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/swipe-quick-actions/anchor.js\":\"e1aa1f1215c8ab44\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/swipe-quick-actions/events.js\":\"5ff7acb50cff62d4\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/swipe-quick-actions/gestureActions.js\":\"4653c7a2f9570193\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/swipe-quick-actions/index.js\":\"239a5ac608f1e86d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"8ee7686535981f95\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/sync-metrics/collect.js\":\"9def7689808a2bb8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/sync-metrics/index.js\":\"9fc43436e6897c60\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/sync-metrics/record.js\":\"f727020d9f71c52a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/system-status/RejectionDialog.js\":\"1b125f0552733280\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/system-status/SystemStatusHeaderItem.js\":\"2b7235162438ef2c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/system-status/index.js\":\"dbcf102f2302d4dd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/system-status/model.js\":\"33a4f0737c8a8a57\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/system-status/queueCounts.js\":\"26c8a050b40250fd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/system-status/rejectedHelpers.js\":\"3623dea08bab7fb7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/system-status/rematerializeAction.js\":\"a42b24ba6e93186c\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/system-status/useHysteresis.js\":\"6ff358707a0a5a8e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/ColumnHeaders.js\":\"8ea97a8971924da7\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/QueryUi.js\":\"4ad5194dc2262fba\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/TableLayout.js\":\"eefa7c64e906b371\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/actions.js\":\"621b20b59c83f69d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/cellEdits.js\":\"b12b1b8bed1187f8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/childrenViews.js\":\"0e41da5cfc02c084\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/columns.js\":\"d0ad2c44253dd358\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/controller.js\":\"9bbd5f7710a9277e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/convert.js\":\"2c538b422cbca88f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/dataExtension.js\":\"a99ac7a3226076b9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/index.js\":\"6b6ec9678eb4e83d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/keys.js\":\"7d5f12bd6ba77029\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/model.js\":\"0b29cc8bff7f377a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/query/QueryText.js\":\"93ee5efc5b5f044a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/query/backfill.js\":\"75327a111674126f\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/query/completion.js\":\"2f50a9354b730c83\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/query/format.js\":\"3c49813b6377ccc5\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/query/parse.js\":\"2bf2d6a7e1fbe0b0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/query/queryValue.js\":\"d30096aec62bd821\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/query/registrations.js\":\"5e3cc2dca2534e13\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/query/source.js\":\"b2e168280087abed\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/registry.js\":\"5b889b9bfad8a13d\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/rowGutter.js\":\"1931ab2366b462a9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/rowVerbs.js\":\"ae42bc5d3c2b804a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/schema.js\":\"e214c0fcf3c8b412\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/tables/sort.js\":\"ade15247e3eb6c96\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/theme-toggle/effect.js\":\"0b8a5cdd1732145a\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/theme-toggle/index.js\":\"b9986ad1b1bf3775\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/theme-toggle/theme.js\":\"03075674102b5c57\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/todo/actions.js\":\"08d9397f5401bc64\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/todo/dataExtension.js\":\"4513307bb318d0ee\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/todo/index.js\":\"26834992172766b2\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/todo/schema.js\":\"18f438f8eb9f1a19\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/touch-selection/TouchSelectionLayer.js\":\"e135d95c100ca799\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/touch-selection/actions.js\":\"b245bb167deef190\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/touch-selection/defaultItems.js\":\"2bab9a641a885aa0\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/touch-selection/facet.js\":\"012c044d06895352\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/touch-selection/holdRecognizer.js\":\"e5df65af879abac9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/touch-selection/index.js\":\"41e59388a8c663a9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/update-indicator/UpdateIndicator.js\":\"f91bab81335e1cc6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/update-indicator/index.js\":\"558a772fdb2307b8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/update-indicator/loadTimes.js\":\"dfb7774a6f27e155\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/VideoNotesRenderer.js\":\"e31f8caa2333be7e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/VideoPlayerRenderer.js\":\"efb8442384bb4151\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/VideoTimeStamp.js\":\"ebd0c0fa916e6f54\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/actions.js\":\"420330e03c10bba8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/index.js\":\"731d1b004c1f02d9\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/markdown.js\":\"27b46e48f7d81216\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/notes.js\":\"6b18855bc678c3b1\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/registry.js\":\"62a737555f873134\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/remark-timestamps.js\":\"d62c5f2a4d3a7efd\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/video-player/view.js\":\"aa222beb0054a4b8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/vim-link-hints/LinkHints.js\":\"961aeb002ab9ea64\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/vim-link-hints/index.js\":\"db0ae5c9f762960e\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/vim-link-hints/model.js\":\"7f54a4afd1c232c8\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/vim-link-hints/settings.js\":\"ff669f4fd9e3ab89\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/vim-normal-mode/actions.js\":\"983f9d661b46e857\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/vim-normal-mode/index.js\":\"b62ae33930b72ac6\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/vim-normal-mode/interactions.js\":\"5cbdca9ce46aa007\",\"/knowledge-medium/pr-preview/pr-1941/src/plugins/workspace-header/index.js\":\"c90880e1acb1dfab\",\"/knowledge-medium/pr-preview/pr-1941/src/registerServiceWorker.js\":\"d887c50afd849f40\",\"/knowledge-medium/pr-preview/pr-1941/src/requestPersistentStorage.js\":\"bfddca209a7f7cd7\",\"/knowledge-medium/pr-preview/pr-1941/src/services/authRequestDeadline.js\":\"9e6955a5d22adda4\",\"/knowledge-medium/pr-preview/pr-1941/src/services/authStorage.js\":\"947cd53b48faba4f\",\"/knowledge-medium/pr-preview/pr-1941/src/services/powersync.js\":\"a09cfccbeeca9c6d\",\"/knowledge-medium/pr-preview/pr-1941/src/services/supabase.js\":\"1c84a03b558e2f68\",\"/knowledge-medium/pr-preview/pr-1941/src/services/uploadErrorClassifier.js\":\"7ce8abc04e0395de\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/ActiveContexts.js\":\"bd1bb3d5bc7e23d1\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/HotkeyReconciler.js\":\"6c5ecf333b8492d5\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/WipeLocalDataDialog.js\":\"fe5861410d11dc9f\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/actionDispatch.js\":\"6549ad400f413cd9\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/actionKeyHints.js\":\"451d09496165cfa8\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/actionRefItems.js\":\"3f1467e348c9feb9\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/applyKeybindingOverrides.js\":\"ce47795369c61d73\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/blockActions.js\":\"23219f2eae0d7cb2\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/blockMergeGesture.js\":\"29413f740709c513\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/canonicalizeChord.js\":\"fb5288e59ef5fcc1\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/defaultContexts.js\":\"a9254995014df989\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/defaultShortcuts.js\":\"538cce29a5735602\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/effectiveActions.js\":\"829ba64d073056ed\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/formatChord.js\":\"330adb1eadedc319\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/gestureAction.js\":\"5a7a7778b2b2baa1\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/gestureBinding.js\":\"e2ff53d195c1a496\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/holdRegistry.js\":\"e8bc5759da5d7e96\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/keybindingConflicts.js\":\"dc8a36a72705f454\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/keybindingOverrides.js\":\"80b6a8b8455176e6\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/pointerAction.js\":\"df7698a3ab734747\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/resolve.js\":\"0d258e1c7ed48a93\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/runAction.js\":\"eb362971a3dc29bd\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/sequenceMatcher.js\":\"9020b04b649def3b\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/types.js\":\"6f17a9c0651c4d09\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/useActionContext.js\":\"393a535d2bb6bb80\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/useActionDiscovery.js\":\"8cd061fc44aa5035\",\"/knowledge-medium/pr-preview/pr-1941/src/shortcuts/utils.js\":\"e14d0b55596db54c\",\"/knowledge-medium/pr-preview/pr-1941/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1941/src/sw/bootStore.js\":\"5fd7087663b9be0f\",\"/knowledge-medium/pr-preview/pr-1941/src/sw/previewDatabases.js\":\"bc4d3bc198824854\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/byteTransform.js\":\"76ddf567aebb5a1e\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/attachmentCleaner.js\":\"d8166b33bca10664\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/bundle/attachmentParts.js\":\"ea31d4969c480118\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/bundle/bundleParts.js\":\"dba42416831ef9a7\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/bundle/bundleRecord.js\":\"2edb92b48faa7733\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/bundle/manifest.js\":\"6bee7438ac25489a\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/bundle/takeBundle.js\":\"c7ff9548d4d3aa16\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/bundle/verifyBundle.js\":\"85051a158443e235\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/cleaningStage.js\":\"37b364ce27fec1d3\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/conversionKey.js\":\"0697eebe4351bc5b\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/conversionServer.js\":\"9ba411713cd619ac\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/flip.js\":\"5bd80a5400061a67\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/flipAttempts.js\":\"f0190b80a3bc72fb\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/pages.js\":\"e9ea267a3f108de0\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/preflight.js\":\"5351d9b8f63621bc\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/reseal.js\":\"d149dd1c4ab093f8\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/runConversion.js\":\"bd8bb97227500bd9\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/runLock.js\":\"cbb1a2e5759c038f\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/sealing.js\":\"2ccc8f09276f41d5\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/sealingStage.js\":\"dacf53ef61788081\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/stage.js\":\"25b5e90761f9a85a\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/conversion/verifyReseal.js\":\"c8e4f71cefe69cc3\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/aad.js\":\"bfe90e055301e6d5\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/aead.js\":\"17918ee53c36c740\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/base32.js\":\"3738675c485210ca\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/base64url.js\":\"047e3d16dbaa92e2\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/binaryEnvelope.js\":\"a55a83db4ddb81bd\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/byteAead.js\":\"378d2b5d7c33de7d\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/canary.js\":\"7e5a724e490d9393\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/contentHash.js\":\"b6fe1ec1e623510e\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/contentKey.js\":\"16aacd153c481274\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/derivedIdNamespace.js\":\"1e017ec6dee38a05\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/envelope.js\":\"41ef55b94ef5562f\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/hex.js\":\"bb613d6cf90c0fc2\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/sha256Hex.js\":\"c07b6848c36e8e7b\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/crypto/workspaceKey.js\":\"e5cfdb9b46f98310\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/conversionState.js\":\"78f09b412ecfbdf0\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/flows/createEncryptedWorkspace.js\":\"736bfdbbcded2323\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/flows/pastedKey.js\":\"e02a5e71bcc5d984\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"1fd5fa80b4ad3c69\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/flows/upgradeWorkspacePin.js\":\"2ec0f038523d7183\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/keyStore.js\":\"ef0315c0429c957b\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/mintWorkspaceKey.js\":\"a36ea2ffb5e31ece\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/modePin.js\":\"96696ba4868579a1\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/openWorkspaceKeys.js\":\"f8c29e41be581487\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/resolveWorkspaceEntry.js\":\"51af6b53d3511f43\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/resolver.js\":\"823963236d4e95cb\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/keys/workspaceAccess.js\":\"ada4a64b0c3187df\",\"/knowledge-medium/pr-preview/pr-1941/src/sync/transform.js\":\"50f4ee25ae226fd0\",\"/knowledge-medium/pr-preview/pr-1941/src/themeBootDefaults.js\":\"7743db44fac44848\",\"/knowledge-medium/pr-preview/pr-1941/src/types.js\":\"d169867a1e47ac10\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/ClientLocalSettings.js\":\"f713bd28b0740022\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/abortableSleep.js\":\"87990a73fc2277a7\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/array.js\":\"42de8cb3464d6a4b\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/backlinkAutocomplete.js\":\"b1b1d17c722d359e\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/blockCrumbs.js\":\"c8dfce086bbc6739\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/blockrefAutocomplete.js\":\"37f4fd5878295cb2\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/cadencedIdleJob.js\":\"f1ebe266296aa138\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/callbackSet.js\":\"1882954dbfe2c467\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/clientId.js\":\"d9dd53102f0280c4\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/codemirror.js\":\"d1c9c91fc94f3a25\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/codemirrorCompletion.js\":\"245b9e816d7748dc\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/copy.js\":\"5d19332c2ba6f2b2\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/dailyPage.js\":\"9c6ea4dcfe6d0f73\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/dbForensics.js\":\"7f4ef82a359ca543\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/dbForensicsHooks.js\":\"3740b54a43b29256\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/deleteBlockThroughUi.js\":\"85fc201d572485c1\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/dialogs.js\":\"6d65511d9cff5ec5\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/dom.js\":\"fa034586fedcf06a\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/downloadBlob.js\":\"ce65e77c2f585734\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/drawnWalk.js\":\"de73eb9e2f62deb6\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/exportSqliteDb.js\":\"9da6a8b73e1726b1\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/fileSystemAccess.js\":\"603c25b56bf7cc7e\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/flipSlide.js\":\"1add0552cc1e33af\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/fnv1a.js\":\"66ed5a524c8d0cdb\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/formatBytes.js\":\"495fd9051c3b0d28\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/fuzzyRank.js\":\"7a896e524047450c\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/idbKeyedStore.js\":\"c4345b4e82902619\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/idleCallbackPolyfill.js\":\"2563c40ec009429a\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/keyboardAwareScroll.js\":\"66f6011801406056\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/keyboardViewport.js\":\"4338664d89c84caa\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/lastWorkspace.js\":\"c8a6233c55a3c604\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/layoutColumns.js\":\"dfca029e44ca149d\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/layoutSessionDom.js\":\"7ade723f143915c8\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/layoutSessionId.js\":\"669159bd3432503b\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/linkClickGestures.js\":\"504bef2157ab3f94\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/linkTargetAutocomplete.js\":\"90a4279be80e7263\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/localDbCorruption.js\":\"4ab0e8429208a9ad\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/localDbRecovery.js\":\"f1322645b293286d\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/markdownParser.js\":\"9d54125d3412c6d6\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/memoize.js\":\"fa4bdf1413cdf544\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/nameFieldCommit.js\":\"45513b33d3cd8062\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/nameList.js\":\"8b4d0076461d88f9\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/navigation.js\":\"b823f2ce56c00c9f\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/omnilinerNamespace.js\":\"0db80d2d0d481582\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/opfsPageScan.js\":\"471c0a3520907507\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/panelClearance.js\":\"6137fbc25a318267\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/panelHistory.js\":\"dfe13de5f71bcdbe\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/panelLanes.js\":\"ea2513af8724fcc0\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/panelLayoutProjection.js\":\"a39924bd143736da\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/panelScrollAnchor.js\":\"593c18255551cfd6\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/panelUrlFlags.js\":\"2b12019bfbcaa4f3\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/platform.js\":\"a2eccede54cff502\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/pluralize.js\":\"1dbaf63bc8ef465e\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/propertyCreation.js\":\"6c6fc6b314fd3ccf\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/propertyNavigation.js\":\"f1473c1d0eb1b100\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/propertyValueContext.js\":\"749cda06d9e0a204\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/react.js\":\"ebac6cdbebd25477\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/relativeDate.js\":\"cd28b46b14a352e3\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/relativeTime.js\":\"2b175f5d5481144a\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/renderScope.js\":\"034642ae169752cc\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/resolvedThenable.js\":\"e5f7bc58f2f51ea4\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/routing.js\":\"8171ee12af341e03\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/safeMode.js\":\"6a5bd9bd494b0e16\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/scheduleIdle.js\":\"83f268347a4b9097\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/screenWakeLock.js\":\"0fd6031aa8be8deb\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/selection.js\":\"f100a656f5201f0c\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/softKeyboardGrab.js\":\"cdf07139d1e5de7b\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/startupTimeline.js\":\"92dd0a85c731f75f\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/state.js\":\"c51d3f040da68931\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/string.js\":\"b913012c4c6a82ba\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/surfaceZoom.js\":\"a1f077bae4bdff2c\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/time.js\":\"f165e647fd400aac\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/toast.js\":\"95b2c9181faa0db2\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/toggleStore.js\":\"1d15f537f40cd256\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/untilStopped.js\":\"77f4396e46d3357a\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/userActivity.js\":\"ec0a92281dc2701a\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/viewTransition.js\":\"5802a39bbbd1963b\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/viewport.js\":\"4c77f0d6f6844596\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/webLock.js\":\"043e735895a50667\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/workspaceRecovery.js\":\"574c73fae6c9d8e5\",\"/knowledge-medium/pr-preview/pr-1941/src/utils/workspaceSnapshotStore.js\":\"407faf3cfce6f6a9\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-compiler-runtime.js\":\"93ac94164f5483cc\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-dom-client.js\":\"f8fcaea362109d4d\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-dom-server-edge.js\":\"38c37800166f3370\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-dom-server.js\":\"31c3edb6af4cd2ff\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-dom-static-edge.js\":\"0a9924b05c7e4463\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-dom-static.js\":\"4b2db736f539d48a\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-dom-test-utils.js\":\"b3f46a275e9935a4\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-dom.js\":\"880b311a632a5a73\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react-jsx-runtime.js\":\"18b5b49d7c703ed4\",\"/knowledge-medium/pr-preview/pr-1941/src/vendor/react.js\":\"60c0c7f458178383\",\"/knowledge-medium/pr-preview/pr-1941/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1941/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1941/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

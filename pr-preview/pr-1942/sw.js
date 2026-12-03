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
		buildId: "d168186f1af0-d56149a9",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1942/\":\"ee7e8f0221522437\",\"/knowledge-medium/pr-preview/pr-1942/index.html\":\"ee7e8f0221522437\",\"/knowledge-medium/pr-preview/pr-1942/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1942/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1942/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1942/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1942/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1942/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1942/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1942/assets/FacadeVFS-OQ369DBz.js\":\"18cb6ec2c89d364c\",\"/knowledge-medium/pr-preview/pr-1942/assets/OPFSCoopSyncVFS-DQNxGuxL.js\":\"3e179ac14912cde0\",\"/knowledge-medium/pr-preview/pr-1942/assets/OPFSWriteAheadVFS-Do45OGd1.js\":\"d5471af48d2dc3a5\",\"/knowledge-medium/pr-preview/pr-1942/assets/wa-sqlite-Bz0p-eSw.js\":\"1b2b3cfb7169b248\",\"/knowledge-medium/pr-preview/pr-1942/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1942/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1942/assets/wa-sqlite-async-D4ma4kol.js\":\"b6c96e65e149fa9d\",\"/knowledge-medium/pr-preview/pr-1942/assets/worker-BkSre8CZ.js\":\"556818d1ed30fbc7\",\"/knowledge-medium/pr-preview/pr-1942/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1942/chunks/app-Dd8OPH7y.js\":\"76b783a557b9eb8f\",\"/knowledge-medium/pr-preview/pr-1942/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1942/index.js\":\"32270be114fa0a7f\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1942/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1942/assets/AccessHandlePoolVFS-CVaz1aD_.js\":\"49f69313df5ef0ce\",\"/knowledge-medium/pr-preview/pr-1942/assets/IDBBatchAtomicVFS-BEI3q2yN.js\":\"a1a6432d0b440fc6\",\"/knowledge-medium/pr-preview/pr-1942/assets/MemoryVFS-DJi8fdl_.js\":\"a4b79749db59ae8c\",\"/knowledge-medium/pr-preview/pr-1942/assets/SimpleOpfsFileSystem-DfuMUKUv.js\":\"4198937e3faf9d6c\",\"/knowledge-medium/pr-preview/pr-1942/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1942/assets/mc-wa-sqlite-WZ3PtZ_J.js\":\"97a3d718e10a9bbe\",\"/knowledge-medium/pr-preview/pr-1942/assets/mc-wa-sqlite-async-Ba7oKneS.js\":\"4efb648a10138ea9\",\"/knowledge-medium/pr-preview/pr-1942/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1942/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1942/chunks/AccessHandlePoolVFS-B2vle8cm.js\":\"4f256b8346c23ffe\",\"/knowledge-medium/pr-preview/pr-1942/chunks/FacadeVFS-BzcQh4Yw.js\":\"8566963c8b281817\",\"/knowledge-medium/pr-preview/pr-1942/chunks/IDBBatchAtomicVFS-Bo03MwV6.js\":\"f60496131004db1e\",\"/knowledge-medium/pr-preview/pr-1942/chunks/MemoryVFS-Bb9MhOG9.js\":\"32074641a19ca067\",\"/knowledge-medium/pr-preview/pr-1942/chunks/OPFSCoopSyncVFS-aw77jMhM.js\":\"93fbc24c41f495eb\",\"/knowledge-medium/pr-preview/pr-1942/chunks/OPFSWriteAheadVFS-Cdkteds4.js\":\"f37227237456d2a4\",\"/knowledge-medium/pr-preview/pr-1942/chunks/Preview-Dx12QKHE.js\":\"700b7a099e5ca29b\",\"/knowledge-medium/pr-preview/pr-1942/chunks/SimpleOpfsFileSystem-D_-FaNeS.js\":\"5bdbebc013d876a3\",\"/knowledge-medium/pr-preview/pr-1942/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1942/chunks/card-B1fzeYsd.js\":\"64c0ee4df381c135\",\"/knowledge-medium/pr-preview/pr-1942/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1942/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1942/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1942/chunks/dist-kS9yWGay.js\":\"09b77151d39a0caa\",\"/knowledge-medium/pr-preview/pr-1942/chunks/freezeExtensionImports-CR6rKOM1.js\":\"cad72bb191f2a798\",\"/knowledge-medium/pr-preview/pr-1942/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1942/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1942/chunks/mc-wa-sqlite-CQCO-WcG.js\":\"8b410c5850eca5ba\",\"/knowledge-medium/pr-preview/pr-1942/chunks/mc-wa-sqlite-async-Dv0GHVg3.js\":\"4eeb03c6da4976d8\",\"/knowledge-medium/pr-preview/pr-1942/chunks/react-BJZPHJ7C.js\":\"96127cc88f9fa920\",\"/knowledge-medium/pr-preview/pr-1942/chunks/react-Bz6P3FVq.js\":\"9b66c8565be9ed71\",\"/knowledge-medium/pr-preview/pr-1942/chunks/react-C6kEX8uw.js\":\"0ee8129d89d2b1e7\",\"/knowledge-medium/pr-preview/pr-1942/chunks/react-CRqGSRj5.js\":\"b4be41e200390469\",\"/knowledge-medium/pr-preview/pr-1942/chunks/react-D4MS4kR2.js\":\"609680692c7d7165\",\"/knowledge-medium/pr-preview/pr-1942/chunks/react-DA2Ex8K8.js\":\"204fffc57a6b2c39\",\"/knowledge-medium/pr-preview/pr-1942/chunks/react-FaccSb3o.js\":\"589ed57a0ade0498\",\"/knowledge-medium/pr-preview/pr-1942/chunks/react-dom-server-legacy.browser.production-BrlH4ZrY.js\":\"15afb181c2fe949a\",\"/knowledge-medium/pr-preview/pr-1942/chunks/react-dom-server.browser.production-B9bzXzFt.js\":\"03d8f82d98db9cc5\",\"/knowledge-medium/pr-preview/pr-1942/chunks/react-dom-server.edge.production-BCkPy6bb.js\":\"1ee2df112ae76e2e\",\"/knowledge-medium/pr-preview/pr-1942/chunks/react-wV2BZDsZ.js\":\"c491cca818a4badf\",\"/knowledge-medium/pr-preview/pr-1942/chunks/server.browser-C6lUeR58.js\":\"4d400894a8f20c1d\",\"/knowledge-medium/pr-preview/pr-1942/chunks/textarea-XpRk4tSd.js\":\"9a5135a45ced371e\",\"/knowledge-medium/pr-preview/pr-1942/chunks/ui-D99fq87A.js\":\"a0c4ac38240b242f\",\"/knowledge-medium/pr-preview/pr-1942/chunks/wa-sqlite-CYaYSidc.js\":\"016c6870745ac844\",\"/knowledge-medium/pr-preview/pr-1942/chunks/wa-sqlite-async-CGIPL5qg.js\":\"4280386fd3c0d66a\",\"/knowledge-medium/pr-preview/pr-1942/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1942/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1942/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1942/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1942/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1942/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1942/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1942/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1942/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1942/src/App.js\":\"ffb77af1c266c15f\",\"/knowledge-medium/pr-preview/pr-1942/src/appUpdate.js\":\"81cebb4740cbb972\",\"/knowledge-medium/pr-preview/pr-1942/src/appVersion.js\":\"a4d1d0c8266b34ac\",\"/knowledge-medium/pr-preview/pr-1942/src/bootstrap/initialLayout.js\":\"959293c87e4c8f0d\",\"/knowledge-medium/pr-preview/pr-1942/src/bootstrap/openWorkspaceData.js\":\"065088693a8ad1f9\",\"/knowledge-medium/pr-preview/pr-1942/src/bootstrap/resolveWorkspace.js\":\"57eae55f529f13b4\",\"/knowledge-medium/pr-preview/pr-1942/src/bootstrap/workspaceBootstrap.js\":\"cb6d8bbda20ba02b\",\"/knowledge-medium/pr-preview/pr-1942/src/components/BlockComponent.js\":\"639d4dce5b4255d4\",\"/knowledge-medium/pr-preview/pr-1942/src/components/BlockCrumbs.js\":\"0adc62d5700e5c57\",\"/knowledge-medium/pr-preview/pr-1942/src/components/BlockEditor.js\":\"3bf4390e518957b9\",\"/knowledge-medium/pr-preview/pr-1942/src/components/BlockLoadingPlaceholder.js\":\"fa3744cb7dfc8052\",\"/knowledge-medium/pr-preview/pr-1942/src/components/BlockProperties.js\":\"3bf8c3b0b922db77\",\"/knowledge-medium/pr-preview/pr-1942/src/components/BlockSearchPicker.js\":\"b4d5755c117fa2af\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ConfirmBulkDeleteDialog.js\":\"780ae7a214a4b460\",\"/knowledge-medium/pr-preview/pr-1942/src/components/DividerHandle.js\":\"c082aca8afb1693c\",\"/knowledge-medium/pr-preview/pr-1942/src/components/DraftEditor.js\":\"657e4db3305a5ce5\",\"/knowledge-medium/pr-preview/pr-1942/src/components/GutterPill.js\":\"345e97ff34c3cc0d\",\"/knowledge-medium/pr-preview/pr-1942/src/components/Header.js\":\"09b6eaa19550f924\",\"/knowledge-medium/pr-preview/pr-1942/src/components/LazyBlockComponent.js\":\"dcd4accdff9d58d4\",\"/knowledge-medium/pr-preview/pr-1942/src/components/Login.js\":\"9790287d02a94608\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ZoomableSurface.js\":\"ffbcaef2d58ac55d\",\"/knowledge-medium/pr-preview/pr-1942/src/components/editModeKeepalive.js\":\"439c1e4068e918a5\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyDisplay/PropertyDisplayScope.js\":\"9c695d74f2c9d045\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"a069699201cf332c\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyEditors/RefPropertyEditor.js\":\"c828cc7dcf1b7fd6\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyEditors/RefTargetTypePicker.js\":\"d6d0d8790e969011\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyEditors/SelectPropertyEditor.js\":\"9454fe15bd0e6507\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyEditors/TypesPropertyEditor.js\":\"c212efba2dfb650c\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyEditors/defaults.js\":\"ddd065250d313488\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyEditors/kernelValuePresets.js\":\"67ec4975126bf69b\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyEditors/selectablePresets.js\":\"53b1302b29d5bdac\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyEditors/typesPropertyUi.js\":\"b1bbb23d8da92e7a\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyPanel/AddPropertyForm.js\":\"6f2a87584f61bfc0\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyPanel/PropertyPicker.js\":\"f4d16bf48fa5e5f2\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyPanel/PropertyRow.js\":\"d5ae8ee63e6961cb\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyPanel/Rows.js\":\"80f8206c5caf273c\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyPanel/actions.js\":\"7179e31f63c29596\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyPanel/declarationOnly.js\":\"6ac9d7f4ce19e7ff\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyPanel/layout.js\":\"2e1eb2ef074dfa98\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyPanel/model.js\":\"ef80b28d0bd80eb4\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyPanel/shapeUi.js\":\"e6a90ae606a08198\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyPanel/shapes.js\":\"6bac146958200774\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyPanel/usePropertyEditingActivation.js\":\"80c968162ffe42c6\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyPanel/visibility.js\":\"466983723b85f5bf\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyPanelSections.js\":\"aab364961a53e555\",\"/knowledge-medium/pr-preview/pr-1942/src/components/references/BlockEmbed.js\":\"fccf7f20c7a59e98\",\"/knowledge-medium/pr-preview/pr-1942/src/components/references/BlockLink.js\":\"495a5cd33cb084b4\",\"/knowledge-medium/pr-preview/pr-1942/src/components/references/BlockRef.js\":\"9448645b691581ac\",\"/knowledge-medium/pr-preview/pr-1942/src/components/references/CompactReferenceLink.js\":\"44eae0fbaa92d0e0\",\"/knowledge-medium/pr-preview/pr-1942/src/components/references/ReferenceLink.js\":\"3891fef5700833ad\",\"/knowledge-medium/pr-preview/pr-1942/src/components/references/cycleGuard.js\":\"bc3c00f17adc0658\",\"/knowledge-medium/pr-preview/pr-1942/src/components/references/cycleGuardContext.js\":\"312c0f49a2bb55d9\",\"/knowledge-medium/pr-preview/pr-1942/src/components/references/linkInteraction.js\":\"d8a22043192856e7\",\"/knowledge-medium/pr-preview/pr-1942/src/components/references/referenceLayout.js\":\"adc2a455a5d1adfe\",\"/knowledge-medium/pr-preview/pr-1942/src/components/references/useBlockRefAncestors.js\":\"8b3e1ad0d14a3ebb\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/BlockGutter.js\":\"ade6acaeca2ecb4d\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/BlockInfoDialog.js\":\"8267dd81bebb9e76\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/BlockReadText.js\":\"b30cf27ab36bf223\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/BlockTypeBlockRenderer.js\":\"61fb350f54d1690b\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/BulletHoverCard.js\":\"9187463f3cf93a8f\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/CodeMirrorContentRenderer.js\":\"b724458ff91e8b53\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"2332cb4b3dfc925c\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/ColumnResizeHandles.js\":\"2b564130dc91d4f1\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"50500d04b95b7d81\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/DefaultBlockRenderer.js\":\"45f468c9cac63ea4\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/LayoutRenderer.js\":\"a88658af7d5fcbf8\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/MarkdownContentRenderer.js\":\"5ead79e48e33c5a3\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/MissingDataRenderer.js\":\"a260d21ae74b1d3a\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/PanelRenderer.js\":\"38ee6076102c651d\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/PropertySchemaBlockRenderer.js\":\"e85fb6c9dc3cdf74\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/TopLevelRenderer.js\":\"431ea2e0ee1a1fc3\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/blockGutterMode.js\":\"eefa1492d6e1e5dd\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/blockTitleText.js\":\"f88bcd05f0b42e2b\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/fieldCreationKeydown.js\":\"fb0882028d538def\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/layoutRootContext.js\":\"ebe556a204f9211b\",\"/knowledge-medium/pr-preview/pr-1942/src/components/typeChip/TypeChip.js\":\"7a15e75b392d698c\",\"/knowledge-medium/pr-preview/pr-1942/src/components/typeChip/chipStyle.js\":\"895828fb693797bb\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/anchored-floating.js\":\"cb12c9baa73161f0\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/button.js\":\"caf462fd3282160a\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/card.js\":\"2d98c1ed113ac0ec\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/checkbox.js\":\"8c1aafaf19045e86\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/collapsible.js\":\"6da116c603e93b76\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/command.js\":\"f3164091728fbe23\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/context-menu.js\":\"b5301e794cf3783b\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/dialog.js\":\"fca59a7f83e8bf20\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/dropdown-menu.js\":\"7710c0b5471c07e3\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/floating-listbox.js\":\"4fe93da68b5b7c8a\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/index.js\":\"a7bf01922cf14f3e\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/input.js\":\"7fd5e0bb0d293c5b\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/kbd.js\":\"511b7005795e8e18\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/label.js\":\"a0a4843c4cc014c8\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/textarea.js\":\"c628fdca4b9a1180\",\"/knowledge-medium/pr-preview/pr-1942/src/components/useEditModeYieldKeepalive.js\":\"f1d4f44de12b605e\",\"/knowledge-medium/pr-preview/pr-1942/src/components/util/BootFallback.js\":\"eb3e2843a692541b\",\"/knowledge-medium/pr-preview/pr-1942/src/components/util/FocusedRowLazyMount.js\":\"18143adb9d9c154a\",\"/knowledge-medium/pr-preview/pr-1942/src/components/util/LazyViewportMount.js\":\"5db1b4cdf7f756d0\",\"/knowledge-medium/pr-preview/pr-1942/src/components/util/LocalDbCorruptionFallback.js\":\"19b46693a47750cc\",\"/knowledge-medium/pr-preview/pr-1942/src/components/util/error.js\":\"0eeea7c0b170fc86\",\"/knowledge-medium/pr-preview/pr-1942/src/components/util/lazyMountRegistry.js\":\"997a84ed67730a1e\",\"/knowledge-medium/pr-preview/pr-1942/src/components/util/suspense.js\":\"f12447644729f7eb\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/CreateWorkspaceDialog.js\":\"64af32feb58b381e\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/PendingInvitations.js\":\"cc3658575cf95ff5\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/SyncProgress.js\":\"99ef63ccc8b1a332\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/UnlockProgress.js\":\"724e47a229006daa\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/WorkspaceKeyGate.js\":\"0cb619002501e239\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/WorkspaceSettingsDialog.js\":\"677d5de37979fa46\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/WorkspaceSwitcher.js\":\"99b53ca1a3a27901\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/WorkspaceSyncGate.js\":\"be4ed22a884e9145\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/conversion/ConversionFlow.js\":\"c6defceb32ba2687\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/conversion/ConversionFlowHost.js\":\"45830ef23f6aa2b2\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/conversion/EncryptionSection.js\":\"312eb9c68602eecc\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/conversion/attachmentPrompts.js\":\"70e7688587abc0c7\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/conversion/bundleFolderPrompts.js\":\"966eec741e625410\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/conversion/conversionFlowDeps.js\":\"0094de02d13ba22d\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/conversion/conversionFlowStore.js\":\"6dd44cd962432ec8\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/conversion/flowUi.js\":\"61496a199bd305ee\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/conversion/useConversionRun.js\":\"a8e20413187c4240\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/keyUi.js\":\"811f322ff3e1157d\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/useCloseOnKeyLoss.js\":\"46ad3111ceb93497\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/useCloseOnServerE2ee.js\":\"84ec5bd8239f687b\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/workspaceUnlocked.js\":\"d4c6f36e8ae57992\",\"/knowledge-medium/pr-preview/pr-1942/src/context/backgroundSubtree.js\":\"70add86598555e88\",\"/knowledge-medium/pr-preview/pr-1942/src/context/block.js\":\"7ef4f0c338eb23f6\",\"/knowledge-medium/pr-preview/pr-1942/src/context/layoutWsContext.js\":\"e27cb8c9c5d43a0d\",\"/knowledge-medium/pr-preview/pr-1942/src/context/propertyDisplay.js\":\"e28191106a866181\",\"/knowledge-medium/pr-preview/pr-1942/src/context/repo.js\":\"8c5d8f67079b3601\",\"/knowledge-medium/pr-preview/pr-1942/src/data/aliasClaim.js\":\"447614b7deda98af\",\"/knowledge-medium/pr-preview/pr-1942/src/data/aliasSeatNamespace.js\":\"51fc4c58ca77930a\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/blockData.js\":\"cec6799dc740142e\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/blockType.js\":\"2a90f34547c7acf5\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/changeScope.js\":\"ba040619c8253240\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/codecs.js\":\"b586f878420184c7\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/derivedData.js\":\"526d626e13a73a6b\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/errors.js\":\"82858387fa46d8a5\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/events.js\":\"f2f79f4416950100\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/handle.js\":\"d5fdf58f08ff2fe3\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/index.js\":\"86db885fcc58419f\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/mutator.js\":\"8124aebd15f9b038\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/processor.js\":\"695508ace5ec7710\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/propertySchema.js\":\"d568f7040246d6c4\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/query.js\":\"797c54c7df38cc56\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/sameTxProcessor.js\":\"e97fc55ccb0b1a43\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/schema.js\":\"d5fdf58f08ff2fe3\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/tx.js\":\"d5fdf58f08ff2fe3\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/typedBlockQuery.js\":\"b4e7d2b6a529b3af\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/user.js\":\"026909eedd7b399f\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/valuePresetCore.js\":\"eb04f00bcbce7e37\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/valuePresets.js\":\"efbee7d1357522ca\",\"/knowledge-medium/pr-preview/pr-1942/src/data/attachmentCleanerIOVerb.js\":\"60ca870d21114d52\",\"/knowledge-medium/pr-preview/pr-1942/src/data/block.js\":\"a052b30a0e5914f3\",\"/knowledge-medium/pr-preview/pr-1942/src/data/blockCache.js\":\"abf1da7d1258e8e6\",\"/knowledge-medium/pr-preview/pr-1942/src/data/blockId.js\":\"5c192a28efa3e95f\",\"/knowledge-medium/pr-preview/pr-1942/src/data/blockLiveness.js\":\"6cbbbb137121c358\",\"/knowledge-medium/pr-preview/pr-1942/src/data/blockMerge.js\":\"b6516bc3d6456845\",\"/knowledge-medium/pr-preview/pr-1942/src/data/blockSchema.js\":\"4b02058350332b20\",\"/knowledge-medium/pr-preview/pr-1942/src/data/blockTypeLookup.js\":\"04d71520a715820c\",\"/knowledge-medium/pr-preview/pr-1942/src/data/blockTypes.js\":\"816025229af24a5a\",\"/knowledge-medium/pr-preview/pr-1942/src/data/childrenView.js\":\"aa159a6311bd27dc\",\"/knowledge-medium/pr-preview/pr-1942/src/data/clientContext.js\":\"e30aeb9c8d29b44c\",\"/knowledge-medium/pr-preview/pr-1942/src/data/dbFileSiblings.js\":\"e28d6bf799d75a09\",\"/knowledge-medium/pr-preview/pr-1942/src/data/definitionSeeds.js\":\"058b459c73be92cf\",\"/knowledge-medium/pr-preview/pr-1942/src/data/derivedIds.js\":\"d8b6c0ee7eceb8b8\",\"/knowledge-medium/pr-preview/pr-1942/src/data/drawnSubtree.js\":\"c32228ae3daee6df\",\"/knowledge-medium/pr-preview/pr-1942/src/data/facetBridge.js\":\"c7e1fc390cab7cf4\",\"/knowledge-medium/pr-preview/pr-1942/src/data/facets.js\":\"9c748a576fb44666\",\"/knowledge-medium/pr-preview/pr-1942/src/data/globalState.js\":\"f6721d411a449e50\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/aliasClaimRederiveProcessor.js\":\"a9c15af2803d0247\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/ancestorBatch.js\":\"fbacd81bd5706419\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/blockTypeTypeifyProcessor.js\":\"dd601a087050d3d9\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/clientSchema.js\":\"42ebe49983b4f36b\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/commitPipeline.js\":\"107a917e71f24172\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/devAssertions.js\":\"815d53a056904916\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/firstSync.js\":\"07582059fcca9bef\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/freshInitialLoad.js\":\"f38950d011a2842b\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/graphBackfillClaim.js\":\"db1e39545b8518ab\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/handleStore.js\":\"cf235a9da0f3288a\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/idleMarkerJobs.js\":\"243e12291b8438b7\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/initialDownload.js\":\"4c36ef8a7e115735\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/initializeClientDatabase.js\":\"b97f5f21bee98d27\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/jsonCanonical.js\":\"8b29de273821596a\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/kernelInvalidation.js\":\"5f76dfff2ad4c5dd\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/kernelProcessors.js\":\"29db656f51523e25\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/kernelQueries.js\":\"6a1012136b433599\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/mergeTypeMembershipProcessor.js\":\"250583085cbea73e\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/normalizeReferencesProcessor.js\":\"ba00623d38efee09\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/poolInstrumentation.js\":\"bbf105e23f764647\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/processorRunner.js\":\"f84d22a99c34e44c\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/propertyCellBackfill.js\":\"ccbebc7ee5f01991\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/propertyChildMint.js\":\"29f60074be5d44ea\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/propertyChildrenProcessor.js\":\"9c3150266ad15064\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/propertyDefinitionChangeProcessor.js\":\"2ab430c319becac0\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/propertyDefinitionSynthesis.js\":\"9539cac98e3fa09b\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/propertyKeyScan.js\":\"b9714087c81e1b02\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/propertySchemaResolution.js\":\"8d3f58407b088e50\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/propertyValueEdits.js\":\"f12a240cb91645f9\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/raiseProtocol.js\":\"a44b550019a37188\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/readBatch.js\":\"f102b06f1f073a0e\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/refProjection.js\":\"12dfbb5ea2fb0540\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/referenceTargetLookups.js\":\"1f43d28687389dbf\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/referenceTargetProcessor.js\":\"137ce017a7db0e69\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/replayMerge.js\":\"e03639337b1d1dc5\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/sqlBinds.js\":\"bb875185d23eb0a0\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"0c79514ac71dddb4\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/syncObserver/arrivalProcessors.js\":\"1e92512a4eda6264\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/syncObserver/invalidate.js\":\"732dd16bf49af853\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/syncObserver/materialize.js\":\"1861a447ed02bfd3\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/syncObserver/observer.js\":\"6388af599f41eb4e\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/syncObserver/reconcile.js\":\"dd560c92282790c2\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/timingMetrics.js\":\"360c818ac1a644f3\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/treeQueries.js\":\"1c5f2c08ba0f5eca\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/txEngine.js\":\"887e8daa128b42b7\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/txSnapshots.js\":\"1ddb6aaafa252a3e\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/typedBlockQuery.js\":\"a0190bd30c776811\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/undoManager.js\":\"234e0a82410104d8\",\"/knowledge-medium/pr-preview/pr-1942/src/data/invalidation.js\":\"3dbf20972bf03823\",\"/knowledge-medium/pr-preview/pr-1942/src/data/kernelDataExtension.js\":\"87ea7235aec5c286\",\"/knowledge-medium/pr-preview/pr-1942/src/data/kernelPage.js\":\"8245adf604f0a4c1\",\"/knowledge-medium/pr-preview/pr-1942/src/data/kernelValuePresetCores.js\":\"29cce58dd67bf7f2\",\"/knowledge-medium/pr-preview/pr-1942/src/data/localDbCorruptionSignal.js\":\"f37f8b8e2644c399\",\"/knowledge-medium/pr-preview/pr-1942/src/data/localDbStorage.js\":\"cb3659a618e747fe\",\"/knowledge-medium/pr-preview/pr-1942/src/data/localDbVfs.js\":\"e07289fda657f66a\",\"/knowledge-medium/pr-preview/pr-1942/src/data/localSchema.js\":\"7d593d93f6c67883\",\"/knowledge-medium/pr-preview/pr-1942/src/data/maintenance.js\":\"a7bda632b13c7267\",\"/knowledge-medium/pr-preview/pr-1942/src/data/mergeProperties.js\":\"41074a17a100dcfa\",\"/knowledge-medium/pr-preview/pr-1942/src/data/metricsConsoleHook.js\":\"dfad0f9ea2691f33\",\"/knowledge-medium/pr-preview/pr-1942/src/data/migrationsPage.js\":\"5c81f083b52902ed\",\"/knowledge-medium/pr-preview/pr-1942/src/data/mutators.js\":\"95c0074cb2297ff7\",\"/knowledge-medium/pr-preview/pr-1942/src/data/orderKey.js\":\"7b4dd2e78284bdac\",\"/knowledge-medium/pr-preview/pr-1942/src/data/orderKeyPlacement.js\":\"55c74b47934f987d\",\"/knowledge-medium/pr-preview/pr-1942/src/data/outlineSurface.js\":\"2a3669d7d6f5ee88\",\"/knowledge-medium/pr-preview/pr-1942/src/data/pendingEditorContent.js\":\"06664d20c8fb6429\",\"/knowledge-medium/pr-preview/pr-1942/src/data/pendingUploadsSql.js\":\"513272ad57be5b65\",\"/knowledge-medium/pr-preview/pr-1942/src/data/pluginStateExtensions.js\":\"abe0097939e6fe8e\",\"/knowledge-medium/pr-preview/pr-1942/src/data/powerSyncLogger.js\":\"2b83392cefeb48a8\",\"/knowledge-medium/pr-preview/pr-1942/src/data/projectorRuntime.js\":\"46db9ae70912b3ee\",\"/knowledge-medium/pr-preview/pr-1942/src/data/properties.js\":\"2bd2fec16007ef9e\",\"/knowledge-medium/pr-preview/pr-1942/src/data/propertiesPage.js\":\"f1302daac70a9c1d\",\"/knowledge-medium/pr-preview/pr-1942/src/data/propertyChildren.js\":\"5d78e0895fb2ee6e\",\"/knowledge-medium/pr-preview/pr-1942/src/data/propertyDefinitionFanout.js\":\"e6cd3cff524ac674\",\"/knowledge-medium/pr-preview/pr-1942/src/data/propertyDefinitionMetadata.js\":\"5315975fa148d5d2\",\"/knowledge-medium/pr-preview/pr-1942/src/data/propertyDefinitionRegistry.js\":\"35149e6815ebb348\",\"/knowledge-medium/pr-preview/pr-1942/src/data/propertyDisplayMode.js\":\"f626e739c92faae9\",\"/knowledge-medium/pr-preview/pr-1942/src/data/propertyRowCreation.js\":\"097001aa296c61eb\",\"/knowledge-medium/pr-preview/pr-1942/src/data/propertySchemaCreation.js\":\"63ee6f0407271fea\",\"/knowledge-medium/pr-preview/pr-1942/src/data/propertySeeds.js\":\"54bde735371aaea9\",\"/knowledge-medium/pr-preview/pr-1942/src/data/recentsPage.js\":\"2f7448562b2ed800\",\"/knowledge-medium/pr-preview/pr-1942/src/data/refTargetComparableProperty.js\":\"2d46a19e8a8cd09b\",\"/knowledge-medium/pr-preview/pr-1942/src/data/referenceBlock.js\":\"1375258262816fc8\",\"/knowledge-medium/pr-preview/pr-1942/src/data/rejectedUploads.js\":\"17dcca531c0fab6e\",\"/knowledge-medium/pr-preview/pr-1942/src/data/releasePowerSyncConnection.js\":\"f7acdd843c5c229b\",\"/knowledge-medium/pr-preview/pr-1942/src/data/repo.js\":\"0181c5f0dec891e5\",\"/knowledge-medium/pr-preview/pr-1942/src/data/repoProvider.js\":\"b8b56e6f3792a52a\",\"/knowledge-medium/pr-preview/pr-1942/src/data/rowProperty.js\":\"80f8dbf6bbd5b2a3\",\"/knowledge-medium/pr-preview/pr-1942/src/data/searchFilter.js\":\"149b5ef9fb09b58c\",\"/knowledge-medium/pr-preview/pr-1942/src/data/seedIdentityLedger.js\":\"6ecdc0278dc02b4a\",\"/knowledge-medium/pr-preview/pr-1942/src/data/stateBlocks.js\":\"4b123f974799636c\",\"/knowledge-medium/pr-preview/pr-1942/src/data/structuralEditPolicy.js\":\"475505e40d93ab9e\",\"/knowledge-medium/pr-preview/pr-1942/src/data/structuralInsert.js\":\"228b9bfd9379f3be\",\"/knowledge-medium/pr-preview/pr-1942/src/data/subtreeDelete.js\":\"e132f1a0809e762a\",\"/knowledge-medium/pr-preview/pr-1942/src/data/syncStreamLock.js\":\"80445029335818c2\",\"/knowledge-medium/pr-preview/pr-1942/src/data/syncedTableSqlRecognizer.js\":\"9a7319b7eff88dd8\",\"/knowledge-medium/pr-preview/pr-1942/src/data/syncedTableWriteGuard.js\":\"f094c29f10971416\",\"/knowledge-medium/pr-preview/pr-1942/src/data/targets.js\":\"a3439c4540fbdb13\",\"/knowledge-medium/pr-preview/pr-1942/src/data/typeColors.js\":\"405c41372967a8eb\",\"/knowledge-medium/pr-preview/pr-1942/src/data/typeDefinitionMetadata.js\":\"f639c8d8933b4fa1\",\"/knowledge-medium/pr-preview/pr-1942/src/data/typeDefinitionRegistry.js\":\"4c3ac74bd80607af\",\"/knowledge-medium/pr-preview/pr-1942/src/data/typeExtraction.js\":\"90f3e821df19a494\",\"/knowledge-medium/pr-preview/pr-1942/src/data/typeInitialValues.js\":\"544a442fb2ba7a6a\",\"/knowledge-medium/pr-preview/pr-1942/src/data/typePropertyGroups.js\":\"a38b5e27a1ac80a1\",\"/knowledge-medium/pr-preview/pr-1942/src/data/typeSeeds.js\":\"f7e9aeec029e8bb1\",\"/knowledge-medium/pr-preview/pr-1942/src/data/typeTagger.js\":\"1d0195190be56b44\",\"/knowledge-medium/pr-preview/pr-1942/src/data/typedRecords.js\":\"b49a78073f0647d5\",\"/knowledge-medium/pr-preview/pr-1942/src/data/typesPage.js\":\"d955f1691a6c78a7\",\"/knowledge-medium/pr-preview/pr-1942/src/data/userPrefs.js\":\"32cc6725dedde4f5\",\"/knowledge-medium/pr-preview/pr-1942/src/data/userSchemasService.js\":\"9e29372e21737c15\",\"/knowledge-medium/pr-preview/pr-1942/src/data/userTypesService.js\":\"7335b7b96ff14f83\",\"/knowledge-medium/pr-preview/pr-1942/src/data/valuePresetRegistry.js\":\"8e78bc9ef04e25c5\",\"/knowledge-medium/pr-preview/pr-1942/src/data/visibleChildren.js\":\"65545e9fc5b01261\",\"/knowledge-medium/pr-preview/pr-1942/src/data/workspaceConversion.js\":\"1aca665de7dd7984\",\"/knowledge-medium/pr-preview/pr-1942/src/data/workspaceFirstSync.js\":\"6a9c48fd99a3560a\",\"/knowledge-medium/pr-preview/pr-1942/src/data/workspaceIdNamespace.js\":\"4213fb08d19ed233\",\"/knowledge-medium/pr-preview/pr-1942/src/data/workspaceSchema.js\":\"3b30369f005e8ec7\",\"/knowledge-medium/pr-preview/pr-1942/src/data/workspaces.js\":\"506bdb0a65997a4c\",\"/knowledge-medium/pr-preview/pr-1942/src/data/writeAheadLog.js\":\"0fe224adb70e461b\",\"/knowledge-medium/pr-preview/pr-1942/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1942/src/editor/BlockPasteShellDecorator.js\":\"e7ab5c5b3a9132d4\",\"/knowledge-medium/pr-preview/pr-1942/src/editor/atTrigger.js\":\"5ca95ad03044b903\",\"/knowledge-medium/pr-preview/pr-1942/src/editor/autocomplete.js\":\"d010769d7684407c\",\"/knowledge-medium/pr-preview/pr-1942/src/editor/codeMirrorExtensions.js\":\"de4095b3a5048095\",\"/knowledge-medium/pr-preview/pr-1942/src/editor/contentFlush.js\":\"70dc0f312364e594\",\"/knowledge-medium/pr-preview/pr-1942/src/editor/defaultInteractions.js\":\"7bb0f22b0741b1e7\",\"/knowledge-medium/pr-preview/pr-1942/src/editor/editSettleSignal.js\":\"e92ada6f8901038f\",\"/knowledge-medium/pr-preview/pr-1942/src/editor/insertImage.js\":\"a8c511492bd9c965\",\"/knowledge-medium/pr-preview/pr-1942/src/editor/referenceCompletionRange.js\":\"43e4175fb97b42b2\",\"/knowledge-medium/pr-preview/pr-1942/src/editor/referenceTargetTypes.js\":\"10eb749046ab41a9\",\"/knowledge-medium/pr-preview/pr-1942/src/editor/syntaxContext.js\":\"2c4ae37ae2b31fe7\",\"/knowledge-medium/pr-preview/pr-1942/src/editor/triggerMatch.js\":\"0bc3ac508b965a24\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/AppRuntimeProvider.js\":\"19eb1942b593a535\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/BlockFocusShellDecorator.js\":\"c0e063aaa45eb213\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/ExtensionRenderBoundary.js\":\"0aa031aff0868a1e\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/PanelContentRecovery.js\":\"a01769a35dfafa47\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/apiCatalog.js\":\"6798860e2381c371\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/appRuntimeController.js\":\"af9311cb8b24bd3a\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/approveExtensionHere.js\":\"6c35ed3828d2900f\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/armedCutAppMount.js\":\"791cbf17377f18ed\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/batchableKeyedStore.js\":\"fdec38814b932109\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/blockInteraction.js\":\"b894a1f4d87d761d\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/blockSelectionAction.js\":\"c1bb47f7aea6edac\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/buildApprovalRecord.js\":\"ef1a2a6dfaf37c89\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/compileExtensionModule.js\":\"ff9148fc39d3dbb4\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/compiledModuleCache.js\":\"3874c4b15411e520\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/continuousGestures.js\":\"ca539adab5cfeca7\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/core.js\":\"da380f972667d43b\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/defaultRenderers.js\":\"34f7b44e341cd555\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/definitionFanoutAppMount.js\":\"389044fc5d21c5e5\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/dialogAppMount.js\":\"4c72e58e07eff539\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/dynamicExtensionSeeds.js\":\"a73e095df235c351\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/dynamicExtensions.js\":\"0d46936aff91234d\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/exampleExtensions.js\":\"17089b293c7db440\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/extensionApprovalStatus.js\":\"ae4b531df77a5adf\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/extensionImportPolicy.js\":\"7ed896cb64ae89e1\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/extensionLoadErrorToast.js\":\"753659c769ce9f95\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/extensionLoadErrors.js\":\"0467a78c22aab659\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/extensionLookup.js\":\"4d67aac99f26974e\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/extensionToggles.js\":\"3b5fa1a79ec4c505\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/extensionUtilitiesCss.js\":\"0be87e0b4896f472\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/kernelPageDeletionGuard.js\":\"ef16b721a338b610\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/liveRuntime.js\":\"9741b7a8af852ec1\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/normalizeExtensionSource.js\":\"c886c437155b0e7c\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/openExtensionsSettings.js\":\"eff013a714c9ca42\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/overridesCache.js\":\"6614a9387ab03635\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/pluginIds.js\":\"0c411e69615c6d28\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/processorRejectionToast.js\":\"c17df431433b7b58\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/runtimeActions.js\":\"60790e4b19fcbed9\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/runtimeContext.js\":\"d10bd42ff211c62e\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/staticAppExtensions.js\":\"058f4597e5b17a66\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/staticDataExtensions.js\":\"f75921095df23e12\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/toastAppMount.js\":\"eb2e0ba3d4ec187d\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/transpileExtension.js\":\"6e8c36a3b23f9305\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/useOverrides.js\":\"312b14a8308f1f85\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/useShortcutSurfaceActivations.js\":\"6314694fde4b2768\",\"/knowledge-medium/pr-preview/pr-1942/src/facets/discoverToggleTree.js\":\"16b57b9a0b4bbe6e\",\"/knowledge-medium/pr-preview/pr-1942/src/facets/facet.js\":\"a96e6fed36f9a751\",\"/knowledge-medium/pr-preview/pr-1942/src/facets/resolveAppRuntime.js\":\"0317a86360dce8c6\",\"/knowledge-medium/pr-preview/pr-1942/src/facets/runtimeEvents.js\":\"e56dd4431571c7ef\",\"/knowledge-medium/pr-preview/pr-1942/src/facets/togglable.js\":\"4edb156fe1f5767c\",\"/knowledge-medium/pr-preview/pr-1942/src/facets/variantFacet.js\":\"c8c31ed8221bd3eb\",\"/knowledge-medium/pr-preview/pr-1942/src/facets/verbFacet.js\":\"e3a5bec62e08797a\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/block.js\":\"c332fa1b47221dc0\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/focusedChild.js\":\"c1c1728ecf78bfae\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/propertySchemas.js\":\"c032f17f26c9ac49\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/typeRegistry.js\":\"4c57ee53d9b5e47d\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/useAncestorCrumbs.js\":\"dcbf57ed16fb22b8\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/useAutocompleteListbox.js\":\"47c329b7765ddf30\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/useDebouncedSearch.js\":\"a9de4ba598b7b496\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/useDebouncedValue.js\":\"0615a185a2615450\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/useFacetValue.js\":\"dc5a8c24f310ff4d\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/useIsFocalRender.js\":\"0cfcba0844b6c08c\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/useIsReadOnly.js\":\"4d106c0e0565e2d2\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/useMaterializeBacklog.js\":\"84c190e570f622ac\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/useMinuteClock.js\":\"68426375085595ba\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/usePanelLayoutProjection.js\":\"20e21341c3122fe9\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/usePendingInvitations.js\":\"0bf2a3f085135ac4\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/useRendererRegistry.js\":\"cab3d32d43fd676a\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/useRetainedFieldRows.js\":\"545fc6985bf5e076\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/useWorkspaces.js\":\"e31e166bf53400e2\",\"/knowledge-medium/pr-preview/pr-1942/src/lib/utils.js\":\"ead3b5ef1df197ad\",\"/knowledge-medium/pr-preview/pr-1942/src/main.js\":\"5ca97fa6eb2f168d\",\"/knowledge-medium/pr-preview/pr-1942/src/markdown/MarkdownImage.js\":\"a500ef0f8aacf7c8\",\"/knowledge-medium/pr-preview/pr-1942/src/markdown/blockSeparators.js\":\"d1ca8c7c3a78e3a7\",\"/knowledge-medium/pr-preview/pr-1942/src/markdown/context.js\":\"45f35961e5cea09f\",\"/knowledge-medium/pr-preview/pr-1942/src/markdown/defaultMarkdownExtension.js\":\"2f210af347b1e8c1\",\"/knowledge-medium/pr-preview/pr-1942/src/markdown/extensions.js\":\"0af05226afcafddf\",\"/knowledge-medium/pr-preview/pr-1942/src/markdown/renderMarkdownHtml.js\":\"158e37c5ab483fff\",\"/knowledge-medium/pr-preview/pr-1942/src/minimal-editor.js\":\"94ef93587fa28cd1\",\"/knowledge-medium/pr-preview/pr-1942/src/paste/armedCut.js\":\"16cb83e25ce56ba1\",\"/knowledge-medium/pr-preview/pr-1942/src/paste/captureMediaVerb.js\":\"7504f82be922be4f\",\"/knowledge-medium/pr-preview/pr-1942/src/paste/clipboard.js\":\"0c0d3942fc839242\",\"/knowledge-medium/pr-preview/pr-1942/src/paste/decision.js\":\"2b48991bfa4fae74\",\"/knowledge-medium/pr-preview/pr-1942/src/paste/operations.js\":\"d445df1b46ebc666\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/account-header/AccountHeaderItem.js\":\"58910f59d5e023f3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/account-header/index.js\":\"244563ef8f68e25a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"dcc033c565fffa62\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-dispatch-companion/askAgent.js\":\"0964e168c819b017\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-dispatch-companion/askedStore.js\":\"338c63f514eb9c39\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"042904f1023484fb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-dispatch-companion/chipState.js\":\"5a9d1909a1ebc281\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-dispatch-companion/dataExtension.js\":\"3109b439758693c1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-dispatch-companion/index.js\":\"f08525eb10e27e27\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"02c90ac8b3ec872e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-dispatch-companion/retryAgent.js\":\"f58f914dfe7c234f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-dispatch-companion/schema.js\":\"3821b140b22f9a84\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/AgentTokensDialog.js\":\"7ce8f3df00c1f8bf\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/BridgePairingDialog.js\":\"51f503eacdd4345b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/addMedia.js\":\"924193c42c4021b7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/agentViews/backlinks.js\":\"a47f7d61d9c08cff\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/agentViews/block.js\":\"2b1e3d8d50f05649\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/agentViews/context.js\":\"0cab54bcb9d29abd\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/agentViews/displayIds.js\":\"90ecdbce162a45a2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/agentViews/index.js\":\"27c9a3b5b8b25377\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/agentViews/outline.js\":\"a26b4f684bcbf825\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/agentViews/properties.js\":\"2bd7ebe5908b4278\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/agentViews/refs.js\":\"c4559706b7f9347b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"aeeb24a390e367e4\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/agentViews/search.js\":\"e3c529b5a55ff3d1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/agentViews/shared.js\":\"8755617cd9d6c8af\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"858cc3e76bbafe30\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/agentViews/text.js\":\"229a0e482786f8b9\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/agentWrites.js\":\"049779f49b2e18bf\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/authoringCatalog.js\":\"0181ec2076351bb0\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/blockRefTargets.js\":\"b7949d5f9010169f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/bridge.js\":\"727902a2af4770f2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/bridgeLoop.js\":\"5d9327664969b425\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/changeHistory.js\":\"cde6d20fb2f385bc\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/commands.js\":\"72ae04d8cb8f976b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/commentsCommands.js\":\"f39107e966337c73\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/dataExtension.js\":\"9f59a9faeefd58ac\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/dataModelGuide.js\":\"c8c8b1271e54c68a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/dayPropertyInputs.js\":\"6cac17adbc345a04\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/describeRuntime.js\":\"84eb9db5b5b96a2e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/extensionLint.js\":\"97c2baf14d13fa74\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/grainAudit.js\":\"cf20ce67937edf95\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/healthCommand.js\":\"b1853f7ee87ddf9f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/index.js\":\"2e3dac9e3a3527af\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/presetIdentity.js\":\"2274e6e5fba44ced\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"4cb95da731d41589\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/readMedia.js\":\"075953e5b9e58d45\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/schema.js\":\"fc9daff6169787f5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/serialization.js\":\"8d7e1d430e6245e8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/targets.js\":\"4dffeab383fefac9\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/tokens.js\":\"41c696ed53223170\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/watchEvents.js\":\"22815fff27425cc5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/workspaceGuard.js\":\"2ed9cbe34742e370\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/writeCommands.js\":\"7fdd5a59f353198b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/alias/AliasCollisionToast.js\":\"5dd6994818e376db\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/alias/DuplicateNameBanner.js\":\"a79028dfa8b1a5b6\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/alias/collisionMerge.js\":\"a665fed1bc8600c0\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/alias/dataExtension.js\":\"cc02f23dcf8cd27d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/alias/index.js\":\"5a973d2a29d51c57\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/alias/mergeCollisionAction.js\":\"8b0a4e2a0e6a15cc\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/alias/pageStyling.js\":\"b55617710bf83e74\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/alias/rejectionToast.js\":\"e51c89092e6b9af0\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/alias/syncProcessor.js\":\"57aa49a016d47949\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/actions.js\":\"278f617a9822aa90\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/addComment.js\":\"484b973e2503f636\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/anchor.js\":\"d005e1691acabe3f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/anchorState.js\":\"3c69fb088e5ea074\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/commentCard.js\":\"c797cab9635ede52\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/commentLinks.js\":\"beb3166dafe62abd\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/commentMoveActions.js\":\"bca1cf4550e3f177\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/commentTargetPicker.js\":\"60dcdc7a946a351f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/confirmThreadDeletion.js\":\"5e04591b18ee74f9\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/container.js\":\"aa15e1fe26b46a00\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/dataExtension.js\":\"ae45c8641dce2748\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/deleteComment.js\":\"644ecced7886ec68\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/highlights.js\":\"845722984057a134\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/index.js\":\"5ca96ad8d897a227\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/linkedCommentsPill.js\":\"0debda0d0e28349c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/margin.js\":\"805ce977c3478965\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/marginAnchorLinks.js\":\"b099328c41d00228\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/marginSchema.js\":\"4f4c9aeec3e91f30\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/newComment.js\":\"b31020a450b817a7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/placement.js\":\"ea7da71a724f2f6d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/queries.js\":\"46e0017ec8eb8a53\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/quotePosition.js\":\"44a24b6ecfba96b8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/quotedIn.js\":\"5bad87df7ab9d1f0\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/quotedRange.js\":\"d10fa301deda0eb1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/rangeRefs.js\":\"2779014850188800\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/readHighlights.js\":\"c98232acce4ea996\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/readSelection.js\":\"11b699a24d7b4ed3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/readSelectionUi.js\":\"fbbcb6237b97ce1f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/reanchor.js\":\"00c759822a4484a4\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/schema.js\":\"64c5b9897fd790d9\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/scope.js\":\"d815d3412ed957f4\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/scopeThreads.js\":\"d1b9c3405e1c9a7e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/splitRetarget.js\":\"76daf616794f50a0\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/suggestionCard.js\":\"d01fe3ff3b241f77\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/suggestions.js\":\"d3347c6f6421df91\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/summaries.js\":\"5d4a866373e53d85\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/summaryBatch.js\":\"295781f72de62639\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/surface.js\":\"5f7a351d71a087db\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/threadNavigation.js\":\"8346faf7f2b00629\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/threads.js\":\"d10387de67ed14e0\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/ui.js\":\"d95325f4ee5a26bb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/uiStore.js\":\"04f40434d818fe2d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/app-intents/appIntents.js\":\"bdd1aaf5f12b4fcc\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/app-intents/index.js\":\"a482cf676f4947a2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/app-update-prompt/index.js\":\"b7d3883a83f81610\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/app-update-prompt/status.js\":\"039f8adc703ddca0\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"852a4fb527a17acc\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/MediaBlockRenderer.js\":\"88f9d3c8b77617bc\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/MediaDownLaneReplicator.js\":\"98439d338e38a85b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/MediaUploadReconciler.js\":\"75064aa2bd7d83cf\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/assetDownLane.js\":\"8c381b6dbaa79c5e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/assetResolver.js\":\"4083f3f543beb73a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/assetUpload.js\":\"deef8f45e591e79b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/attachmentCleanerIO.js\":\"2038d2a7f19177e9\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/audit/supabaseAuditIO.js\":\"0ce9bad4b42011ca\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/blobStore.js\":\"aa9ec1ac8b7ad443\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/browserMedia.js\":\"23d1982557707772\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/byteStore.js\":\"cbecedd822c3d888\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/cleanerIO.js\":\"fcb49c6a5dcff459\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/cleanupAttachments.js\":\"9b68a6fa9d4cc341\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/dataExtension.js\":\"2918c146dcf54cde\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/downLane.js\":\"321a7f208d3a0054\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/index.js\":\"7a17323ad5cd4eb4\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/insertImageContribution.js\":\"64c30d7b343b6c15\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/laneArming.js\":\"75ada8cc2db428e6\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/laneLock.js\":\"dfa6cc04b7615c84\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/mediaBlock.js\":\"10fd54dff3f5b4cc\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/mediaCapture.js\":\"087c0548423acd7d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/mediaLanes.js\":\"20b5c0d3a1e396cc\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/mediaViewers.js\":\"cce243f3965cf1ab\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/mediaViewersFacet.js\":\"0b4d9ad01f8638e4\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/pasteCapture.js\":\"b5c69b3561a847ef\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/resolver.js\":\"2771dda08b76ac7a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/retryUploadsAction.js\":\"72d08f736194481a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/storagePaths.js\":\"04cdeab13afd70f4\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/uploadDrain.js\":\"c48615839a7f4aed\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/uploadLaneStatus.js\":\"ae9679ad76b2fab5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/uploadReconcile.js\":\"ff975b205a8855ae\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/uploadRecovery.js\":\"d50fc59be967a483\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/uploadStore.js\":\"79eaaf93ec264154\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/useAssetObjectUrl.js\":\"3bd6e071f914ea20\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"b5e55f7bc3da3eb0\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks-view/BacklinksViewSection.js\":\"59e1799711df80ea\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks-view/facet.js\":\"968db2d67bbc3ff2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks-view/index.js\":\"4a039a2852a1db1f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks-view/prop.js\":\"c272c94f9860a0d8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/BacklinkFilters.js\":\"18baef964d944937\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"c17331231d2d4ccf\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/BlockEntry.js\":\"34f405b000384065\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/LinkedReferences.js\":\"3a55fefc7ae495a6\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"c4cb48e2dd3c2da7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/dailyNoteDefaults.js\":\"3a26983414417ed4\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/dataExtension.js\":\"0b8272f61aa29754\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/edgeExclusions.js\":\"d24df7b675a1a017\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/filterProperty.js\":\"816bb1ce799c0f2a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/index.js\":\"b65664c5c6c126c8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"b4768f662e97a019\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/inline-counts/applies.js\":\"0bd8bba8f48824ef\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/inline-counts/countQuery.js\":\"0fd2b4616b39a2a3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/inline-counts/expansionStore.js\":\"1e4d1059d24e80df\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/inline-counts/index.js\":\"7037ae04c364f215\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"94d170cb5fdc428e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/presentationInvalidation.js\":\"6cb7104e76c5ad71\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/propertyEditorOverride.js\":\"620d9fe941c5027b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/propertyFilter.js\":\"6d94b1f229b14668\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/query.js\":\"52de19ca5856a345\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/resolveFilter.js\":\"2d294d10ed425d21\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/sourceBatch.js\":\"2a61ad7ce093ce4b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/sources.js\":\"e1bc379360ebe3f7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/useBacklinks.js\":\"0cd8e88d95fc30ce\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"6152859750c450dc\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/birthday/BirthdayCelebration.js\":\"08d1c65a51309161\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/birthday/BirthdayOverlay.js\":\"0c9af265fdb01c80\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/birthday/gate.js\":\"8d880bf3c979adfb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/birthday/index.js\":\"572e15fccc09dcf1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/birthday/wolfTheme.js\":\"2fc6bc239f4eb24e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-drag/BlockDragLayer.js\":\"f80d5905e96f90f7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-drag/dragController.js\":\"ec22bdc6b11904f0\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-drag/dropTarget.js\":\"9c94285951cd40e5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-drag/index.js\":\"6398b7a92060693e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-drag/projection.js\":\"967e410b05b17c8c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-info/BlockMetaCard.js\":\"c85f891b263b7540\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-info/index.js\":\"bd7968a8a40b50c0\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-tagging/AddTagDialog.js\":\"8616dfe9a3edb5f8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"a4e00612d9c59c90\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-tagging/TagNameIssueHint.js\":\"6aba3b0bb1a84161\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-tagging/addTagAction.js\":\"1d4c8ce2d0473077\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-tagging/appendTag.js\":\"3b180cb0f29fa4a5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-tagging/config.js\":\"c588955fa0d31b07\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-tagging/dataExtension.js\":\"96dc475d24cef3f4\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-tagging/index.js\":\"c5063aef9a1c0055\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-tagging/propertyEditorOverride.js\":\"f27f95fa62b81892\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/breadcrumbs/BreadcrumbList.js\":\"903517beea4c5f12\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"6d6ee0620b10ea54\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/breadcrumbs/Breadcrumbs.js\":\"49677e8af8eb108e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"14110dec85dd8b67\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"e050654259ab93fb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/breadcrumbs/index.js\":\"c50b9dd2ab6c9d46\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"aa24ff522f7753d8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/character-counter/CharacterCountItem.js\":\"c163575d57cfb6aa\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/character-counter/ProfilePropertyEditor.js\":\"a4f0b7590432ecfb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/character-counter/actions.js\":\"8b24ad8a98cf3be3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/character-counter/blockType.js\":\"83e48fa82bdc9b7d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/character-counter/charCount.js\":\"6c8c34582f15c92b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/character-counter/dataExtension.js\":\"2fb3c8d625453627\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/character-counter/index.js\":\"3877a77c2916c265\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/character-counter/profiles.js\":\"62f41f17f0d3503e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/character-counter/properties.js\":\"94d4097186d48c1e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/character-counter/subtree.js\":\"0383b661a9460d97\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/character-counter/textCounts.js\":\"9259753904977fe7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/colemak-keybindings/index.js\":\"6626baf17d5a1a60\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/command-palette/CommandPalette.js\":\"e9bf89fc4a6e5f62\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/command-palette/HeaderItem.js\":\"e7e4fddaf35e1545\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/command-palette/context.js\":\"d4d089cb44d15bd1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/command-palette/index.js\":\"74b9f877dd37553a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/command-palette/selection.js\":\"34e4835ce4e9f8b8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/command-palette/toggleStore.js\":\"579eee07a0144177\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/command-palette/useCommandPaletteActions.js\":\"ef3409278a7a23f5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/contributors/ContributorBadges.js\":\"2be0051b96ea460e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/contributors/ProfilePicture.js\":\"1e6f2f79d0484391\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/contributors/author.js\":\"caa6ef5d01ded66e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/contributors/codeMirrorExtensions.js\":\"c5b3f116f906cefe\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/contributors/dataExtension.js\":\"bbd75dc59ab224ec\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/contributors/index.js\":\"b747a06b0402ebe8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/contributors/mentionAutocomplete.js\":\"15276229a5dcae0c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/contributors/processor.js\":\"91b6d63684f189b4\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/contributors/profiles.js\":\"3ff85af31dc9e723\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/contributors/queries.js\":\"2e54e6eedbc44af8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/contributors/schema.js\":\"4dd7a7dba0cfdfb3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/contributors/useCommentAuthor.js\":\"ac4051cf000e90b0\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"1795b8bbccff2b93\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/cursor-follows-scroll/followOrigin.js\":\"015764a9756aad75\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/cursor-follows-scroll/index.js\":\"c7561e9cac1d5273\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"c422ddffc7290dce\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"1dec3bd44d0a4891\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/CalendarGrid.js\":\"e7b3b7bf3deb8880\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/DailyNotePicker.js\":\"8f826dc18208c953\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"84d5f9f6218f22a5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/DateNavDecorator.js\":\"97ccd837b01a9f6f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/DateScrubOverlay.js\":\"da86ff3a746574ac\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/DayPropertyControl.js\":\"ef60abff14df37cf\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/DayValueReferenceControl.js\":\"19ad83aabada8a19\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/HeaderItem.js\":\"ae4dcd6816864191\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/ReschedulePicker.js\":\"0b0d8556e650c953\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/SpreadDatesDialog.js\":\"ff82cfe2c60559d9\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/actions.js\":\"ddb48f031604322a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/blockDateAdapter.js\":\"0ccd807053ee7c55\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/calendar.js\":\"d557ceeb443012ec\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/dailyNotes.js\":\"1c3d7960a6f5f6b1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/dataExtension.js\":\"721a3b91fff6be0b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/dateScrubActions.js\":\"6bdae7eeb6bd897d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/dateScrubGesture.js\":\"5689f18e0bfd149a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/dateScrubGestureActions.js\":\"1342cd2d2d4f80d1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/dateScrubRecognizer.js\":\"ceb63998d24b8723\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/dayProperty.js\":\"a587790a9a63dba4\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"59b87b96d60e15b7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/deletionGuard.js\":\"57e3a69cca30b0fe\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/dueQuery.js\":\"854e67df2ae9c7f8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/index.js\":\"5f9352d8426e35b3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/landing.js\":\"46ab26da1ce96bca\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/localSchema.js\":\"4765d2d3793d4996\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/referenceDateAdapter.js\":\"59df0f42e3acab68\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/rescheduleAction.js\":\"48f1d7637e749eb7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/schema.js\":\"fa23c0c29d7ec473\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/spreadBlockDates.js\":\"0d424daa68cc37fc\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/spreadDatesAction.js\":\"e0b90e98b9572b93\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/today.js\":\"490383db504c78ee\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"16ff1d581a1f5263\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"8abf99c8cd7dba17\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/data-integrity/audit.js\":\"628a71bd5b8ada55\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/data-integrity/auditAction.js\":\"b94bfdcdfd8860eb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/data-integrity/auditRanges.js\":\"8e45964649d0b8f9\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/data-integrity/diagnosticsSource.js\":\"4a9aaa787122c6c2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/data-integrity/divergenceScan.js\":\"992edd8cdaddca71\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/data-integrity/index.js\":\"b709a663d50a3615\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/data-integrity/propertyChildrenChecks.js\":\"dfc5b6f328aa4bcc\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/data-integrity/referencesMirror.js\":\"a46ce2c827f95a31\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/data-integrity/rowJson.js\":\"5edd923a5ab09655\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/data-integrity/schedule.js\":\"f4bc6504aa636679\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/data-integrity/store.js\":\"67a256d522653cec\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-maintenance/action.js\":\"c522fc0eaea7344a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-maintenance/index.js\":\"fb3216f467b57185\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-maintenance/plugin.js\":\"66a50145f349e62b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"05c6392414da610e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-mirror/actions.js\":\"3692bb67038aada8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-mirror/changeMarker.js\":\"2872b779eeac23e7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-mirror/diagnostics.js\":\"de7d2bd093adebd6\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-mirror/fileSystemAccess.js\":\"dabc33e7a27c925e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-mirror/filenames.js\":\"9ce58742c238fcb6\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-mirror/index.js\":\"ac2ea61a1c05c8c8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-mirror/mirror.js\":\"21d73b665026b482\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-mirror/runLock.js\":\"6e0bd86dbe24a61d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-mirror/runtimeHealth.js\":\"f29e45520886c993\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-mirror/schedule.js\":\"fc36f55f00ffe096\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-mirror/store.js\":\"0a60879f8ab1d13e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/default-themes/index.js\":\"085f7b63e3db6386\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/default-themes/themes.js\":\"2422978001adaf96\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/diagnostics/facet.js\":\"c384df24b2c67b8c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/diagnostics/useDiagnostics.js\":\"9184264bf3cbf0f6\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extension-prompts/dismissals.js\":\"193fed5745b0dcc2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extension-prompts/index.js\":\"06fafe9bf36d1423\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extension-prompts/status.js\":\"2fbe5906b2949ae8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extension-prompts/store.js\":\"40b07095f09f76e1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"dde3ed4fe6c444f4\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extensions-settings/ExtensionsSettings.js\":\"2709e44ac90a5ffb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extensions-settings/actions.js\":\"e38011c333e44087\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extensions-settings/config.js\":\"b1eae80a59f81f4c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extensions-settings/dataExtension.js\":\"537defe3889bad64\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extensions-settings/effect.js\":\"2e6f6d714cca27f1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extensions-settings/index.js\":\"b1e0a27c3824ffb4\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extensions-settings/propertyEditorOverride.js\":\"0f14ca828dbe003e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extensions-settings/useToggleTree.js\":\"ba76d42a4822f851\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extract-type/ExtractTypeDialog.js\":\"93648b2683a25e81\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"93b116cd331d5136\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extract-type/PropertyShapePicker.js\":\"8943869f0a78136d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extract-type/action.js\":\"8b1d03e3e94b1286\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extract-type/index.js\":\"5d8f6c553987fa9c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/find-replace/FindReplaceDialog.js\":\"51627a0059fec6d6\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/find-replace/HeaderItem.js\":\"e1ff2a44d340dc57\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/find-replace/dataExtension.js\":\"e84347d7841eb7a5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/find-replace/index.js\":\"9a38e570e726e986\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/find-replace/search.js\":\"38f37a1181a952d4\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/find-replace/toggleStore.js\":\"85eae3ad32f056af\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/LocationPropertyEditor.js\":\"208d3a9f55da5ca2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/MapView.js\":\"3af5f04d241eb120\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/blockTypes.js\":\"bc85f66caf5f9554\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/codeMirrorExtensions.js\":\"beae2283483c4375\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/createOrFindPlace.js\":\"6fee51725728b3d7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/currentLocation.js\":\"656beca33c8263e8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/dataExtension.js\":\"a1074d08e04ef726\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/geoContentDecorator.js\":\"1362d5f3c5728747\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/googlePlacesClient.js\":\"8e04e75ce3ca902f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/index.js\":\"1a6ef26fd8a33f7a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/locationsPage.js\":\"27aee8ad23128f99\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/mapViewport.js\":\"098749d50ed00f03\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/pickCurrentLocation.js\":\"89b6f9037ac8d15f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/placeAutocomplete.js\":\"416e6a55b6baee14\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/placeNameCollision.js\":\"c15265f9fe185e29\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/properties.js\":\"d5f8c77e55ac9c77\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/propertyEditorOverrides.js\":\"e03c167eb791abcd\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/query.js\":\"57cf0ffc2811677d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/usePlaceSearch.js\":\"01f666dcbabbdf6f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"0345171a7f563111\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"29e63f4a8f51557a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"57534fbabb06cc8f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/grouped-backlinks/config.js\":\"d63e2c9cfe11f3b3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/grouped-backlinks/dataExtension.js\":\"1b57e609d4346a71\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/grouped-backlinks/facet.js\":\"15cbc2970f206e57\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/grouped-backlinks/grouping.js\":\"382933427c2fcece\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/grouped-backlinks/index.js\":\"d782ae9d117f8e13\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"616b22ddc79ef2ba\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/grouped-backlinks/query.js\":\"2ceacc7cf3711992\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/grouped-backlinks/resolveConfig.js\":\"0b5c94efab32009e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"7e7fc418b28da867\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"c2f0ff3358ea1ae0\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/html-document/HtmlDocumentContent.js\":\"432ce2dd56465c37\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/html-document/HtmlFrame.js\":\"3bc7a39bf098bc7c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/html-document/actions.js\":\"36badabc5d5c6b67\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/html-document/blockType.js\":\"7fdffbb49bab9985\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/html-document/confirmRunScripts.js\":\"8f9276df3b63ab37\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/html-document/dataExtension.js\":\"97851dd6cc4b9cb2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/html-document/frameAnnotations.js\":\"b88e2c096af56367\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/html-document/frameDocument.js\":\"079a5fefada35075\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/html-document/frameTheme.js\":\"70b2a8e2facbf9dc\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/html-document/index.js\":\"fb125e0ece28f43f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/html-document/scriptConsent.js\":\"27f4214204c60e71\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/html-document/sourceMap.js\":\"c304930f505c2dcb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/html-document/useDocumentScripts.js\":\"04559b065b88a032\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/interaction-metrics/index.js\":\"10a6112dcfdff5cc\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/interaction-metrics/record.js\":\"7d042e1652eedef2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/interaction-metrics/recordStore.js\":\"45beae883c55b000\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/interaction-metrics/responsiveness.js\":\"fda83bf3097d2dcf\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/interaction-metrics/schedule.js\":\"741e74e9770db081\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/interaction-metrics/sessionContext.js\":\"3a6d04ed6a921a9a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"9b62d90d0b3ec054\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"313146f2d88c4eda\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/keybindings-settings/actions.js\":\"edae39900a55ccf9\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/keybindings-settings/config.js\":\"6a6589c5d29dae3a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/keybindings-settings/dataExtension.js\":\"10f96951bc11e309\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/keybindings-settings/effect.js\":\"e6bcaada07abc035\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/keybindings-settings/index.js\":\"72f35947723b2614\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/keybindings-settings/keyCapture.js\":\"d0b1604c857b4865\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/keybindings-settings/overrideStore.js\":\"321270e540d9de6a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"6012f213f6945153\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/left-sidebar/HeaderItem.js\":\"b63ea40a100511b4\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/left-sidebar/LeftSidebar.js\":\"3f7bb7c1fa739044\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/left-sidebar/actions.js\":\"7e0861d175614575\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/left-sidebar/facet.js\":\"333a5c01da9f1ba0\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/left-sidebar/index.js\":\"2e4fbd199b15b636\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/left-sidebar/shortcuts.js\":\"f21dc756b68178bf\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/left-sidebar/toggleStore.js\":\"de7555a7c024e358\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/merge-blocks/MergePicker.js\":\"dc924a2bf7e431c7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/merge-blocks/index.js\":\"fd63c3f5ffa9f398\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/merge-blocks/mergeAction.js\":\"335e747e762fdc47\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/merge-blocks/strategy.js\":\"9d97eee137612abe\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/mobile-bottom-nav/Button.js\":\"ce053d5f0a388122\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"96fe06157b960e04\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/mobile-bottom-nav/defaultItems.js\":\"8626d295e1ee4abb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/mobile-bottom-nav/facet.js\":\"800a3860861b4bb3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/mobile-bottom-nav/index.js\":\"3637afe8768d4fbb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"3675cb0d7650f291\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/mobile-keyboard-toolbar/actions.js\":\"bb6e60313826e9bb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"14c31f6f88b5d258\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/mobile-keyboard-toolbar/facet.js\":\"1b63d38da4ee677b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/mobile-keyboard-toolbar/index.js\":\"6e8036f0c06773e4\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/move-blocks/MoveDestinationPicker.js\":\"982227e30ea13998\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/move-blocks/blockSubtreeMembership.js\":\"eab9bbba76249cad\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/move-blocks/contextMenuItem.js\":\"706ab4db29c282d6\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/move-blocks/index.js\":\"9465bfe4a5ffd888\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/move-blocks/moveAction.js\":\"8b103ee1dbef626f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/move-blocks/moveBlocks.js\":\"72c3035a2a94bdc7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/move-blocks/selectionAfterMove.js\":\"89523f388937c361\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/onboarding/TutorialBanner.js\":\"d35bed16c87fe445\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/onboarding/action.js\":\"7acadfa962637696\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/onboarding/bannerDismissal.js\":\"484febdbd5dc7f72\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/onboarding/documents/cheatSheet.js\":\"5cd9703429389ed0\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/onboarding/index.js\":\"17e15fa2f56faa7f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/onboarding/keys.js\":\"68eaa8dbb793971b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/onboarding/landing.js\":\"6cced062777bbf7f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/onboarding/outline.js\":\"7e7e604e6424e742\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/onboarding/seed.js\":\"dc10021633ad2a9a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/perf-monitor/PerfTrendDialog.js\":\"5be6687b4ad2bd5b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/perf-monitor/analyze.js\":\"6f95522c55a8b63b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/perf-monitor/diagnosticsSource.js\":\"9f296205eeff8048\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/perf-monitor/index.js\":\"6e57c24ed1580e6d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/perf-monitor/load.js\":\"039855d0b352f2f1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/perf-monitor/monitorRun.js\":\"3671a5bccb11665b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/perf-monitor/schedule.js\":\"fe82833a201ac675\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/perf-monitor/series.js\":\"32211bc41ae30042\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/perf-monitor/store.js\":\"aab7d8b2cad7fdb7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/perf-monitor/trendAction.js\":\"7d6a659fc63dff12\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/perf-monitor/verdict.js\":\"98bc008340de2671\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/plain-outliner/clickToEditAction.js\":\"1f3ca545d2fec1da\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/plain-outliner/index.js\":\"b154019393780947\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/plain-outliner/interactions.js\":\"7256368cdda8fd7f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"3483da51d18a5aa7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/properties-migration/MigrationGate.js\":\"827a7f8946c8bb19\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/properties-migration/MigrationGateDialog.js\":\"7ccc824cf6aefc0d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/properties-migration/action.js\":\"e712bcbdf8f7ab65\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/properties-migration/index.js\":\"80e44f059d9bb776\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/properties-migration/localRunMessage.js\":\"f67c987566c1eb0b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/properties-migration/plugin.js\":\"46db2b6852ee36d3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/properties-migration/progressReport.js\":\"d4c0723d40e50e0e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/properties-migration/sweepProgress.js\":\"663188de26147e64\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/property-rows/FieldRowRenderer.js\":\"ba2982ba1c0965c3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/property-rows/ValueRowRenderer.js\":\"6cba7d88d15c1e8a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/property-rows/actions.js\":\"992578b35e9811dc\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/property-rows/autocomplete.js\":\"94535aded4cfadc7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/property-rows/fieldRow.js\":\"5a76fb913070faad\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/property-rows/index.js\":\"00d82a078bc7a369\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/property-rows/referenceWarning.js\":\"0c912d5b73f126aa\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/property-rows/valueAutocomplete.js\":\"3e68a001a28ab93e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/property-rows/valueSchema.js\":\"5ef0543ea63796d3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/quick-find/HeaderItem.js\":\"bfd4bbda1e253ef1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/quick-find/QuickFind.js\":\"c0d052e55a679120\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/quick-find/index.js\":\"f53681c2ebd0cebe\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/quick-find/recents.js\":\"1fe7e273be6974db\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/quick-find/resultItems.js\":\"2d4715b6abe5e4e4\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/quick-find/selection.js\":\"84aca5b8a21f4772\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/quick-find/toggleStore.js\":\"0340dee4d43aabb8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/recents/HeaderItem.js\":\"4d98d75fe473ac9f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/recents/RecentsPageBlockRenderer.js\":\"13042e8e1347fc21\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/recents/grouping.js\":\"b4b810dcd0df012c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/recents/index.js\":\"4c853a6912f2dbfa\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/recents/target.js\":\"3bfb3af53950bb0b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/codeMirrorExtensions.js\":\"9c03aa75c869394b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/contentPrefill.js\":\"c8d1e6787f1a64d2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/dataExtension.js\":\"cf47e9cc37195043\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/index.js\":\"668eb147a4a4d0d5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"a230e1aee3425c96\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/invalidation.js\":\"ca2e0fb05a80c336\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/localSchema.js\":\"4af9966ef431e35e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/markdown/blockrefs/index.js\":\"b35a3b057d87e8b5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"2620d996c91b653b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/markdown/index.js\":\"1ddb6f4b6b3aed5d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/markdown/referenceNode.js\":\"f83df495c232b50f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/markdown/remark-reference-occurrences.js\":\"d5f60b376bcb0bad\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"98f9a97a4038c78d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/markdown/wikilinks/index.js\":\"9d147b4067d4b490\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"e270ef5e95851721\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"3c425a1c3fe0b40f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/mergeRetargetProcessor.js\":\"0306c48c53b4006c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/parseFence.js\":\"4e68a6e7dde0ca50\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/referenceParser.js\":\"8e3e7c2020c74a2b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/referenceProjection.js\":\"943142784395e422\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/referencesProcessor.js\":\"0b5a8c88b9c1f87c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/renameProcessor.js\":\"18f8ea89aa6f5167\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/spanReplacement.js\":\"52c6f6a47397bc5c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/rich-paste/htmlToOutline.js\":\"7b3d0ba2bef53cd3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/rich-paste/index.js\":\"abd857b2058efd81\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/rich-paste/normalizeClipboardDom.js\":\"bb36e01132d5febc\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/rich-paste/pasteDecision.js\":\"f3f9dd7c28cb2448\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/action.js\":\"cec154fbc54876a8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/blockIds.js\":\"ee9908bb369c36eb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/content.js\":\"2c00169b5c28e566\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/effect.js\":\"b2791aaa7ac9147d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/ids.js\":\"5b30238735b7ac16\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/import.js\":\"471ab24255314129\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/index.js\":\"c530df8c52438e0a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/plan.js\":\"08c16afeb0eae4e1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/plugin.js\":\"bbc2b23adc9b1250\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/promotion.js\":\"1b816bdde6b4eec4\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/properties.js\":\"d8e3a7854dd3b590\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/references.js\":\"cc3772ee51901611\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/report.js\":\"7db24245bd854067\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/roamMemo.js\":\"4a4c9588be9e3c26\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/runtime.js\":\"a0ae0279898cc103\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/schemaReconciliation.js\":\"55a861b3f15ad0da\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/srsMarkers.js\":\"52d665e23a05ff92\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/todo.js\":\"6ca372a66dc6c786\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/typeCandidates.js\":\"dcb06c913ad88e05\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/types.js\":\"ba5d9ecaa63dc2ae\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/search-health/index.js\":\"d6097852fe318689\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/search-health/store.js\":\"977874070a0ea1ef\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/shortcut-help/HeaderItem.js\":\"b68453977a49176c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"7eda7a73a2faffe2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/shortcut-help/index.js\":\"b0a75b7f92cca39f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/shortcut-help/model.js\":\"f8e61e862b1f3847\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/shortcut-help/toggleStore.js\":\"1da1a0dbf360e3e8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/shortcut-help/useKeyInspector.js\":\"e3be1b5984d361d1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"7d7a5f36d5a8412d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/spatial-navigation/ShellDecorator.js\":\"7d264002db64128b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/spatial-navigation/actions.js\":\"db20d4db8c91c167\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/spatial-navigation/exclusionsFacet.js\":\"c122f985123e74a8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/spatial-navigation/index.js\":\"a3910c1a0cfb8f46\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/spatial-navigation/shell.js\":\"7fe0b976558e1818\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/spatial-navigation/surface.js\":\"11da8c1c410571f8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/spatial-navigation/walker.js\":\"8315ee57ee2c42c4\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-rescheduling/RescheduleToast.js\":\"283c42d151934a70\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-rescheduling/dataExtension.js\":\"11d831bb2a177952\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-rescheduling/index.js\":\"9633cb6e781409a7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-rescheduling/indicator.js\":\"08cb82c95af181a8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-rescheduling/moveSrsState.js\":\"0a987756ce210196\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"6db8a2442fc9668c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-rescheduling/scheduler.js\":\"2163fcaf9c467dcd\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-rescheduling/schema.js\":\"7196b78d16a08963\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"842394660dfa1d1c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-rescheduling/srsClipboard.js\":\"7e65c05cbe0f8caf\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"c69703da68fec3a9\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/DailyNoteReviewHint.js\":\"98b4d8c6c1c24e24\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/DeckPicker.js\":\"744396bb0382f025\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/ReviewControls.js\":\"f0d36c76e59c445b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/ReviewDeckRenderer.js\":\"913aba7b14d8f945\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/ReviewSession.js\":\"6f9fe7ad77d9018d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/actions.js\":\"fe71dbd6ecb03148\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/archive.js\":\"1a848145bbf6a9d8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/dataExtension.js\":\"0dec391c873a433a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/deck.js\":\"e7e7d28951f1893b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/dueQuery.js\":\"33dfa734a2789e4a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/gradeDecision.js\":\"b1323c43dcb54505\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/index.js\":\"9d6ba3d8bfd1f761\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/keyHints.js\":\"0464e13264465e26\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/reviewCardLayout.js\":\"cc1d93d4eb168263\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/reviewProgress.js\":\"e61da9b0d640ca06\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/schema.js\":\"503e1db5c1036e11\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/useDueCards.js\":\"410ab4119a54bb84\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/startup-metrics/index.js\":\"7afed6a31dc3ee5a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/startup-metrics/record.js\":\"c964750c5b3020fe\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/storage-persistence/index.js\":\"083afaaa704ece7c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/storage-persistence/persistenceStatus.js\":\"8040f32400a0679c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/storage-persistence/requestAction.js\":\"0e097b20be9d09cb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/supertags/TypeChipsDecorator.js\":\"0ed57728ff2fd9e5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/supertags/codeMirrorExtensions.js\":\"8ad84c0b3bba8e44\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/supertags/index.js\":\"b6a13f77900a3cc8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/supertags/typeAutocomplete.js\":\"3ca8692155c8f792\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"97d8648ca9260b60\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/swipe-quick-actions/actions.js\":\"b78f7bcbb74a1a80\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/swipe-quick-actions/anchor.js\":\"81718fed4de471c3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/swipe-quick-actions/events.js\":\"b9ed344b47a85c5d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/swipe-quick-actions/gestureActions.js\":\"472c1ddfd1c83c98\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/swipe-quick-actions/index.js\":\"be2a402f93f63d81\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"0b6598ffb02d63a7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/sync-metrics/collect.js\":\"3bd77efdb8e7105d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/sync-metrics/index.js\":\"c09291eb46219273\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/sync-metrics/record.js\":\"49ac44830ecc2809\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/system-status/RejectionDialog.js\":\"b9c9c4b20816069a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/system-status/SystemStatusHeaderItem.js\":\"629878b8d3a1eeb7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/system-status/index.js\":\"c8fcf93d3db14303\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/system-status/model.js\":\"a8130823be2b040a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/system-status/queueCounts.js\":\"1d9d9e35043194b2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/system-status/rejectedHelpers.js\":\"4aace80535f521e3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/system-status/rematerializeAction.js\":\"cd6c0b1d8ccf7419\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/system-status/useHysteresis.js\":\"fcaf70f695a94349\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/ColumnHeaders.js\":\"6215834ce540803b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/QueryUi.js\":\"952744a66d7d0367\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/TableLayout.js\":\"93901fd15a071782\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/actions.js\":\"ff488a6e8ebe9f7d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/cellEdits.js\":\"8ce71c9bf89a5b16\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/childrenViews.js\":\"c7e3dbe2da5e119d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/columns.js\":\"3538e781c718a820\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/controller.js\":\"3debff1d8734a340\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/convert.js\":\"384e640134d478ce\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/dataExtension.js\":\"5c85ea009ebeae44\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/index.js\":\"0d260c41ed80e1db\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/keys.js\":\"cf903e7781ad80e1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/model.js\":\"37be38d650ac1629\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/query/QueryText.js\":\"4da5fa552b644551\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/query/backfill.js\":\"07fcda5168e81875\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/query/completion.js\":\"cdc1e62aede7f26a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/query/format.js\":\"a9703a2a4d420155\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/query/parse.js\":\"8eefc6d948fccfb6\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/query/queryValue.js\":\"f0e523f141399321\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/query/registrations.js\":\"b94fa99b6892d9a0\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/query/source.js\":\"c7b94d959e3e07d9\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/registry.js\":\"dc1867e65f22aeb3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/rowGutter.js\":\"b28501b25150d4af\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/rowVerbs.js\":\"da78e167d8cfa998\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/schema.js\":\"1b6ac9d01c51a19c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/sort.js\":\"e40c91112bc4992c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/theme-toggle/effect.js\":\"01e9cc2af721bc6a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/theme-toggle/index.js\":\"174938501dec5b89\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/theme-toggle/theme.js\":\"fafe409595a5769e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/todo/actions.js\":\"8a3e49cafb1935c2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/todo/dataExtension.js\":\"6095f3019fbd83c9\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/todo/index.js\":\"0c61c6a0e6b39460\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/todo/schema.js\":\"19d676e19a8a2705\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/touch-selection/TouchSelectionLayer.js\":\"358e79124c5197b5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/touch-selection/actions.js\":\"8373f8ef38d326b8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/touch-selection/defaultItems.js\":\"6d515cdc47e6768c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/touch-selection/facet.js\":\"f62d660c5c2a12ad\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/touch-selection/holdRecognizer.js\":\"716c0445b3a30417\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/touch-selection/index.js\":\"abe872096e5273db\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/update-indicator/UpdateIndicator.js\":\"62294ad85c3f2ae9\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/update-indicator/index.js\":\"9ef86ebee46b2685\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/update-indicator/loadTimes.js\":\"a6c095440f271b57\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/video-player/VideoNotesRenderer.js\":\"80e7550526e329f9\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/video-player/VideoPlayerRenderer.js\":\"744ff289b2165fa2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/video-player/VideoTimeStamp.js\":\"6195ecfae85cca2f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/video-player/actions.js\":\"5df8a4870494dab9\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/video-player/index.js\":\"210de6dc72ef1912\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/video-player/markdown.js\":\"f1639d85a3543799\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/video-player/notes.js\":\"72a1e4fb87c28288\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/video-player/registry.js\":\"5921c47a1152093d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/video-player/remark-timestamps.js\":\"54e5296c0519e7dd\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/video-player/view.js\":\"ba14540506fedc52\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/vim-link-hints/LinkHints.js\":\"1b4c18fd7fa43eab\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/vim-link-hints/index.js\":\"67859734a0ab8c69\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/vim-link-hints/model.js\":\"4332a9e99edf10ff\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/vim-link-hints/settings.js\":\"7fd2299e013b6f48\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/vim-normal-mode/actions.js\":\"a5d1eb6d613b6da4\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/vim-normal-mode/index.js\":\"b952e02528e3784d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/vim-normal-mode/interactions.js\":\"23ef8d1f5c4e93c8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/workspace-header/index.js\":\"b3843c0d846a7f44\",\"/knowledge-medium/pr-preview/pr-1942/src/registerServiceWorker.js\":\"93a0ce9f5703ac43\",\"/knowledge-medium/pr-preview/pr-1942/src/requestPersistentStorage.js\":\"6a2b8ddb8501e0f6\",\"/knowledge-medium/pr-preview/pr-1942/src/services/authRequestDeadline.js\":\"bae6451380819635\",\"/knowledge-medium/pr-preview/pr-1942/src/services/authStorage.js\":\"c5c49f7777e3e7ae\",\"/knowledge-medium/pr-preview/pr-1942/src/services/powersync.js\":\"233ea84ed45fda92\",\"/knowledge-medium/pr-preview/pr-1942/src/services/supabase.js\":\"65eb86bdafac5265\",\"/knowledge-medium/pr-preview/pr-1942/src/services/uploadErrorClassifier.js\":\"7efeabcd66b1f344\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/ActiveContexts.js\":\"2e712a7a7d415e6e\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/HotkeyReconciler.js\":\"089be7dcfb072961\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/WipeLocalDataDialog.js\":\"f06e8a6e204805ff\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/actionDispatch.js\":\"ee989ed5b143a1d3\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/actionKeyHints.js\":\"26483dbd012a8724\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/actionRefItems.js\":\"baca0e84b370d0fd\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/applyKeybindingOverrides.js\":\"108897203eda6d25\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/blockActions.js\":\"302334abb493266d\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/blockMergeGesture.js\":\"94aa85c5f96924ac\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/canonicalizeChord.js\":\"0366c12d653f76d6\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/defaultContexts.js\":\"4e24b45f7c4fe7ee\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/defaultShortcuts.js\":\"775a4aaad9e917b0\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/effectiveActions.js\":\"65edaefbff5c52ba\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/formatChord.js\":\"9e1f188ef6c07a5d\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/gestureAction.js\":\"ffa95d9624f76a95\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/gestureBinding.js\":\"7dfb9418b6869385\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/holdRegistry.js\":\"69846c610bf50363\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/keybindingConflicts.js\":\"97afbd1a5edebf54\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/keybindingOverrides.js\":\"3a4758cd60f5a363\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/pointerAction.js\":\"bae243ce3d7e70e8\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/resolve.js\":\"dc86c45ba5e3a217\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/runAction.js\":\"b6c33ad826ecd446\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/sequenceMatcher.js\":\"d262254549619443\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/types.js\":\"460b659e85844cf5\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/useActionContext.js\":\"73d0fa2113a3dc3a\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/useActionDiscovery.js\":\"4b8d12f2bc447c14\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/utils.js\":\"9575afb03e7bcbf7\",\"/knowledge-medium/pr-preview/pr-1942/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1942/src/sw/bootStore.js\":\"6f53f79ef18eeafb\",\"/knowledge-medium/pr-preview/pr-1942/src/sw/previewDatabases.js\":\"a780ae9f1878be46\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/byteTransform.js\":\"e60404b02de243bd\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/attachmentCleaner.js\":\"f385a98aa094dbb2\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/bundle/attachmentParts.js\":\"9a2b68f6d08bce38\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/bundle/bundleParts.js\":\"afb7aada8ca0ea87\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/bundle/bundleRecord.js\":\"2d87a3908fab5f53\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/bundle/manifest.js\":\"21757a2257f51a53\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/bundle/takeBundle.js\":\"0b9ceea958148b13\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/bundle/verifyBundle.js\":\"4ccdaf1045e88842\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/cleaningStage.js\":\"f4fa04fb7e03a1e9\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/conversionKey.js\":\"8caae3ed23517847\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/conversionServer.js\":\"d08b9d13fec90139\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/flip.js\":\"79a934faf03dbb3e\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/flipAttempts.js\":\"e8a7d81f17316285\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/pages.js\":\"dda5dd89901b599a\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/preflight.js\":\"fab0459e2a7f42a9\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/reseal.js\":\"f18f22d7fa573b0a\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/runConversion.js\":\"79ed96851e2932d0\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/runLock.js\":\"0c5d0a2bf1bb43fa\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/sealing.js\":\"27d6b51f58663d51\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/sealingStage.js\":\"de0286bdd1a88108\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/stage.js\":\"b754ba3aeb767eb3\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/verifyReseal.js\":\"aab1312c85f35d05\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/crypto/aad.js\":\"8847d2a4a13e1a56\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/crypto/aead.js\":\"26fa317a344e563b\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/crypto/base32.js\":\"7bdad952db17bb13\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/crypto/base64url.js\":\"bdbecc4b7a055b77\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/crypto/binaryEnvelope.js\":\"4ded72548cab4a72\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/crypto/byteAead.js\":\"4a847d50fa03f679\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/crypto/canary.js\":\"59630a58d74f646e\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/crypto/contentHash.js\":\"e9585de083036343\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/crypto/contentKey.js\":\"c0b93020550fbc83\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/crypto/derivedIdNamespace.js\":\"8960ce05ace19577\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/crypto/envelope.js\":\"be4c4d845244cf87\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/crypto/hex.js\":\"18998d8e9ee26377\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/crypto/sha256Hex.js\":\"33a61448f1dfac02\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/crypto/workspaceKey.js\":\"e6d844574f25bd45\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/keys/conversionState.js\":\"8dfd20fbbaaacd60\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/keys/flows/createEncryptedWorkspace.js\":\"4563f1cf0fb35a45\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/keys/flows/pastedKey.js\":\"76560309487f220d\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"02daec5d3eff3ae0\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/keys/flows/upgradeWorkspacePin.js\":\"04f22f2fa7cbe1b7\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/keys/keyStore.js\":\"830660b9430d6863\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/keys/mintWorkspaceKey.js\":\"baa3b9b645c24202\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/keys/modePin.js\":\"540849c660c1c326\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/keys/openWorkspaceKeys.js\":\"c26963ca2a21f1d0\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/keys/resolveWorkspaceEntry.js\":\"7da398e0247eb523\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/keys/resolver.js\":\"fa87e242c6082c1d\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/keys/workspaceAccess.js\":\"0cfe7207960e92a8\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/transform.js\":\"b4fdf41e523eec10\",\"/knowledge-medium/pr-preview/pr-1942/src/themeBootDefaults.js\":\"61ddee009be08c9b\",\"/knowledge-medium/pr-preview/pr-1942/src/types.js\":\"44c18920cecfdc3c\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/ClientLocalSettings.js\":\"c6cbcb784beb6b6a\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/abortableSleep.js\":\"7b36703dba11c956\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/array.js\":\"6d51a3b40ed5781e\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/backlinkAutocomplete.js\":\"f4d07e17a57bda29\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/blockCrumbs.js\":\"9e11ba1e65b6089b\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/blockrefAutocomplete.js\":\"7c09d1e90d80f71b\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/cadencedIdleJob.js\":\"eee46f3dcf5f37fe\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/callbackSet.js\":\"c355a3685f4ad4d9\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/clientId.js\":\"7aecfe334cc11ec8\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/codemirror.js\":\"1f82c26a9b16ac89\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/codemirrorCompletion.js\":\"4b93a5a9e434277e\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/copy.js\":\"9146f4d23f9eae36\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/dailyPage.js\":\"794c9c153c456d9e\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/dbForensics.js\":\"a7a851115caa3ec8\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/dbForensicsHooks.js\":\"bc200c57b343ef6d\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/deleteBlockThroughUi.js\":\"c43dbd0f9559fe1f\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/dialogs.js\":\"5951471421b7a3c1\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/dom.js\":\"308e9f91cb2c7a04\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/downloadBlob.js\":\"3f61c60493ae29a3\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/drawnWalk.js\":\"7ba876886331be9d\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/exportSqliteDb.js\":\"04fdcf47a3ccc103\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/fileSystemAccess.js\":\"3ca0634aaabed3ec\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/flipSlide.js\":\"194196e166507439\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/fnv1a.js\":\"90d79ac9c7d2d133\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/formatBytes.js\":\"3e63664958372c80\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/fuzzyRank.js\":\"3e6144350a4949c4\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/idbKeyedStore.js\":\"ae87d8a09e231a23\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/idleCallbackPolyfill.js\":\"fa7c4d8f0fa62c36\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/keyboardAwareScroll.js\":\"dbd08a4dc8fc2317\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/keyboardViewport.js\":\"023ba99fc3138453\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/lastWorkspace.js\":\"e2a217d5ec56e0f5\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/layoutColumns.js\":\"8e15becc5bfc563b\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/layoutSessionDom.js\":\"e521de0148c6c9a1\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/layoutSessionId.js\":\"1594bfe7c117458c\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/linkClickGestures.js\":\"b4e6d7570da07581\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/linkTargetAutocomplete.js\":\"f412a91b4a1ebf4f\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/localDbCorruption.js\":\"8c5bb645149194df\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/localDbRecovery.js\":\"d196c07076b07202\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/markdownParser.js\":\"75e290bb85890ad5\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/memoize.js\":\"01c354ba53e48d5e\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/nameFieldCommit.js\":\"4eeed5b069d87c6e\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/nameList.js\":\"568628bc94a2c710\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/navigation.js\":\"36514933d1d7ddb1\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/omnilinerNamespace.js\":\"2d83a5fe4f5057a3\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/opfsPageScan.js\":\"20e0393a388cff3b\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/panelClearance.js\":\"2519fdb8b2feefd9\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/panelHistory.js\":\"519babb395daf3c2\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/panelLanes.js\":\"cb613711b2688e6c\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/panelLayoutProjection.js\":\"d154286985e70cae\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/panelScrollAnchor.js\":\"a0f30aba08663fb6\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/panelUrlFlags.js\":\"423f1480b8641705\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/platform.js\":\"0e00e0dcbeee3918\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/pluralize.js\":\"ba768f633f21f01f\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/propertyCreation.js\":\"4a3ce8b8778f64da\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/propertyNavigation.js\":\"e3abfbea26f35aa3\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/propertyValueContext.js\":\"6d229dba220c746e\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/react.js\":\"b5924719dae5896f\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/relativeDate.js\":\"979899830c7aba4e\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/relativeTime.js\":\"243ffc0a637c9454\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/renderScope.js\":\"4be922392ede7dd0\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/resolvedThenable.js\":\"0473fc3279f87a84\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/routing.js\":\"2576b3d08124e20e\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/safeMode.js\":\"5beba820c7a00873\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/scheduleIdle.js\":\"24658cca391b3dd9\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/screenWakeLock.js\":\"931838cb8310b2c4\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/selection.js\":\"f4a3030ba2dec2df\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/softKeyboardGrab.js\":\"b7e42c94a64b3942\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/startupTimeline.js\":\"507e94fbd5fa7f66\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/state.js\":\"dc85dda1a474550e\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/string.js\":\"16aacb82e1017354\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/surfaceZoom.js\":\"46f2de3223d5a423\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/time.js\":\"e253f5ba2770c90c\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/toast.js\":\"31aa2e4bcd8f28be\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/toggleStore.js\":\"28b1c342eeeaebf4\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/untilStopped.js\":\"95ebbef10fad03ba\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/userActivity.js\":\"e90fb2b75c562128\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/viewTransition.js\":\"e1ae8a13911b1f66\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/viewport.js\":\"a1752e3bfe7a74ac\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/webLock.js\":\"58cff0654abdbd61\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/workspaceRecovery.js\":\"66852a67ba8fd8f6\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/workspaceSnapshotStore.js\":\"1087fbf8c12147f4\",\"/knowledge-medium/pr-preview/pr-1942/src/vendor/react-compiler-runtime.js\":\"2542df8e8019e83a\",\"/knowledge-medium/pr-preview/pr-1942/src/vendor/react-dom-client.js\":\"05909aba1fde8939\",\"/knowledge-medium/pr-preview/pr-1942/src/vendor/react-dom-server-edge.js\":\"14fee020a0888a1a\",\"/knowledge-medium/pr-preview/pr-1942/src/vendor/react-dom-server.js\":\"0a86a00b3e5c1027\",\"/knowledge-medium/pr-preview/pr-1942/src/vendor/react-dom-static-edge.js\":\"283b7ccd63df55b2\",\"/knowledge-medium/pr-preview/pr-1942/src/vendor/react-dom-static.js\":\"044263414843d6ed\",\"/knowledge-medium/pr-preview/pr-1942/src/vendor/react-dom-test-utils.js\":\"56878d5d9414d798\",\"/knowledge-medium/pr-preview/pr-1942/src/vendor/react-dom.js\":\"8ea46b6edf38c242\",\"/knowledge-medium/pr-preview/pr-1942/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1942/src/vendor/react-jsx-runtime.js\":\"79a9f460a4777757\",\"/knowledge-medium/pr-preview/pr-1942/src/vendor/react.js\":\"c4d9096d2f47099a\",\"/knowledge-medium/pr-preview/pr-1942/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1942/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1942/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

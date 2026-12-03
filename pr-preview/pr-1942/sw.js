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
		buildId: "ec1f719924e8-13c00b2e",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1942/\":\"3fc6e900b0262f8e\",\"/knowledge-medium/pr-preview/pr-1942/index.html\":\"3fc6e900b0262f8e\",\"/knowledge-medium/pr-preview/pr-1942/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1942/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1942/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1942/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1942/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1942/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1942/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1942/assets/FacadeVFS-OQ369DBz.js\":\"18cb6ec2c89d364c\",\"/knowledge-medium/pr-preview/pr-1942/assets/OPFSCoopSyncVFS-DQNxGuxL.js\":\"3e179ac14912cde0\",\"/knowledge-medium/pr-preview/pr-1942/assets/OPFSWriteAheadVFS-Do45OGd1.js\":\"d5471af48d2dc3a5\",\"/knowledge-medium/pr-preview/pr-1942/assets/wa-sqlite-Bz0p-eSw.js\":\"1b2b3cfb7169b248\",\"/knowledge-medium/pr-preview/pr-1942/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1942/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1942/assets/wa-sqlite-async-D4ma4kol.js\":\"b6c96e65e149fa9d\",\"/knowledge-medium/pr-preview/pr-1942/assets/worker-BkSre8CZ.js\":\"556818d1ed30fbc7\",\"/knowledge-medium/pr-preview/pr-1942/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1942/chunks/app-CcUbNNmd.js\":\"0a24b787a0e528fe\",\"/knowledge-medium/pr-preview/pr-1942/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1942/index.js\":\"8716fca773925525\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1942/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1942/assets/AccessHandlePoolVFS-CVaz1aD_.js\":\"49f69313df5ef0ce\",\"/knowledge-medium/pr-preview/pr-1942/assets/IDBBatchAtomicVFS-BEI3q2yN.js\":\"a1a6432d0b440fc6\",\"/knowledge-medium/pr-preview/pr-1942/assets/MemoryVFS-DJi8fdl_.js\":\"a4b79749db59ae8c\",\"/knowledge-medium/pr-preview/pr-1942/assets/SimpleOpfsFileSystem-DfuMUKUv.js\":\"4198937e3faf9d6c\",\"/knowledge-medium/pr-preview/pr-1942/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1942/assets/mc-wa-sqlite-WZ3PtZ_J.js\":\"97a3d718e10a9bbe\",\"/knowledge-medium/pr-preview/pr-1942/assets/mc-wa-sqlite-async-Ba7oKneS.js\":\"4efb648a10138ea9\",\"/knowledge-medium/pr-preview/pr-1942/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1942/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1942/chunks/AccessHandlePoolVFS-A083pZnw.js\":\"560063b3abb7a220\",\"/knowledge-medium/pr-preview/pr-1942/chunks/FacadeVFS-B9kmSwp6.js\":\"77dce66050747cb2\",\"/knowledge-medium/pr-preview/pr-1942/chunks/IDBBatchAtomicVFS-DmaMRxGp.js\":\"0d9c740a76327449\",\"/knowledge-medium/pr-preview/pr-1942/chunks/MemoryVFS-6zs0QexL.js\":\"e0c2a435e3bed8a6\",\"/knowledge-medium/pr-preview/pr-1942/chunks/OPFSCoopSyncVFS-gzVfrtCi.js\":\"b66e302e52ebe687\",\"/knowledge-medium/pr-preview/pr-1942/chunks/OPFSWriteAheadVFS-BRT9Y9fI.js\":\"de5a932005d12f92\",\"/knowledge-medium/pr-preview/pr-1942/chunks/Preview-v52XAsFO.js\":\"5adf57a4f1fe1aee\",\"/knowledge-medium/pr-preview/pr-1942/chunks/SimpleOpfsFileSystem-LZ-dNZQ7.js\":\"de146581d9d793b1\",\"/knowledge-medium/pr-preview/pr-1942/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1942/chunks/card-iBE5Vrp7.js\":\"db8cf6c23ec28463\",\"/knowledge-medium/pr-preview/pr-1942/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1942/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1942/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1942/chunks/dist-znVoYFz_.js\":\"63384e8ed0350996\",\"/knowledge-medium/pr-preview/pr-1942/chunks/freezeExtensionImports-CfOV2ZJI.js\":\"b868f38b941c2271\",\"/knowledge-medium/pr-preview/pr-1942/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1942/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1942/chunks/mc-wa-sqlite-CQCO-WcG.js\":\"8b410c5850eca5ba\",\"/knowledge-medium/pr-preview/pr-1942/chunks/mc-wa-sqlite-async-Dv0GHVg3.js\":\"4eeb03c6da4976d8\",\"/knowledge-medium/pr-preview/pr-1942/chunks/react-BE70h4GK.js\":\"3290cb5461b3d4cc\",\"/knowledge-medium/pr-preview/pr-1942/chunks/react-BpKYH4W6.js\":\"efbb2e92586fa08a\",\"/knowledge-medium/pr-preview/pr-1942/chunks/react-CEMBTDc5.js\":\"67ee01ecc1eae4e3\",\"/knowledge-medium/pr-preview/pr-1942/chunks/react-CMUzEsVx.js\":\"11ce4db09400d902\",\"/knowledge-medium/pr-preview/pr-1942/chunks/react-DEjY_hpT.js\":\"8752f8d943a1f4b7\",\"/knowledge-medium/pr-preview/pr-1942/chunks/react-DLQEPWX7.js\":\"f8cada1abd7ca472\",\"/knowledge-medium/pr-preview/pr-1942/chunks/react-DgNPJQLm.js\":\"2187223334ddb43e\",\"/knowledge-medium/pr-preview/pr-1942/chunks/react-V0rj0BQP.js\":\"5e88cc3857c1b2dc\",\"/knowledge-medium/pr-preview/pr-1942/chunks/react-dom-server-legacy.browser.production-gpSF9hjn.js\":\"7f10ed32fc384da1\",\"/knowledge-medium/pr-preview/pr-1942/chunks/react-dom-server.browser.production-Cx7R11WN.js\":\"69dbee04b0e2b744\",\"/knowledge-medium/pr-preview/pr-1942/chunks/react-dom-server.edge.production-MsDp1oKf.js\":\"2fc6be479901a3ca\",\"/knowledge-medium/pr-preview/pr-1942/chunks/server.browser-DWK063HZ.js\":\"cc872b6834e13d97\",\"/knowledge-medium/pr-preview/pr-1942/chunks/textarea-BDGQdsRd.js\":\"1c4f3c1cd2cc0f5e\",\"/knowledge-medium/pr-preview/pr-1942/chunks/ui-GgTG_MQd.js\":\"44e0c2f10054aa19\",\"/knowledge-medium/pr-preview/pr-1942/chunks/wa-sqlite-CYaYSidc.js\":\"016c6870745ac844\",\"/knowledge-medium/pr-preview/pr-1942/chunks/wa-sqlite-async-CGIPL5qg.js\":\"4280386fd3c0d66a\",\"/knowledge-medium/pr-preview/pr-1942/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1942/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1942/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1942/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1942/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1942/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1942/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1942/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1942/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1942/src/App.js\":\"a1439a67e0db3ba5\",\"/knowledge-medium/pr-preview/pr-1942/src/appUpdate.js\":\"28c03b5dcb65d7f2\",\"/knowledge-medium/pr-preview/pr-1942/src/appVersion.js\":\"25f57eec38444f41\",\"/knowledge-medium/pr-preview/pr-1942/src/bootstrap/initialLayout.js\":\"35a48dc7fef31d58\",\"/knowledge-medium/pr-preview/pr-1942/src/bootstrap/openWorkspaceData.js\":\"d96a9952d4a78ac3\",\"/knowledge-medium/pr-preview/pr-1942/src/bootstrap/resolveWorkspace.js\":\"2a48614712ffa935\",\"/knowledge-medium/pr-preview/pr-1942/src/bootstrap/workspaceBootstrap.js\":\"a88e5f57fb92ee6e\",\"/knowledge-medium/pr-preview/pr-1942/src/components/BlockComponent.js\":\"1b731aaeedfcf212\",\"/knowledge-medium/pr-preview/pr-1942/src/components/BlockCrumbs.js\":\"096b5d086ab3ddca\",\"/knowledge-medium/pr-preview/pr-1942/src/components/BlockEditor.js\":\"913ade3534790d76\",\"/knowledge-medium/pr-preview/pr-1942/src/components/BlockLoadingPlaceholder.js\":\"7ac7db22482fc97e\",\"/knowledge-medium/pr-preview/pr-1942/src/components/BlockProperties.js\":\"e48c543418de2a01\",\"/knowledge-medium/pr-preview/pr-1942/src/components/BlockSearchPicker.js\":\"fee7f16e832e9c7b\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ConfirmBulkDeleteDialog.js\":\"86dd24c2c05e6495\",\"/knowledge-medium/pr-preview/pr-1942/src/components/DividerHandle.js\":\"323e653d6e6e9a01\",\"/knowledge-medium/pr-preview/pr-1942/src/components/DraftEditor.js\":\"4f42da400ba0b8aa\",\"/knowledge-medium/pr-preview/pr-1942/src/components/GutterPill.js\":\"7c7e7745fef7141c\",\"/knowledge-medium/pr-preview/pr-1942/src/components/Header.js\":\"6abf2378c9a56ac6\",\"/knowledge-medium/pr-preview/pr-1942/src/components/LazyBlockComponent.js\":\"810ad4f0109257c6\",\"/knowledge-medium/pr-preview/pr-1942/src/components/Login.js\":\"9f0df140546f25b6\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ZoomableSurface.js\":\"3ef735625130f852\",\"/knowledge-medium/pr-preview/pr-1942/src/components/editModeKeepalive.js\":\"3fecdf8c8c3b5e54\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyDisplay/PropertyDisplayScope.js\":\"7a57c5beafbaeb34\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"659999b3861b1390\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyEditors/RefPropertyEditor.js\":\"a7c959814e770e56\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyEditors/RefTargetTypePicker.js\":\"2487ec04c58002e7\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyEditors/SelectPropertyEditor.js\":\"e387a4264840058e\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyEditors/TypesPropertyEditor.js\":\"b7948fa579c84adc\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyEditors/defaults.js\":\"763e4c556201013e\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyEditors/kernelValuePresets.js\":\"2aa4c977bbb7d45f\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyEditors/selectablePresets.js\":\"7be2e75b92438fca\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyEditors/typesPropertyUi.js\":\"4e14bc81dabbbac0\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyPanel/AddPropertyForm.js\":\"1213f9dc5321032a\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyPanel/PropertyPicker.js\":\"193ee2b2b414030b\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyPanel/PropertyRow.js\":\"17fe400952f2922f\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyPanel/Rows.js\":\"5c75d579aab5d722\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyPanel/actions.js\":\"f71afdcd25bca492\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyPanel/declarationOnly.js\":\"e67cdb73108fb521\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyPanel/layout.js\":\"ebbd1daf14b4795d\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyPanel/model.js\":\"a10b66fe9e3498be\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyPanel/shapeUi.js\":\"ee80113fc97329f8\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyPanel/shapes.js\":\"1fa5c38d2d57bea9\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyPanel/usePropertyEditingActivation.js\":\"3e925806d3d08715\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyPanel/visibility.js\":\"440ab490c9afd305\",\"/knowledge-medium/pr-preview/pr-1942/src/components/propertyPanelSections.js\":\"9857e30cb199bd6a\",\"/knowledge-medium/pr-preview/pr-1942/src/components/references/BlockEmbed.js\":\"cec7ed96798917eb\",\"/knowledge-medium/pr-preview/pr-1942/src/components/references/BlockLink.js\":\"e1579127d03e19a7\",\"/knowledge-medium/pr-preview/pr-1942/src/components/references/BlockRef.js\":\"0b8a106891ee10df\",\"/knowledge-medium/pr-preview/pr-1942/src/components/references/CompactReferenceLink.js\":\"43c8a3c22d496bd2\",\"/knowledge-medium/pr-preview/pr-1942/src/components/references/ReferenceLink.js\":\"c610edc60fc0aebf\",\"/knowledge-medium/pr-preview/pr-1942/src/components/references/cycleGuard.js\":\"7e491c9324cc7549\",\"/knowledge-medium/pr-preview/pr-1942/src/components/references/cycleGuardContext.js\":\"38c37b26c3801901\",\"/knowledge-medium/pr-preview/pr-1942/src/components/references/linkInteraction.js\":\"35708058410bb6ab\",\"/knowledge-medium/pr-preview/pr-1942/src/components/references/referenceLayout.js\":\"3195beee03cf8e93\",\"/knowledge-medium/pr-preview/pr-1942/src/components/references/useBlockRefAncestors.js\":\"7837ab02ac2493a1\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/BlockGutter.js\":\"d200bdaf1dfc46d8\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/BlockInfoDialog.js\":\"14e255890f2d6620\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/BlockReadText.js\":\"af6d3544f0d4a496\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/BlockTypeBlockRenderer.js\":\"b2e31cf28369044e\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/BulletHoverCard.js\":\"8cb7f38c6ea2e7e5\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/CodeMirrorContentRenderer.js\":\"b17b913cbf2b5e91\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"3bd3da135867fe8d\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/ColumnResizeHandles.js\":\"49685f268eeb117a\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"4d3a6e64830b1ef0\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/DefaultBlockRenderer.js\":\"e38b63a3f3d6f84f\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/LayoutRenderer.js\":\"5de90b82ea3cc7c6\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/MarkdownContentRenderer.js\":\"ce37bdc3b1ad78ca\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/MissingDataRenderer.js\":\"4045bfa5e1c25fbb\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/PanelRenderer.js\":\"5ddbfa149adfbf74\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/PropertySchemaBlockRenderer.js\":\"7f91941b3d80f044\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/TopLevelRenderer.js\":\"590c5e077a59bb22\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/blockGutterMode.js\":\"561d1f938ef6ce45\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/blockTitleText.js\":\"2a754aa5976389c2\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/fieldCreationKeydown.js\":\"08f165af0dcd9992\",\"/knowledge-medium/pr-preview/pr-1942/src/components/renderer/layoutRootContext.js\":\"d9f542c655dd52cb\",\"/knowledge-medium/pr-preview/pr-1942/src/components/typeChip/TypeChip.js\":\"f1b0af7d628f713d\",\"/knowledge-medium/pr-preview/pr-1942/src/components/typeChip/chipStyle.js\":\"c437cfd091a9a9e8\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/anchored-floating.js\":\"53cd1fa1f85655db\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/button.js\":\"b08a250bbd5af63f\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/card.js\":\"479e4004088452af\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/checkbox.js\":\"7e28514ecfc2192a\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/collapsible.js\":\"7e466a70a97ed746\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/command.js\":\"e23e96264f6d8bfa\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/context-menu.js\":\"a5a92c9cb8c1e7f8\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/dialog.js\":\"f0f3eada5f3c0312\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/dropdown-menu.js\":\"23ea28e486c148a8\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/floating-listbox.js\":\"8ab4786a745ec582\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/index.js\":\"e66c57bf88c87274\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/input.js\":\"9f14ad87c744d843\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/kbd.js\":\"10c114355bea0269\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/label.js\":\"098e592ba1500d5d\",\"/knowledge-medium/pr-preview/pr-1942/src/components/ui/textarea.js\":\"d185d4777044729c\",\"/knowledge-medium/pr-preview/pr-1942/src/components/useEditModeYieldKeepalive.js\":\"9d1ef5b2d1868ea9\",\"/knowledge-medium/pr-preview/pr-1942/src/components/util/BootFallback.js\":\"02f32ca55da3dbf1\",\"/knowledge-medium/pr-preview/pr-1942/src/components/util/FocusedRowLazyMount.js\":\"98154d3fb1ac955f\",\"/knowledge-medium/pr-preview/pr-1942/src/components/util/LazyViewportMount.js\":\"c3e76144f5edde2e\",\"/knowledge-medium/pr-preview/pr-1942/src/components/util/LocalDbCorruptionFallback.js\":\"efee7e4bfd88c5e8\",\"/knowledge-medium/pr-preview/pr-1942/src/components/util/error.js\":\"138a64342ebb5731\",\"/knowledge-medium/pr-preview/pr-1942/src/components/util/lazyMountRegistry.js\":\"58d67845b216e90a\",\"/knowledge-medium/pr-preview/pr-1942/src/components/util/suspense.js\":\"e61b6092d931e551\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/CreateWorkspaceDialog.js\":\"4d73105429b78adc\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/PendingInvitations.js\":\"755a4fbac8795fcf\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/SyncProgress.js\":\"1e341ce9b5600463\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/UnlockProgress.js\":\"877352b2f4e7f580\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/WorkspaceKeyGate.js\":\"c90c863676fb05f8\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/WorkspaceSettingsDialog.js\":\"8daba1eaffb23ca1\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/WorkspaceSwitcher.js\":\"66233dfd3d1ef550\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/WorkspaceSyncGate.js\":\"330d16b3fe7c4c8e\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/conversion/ConversionFlow.js\":\"9afbc3b495939f1c\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/conversion/ConversionFlowHost.js\":\"ce2385d4b8daa4d1\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/conversion/EncryptionSection.js\":\"c27817bd973fbffc\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/conversion/attachmentPrompts.js\":\"f56e414b9ba17ce6\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/conversion/bundleFolderPrompts.js\":\"16d368d195fd2b0e\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/conversion/conversionFlowDeps.js\":\"2b4a67fdaa6c29f7\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/conversion/conversionFlowStore.js\":\"76f069af119f6a67\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/conversion/flowUi.js\":\"635face092f771c4\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/conversion/useConversionRun.js\":\"f9455b097f144370\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/keyUi.js\":\"d5851125a33316dd\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/useCloseOnKeyLoss.js\":\"597680573905d803\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/useCloseOnServerE2ee.js\":\"bbbf038ddd58e18e\",\"/knowledge-medium/pr-preview/pr-1942/src/components/workspace/workspaceUnlocked.js\":\"88be5bf261896284\",\"/knowledge-medium/pr-preview/pr-1942/src/context/backgroundSubtree.js\":\"b30244754776e666\",\"/knowledge-medium/pr-preview/pr-1942/src/context/block.js\":\"2165ddc03fcf11a9\",\"/knowledge-medium/pr-preview/pr-1942/src/context/layoutWsContext.js\":\"4b8b05cb377b50b0\",\"/knowledge-medium/pr-preview/pr-1942/src/context/propertyDisplay.js\":\"71e6fe9389511adf\",\"/knowledge-medium/pr-preview/pr-1942/src/context/repo.js\":\"e01da60ec712bfd9\",\"/knowledge-medium/pr-preview/pr-1942/src/data/aliasClaim.js\":\"3459fd9b4cfcaa9c\",\"/knowledge-medium/pr-preview/pr-1942/src/data/aliasSeatNamespace.js\":\"93f53ec6e36c757a\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/blockData.js\":\"105400a5440d6752\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/blockType.js\":\"850d002c0c0eee6a\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/changeScope.js\":\"f0ac8947f2fdeef2\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/codecs.js\":\"2556f5d1b0146ae9\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/derivedData.js\":\"dda04d28c64a3ecc\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/errors.js\":\"3bd0f79e4cd598ad\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/events.js\":\"cc4564ea32259735\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/handle.js\":\"a53db9ffd99bf8ae\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/index.js\":\"0b3de287946848ef\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/mutator.js\":\"1caf836f6fb8e644\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/processor.js\":\"99bc9c7b0811c89d\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/propertySchema.js\":\"5e74b193320214f7\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/query.js\":\"b44fe73ce4bf9da6\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/sameTxProcessor.js\":\"6b9e987607c0cf80\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/schema.js\":\"a53db9ffd99bf8ae\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/tx.js\":\"a53db9ffd99bf8ae\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/typedBlockQuery.js\":\"3fb69c35ad54802b\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/user.js\":\"65bc61ce538773cc\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/valuePresetCore.js\":\"e6e070c367645d5f\",\"/knowledge-medium/pr-preview/pr-1942/src/data/api/valuePresets.js\":\"5543265149ecccb0\",\"/knowledge-medium/pr-preview/pr-1942/src/data/attachmentCleanerIOVerb.js\":\"af7e87085f5a2cad\",\"/knowledge-medium/pr-preview/pr-1942/src/data/block.js\":\"e48d01d6763c6ce2\",\"/knowledge-medium/pr-preview/pr-1942/src/data/blockCache.js\":\"f548b56c230c86ba\",\"/knowledge-medium/pr-preview/pr-1942/src/data/blockId.js\":\"90c8f496a4d59a29\",\"/knowledge-medium/pr-preview/pr-1942/src/data/blockLiveness.js\":\"061f73f90fcd8bd0\",\"/knowledge-medium/pr-preview/pr-1942/src/data/blockMerge.js\":\"815db843d5fb76de\",\"/knowledge-medium/pr-preview/pr-1942/src/data/blockSchema.js\":\"98e28d3b9df5d11b\",\"/knowledge-medium/pr-preview/pr-1942/src/data/blockTypeLookup.js\":\"8fba01e5e22310ef\",\"/knowledge-medium/pr-preview/pr-1942/src/data/blockTypes.js\":\"5ac91239af148121\",\"/knowledge-medium/pr-preview/pr-1942/src/data/childrenView.js\":\"74440fb9989132da\",\"/knowledge-medium/pr-preview/pr-1942/src/data/clientContext.js\":\"4b76c00276db951a\",\"/knowledge-medium/pr-preview/pr-1942/src/data/dbFileSiblings.js\":\"959f6dd9f6b2f164\",\"/knowledge-medium/pr-preview/pr-1942/src/data/definitionSeeds.js\":\"edee2219af5b246c\",\"/knowledge-medium/pr-preview/pr-1942/src/data/derivedIds.js\":\"bc80931854184cb8\",\"/knowledge-medium/pr-preview/pr-1942/src/data/drawnSubtree.js\":\"47835abe0b6bcf1d\",\"/knowledge-medium/pr-preview/pr-1942/src/data/facetBridge.js\":\"c4fb6ad1dfdeecf7\",\"/knowledge-medium/pr-preview/pr-1942/src/data/facets.js\":\"495db578efdeadcb\",\"/knowledge-medium/pr-preview/pr-1942/src/data/globalState.js\":\"ff645ba44b121199\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/aliasClaimRederiveProcessor.js\":\"8f0747f3a714cea7\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/ancestorBatch.js\":\"2e0372832f2b81e9\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/blockTypeTypeifyProcessor.js\":\"40edd563036d84cf\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/clientSchema.js\":\"e5e936290465d416\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/commitPipeline.js\":\"6b83fd2e914bde2f\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/devAssertions.js\":\"9ec580015eb7bce7\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/firstSync.js\":\"d8c858389a4a6c81\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/freshInitialLoad.js\":\"3ce0afe6703c7b58\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/graphBackfillClaim.js\":\"954b1e2294b9bf7a\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/handleStore.js\":\"9e67c20c6d08fc4d\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/idleMarkerJobs.js\":\"5212faefeeb4dec6\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/initialDownload.js\":\"aa12540a4ded5d7c\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/initializeClientDatabase.js\":\"14d15d917c6abc29\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/jsonCanonical.js\":\"a63995f615160077\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/kernelInvalidation.js\":\"6882753b86b7f77a\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/kernelProcessors.js\":\"efd8b5665b6ab53d\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/kernelQueries.js\":\"9f1ea6696cc22bcd\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/mergeTypeMembershipProcessor.js\":\"f75246e2eec34d6b\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/normalizeReferencesProcessor.js\":\"ae884e6918d6508f\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/poolInstrumentation.js\":\"4a98fbf553444e77\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/processorRunner.js\":\"d9bd67ab055e1826\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/propertyCellBackfill.js\":\"6fcb2e639aaa3de3\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/propertyChildMint.js\":\"7b3100704e74a5c4\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/propertyChildrenProcessor.js\":\"9ab5edc2636b469f\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/propertyDefinitionChangeProcessor.js\":\"9e81af44daae6d3b\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/propertyDefinitionSynthesis.js\":\"3dbc7f62ed362235\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/propertyKeyScan.js\":\"132342d1d5a3f4c2\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/propertySchemaResolution.js\":\"6fc744385064e17f\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/propertyValueEdits.js\":\"bad08ae83c09465b\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/raiseProtocol.js\":\"3f81b1463316b022\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/readBatch.js\":\"ad15422be1a2ba11\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/refProjection.js\":\"a250f16003b637b2\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/referenceTargetLookups.js\":\"ba7208f33006b0e2\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/referenceTargetProcessor.js\":\"d1571b85878829f0\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/replayMerge.js\":\"570310d4b5ffabc0\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/sqlBinds.js\":\"807d79767ff3faee\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"611b3c0ca8cd0037\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/syncObserver/arrivalProcessors.js\":\"dbaf64d14625591a\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/syncObserver/invalidate.js\":\"73366934cf8be704\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/syncObserver/materialize.js\":\"29df50362861e007\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/syncObserver/observer.js\":\"56af338235c1db0c\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/syncObserver/reconcile.js\":\"f2c00292a9314448\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/timingMetrics.js\":\"bce0adc28985cf8c\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/treeQueries.js\":\"5d3ce473eb3da416\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/txEngine.js\":\"15f8c4daa8f63fde\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/txSnapshots.js\":\"50e0678d96ad2055\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/typedBlockQuery.js\":\"a9f21ead020cf8c2\",\"/knowledge-medium/pr-preview/pr-1942/src/data/internals/undoManager.js\":\"3c887769f542fddf\",\"/knowledge-medium/pr-preview/pr-1942/src/data/invalidation.js\":\"506c5bb3f23a6d1c\",\"/knowledge-medium/pr-preview/pr-1942/src/data/kernelDataExtension.js\":\"dc58f660a2ad4c47\",\"/knowledge-medium/pr-preview/pr-1942/src/data/kernelPage.js\":\"cdd1543644b48b3d\",\"/knowledge-medium/pr-preview/pr-1942/src/data/kernelValuePresetCores.js\":\"8a674dc61ddd91ea\",\"/knowledge-medium/pr-preview/pr-1942/src/data/localDbCorruptionSignal.js\":\"4f7a6d40a04d506c\",\"/knowledge-medium/pr-preview/pr-1942/src/data/localDbStorage.js\":\"3b8cca582df6175d\",\"/knowledge-medium/pr-preview/pr-1942/src/data/localDbVfs.js\":\"38074d970aa378ec\",\"/knowledge-medium/pr-preview/pr-1942/src/data/localSchema.js\":\"b89bd400dd8d2599\",\"/knowledge-medium/pr-preview/pr-1942/src/data/maintenance.js\":\"3a9c9ab56225c14f\",\"/knowledge-medium/pr-preview/pr-1942/src/data/mergeProperties.js\":\"17b49db6211016e1\",\"/knowledge-medium/pr-preview/pr-1942/src/data/metricsConsoleHook.js\":\"ae809445610bac6b\",\"/knowledge-medium/pr-preview/pr-1942/src/data/migrationsPage.js\":\"5b1b971efbf206d4\",\"/knowledge-medium/pr-preview/pr-1942/src/data/mutators.js\":\"81aa09254b0a1a15\",\"/knowledge-medium/pr-preview/pr-1942/src/data/orderKey.js\":\"11aa289dfdbbe9b8\",\"/knowledge-medium/pr-preview/pr-1942/src/data/orderKeyPlacement.js\":\"ca93c8d025195f4e\",\"/knowledge-medium/pr-preview/pr-1942/src/data/outlineSurface.js\":\"489a85b63d1bb7b6\",\"/knowledge-medium/pr-preview/pr-1942/src/data/pendingEditorContent.js\":\"87af8eef7d607810\",\"/knowledge-medium/pr-preview/pr-1942/src/data/pendingUploadsSql.js\":\"2f3316daf3c3ed9b\",\"/knowledge-medium/pr-preview/pr-1942/src/data/pluginStateExtensions.js\":\"c858562b6233b8cf\",\"/knowledge-medium/pr-preview/pr-1942/src/data/powerSyncLogger.js\":\"2801533f300bcf80\",\"/knowledge-medium/pr-preview/pr-1942/src/data/projectorRuntime.js\":\"a4dcef3d457b388e\",\"/knowledge-medium/pr-preview/pr-1942/src/data/properties.js\":\"905a873ea1f6b1db\",\"/knowledge-medium/pr-preview/pr-1942/src/data/propertiesPage.js\":\"fd347097fcbc5f11\",\"/knowledge-medium/pr-preview/pr-1942/src/data/propertyChildren.js\":\"4790f306c82ebfc8\",\"/knowledge-medium/pr-preview/pr-1942/src/data/propertyDefinitionFanout.js\":\"dfb0e909fc559546\",\"/knowledge-medium/pr-preview/pr-1942/src/data/propertyDefinitionMetadata.js\":\"9ba1114c6bf0846e\",\"/knowledge-medium/pr-preview/pr-1942/src/data/propertyDefinitionRegistry.js\":\"08fbeac3bf72d5f2\",\"/knowledge-medium/pr-preview/pr-1942/src/data/propertyDisplayMode.js\":\"77cb3d38e54eaf06\",\"/knowledge-medium/pr-preview/pr-1942/src/data/propertyRowCreation.js\":\"55f797de14853e4b\",\"/knowledge-medium/pr-preview/pr-1942/src/data/propertySchemaCreation.js\":\"40302bf8a190eac5\",\"/knowledge-medium/pr-preview/pr-1942/src/data/propertySeeds.js\":\"7fb915448e76aab8\",\"/knowledge-medium/pr-preview/pr-1942/src/data/recentsPage.js\":\"590952dc7dcb2643\",\"/knowledge-medium/pr-preview/pr-1942/src/data/refTargetComparableProperty.js\":\"5421570e70192b32\",\"/knowledge-medium/pr-preview/pr-1942/src/data/referenceBlock.js\":\"9594447074e3247a\",\"/knowledge-medium/pr-preview/pr-1942/src/data/rejectedUploads.js\":\"39f245dc4f58fefe\",\"/knowledge-medium/pr-preview/pr-1942/src/data/releasePowerSyncConnection.js\":\"481bbf6834140de6\",\"/knowledge-medium/pr-preview/pr-1942/src/data/repo.js\":\"571aa6587658cfd7\",\"/knowledge-medium/pr-preview/pr-1942/src/data/repoProvider.js\":\"49da656fc1a7aaa7\",\"/knowledge-medium/pr-preview/pr-1942/src/data/rowProperty.js\":\"569d9d3c988f67fc\",\"/knowledge-medium/pr-preview/pr-1942/src/data/searchFilter.js\":\"3e2082513e753f07\",\"/knowledge-medium/pr-preview/pr-1942/src/data/seedIdentityLedger.js\":\"f2ae96ae9fc9b73b\",\"/knowledge-medium/pr-preview/pr-1942/src/data/stateBlocks.js\":\"5bf03004f68de134\",\"/knowledge-medium/pr-preview/pr-1942/src/data/structuralEditPolicy.js\":\"2345fbf38578a3d7\",\"/knowledge-medium/pr-preview/pr-1942/src/data/structuralInsert.js\":\"7dfbef1cd030c08f\",\"/knowledge-medium/pr-preview/pr-1942/src/data/subtreeDelete.js\":\"2288bb819da44295\",\"/knowledge-medium/pr-preview/pr-1942/src/data/syncStreamLock.js\":\"f9683355fb67f9bf\",\"/knowledge-medium/pr-preview/pr-1942/src/data/syncedTableSqlRecognizer.js\":\"abe6a6643038901b\",\"/knowledge-medium/pr-preview/pr-1942/src/data/syncedTableWriteGuard.js\":\"79a030b4b24781fd\",\"/knowledge-medium/pr-preview/pr-1942/src/data/targets.js\":\"9da3928001a202b2\",\"/knowledge-medium/pr-preview/pr-1942/src/data/typeColors.js\":\"9990458f7d5e8567\",\"/knowledge-medium/pr-preview/pr-1942/src/data/typeDefinitionMetadata.js\":\"101b94c2160cb0a6\",\"/knowledge-medium/pr-preview/pr-1942/src/data/typeDefinitionRegistry.js\":\"46c31c2fc804a50f\",\"/knowledge-medium/pr-preview/pr-1942/src/data/typeExtraction.js\":\"a3fd30d76940c95e\",\"/knowledge-medium/pr-preview/pr-1942/src/data/typeInitialValues.js\":\"7bda6db46db7055e\",\"/knowledge-medium/pr-preview/pr-1942/src/data/typePropertyGroups.js\":\"09c045c39819fc74\",\"/knowledge-medium/pr-preview/pr-1942/src/data/typeSeeds.js\":\"0e98bf5976fe6c75\",\"/knowledge-medium/pr-preview/pr-1942/src/data/typeTagger.js\":\"e6279e886f050245\",\"/knowledge-medium/pr-preview/pr-1942/src/data/typedRecords.js\":\"6575ecbae4075ca8\",\"/knowledge-medium/pr-preview/pr-1942/src/data/typesPage.js\":\"85143b9f60b1e0f4\",\"/knowledge-medium/pr-preview/pr-1942/src/data/userPrefs.js\":\"03245bf43da501d6\",\"/knowledge-medium/pr-preview/pr-1942/src/data/userSchemasService.js\":\"d77b92f5f9091649\",\"/knowledge-medium/pr-preview/pr-1942/src/data/userTypesService.js\":\"4d120c06ff8a3225\",\"/knowledge-medium/pr-preview/pr-1942/src/data/valuePresetRegistry.js\":\"d2c843912ac9a9f9\",\"/knowledge-medium/pr-preview/pr-1942/src/data/visibleChildren.js\":\"e028314cb8c91359\",\"/knowledge-medium/pr-preview/pr-1942/src/data/workspaceConversion.js\":\"4dbfbb9537fffeec\",\"/knowledge-medium/pr-preview/pr-1942/src/data/workspaceFirstSync.js\":\"0814fcd6b1b3ff31\",\"/knowledge-medium/pr-preview/pr-1942/src/data/workspaceIdNamespace.js\":\"9499b7877c6fdf90\",\"/knowledge-medium/pr-preview/pr-1942/src/data/workspaceSchema.js\":\"9a14206387a782a3\",\"/knowledge-medium/pr-preview/pr-1942/src/data/workspaces.js\":\"8ab5f0ad851cfedc\",\"/knowledge-medium/pr-preview/pr-1942/src/data/writeAheadLog.js\":\"fa2ec78a8f1cdf8e\",\"/knowledge-medium/pr-preview/pr-1942/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1942/src/editor/BlockPasteShellDecorator.js\":\"f32af6e4f4dd17d5\",\"/knowledge-medium/pr-preview/pr-1942/src/editor/atTrigger.js\":\"6f5b99440bf55f82\",\"/knowledge-medium/pr-preview/pr-1942/src/editor/autocomplete.js\":\"883230594a6330c6\",\"/knowledge-medium/pr-preview/pr-1942/src/editor/codeMirrorExtensions.js\":\"0de2ff6f0b4a88bd\",\"/knowledge-medium/pr-preview/pr-1942/src/editor/contentFlush.js\":\"ee6b360ff228d8c1\",\"/knowledge-medium/pr-preview/pr-1942/src/editor/defaultInteractions.js\":\"7857cee73b35b1ae\",\"/knowledge-medium/pr-preview/pr-1942/src/editor/editSettleSignal.js\":\"bd83e20a25490d85\",\"/knowledge-medium/pr-preview/pr-1942/src/editor/insertImage.js\":\"9032687be2c4c5c2\",\"/knowledge-medium/pr-preview/pr-1942/src/editor/referenceCompletionRange.js\":\"1d32fd75bff67075\",\"/knowledge-medium/pr-preview/pr-1942/src/editor/referenceTargetTypes.js\":\"298d29e9eaf4bfba\",\"/knowledge-medium/pr-preview/pr-1942/src/editor/syntaxContext.js\":\"bde89bfeb385fe47\",\"/knowledge-medium/pr-preview/pr-1942/src/editor/triggerMatch.js\":\"1732f378d793c5cd\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/AppRuntimeProvider.js\":\"880671f9b43ad62c\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/BlockFocusShellDecorator.js\":\"bb4856d8967db6bd\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/ExtensionRenderBoundary.js\":\"e8eb522418045cd8\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/PanelContentRecovery.js\":\"c9ae970d48aa86ad\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/apiCatalog.js\":\"34503d2cb512c54b\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/appRuntimeController.js\":\"59960b61b6ad6b27\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/approveExtensionHere.js\":\"bf4fed470a3a8b9c\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/armedCutAppMount.js\":\"5de135da4890d93d\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/batchableKeyedStore.js\":\"4f8117d29f2346bf\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/blockInteraction.js\":\"ea20fa2d039f872b\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/blockSelectionAction.js\":\"b9e663668a8532cd\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/buildApprovalRecord.js\":\"248ffe57c4410cf8\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/compileExtensionModule.js\":\"9b2133529fdef689\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/compiledModuleCache.js\":\"a8631f251a220a99\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/continuousGestures.js\":\"5a5614ff7a13caf4\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/core.js\":\"e5825865b046c987\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/defaultRenderers.js\":\"379ec4d78f61cc94\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/definitionFanoutAppMount.js\":\"ff9f7dd49388edd4\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/dialogAppMount.js\":\"443b50f8d218240f\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/dynamicExtensionSeeds.js\":\"bf8568a93626c559\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/dynamicExtensions.js\":\"5d17c21f843b8f6c\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/exampleExtensions.js\":\"7ff63301f0696b09\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/extensionApprovalStatus.js\":\"224b10b73966f77b\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/extensionImportPolicy.js\":\"4a0218eb538823be\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/extensionLoadErrorToast.js\":\"91c0e4202f80d95f\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/extensionLoadErrors.js\":\"09dc351bbee05f40\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/extensionLookup.js\":\"83bfcdf36d67e881\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/extensionToggles.js\":\"f77754da96b5c0e5\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/extensionUtilitiesCss.js\":\"716ee95bada5e52a\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/kernelPageDeletionGuard.js\":\"4ea07b5d274a4ba6\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/liveRuntime.js\":\"bbae19fee8fc0a25\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/normalizeExtensionSource.js\":\"2b22aaab466e8538\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/openExtensionsSettings.js\":\"aae40ecfaa46f9a2\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/overridesCache.js\":\"4a73f53e3359a657\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/pluginIds.js\":\"e31276e3cfefae94\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/processorRejectionToast.js\":\"be412038347f6cd5\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/runtimeActions.js\":\"5794c9997013ec42\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/runtimeContext.js\":\"b5839c273965b05e\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/staticAppExtensions.js\":\"815ebb15f8b3a622\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/staticDataExtensions.js\":\"5c93cf8c16f315b9\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/toastAppMount.js\":\"ad4ac41c4bb84785\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/transpileExtension.js\":\"220d48ae5968b622\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/useOverrides.js\":\"9aeaeaec2764e009\",\"/knowledge-medium/pr-preview/pr-1942/src/extensions/useShortcutSurfaceActivations.js\":\"e3ddddd55d98da45\",\"/knowledge-medium/pr-preview/pr-1942/src/facets/discoverToggleTree.js\":\"b37c1b89263bf20d\",\"/knowledge-medium/pr-preview/pr-1942/src/facets/facet.js\":\"cf3ec4cf65fde4c9\",\"/knowledge-medium/pr-preview/pr-1942/src/facets/resolveAppRuntime.js\":\"7ce1af0fba532340\",\"/knowledge-medium/pr-preview/pr-1942/src/facets/runtimeEvents.js\":\"1b81dfbc486fd643\",\"/knowledge-medium/pr-preview/pr-1942/src/facets/togglable.js\":\"6effea17d5c9966f\",\"/knowledge-medium/pr-preview/pr-1942/src/facets/variantFacet.js\":\"fe57cf377821fbf3\",\"/knowledge-medium/pr-preview/pr-1942/src/facets/verbFacet.js\":\"2579313194de6627\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/block.js\":\"7d80f5df44eb1e75\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/focusedChild.js\":\"9da3c570dc63f94a\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/propertySchemas.js\":\"7888ddfbe83801df\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/typeRegistry.js\":\"88254d5a29edecda\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/useAncestorCrumbs.js\":\"f84f039ff4f2d84c\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/useAutocompleteListbox.js\":\"f922611d1a133ee0\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/useDebouncedSearch.js\":\"89ae526a32f4a852\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/useDebouncedValue.js\":\"1ec503637a50d924\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/useFacetValue.js\":\"61884bc24904ab31\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/useIsFocalRender.js\":\"5bbcec95528477b7\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/useIsReadOnly.js\":\"b45b21777551677a\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/useMaterializeBacklog.js\":\"b36acb38882bd3cc\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/useMinuteClock.js\":\"8db924e0a0d8f047\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/usePanelLayoutProjection.js\":\"573c08007729b5f9\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/usePendingInvitations.js\":\"772bdb9e5e58060a\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/useRendererRegistry.js\":\"c5e13c9475444d7b\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/useRetainedFieldRows.js\":\"6b30a9c337c96b76\",\"/knowledge-medium/pr-preview/pr-1942/src/hooks/useWorkspaces.js\":\"603231a918cd4855\",\"/knowledge-medium/pr-preview/pr-1942/src/lib/utils.js\":\"2d539fae671fc4e7\",\"/knowledge-medium/pr-preview/pr-1942/src/main.js\":\"5f957ddae2e1a44a\",\"/knowledge-medium/pr-preview/pr-1942/src/markdown/MarkdownImage.js\":\"f9fa1c29ee8b7ec8\",\"/knowledge-medium/pr-preview/pr-1942/src/markdown/blockSeparators.js\":\"acdcf794d0a720c8\",\"/knowledge-medium/pr-preview/pr-1942/src/markdown/context.js\":\"56696bcb4613df66\",\"/knowledge-medium/pr-preview/pr-1942/src/markdown/defaultMarkdownExtension.js\":\"e3827d27200479db\",\"/knowledge-medium/pr-preview/pr-1942/src/markdown/extensions.js\":\"f3257807eeac35bd\",\"/knowledge-medium/pr-preview/pr-1942/src/markdown/renderMarkdownHtml.js\":\"7a802adad118c8ce\",\"/knowledge-medium/pr-preview/pr-1942/src/minimal-editor.js\":\"6d24bd21e879ca47\",\"/knowledge-medium/pr-preview/pr-1942/src/paste/armedCut.js\":\"882e4c9ee0124dfa\",\"/knowledge-medium/pr-preview/pr-1942/src/paste/captureMediaVerb.js\":\"78c26decd8a49fe2\",\"/knowledge-medium/pr-preview/pr-1942/src/paste/clipboard.js\":\"7aeec137d8ed45db\",\"/knowledge-medium/pr-preview/pr-1942/src/paste/decision.js\":\"ffe396b517375812\",\"/knowledge-medium/pr-preview/pr-1942/src/paste/operations.js\":\"06514337ffcceb63\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/account-header/AccountHeaderItem.js\":\"9904dd0821516f10\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/account-header/index.js\":\"de955dfbee208822\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"d811b779f0a5c590\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-dispatch-companion/askAgent.js\":\"5f6dc0cdff22da5a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-dispatch-companion/askedStore.js\":\"4e70942d87cbbe60\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"b0eecb4343558805\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-dispatch-companion/chipState.js\":\"3460dd8396f75e70\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-dispatch-companion/dataExtension.js\":\"68f625fb0cf4ea6c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-dispatch-companion/index.js\":\"946e42914e347d40\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"fa97d5c3bb894b3a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-dispatch-companion/retryAgent.js\":\"363b42fc537a264e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-dispatch-companion/schema.js\":\"4ebe61c059b4cf8a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/AgentTokensDialog.js\":\"8162f38798925b72\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/BridgePairingDialog.js\":\"d4d89629052d7321\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/addMedia.js\":\"f436114d97cefd8b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/agentViews/backlinks.js\":\"777d758e89e08f60\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/agentViews/block.js\":\"c3e3b00f90f46ee9\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/agentViews/context.js\":\"90a067f51b7e7c56\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/agentViews/displayIds.js\":\"42dd35cb0d2c9979\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/agentViews/index.js\":\"2871ca58cbb4211c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/agentViews/outline.js\":\"2654fd6dd5c6a28e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/agentViews/properties.js\":\"5c7ad50f506fde77\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/agentViews/refs.js\":\"9d78de6fd87820ca\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"0a1397e6005cba26\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/agentViews/search.js\":\"1f326a57586dd9e1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/agentViews/shared.js\":\"27e516b477fc757a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"489b0ebc9cc6df57\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/agentViews/text.js\":\"31b56f57bef70ed3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/agentWrites.js\":\"97b2adfcc55a0a5e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/authoringCatalog.js\":\"f4e9097adba2e841\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/blockRefTargets.js\":\"335388e93576648f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/bridge.js\":\"51fe3ba8db28d320\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/bridgeLoop.js\":\"6e5bfcbecfb884ee\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/changeHistory.js\":\"9092f0254c10cee7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/commands.js\":\"c0455c617c135470\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/commentsCommands.js\":\"4c7a2751c1e37ec5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/dataExtension.js\":\"d5f4c4f046160712\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/dataModelGuide.js\":\"008a8324f1d59cad\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/dayPropertyInputs.js\":\"24725b01584d4b36\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/describeRuntime.js\":\"a17fa8d79a248f39\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/extensionLint.js\":\"1fc18c78c1a741a5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/grainAudit.js\":\"f8865158a520e701\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/healthCommand.js\":\"d1faa40c82194375\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/index.js\":\"7219a0f8a07be531\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/presetIdentity.js\":\"00df50da8c31dd58\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"ef2f0aecdce03ce5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/readMedia.js\":\"988402a1c21f58e9\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/schema.js\":\"0d2a413e2a7d45e8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/serialization.js\":\"492157bdfdf6cb4f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/targets.js\":\"bdd2699edae83720\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/tokens.js\":\"9499f1bff8232aee\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/watchEvents.js\":\"73b3275f47d5616d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/workspaceGuard.js\":\"80e81fd01575c91d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/agent-runtime/writeCommands.js\":\"4f1e8f28c2a5c130\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/alias/AliasCollisionToast.js\":\"16c17a51ba5a4f80\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/alias/DuplicateNameBanner.js\":\"c7f38e00082df883\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/alias/collisionMerge.js\":\"8d1e39fa460933da\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/alias/dataExtension.js\":\"607a7405b2e7bbd2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/alias/index.js\":\"075d48605df90578\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/alias/mergeCollisionAction.js\":\"dd595f9069f0b951\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/alias/pageStyling.js\":\"287b75dc9933c8e0\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/alias/rejectionToast.js\":\"69ace1a5e10726b9\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/alias/syncProcessor.js\":\"09b5e20f0246ce81\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/actions.js\":\"b2819d7006b4df67\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/addComment.js\":\"391cd01df37b70ce\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/anchor.js\":\"c2ca43690e00f90b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/anchorState.js\":\"b31f4c8a997e1710\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/commentCard.js\":\"17b53b1530065f8a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/commentLinks.js\":\"9a21385cb5ad8c46\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/commentMoveActions.js\":\"c7b7d37558d9e06e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/commentTargetPicker.js\":\"42a390479acd4da1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/confirmThreadDeletion.js\":\"d423aa10af8e8b0d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/container.js\":\"951d7b92ba3f652a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/dataExtension.js\":\"c989a4702f0e242e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/deleteComment.js\":\"5c60edf4782ce5cb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/highlights.js\":\"27029017348193b0\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/index.js\":\"8f396b15b21bb389\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/linkedCommentsPill.js\":\"1401d37337877555\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/margin.js\":\"46144fd7a270939d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/marginAnchorLinks.js\":\"20f7991ca63c8c54\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/marginSchema.js\":\"fd6b92aef2041361\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/newComment.js\":\"9e159577e2d55200\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/placement.js\":\"d73feaa5c283cd29\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/queries.js\":\"17d3c9d8a11ceec5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/quotePosition.js\":\"66ce7f22fcfabf54\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/quotedIn.js\":\"98c331e23c4f6840\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/quotedRange.js\":\"8f9c5fce612ec308\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/rangeRefs.js\":\"412bf7865ff3edbd\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/readHighlights.js\":\"beacfbe018425f7d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/readSelection.js\":\"b6167c4e1df0f7f7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/readSelectionUi.js\":\"b6fa99140a7875da\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/reanchor.js\":\"cd6cef93573cbebd\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/schema.js\":\"ff457bd89a85a0c3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/scope.js\":\"572eefd9e0da5f5b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/scopeThreads.js\":\"3c694c7ce9a6e2a2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/splitRetarget.js\":\"07179d7a772d932c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/suggestionCard.js\":\"6c5a0051d6d3bb70\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/suggestions.js\":\"a308015687eec8c8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/summaries.js\":\"acc9057d0b12cf2a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/summaryBatch.js\":\"655e1663b084ee29\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/surface.js\":\"3d973f5b80195627\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/threadNavigation.js\":\"e5fb0d11840758f2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/threads.js\":\"a92cfd36f1f8f6cf\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/ui.js\":\"c5d614ca5f5ec242\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/annotations/uiStore.js\":\"f41937824a84bd64\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/app-intents/appIntents.js\":\"3bcb0aa0825fdca9\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/app-intents/index.js\":\"a2fa0432d6b8d0b4\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/app-update-prompt/index.js\":\"8c2cb9cf5106afda\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/app-update-prompt/status.js\":\"2e0d1a4c8bf72c9a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"04511bc6df7aac8f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/MediaBlockRenderer.js\":\"3ba1986a619d8991\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/MediaDownLaneReplicator.js\":\"401ce52b9b0431e5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/MediaUploadReconciler.js\":\"758caa02c78baca6\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/assetDownLane.js\":\"ca3ab2de845dd2fe\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/assetResolver.js\":\"d964d14eea327119\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/assetUpload.js\":\"f67978b01a81b34d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/attachmentCleanerIO.js\":\"640a66d4b7510903\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/audit/supabaseAuditIO.js\":\"c1fd8a522f9279dd\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/blobStore.js\":\"d09fa693af3a0c00\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/browserMedia.js\":\"486eaee99ec45e60\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/byteStore.js\":\"62ed6797ca97ef2d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/cleanerIO.js\":\"00a03f05aa2e6d8f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/cleanupAttachments.js\":\"323296e3817ba7b0\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/dataExtension.js\":\"eea74c8313f416ec\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/downLane.js\":\"5319c68946c1d5eb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/index.js\":\"aa298af30cfb99bf\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/insertImageContribution.js\":\"b22a1bf75dd6e67d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/laneArming.js\":\"d1bbb3a63572da86\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/laneLock.js\":\"e81601072754cb6e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/mediaBlock.js\":\"3954be0286c53f30\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/mediaCapture.js\":\"d750791bc9d90c07\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/mediaLanes.js\":\"73d921ba8b90a796\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/mediaViewers.js\":\"6da40b2e3f38f03a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/mediaViewersFacet.js\":\"cb229c2f3ec01c0b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/pasteCapture.js\":\"8dc26cff8746b6a9\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/resolver.js\":\"361fecabf299df83\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/retryUploadsAction.js\":\"fd40b43e744620de\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/storagePaths.js\":\"bb1074c0963351ec\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/uploadDrain.js\":\"f9358ce5b088c47d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/uploadLaneStatus.js\":\"b8fc5edac62ff185\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/uploadReconcile.js\":\"5f313f48869064a0\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/uploadRecovery.js\":\"ca67ce2cba5115cd\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/uploadStore.js\":\"7edd72d4c587fa01\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/attachments/useAssetObjectUrl.js\":\"01e9f9759b45e3af\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"0df05cdcff6e0663\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks-view/BacklinksViewSection.js\":\"f826c13d336cb97a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks-view/facet.js\":\"d1cf06b0b00780f1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks-view/index.js\":\"2f6804ac11beffcd\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks-view/prop.js\":\"edd4fab6782f4f4a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/BacklinkFilters.js\":\"274970e27fedde04\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"bea19da6959a8da0\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/BlockEntry.js\":\"20ea6ec53e86a414\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/LinkedReferences.js\":\"5e82123079c27416\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"4cead0f1f9d0eddb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/dailyNoteDefaults.js\":\"d245bb0d04e11584\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/dataExtension.js\":\"dff982283441cb7c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/edgeExclusions.js\":\"e04842b943ad2dbc\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/filterProperty.js\":\"a4ec84da2e8ec99d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/index.js\":\"d4496cc4633746aa\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"d9ff5ff8307b97e2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/inline-counts/applies.js\":\"7daf5420e8b087bd\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/inline-counts/countQuery.js\":\"8ec229a99f301799\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/inline-counts/expansionStore.js\":\"f9231d995e616f04\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/inline-counts/index.js\":\"6beee9fb3000368c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"0ea717926cf8dc97\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/presentationInvalidation.js\":\"b82bf16a6f62b4e5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/propertyEditorOverride.js\":\"2087fd6201f584e5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/propertyFilter.js\":\"664345495f709e30\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/query.js\":\"713795ffddd0ded3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/resolveFilter.js\":\"34b43d2372ef013b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/sourceBatch.js\":\"61485840542b4001\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/sources.js\":\"c35c3c3feb9575ef\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/useBacklinks.js\":\"93b429ef9a0160cf\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"757892b1e8bb3552\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/birthday/BirthdayCelebration.js\":\"ee35530acadca321\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/birthday/BirthdayOverlay.js\":\"26e672f75733b5ac\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/birthday/gate.js\":\"64ce076288fdccf3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/birthday/index.js\":\"5bf77ee131e2dcd5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/birthday/wolfTheme.js\":\"7ad3bf78101fc21d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-drag/BlockDragLayer.js\":\"989aab7ec6ba5c79\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-drag/dragController.js\":\"65cd59cf548f3343\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-drag/dropTarget.js\":\"5815b6a5d6b46907\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-drag/index.js\":\"ba3605fdce8454a0\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-drag/projection.js\":\"5ebe8bd790c8f353\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-info/BlockMetaCard.js\":\"5fba583cbea68d67\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-info/index.js\":\"7e3125644bc45fc0\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-tagging/AddTagDialog.js\":\"bef666bc1fb964fc\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"5e3cb57694d08d36\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-tagging/TagNameIssueHint.js\":\"5076cd702d4b2d88\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-tagging/addTagAction.js\":\"2643a7da0abfad6d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-tagging/appendTag.js\":\"b6058af1f435976b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-tagging/config.js\":\"c8d7d37cf6ffb38d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-tagging/dataExtension.js\":\"c322f2705f5a27ea\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-tagging/index.js\":\"6e20f9d19eb6bce3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/block-tagging/propertyEditorOverride.js\":\"f2b892d836b90721\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/breadcrumbs/BreadcrumbList.js\":\"2f6e655e0c35acd7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"37848c908df4d1c3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/breadcrumbs/Breadcrumbs.js\":\"0e09cbce697aba5d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"7eabf2b74871382e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"f9faed0f64b944b2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/breadcrumbs/index.js\":\"1ae041c65e803931\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"901649053da2101c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/character-counter/CharacterCountItem.js\":\"05496e86662f9432\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/character-counter/ProfilePropertyEditor.js\":\"37180684452b913a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/character-counter/actions.js\":\"53fb5d37461aa26b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/character-counter/blockType.js\":\"a63b6c4d1ad5ca20\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/character-counter/charCount.js\":\"0784f024ccc8afe1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/character-counter/dataExtension.js\":\"b68c4627ab35bc55\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/character-counter/index.js\":\"f44d099cc049390d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/character-counter/profiles.js\":\"3ac41a7d393cf08d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/character-counter/properties.js\":\"177c3f516bb52706\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/character-counter/subtree.js\":\"818be12a0e1b32fb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/character-counter/textCounts.js\":\"15ee665aec8cd61a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/colemak-keybindings/index.js\":\"19955b213c5fc56a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/command-palette/CommandPalette.js\":\"a0cb383e502a543c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/command-palette/HeaderItem.js\":\"c249d419dc3bf622\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/command-palette/context.js\":\"d443213da2635c22\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/command-palette/index.js\":\"59be69132eb5c976\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/command-palette/selection.js\":\"e1844d18396e5e01\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/command-palette/toggleStore.js\":\"2c7f799a6807caf5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/command-palette/useCommandPaletteActions.js\":\"15a8ac40a0c5ed3d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/contributors/ContributorBadges.js\":\"939403e8522ff386\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/contributors/ProfilePicture.js\":\"6091f0c8c2115feb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/contributors/author.js\":\"e7aa83bf2a286752\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/contributors/codeMirrorExtensions.js\":\"78fbeb7914201b6a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/contributors/dataExtension.js\":\"0766f7a797a5e79c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/contributors/index.js\":\"74266db5eb20ea7f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/contributors/mentionAutocomplete.js\":\"9608e05737698400\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/contributors/processor.js\":\"54fc4c0b84bb77f0\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/contributors/profiles.js\":\"c85c18928579ec30\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/contributors/queries.js\":\"6ac506e0a10ca554\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/contributors/schema.js\":\"a2722638de912626\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/contributors/useCommentAuthor.js\":\"89acdea4a776e182\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"048b817e8c0c0b1c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/cursor-follows-scroll/followOrigin.js\":\"f477fc5739168b2c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/cursor-follows-scroll/index.js\":\"903bc4546c0cf84d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"48475f400e575cde\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"a5d543cbce978232\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/CalendarGrid.js\":\"8d8694a00d80f61f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/DailyNotePicker.js\":\"01a43efab8006f73\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"f661290abb214aec\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/DateNavDecorator.js\":\"d502568ffbce8334\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/DateScrubOverlay.js\":\"6619c03e19b0792d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/DayPropertyControl.js\":\"bc1add2b84d32d32\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/DayValueReferenceControl.js\":\"c67e9fb44871419b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/HeaderItem.js\":\"fadd6fa38e33a751\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/ReschedulePicker.js\":\"480a790a6033c861\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/SpreadDatesDialog.js\":\"79e35f33c2d7b907\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/actions.js\":\"c0e216991e104eea\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/blockDateAdapter.js\":\"840905421545ed0d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/calendar.js\":\"1aa66ea671218eaf\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/dailyNotes.js\":\"858d1824ab0eb85c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/dataExtension.js\":\"35ada40d3f543494\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/dateScrubActions.js\":\"d2b01b7cd9322f22\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/dateScrubGesture.js\":\"4793a71d21b8628a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/dateScrubGestureActions.js\":\"32abf9008de54b84\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/dateScrubRecognizer.js\":\"2958ac6f2879e930\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/dayProperty.js\":\"1d2b64f2e64cdffe\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"48da080ee7a1a1ae\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/deletionGuard.js\":\"f7045c15c60ab112\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/dueQuery.js\":\"b40d9075a0af222a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/index.js\":\"90c9586f71ced55f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/landing.js\":\"b279eb8ba4095231\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/localSchema.js\":\"1df32b80156c5f06\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/referenceDateAdapter.js\":\"5512983072972a26\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/rescheduleAction.js\":\"5c1224fddfd6f08e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/schema.js\":\"2bc0b36862ea3358\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/spreadBlockDates.js\":\"a47895ee45a5e83f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/spreadDatesAction.js\":\"4be546519d899469\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/today.js\":\"c0e6ba58e6b29326\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"69233f039562d0d4\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"da68187a2c34bad8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/data-integrity/audit.js\":\"3134bc2af1cd0d91\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/data-integrity/auditAction.js\":\"574518534f39bfad\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/data-integrity/auditRanges.js\":\"e7b9f1e23a0f0973\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/data-integrity/diagnosticsSource.js\":\"0aabfa9909b8b2cb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/data-integrity/divergenceScan.js\":\"1b753fee53800838\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/data-integrity/index.js\":\"d59e5010c7dd7d18\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/data-integrity/propertyChildrenChecks.js\":\"3bc589c3347c7dae\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/data-integrity/referencesMirror.js\":\"86b0fec24d257dc7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/data-integrity/rowJson.js\":\"1ccb6ae3370bc65d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/data-integrity/schedule.js\":\"ac960f5507f56d39\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/data-integrity/store.js\":\"2f5ddbd2cba5b23d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-maintenance/action.js\":\"d57edf79bd5bce0f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-maintenance/index.js\":\"d1e9977a61eec0a1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-maintenance/plugin.js\":\"c3e1c7ffd2956eb3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"3451712fa12f8a61\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-mirror/actions.js\":\"06596275ebe568bf\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-mirror/changeMarker.js\":\"adf334c842a8dc5c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-mirror/diagnostics.js\":\"fe3505769382442b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-mirror/fileSystemAccess.js\":\"efc076083807cb4b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-mirror/filenames.js\":\"366bfe7125f9ea16\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-mirror/index.js\":\"df56d1e78677178f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-mirror/mirror.js\":\"425179c0db1ddb77\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-mirror/runLock.js\":\"4fa2a254553e0d70\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-mirror/runtimeHealth.js\":\"d61e86f3d1cb0288\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-mirror/schedule.js\":\"893642957ba16e31\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/db-mirror/store.js\":\"d313e6910236eabe\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/default-themes/index.js\":\"87fdc5b185cffd4c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/default-themes/themes.js\":\"d6f72a715b6b186a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/diagnostics/facet.js\":\"f29bdb276f3cd867\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/diagnostics/useDiagnostics.js\":\"048b22bad71db89b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extension-prompts/dismissals.js\":\"45b6e1a57b5c3cd4\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extension-prompts/index.js\":\"1be0a2ddf71cd1fb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extension-prompts/status.js\":\"57c8878a79eb41da\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extension-prompts/store.js\":\"42ac512bab44367e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"443f6351a354c628\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extensions-settings/ExtensionsSettings.js\":\"66c5d35fa943be64\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extensions-settings/actions.js\":\"5934a7fc72819891\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extensions-settings/config.js\":\"9b1fea57708f11e8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extensions-settings/dataExtension.js\":\"3d920f2c4d96acae\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extensions-settings/effect.js\":\"8d8c61104313b34c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extensions-settings/index.js\":\"c94849af8d6aa7c8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extensions-settings/propertyEditorOverride.js\":\"8f195db4d5ef07e3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extensions-settings/useToggleTree.js\":\"295eeb941cae7722\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extract-type/ExtractTypeDialog.js\":\"f766c1523c4244ee\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"f0865530919d0cdc\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extract-type/PropertyShapePicker.js\":\"e4b243925feddf78\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extract-type/action.js\":\"2fde6e20a56c33b8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/extract-type/index.js\":\"45eb4b3ce2c23a57\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/find-replace/FindReplaceDialog.js\":\"dba3d00530d09d24\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/find-replace/HeaderItem.js\":\"84683471ad718a46\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/find-replace/dataExtension.js\":\"1b91799a1887773e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/find-replace/index.js\":\"da4beb4d491670c1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/find-replace/search.js\":\"00556b15dc8f5b30\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/find-replace/toggleStore.js\":\"0826b23468105aa0\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/LocationPropertyEditor.js\":\"e4f72bf2b295cccd\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/MapView.js\":\"9973403344f9c06b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/blockTypes.js\":\"fb8a18596a0ab4ba\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/codeMirrorExtensions.js\":\"8c10d3a74a4920d9\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/createOrFindPlace.js\":\"5134910a7e4bb6ef\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/currentLocation.js\":\"52603d20678528f2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/dataExtension.js\":\"6e67f8cca9019bae\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/geoContentDecorator.js\":\"464b25707dde1ce1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/googlePlacesClient.js\":\"3a6a94f03ea4098e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/index.js\":\"97ab5108f62c0aa1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/locationsPage.js\":\"0e1c15e8609ae060\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/mapViewport.js\":\"9f61c7ccaa67a618\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/pickCurrentLocation.js\":\"7857b8eb0f4cb494\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/placeAutocomplete.js\":\"fb78609fa622317e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/placeNameCollision.js\":\"fc781f75a290a1fa\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/properties.js\":\"be2e20dac00f8291\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/propertyEditorOverrides.js\":\"c7b1a13e244afd1d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/query.js\":\"eb5e97345c36b0bf\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/geo/usePlaceSearch.js\":\"f6542e65133f35f3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"20b9a209217a48b6\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"bc1c0fdb3c7aca4e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"8ddd060cb0331def\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/grouped-backlinks/config.js\":\"1258c27775533c93\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/grouped-backlinks/dataExtension.js\":\"52d4ee190334dedc\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/grouped-backlinks/facet.js\":\"8391c6ca5a504c6d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/grouped-backlinks/grouping.js\":\"5b49054baa48257f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/grouped-backlinks/index.js\":\"0b47a7895bdb8945\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"adf32e34f8f51c7e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/grouped-backlinks/query.js\":\"d91b217a7eeede10\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/grouped-backlinks/resolveConfig.js\":\"eeae5ad8cd05f5e0\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"3786656e94352319\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"3aadb9933d4edafb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/html-document/HtmlDocumentContent.js\":\"446345ba4844a8a3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/html-document/HtmlFrame.js\":\"bb7fe68ee4acb321\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/html-document/actions.js\":\"1d53e2105a12dcda\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/html-document/blockType.js\":\"94d891dabb82166d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/html-document/confirmRunScripts.js\":\"fb49f78fa39517b3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/html-document/dataExtension.js\":\"cd9a9aa95e512417\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/html-document/frameAnnotations.js\":\"7ef1138b4918e514\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/html-document/frameDocument.js\":\"0e90fc862189dad7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/html-document/frameTheme.js\":\"1fabfdb79df9e5a5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/html-document/index.js\":\"0706652da869df95\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/html-document/scriptConsent.js\":\"087ef2f6e1c6ffd5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/html-document/sourceMap.js\":\"c9719a5ca0ce62e7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/html-document/useDocumentScripts.js\":\"0224aa6010fa6ca1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/interaction-metrics/index.js\":\"d5fed1a5b60a25d3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/interaction-metrics/record.js\":\"ae23df733f0ffb61\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/interaction-metrics/recordStore.js\":\"c964f415a56b4194\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/interaction-metrics/responsiveness.js\":\"110e9f60435acbfd\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/interaction-metrics/schedule.js\":\"cf80abe725680e91\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/interaction-metrics/sessionContext.js\":\"4a2dcfae3fd3998c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"65adf7bb6caba71e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"ae93c615a738a967\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/keybindings-settings/actions.js\":\"17ad18650686dc87\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/keybindings-settings/config.js\":\"983873a341a63e9b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/keybindings-settings/dataExtension.js\":\"ebbe45b2253e66eb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/keybindings-settings/effect.js\":\"a96ab86ab12d2e47\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/keybindings-settings/index.js\":\"f202f1c66065bdf7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/keybindings-settings/keyCapture.js\":\"bf8770c5d35a2784\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/keybindings-settings/overrideStore.js\":\"52cb483626592b0f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"e25dca6e2b0cbadb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/left-sidebar/HeaderItem.js\":\"876c3dd71be8a7e2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/left-sidebar/LeftSidebar.js\":\"16281ed00c4e57fb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/left-sidebar/actions.js\":\"e22d3f1b04bb5dae\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/left-sidebar/facet.js\":\"651140a9c60b3cc3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/left-sidebar/index.js\":\"b18f7aa7433856b5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/left-sidebar/shortcuts.js\":\"0144130c9290fe22\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/left-sidebar/toggleStore.js\":\"18afc1eb33b52374\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/merge-blocks/MergePicker.js\":\"f1ce63effaa7335d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/merge-blocks/index.js\":\"c3f3861ae2be5fb1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/merge-blocks/mergeAction.js\":\"2319c351d90896aa\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/merge-blocks/strategy.js\":\"7ef56e5bc5a12f1b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/mobile-bottom-nav/Button.js\":\"b7b39ff0e5021801\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"9a428c7a5984dd87\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/mobile-bottom-nav/defaultItems.js\":\"b9d6546a11ab7df7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/mobile-bottom-nav/facet.js\":\"b61d2fc687ad67f3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/mobile-bottom-nav/index.js\":\"16fe6991f71b1cfb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"772cb6e15e04e557\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/mobile-keyboard-toolbar/actions.js\":\"bce192a24b27869f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"687c2070d15c9e90\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/mobile-keyboard-toolbar/facet.js\":\"c7cb2e140bc9c54c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/mobile-keyboard-toolbar/index.js\":\"f712f6722d522f57\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/move-blocks/MoveDestinationPicker.js\":\"8fcf0050b8163f6f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/move-blocks/blockSubtreeMembership.js\":\"4809e1bfbfe063e0\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/move-blocks/contextMenuItem.js\":\"f31c2e5f7cba04cc\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/move-blocks/index.js\":\"322bd5ba00b858c1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/move-blocks/moveAction.js\":\"8f6319d30a808811\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/move-blocks/moveBlocks.js\":\"9c09b59b38b273bd\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/move-blocks/selectionAfterMove.js\":\"c5cf4cf3e440e8fc\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/onboarding/TutorialBanner.js\":\"a56fb194f69d524f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/onboarding/action.js\":\"185a305f4a3b3d05\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/onboarding/bannerDismissal.js\":\"85b3b2cae34fcc7c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/onboarding/documents/cheatSheet.js\":\"ffeca44f3932eba9\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/onboarding/index.js\":\"5dada21ddb979b14\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/onboarding/keys.js\":\"80b2fb26a0c86682\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/onboarding/landing.js\":\"aeba28bd61233af2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/onboarding/outline.js\":\"cba413e69f980803\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/onboarding/seed.js\":\"9a4d51c5e1f643d4\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/perf-monitor/PerfTrendDialog.js\":\"2ea61e9619738352\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/perf-monitor/analyze.js\":\"7504e7cf8550d0b5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/perf-monitor/diagnosticsSource.js\":\"2f668c343cb819b3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/perf-monitor/index.js\":\"d9a2ce9e7cf93943\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/perf-monitor/load.js\":\"8a2633f898d9ff53\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/perf-monitor/monitorRun.js\":\"5b56849c6b0d9ddb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/perf-monitor/schedule.js\":\"002d35d985c8c3bd\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/perf-monitor/series.js\":\"56427d4fe907cb16\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/perf-monitor/store.js\":\"5652739be96d417e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/perf-monitor/trendAction.js\":\"f5c7c82f022bf228\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/perf-monitor/verdict.js\":\"9f87ea5f551eaf17\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/plain-outliner/clickToEditAction.js\":\"19f1ff2ebc88c518\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/plain-outliner/index.js\":\"caf1af3935b6f8e9\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/plain-outliner/interactions.js\":\"66a41a9d96d0bdad\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"001c48bab6d5c4e6\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/properties-migration/MigrationGate.js\":\"3413b1ab7632be96\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/properties-migration/MigrationGateDialog.js\":\"6a20a5497afe8fb3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/properties-migration/action.js\":\"d6315809dd512302\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/properties-migration/index.js\":\"b8cf634b50898756\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/properties-migration/localRunMessage.js\":\"c68b8f013b03416e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/properties-migration/plugin.js\":\"0daf2e8528317b6d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/properties-migration/progressReport.js\":\"a25239bd1f090cd1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/properties-migration/sweepProgress.js\":\"f4fe9e36a3ac6c14\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/property-rows/FieldRowRenderer.js\":\"e0cfdb4a4a04236f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/property-rows/ValueRowRenderer.js\":\"f81bcf08d917796e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/property-rows/actions.js\":\"d665278a74d92ebf\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/property-rows/autocomplete.js\":\"99df0363c1ca60b2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/property-rows/fieldRow.js\":\"3558d6330dc508fa\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/property-rows/index.js\":\"b1e280410ffbd341\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/property-rows/referenceWarning.js\":\"ba1451a75403cca1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/property-rows/valueAutocomplete.js\":\"b569fd121b1a4037\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/property-rows/valueSchema.js\":\"4be71f5729e204c3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/quick-find/HeaderItem.js\":\"9814d44cc8786903\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/quick-find/QuickFind.js\":\"e51236d32efcc38e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/quick-find/index.js\":\"c2bae7b5c5fb4450\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/quick-find/recents.js\":\"e30a2b3b28b3ec98\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/quick-find/resultItems.js\":\"0a6a9ad590e28490\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/quick-find/selection.js\":\"cd83f37600c176d7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/quick-find/toggleStore.js\":\"253c8ec7353457ac\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/recents/HeaderItem.js\":\"06b174e8c7c561ca\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/recents/RecentsPageBlockRenderer.js\":\"7e93699fb021fad5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/recents/grouping.js\":\"d4528a24d806e015\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/recents/index.js\":\"db9c935277da4ce2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/recents/target.js\":\"02c744beb4bee5c0\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/codeMirrorExtensions.js\":\"5d71374e7c9b91a7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/contentPrefill.js\":\"d4d5690f72a90774\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/dataExtension.js\":\"cba8388437b9351f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/index.js\":\"6b28a21d5ae0218a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"249c2afdb5a0e3fe\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/invalidation.js\":\"8038ac7767283660\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/localSchema.js\":\"fae9974db0919a80\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/markdown/blockrefs/index.js\":\"71a4b8bc7110ad59\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"654dc5fb1db84784\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/markdown/index.js\":\"e1673a60de9490ed\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/markdown/referenceNode.js\":\"cbdc8576ce878bd7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/markdown/remark-reference-occurrences.js\":\"4c16f7870b6c5dcf\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"287adbef50be4df9\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/markdown/wikilinks/index.js\":\"84bbce13db84f4f5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"5871c60ca930df65\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"af416fb857b84c28\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/mergeRetargetProcessor.js\":\"4f6ed7af22067215\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/parseFence.js\":\"33693834ffc3308f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/referenceParser.js\":\"abe1c72e38157b34\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/referenceProjection.js\":\"a5c1bcc1a188d962\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/referencesProcessor.js\":\"7261541572d55c4c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/renameProcessor.js\":\"05315f4e9b44ad44\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/references/spanReplacement.js\":\"a55f88a8c2e8d57b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/rich-paste/htmlToOutline.js\":\"0c496403313de5e5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/rich-paste/index.js\":\"909af8af0d5a5ec9\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/rich-paste/normalizeClipboardDom.js\":\"ddcc444e329aba36\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/rich-paste/pasteDecision.js\":\"2dc8e281b14a4cd2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/action.js\":\"ea968a17919850ba\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/blockIds.js\":\"7b4c4f208780e343\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/content.js\":\"da6e52dcf221e0a1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/effect.js\":\"e305d753dc7a100d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/ids.js\":\"46af92abf6f6a2e4\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/import.js\":\"53c026ad1519a5fe\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/index.js\":\"2ec778ae7be86726\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/plan.js\":\"187c416878f38572\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/plugin.js\":\"48662572be341de5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/promotion.js\":\"113531895263ca1c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/properties.js\":\"18ffa776278aefc5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/references.js\":\"110ebfa70003d690\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/report.js\":\"19265240019c257c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/roamMemo.js\":\"7f027514739d8f38\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/runtime.js\":\"47d128968589a60a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/schemaReconciliation.js\":\"9c02f447388f824d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/srsMarkers.js\":\"35caa889f049568b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/todo.js\":\"f685b1fb8012ce3a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/typeCandidates.js\":\"b334c9fe63a2005d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/roam-import/types.js\":\"d62319ecad873f6e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/search-health/index.js\":\"2dd1501bc6f9fc4c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/search-health/store.js\":\"85b0c75535068294\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/shortcut-help/HeaderItem.js\":\"1255a3f5ecea4574\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"d4b2579ab587d160\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/shortcut-help/index.js\":\"17b5dbf7297f010b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/shortcut-help/model.js\":\"be84c4d2dbdd2ce4\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/shortcut-help/toggleStore.js\":\"a46cc05dcc29fa74\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/shortcut-help/useKeyInspector.js\":\"9d1b461f28ab7502\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"d0e4b7b4a2ae18d7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/spatial-navigation/ShellDecorator.js\":\"730adc66689f5e77\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/spatial-navigation/actions.js\":\"0bcb13fb8f7d6f00\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/spatial-navigation/exclusionsFacet.js\":\"9d3a84738a62654b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/spatial-navigation/index.js\":\"65e41e02c8638f76\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/spatial-navigation/shell.js\":\"428fdd29e094a843\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/spatial-navigation/surface.js\":\"e5c9acf28ee6c157\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/spatial-navigation/walker.js\":\"939a0b9228c2f3d9\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-rescheduling/RescheduleToast.js\":\"131cda6fd7e9e054\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-rescheduling/dataExtension.js\":\"2398944734338421\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-rescheduling/index.js\":\"7b6bece2f0dc05de\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-rescheduling/indicator.js\":\"fef1c01659cd29b0\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-rescheduling/moveSrsState.js\":\"3d33084f581da75a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"015948a488656aa2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-rescheduling/scheduler.js\":\"364d631a44f183b8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-rescheduling/schema.js\":\"c9b8bfa464c7d795\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"7e2cd1df3c20a845\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-rescheduling/srsClipboard.js\":\"8cca0655c2a4fed8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"d76b674f54d4e31c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/DailyNoteReviewHint.js\":\"41dc274761e52ba8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/DeckPicker.js\":\"e5904e350fc0c6ef\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/ReviewControls.js\":\"481e71cddee56409\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/ReviewDeckRenderer.js\":\"84acd1fd71ad5c3c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/ReviewSession.js\":\"c6faec65b18de670\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/actions.js\":\"d6a65e32aadea07b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/archive.js\":\"de40dd1992f1c4dd\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/dataExtension.js\":\"01cdee10a176ae00\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/deck.js\":\"b7c80b8efea9adfa\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/dueQuery.js\":\"708f8bcc605bfa3c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/gradeDecision.js\":\"d266808c8440fdb2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/index.js\":\"f0a362556e7abab2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/keyHints.js\":\"ea57ea3cc9efb539\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/reviewCardLayout.js\":\"ac967d00eb99fbe7\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/reviewProgress.js\":\"f2f2c12856b81653\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/schema.js\":\"42a8ac9ca8267aa2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/srs-review/useDueCards.js\":\"e1d059be1e9728a8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/startup-metrics/index.js\":\"87f1ebc6c7f1ce58\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/startup-metrics/record.js\":\"47f2f044e4a5582e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/storage-persistence/index.js\":\"2abc9395403670ae\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/storage-persistence/persistenceStatus.js\":\"25d026ee624758b9\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/storage-persistence/requestAction.js\":\"113b60a6b16320cd\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/supertags/TypeChipsDecorator.js\":\"2083749afdb86d9a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/supertags/codeMirrorExtensions.js\":\"a53732375af280c8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/supertags/index.js\":\"6ce271a641e8c2bc\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/supertags/typeAutocomplete.js\":\"5dfe6713fd2c8715\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"5fa1e9bc35266b1e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/swipe-quick-actions/actions.js\":\"8a1bd6982edb9fc8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/swipe-quick-actions/anchor.js\":\"15ec777749c2af97\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/swipe-quick-actions/events.js\":\"ccb4b1672ce4c8b4\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/swipe-quick-actions/gestureActions.js\":\"36a6d214d6f46673\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/swipe-quick-actions/index.js\":\"fe9f5f799ebd5a01\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"044fdcf62cb8a593\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/sync-metrics/collect.js\":\"1b363c90d2d7a499\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/sync-metrics/index.js\":\"6947896b31b062b2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/sync-metrics/record.js\":\"f700d1eb99da1137\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/system-status/RejectionDialog.js\":\"f6c64843ebb495ef\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/system-status/SystemStatusHeaderItem.js\":\"37693fbdc97d5f00\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/system-status/index.js\":\"6a6b206e2648b2a1\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/system-status/model.js\":\"28e4c03af73471ca\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/system-status/queueCounts.js\":\"331ac6ab64c1bb1e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/system-status/rejectedHelpers.js\":\"2fd1f4a22356b933\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/system-status/rematerializeAction.js\":\"9674dfaeb09535cb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/system-status/useHysteresis.js\":\"40867f18c391a243\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/ColumnHeaders.js\":\"3154a98cc4c85804\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/QueryUi.js\":\"d337356baf5fd054\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/TableLayout.js\":\"b37f59913148c00a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/actions.js\":\"0b8b7b568deb1091\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/cellEdits.js\":\"2345a36f4e170751\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/childrenViews.js\":\"61fb881811078d74\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/columns.js\":\"97164d27f3ffed62\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/controller.js\":\"f76cb152bf8cc9ae\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/convert.js\":\"9adbd635287b1d56\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/dataExtension.js\":\"af5f3de6a157a913\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/index.js\":\"af19acb5e9ce5a6f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/keys.js\":\"e9f32f96c617e6fd\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/model.js\":\"f9d2cd23943486b8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/query/QueryText.js\":\"642db210e516296f\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/query/backfill.js\":\"b7332e859e1586d5\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/query/completion.js\":\"5fb7d00e7e46a96c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/query/format.js\":\"007e4b371cc88086\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/query/parse.js\":\"ada90efd7ee51a33\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/query/queryValue.js\":\"5715966b3834f54c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/query/registrations.js\":\"1f6727f245ba9b5c\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/query/source.js\":\"50b71030eac7ba77\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/registry.js\":\"5b4c25ae0984bbf2\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/rowGutter.js\":\"2b382314ee3f1db6\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/rowVerbs.js\":\"74451d604ee79900\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/schema.js\":\"ef7cfb4f4eb3c0a6\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/tables/sort.js\":\"fd92b5c63c727173\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/theme-toggle/effect.js\":\"e36e52fab2cb08ca\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/theme-toggle/index.js\":\"b78ffb50ae24d0bb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/theme-toggle/theme.js\":\"c81cc3847768d1e9\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/todo/actions.js\":\"1fbc4c5be986ed0d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/todo/dataExtension.js\":\"f3fac1ed1df640d8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/todo/index.js\":\"f00faa15429f127d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/todo/schema.js\":\"89e792c1aec7a4c3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/touch-selection/TouchSelectionLayer.js\":\"e6c20174566285f8\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/touch-selection/actions.js\":\"ef6a3d92e18d2919\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/touch-selection/defaultItems.js\":\"8e5c211085bb59cb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/touch-selection/facet.js\":\"61b0a9ca51668e65\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/touch-selection/holdRecognizer.js\":\"b905440337a947d4\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/touch-selection/index.js\":\"b79cea6194daa24d\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/update-indicator/UpdateIndicator.js\":\"e80b5f5eae7eaf8e\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/update-indicator/index.js\":\"b5a43d47a116b9ae\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/update-indicator/loadTimes.js\":\"0aa1e6542cb65580\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/video-player/VideoNotesRenderer.js\":\"d5a1bb881d2ba189\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/video-player/VideoPlayerRenderer.js\":\"3ce2cf22e4896a08\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/video-player/VideoTimeStamp.js\":\"c3741fc0f9573c76\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/video-player/actions.js\":\"a9f284ccdfcc7865\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/video-player/index.js\":\"fbdb99a5a4c8f263\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/video-player/markdown.js\":\"db80f83264a8b1ba\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/video-player/notes.js\":\"eef0cbf6b44b2927\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/video-player/registry.js\":\"ac4d9c4b405b99d3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/video-player/remark-timestamps.js\":\"eabf49b8c4bea5e3\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/video-player/view.js\":\"43c380c78d45b4fb\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/vim-link-hints/LinkHints.js\":\"7ea73f315237be42\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/vim-link-hints/index.js\":\"d5ca263c25278a16\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/vim-link-hints/model.js\":\"74242b17b69e3c9b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/vim-link-hints/settings.js\":\"9bcd331ac229d897\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/vim-normal-mode/actions.js\":\"064289e2fcd8319b\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/vim-normal-mode/index.js\":\"c9530576ce7025da\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/vim-normal-mode/interactions.js\":\"499cb5af362b762a\",\"/knowledge-medium/pr-preview/pr-1942/src/plugins/workspace-header/index.js\":\"8d38d79be4d3ec96\",\"/knowledge-medium/pr-preview/pr-1942/src/registerServiceWorker.js\":\"c1fad877f78011df\",\"/knowledge-medium/pr-preview/pr-1942/src/requestPersistentStorage.js\":\"d389195de5899069\",\"/knowledge-medium/pr-preview/pr-1942/src/services/authRequestDeadline.js\":\"08ee3afca7586689\",\"/knowledge-medium/pr-preview/pr-1942/src/services/authStorage.js\":\"3f3f10b51d48902c\",\"/knowledge-medium/pr-preview/pr-1942/src/services/powersync.js\":\"9a68116c5eb45c8f\",\"/knowledge-medium/pr-preview/pr-1942/src/services/supabase.js\":\"d88e0e4c24561e58\",\"/knowledge-medium/pr-preview/pr-1942/src/services/uploadErrorClassifier.js\":\"7670803729132aba\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/ActiveContexts.js\":\"423ef57b445b4d7c\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/HotkeyReconciler.js\":\"06d66deec8b0b2fc\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/WipeLocalDataDialog.js\":\"5f9976b2e3eaad9c\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/actionDispatch.js\":\"23c2f3d2e58e5508\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/actionKeyHints.js\":\"a8fd97c5cb6bbf90\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/actionRefItems.js\":\"4e5a7d683474560d\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/applyKeybindingOverrides.js\":\"7cc7e7d20aa7d230\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/blockActions.js\":\"b8c59e0857b86ced\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/blockMergeGesture.js\":\"d1329d51c0292449\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/canonicalizeChord.js\":\"d7b91030f8d7a8ab\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/defaultContexts.js\":\"919cfd1a718883f6\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/defaultShortcuts.js\":\"4c60f1b707ca5a2b\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/effectiveActions.js\":\"07924f8d8d6f6abd\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/formatChord.js\":\"84928e2510e8d47b\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/gestureAction.js\":\"2341a459ff566dd9\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/gestureBinding.js\":\"652ba087b9e3c045\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/holdRegistry.js\":\"b3d187aff7ae8577\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/keybindingConflicts.js\":\"6c7a21b6ba6816ce\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/keybindingOverrides.js\":\"60ed442da918ee90\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/pointerAction.js\":\"aec987f336ea2e4f\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/resolve.js\":\"3c162934afce5316\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/runAction.js\":\"0ddeb00d3f04461f\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/sequenceMatcher.js\":\"e59437cbc178f010\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/types.js\":\"247df0e9334f1ce7\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/useActionContext.js\":\"c15a62c24ff47410\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/useActionDiscovery.js\":\"5c324ff80155c2de\",\"/knowledge-medium/pr-preview/pr-1942/src/shortcuts/utils.js\":\"c182c84b28a36082\",\"/knowledge-medium/pr-preview/pr-1942/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1942/src/sw/bootStore.js\":\"4601ffe00a34d4e3\",\"/knowledge-medium/pr-preview/pr-1942/src/sw/previewDatabases.js\":\"0cd9e29d782a69c7\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/byteTransform.js\":\"1d3d32cabee46b79\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/attachmentCleaner.js\":\"120a75443ecb2536\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/bundle/attachmentParts.js\":\"f2cfc6adb8bb644f\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/bundle/bundleParts.js\":\"fd4a669d7d5071f7\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/bundle/bundleRecord.js\":\"5c84118ebad062b6\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/bundle/manifest.js\":\"6e9e57bab029cdcd\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/bundle/takeBundle.js\":\"9d7904b2d5e24a77\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/bundle/verifyBundle.js\":\"bdfa1858f424a0f4\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/cleaningStage.js\":\"d53faff46bfa1261\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/conversionKey.js\":\"d973d1d25431eb9b\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/conversionServer.js\":\"3a4da92b6905a735\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/flip.js\":\"5071f9a526613f39\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/flipAttempts.js\":\"26247bff0affe0fb\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/pages.js\":\"363c4e22eb703a6b\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/preflight.js\":\"f16af546a26dd27e\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/reseal.js\":\"4ad0baa8ab01860e\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/runConversion.js\":\"d3b174719df34638\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/runLock.js\":\"9e8fb6974ff8bf02\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/sealing.js\":\"d4d93c7a09c8319d\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/sealingStage.js\":\"969fcd696b72e669\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/stage.js\":\"005cf8ca54948d4e\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/conversion/verifyReseal.js\":\"3f7816c90d0517c0\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/crypto/aad.js\":\"69531e47657dd29a\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/crypto/aead.js\":\"0bcdc41f6176b301\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/crypto/base32.js\":\"aecea18ac7044046\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/crypto/base64url.js\":\"b104dd5cfeff1309\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/crypto/binaryEnvelope.js\":\"be65459f40f6cd6d\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/crypto/byteAead.js\":\"0240b50bb0922ed6\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/crypto/canary.js\":\"5abea3caf3872f9a\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/crypto/contentHash.js\":\"1b5bc95ae2f0f071\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/crypto/contentKey.js\":\"9c22864529c91ec4\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/crypto/derivedIdNamespace.js\":\"d9fd8483efad171a\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/crypto/envelope.js\":\"7c8457c04cd0a7ce\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/crypto/hex.js\":\"a1ddf630bef897b8\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/crypto/sha256Hex.js\":\"a989b2b25317bce1\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/crypto/workspaceKey.js\":\"10987ff36c071207\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/keys/conversionState.js\":\"15b01460db11ffde\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/keys/flows/createEncryptedWorkspace.js\":\"add47618005cc528\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/keys/flows/pastedKey.js\":\"89ff674dc3bdccd6\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"9b73862fbb454647\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/keys/flows/upgradeWorkspacePin.js\":\"5d6da60456707770\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/keys/keyStore.js\":\"8d17bced6cef7f3c\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/keys/mintWorkspaceKey.js\":\"265f08605ab1bae7\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/keys/modePin.js\":\"b2584275324568c9\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/keys/openWorkspaceKeys.js\":\"cfcc1a1d24476280\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/keys/resolveWorkspaceEntry.js\":\"4d72bd1b1da7f777\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/keys/resolver.js\":\"6c6fffee44877898\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/keys/workspaceAccess.js\":\"422896cc9f8dca05\",\"/knowledge-medium/pr-preview/pr-1942/src/sync/transform.js\":\"fd0b396267cdd2d1\",\"/knowledge-medium/pr-preview/pr-1942/src/themeBootDefaults.js\":\"e4c6e7c4e10bc7b9\",\"/knowledge-medium/pr-preview/pr-1942/src/types.js\":\"9fefec88815e9930\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/ClientLocalSettings.js\":\"26a21d88571afb6b\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/abortableSleep.js\":\"38debc92090df294\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/array.js\":\"465fd0feb46557f9\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/backlinkAutocomplete.js\":\"a8b6e8859c31d772\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/blockCrumbs.js\":\"05da9435643b0cfe\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/blockrefAutocomplete.js\":\"d6a34f0f4cc15d79\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/cadencedIdleJob.js\":\"14fff829f4cedfb2\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/callbackSet.js\":\"3a83070bdf8ef639\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/clientId.js\":\"165c5bb779c180da\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/codemirror.js\":\"3813dd0acb4530bb\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/codemirrorCompletion.js\":\"1522c2b04e9954b4\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/copy.js\":\"0e29d1beb79957bc\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/dailyPage.js\":\"d095794b575fd764\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/dbForensics.js\":\"c1ce6ceebb270dad\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/dbForensicsHooks.js\":\"d9d99f721f5beba2\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/deleteBlockThroughUi.js\":\"dcef359c1979fc8f\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/dialogs.js\":\"6b8976ea08675dcc\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/dom.js\":\"4dbe4f6dd5808673\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/downloadBlob.js\":\"6e96141122d8eee3\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/drawnWalk.js\":\"891837cf4e86e6ae\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/exportSqliteDb.js\":\"a55f5eac55ec10af\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/fileSystemAccess.js\":\"c4d6b677f4faef8b\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/flipSlide.js\":\"cc5cfb832788b32c\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/fnv1a.js\":\"f1306a3eeefa6405\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/formatBytes.js\":\"ed3e71fdea4b8402\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/fuzzyRank.js\":\"567dfcc4d461400c\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/idbKeyedStore.js\":\"10e25d3ab0f40ef9\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/idleCallbackPolyfill.js\":\"0c3004d78e6e1f47\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/keyboardAwareScroll.js\":\"1bf3d168611adaa7\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/keyboardViewport.js\":\"3961d092c78a45b4\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/lastWorkspace.js\":\"2b7fa572437f5e80\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/layoutColumns.js\":\"4693034148aa4430\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/layoutSessionDom.js\":\"bf692c29f7297baf\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/layoutSessionId.js\":\"65933d77f9856229\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/linkClickGestures.js\":\"cee894845dfdc90c\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/linkTargetAutocomplete.js\":\"9025443647c2d2e5\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/localDbCorruption.js\":\"1aa00b29f7f4b654\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/localDbRecovery.js\":\"819627fac9d45d08\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/markdownParser.js\":\"bb28c2797a6557a1\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/memoize.js\":\"cc665ea89b8ba877\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/nameFieldCommit.js\":\"213318879dcb6782\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/nameList.js\":\"6eecbb408ef409e7\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/navigation.js\":\"10867df1b1f4140b\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/omnilinerNamespace.js\":\"909032b3782981df\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/opfsPageScan.js\":\"535848691996a6c2\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/panelClearance.js\":\"cb77245b3817939b\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/panelHistory.js\":\"f388879fb1179799\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/panelLanes.js\":\"c0dbf18414a42003\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/panelLayoutProjection.js\":\"1b5fde022817035b\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/panelScrollAnchor.js\":\"0f01497a5c8208bf\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/panelUrlFlags.js\":\"4ab377e42bfdf8e0\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/platform.js\":\"ccf7f85eedb45b89\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/pluralize.js\":\"aa6de1e1e6ba93e4\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/propertyCreation.js\":\"3f9e94fdf726e6b4\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/propertyNavigation.js\":\"6314daacfc3d28ec\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/propertyValueContext.js\":\"27fa882d368d4bb2\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/react.js\":\"d04f921abd98b0b2\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/relativeDate.js\":\"7ab56b65261dd964\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/relativeTime.js\":\"e212ad0baf226dbe\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/renderScope.js\":\"ca038b732fdc33e9\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/resolvedThenable.js\":\"434b0c777a8a1f71\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/routing.js\":\"3d3ba5b8c4843726\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/safeMode.js\":\"52a3dd287b6b82e3\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/scheduleIdle.js\":\"8c7b6eaa7060a001\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/screenWakeLock.js\":\"d370ffa4b22227ac\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/selection.js\":\"f5536c617f6a6b4c\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/softKeyboardGrab.js\":\"a0b669107d4c7751\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/startupTimeline.js\":\"22bbb1fa198b9b2f\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/state.js\":\"7ce0cf159b985558\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/string.js\":\"422e994414879b68\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/surfaceZoom.js\":\"0f8a50fa325e05ae\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/time.js\":\"23027c8bf157b3ed\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/toast.js\":\"6294eece8a1c42b3\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/toggleStore.js\":\"b2a6f5b32d4f0f75\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/untilStopped.js\":\"6846fc170deef055\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/userActivity.js\":\"3537636d098865da\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/viewTransition.js\":\"43c9f3cab6f87f1b\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/viewport.js\":\"efa5391b1230fb8c\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/webLock.js\":\"f73b634a5f5e1d8a\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/workspaceRecovery.js\":\"c33f9e5576961d09\",\"/knowledge-medium/pr-preview/pr-1942/src/utils/workspaceSnapshotStore.js\":\"6d878279bf4be488\",\"/knowledge-medium/pr-preview/pr-1942/src/vendor/react-compiler-runtime.js\":\"5493e2bc47452a4f\",\"/knowledge-medium/pr-preview/pr-1942/src/vendor/react-dom-client.js\":\"429c7b35f88c60a6\",\"/knowledge-medium/pr-preview/pr-1942/src/vendor/react-dom-server-edge.js\":\"ade1827e30c7f74c\",\"/knowledge-medium/pr-preview/pr-1942/src/vendor/react-dom-server.js\":\"328540d6fad3900e\",\"/knowledge-medium/pr-preview/pr-1942/src/vendor/react-dom-static-edge.js\":\"7377b95274272655\",\"/knowledge-medium/pr-preview/pr-1942/src/vendor/react-dom-static.js\":\"beeeb609f700e4d9\",\"/knowledge-medium/pr-preview/pr-1942/src/vendor/react-dom-test-utils.js\":\"a9d6a81b896fb2b1\",\"/knowledge-medium/pr-preview/pr-1942/src/vendor/react-dom.js\":\"681527f7db17e096\",\"/knowledge-medium/pr-preview/pr-1942/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1942/src/vendor/react-jsx-runtime.js\":\"61c2a5abc24b858b\",\"/knowledge-medium/pr-preview/pr-1942/src/vendor/react.js\":\"8aaf47f73e9f67e0\",\"/knowledge-medium/pr-preview/pr-1942/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1942/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1942/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

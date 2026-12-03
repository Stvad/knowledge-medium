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
		buildId: "a87bf7f9dc6e-fa4e38b1",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1943/\":\"8dc19ea7a5cbd885\",\"/knowledge-medium/pr-preview/pr-1943/index.html\":\"8dc19ea7a5cbd885\",\"/knowledge-medium/pr-preview/pr-1943/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1943/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1943/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1943/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1943/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1943/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1943/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1943/assets/FacadeVFS-CZwfSbhx.js\":\"4c3d198e4d3877fc\",\"/knowledge-medium/pr-preview/pr-1943/assets/OPFSCoopSyncVFS-CsNFRZmv.js\":\"ab3ace68ba51b208\",\"/knowledge-medium/pr-preview/pr-1943/assets/OPFSWriteAheadVFS-Bdv4Bklo.js\":\"d31bcb1f909982aa\",\"/knowledge-medium/pr-preview/pr-1943/assets/wa-sqlite-BibhcxaU.js\":\"a912d8ce473152aa\",\"/knowledge-medium/pr-preview/pr-1943/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1943/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1943/assets/wa-sqlite-async-DuUFGsyt.js\":\"57db620bbb9cfa48\",\"/knowledge-medium/pr-preview/pr-1943/assets/worker-CfCHbgIf.js\":\"d994756c6a8a03a3\",\"/knowledge-medium/pr-preview/pr-1943/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1943/chunks/app-FQusuwCG.js\":\"80607644f43287be\",\"/knowledge-medium/pr-preview/pr-1943/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1943/index.js\":\"9360471e9bfb82f8\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1943/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1943/assets/AccessHandlePoolVFS-EG4vkZxv.js\":\"87309814373470a3\",\"/knowledge-medium/pr-preview/pr-1943/assets/IDBBatchAtomicVFS-kqWTL1-w.js\":\"50c1ffea5c0d0b79\",\"/knowledge-medium/pr-preview/pr-1943/assets/MemoryVFS-ChslB9-b.js\":\"04f90bb8d70cb94c\",\"/knowledge-medium/pr-preview/pr-1943/assets/SimpleOpfsFileSystem-POLq9WAv.js\":\"94118a046a1df1af\",\"/knowledge-medium/pr-preview/pr-1943/assets/mc-wa-sqlite-B6K4Twpe.js\":\"7b7e3d8f7798f1a3\",\"/knowledge-medium/pr-preview/pr-1943/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1943/assets/mc-wa-sqlite-async-C06ywcJs.js\":\"92db8f30bbaac653\",\"/knowledge-medium/pr-preview/pr-1943/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1943/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1943/chunks/AccessHandlePoolVFS-CoMHTEE9.js\":\"3dc6e7439bd44ebc\",\"/knowledge-medium/pr-preview/pr-1943/chunks/FacadeVFS-D7k4FM0-.js\":\"049d003c28760786\",\"/knowledge-medium/pr-preview/pr-1943/chunks/IDBBatchAtomicVFS-CZNCSCt6.js\":\"79394327d1622276\",\"/knowledge-medium/pr-preview/pr-1943/chunks/MemoryVFS-CsH9Ob2d.js\":\"5b10a56113d5c913\",\"/knowledge-medium/pr-preview/pr-1943/chunks/OPFSCoopSyncVFS-C9X_bU8G.js\":\"7e1097445b73eab9\",\"/knowledge-medium/pr-preview/pr-1943/chunks/OPFSWriteAheadVFS-BQo3gfMN.js\":\"a973fb0301d11eee\",\"/knowledge-medium/pr-preview/pr-1943/chunks/Preview-DIOaVnjD.js\":\"38f84e275340b976\",\"/knowledge-medium/pr-preview/pr-1943/chunks/SimpleOpfsFileSystem-CMenwsUV.js\":\"dda54ca68aac6df1\",\"/knowledge-medium/pr-preview/pr-1943/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1943/chunks/card-BGoESLEn.js\":\"b66152a18dd742d5\",\"/knowledge-medium/pr-preview/pr-1943/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1943/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1943/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1943/chunks/dist-CvxGggIu.js\":\"e162512d5ee29210\",\"/knowledge-medium/pr-preview/pr-1943/chunks/freezeExtensionImports-BzlY2__f.js\":\"afc2ed50801f44cb\",\"/knowledge-medium/pr-preview/pr-1943/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1943/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1943/chunks/mc-wa-sqlite-SQj49Elh.js\":\"f60b00cbb67f6f40\",\"/knowledge-medium/pr-preview/pr-1943/chunks/mc-wa-sqlite-async-BPutPtUk.js\":\"4ed00784d2c685e2\",\"/knowledge-medium/pr-preview/pr-1943/chunks/react-5ti7UC-v.js\":\"0ac4f4d0446506e9\",\"/knowledge-medium/pr-preview/pr-1943/chunks/react-AzDMQe-v.js\":\"a82e2d7ffa53fada\",\"/knowledge-medium/pr-preview/pr-1943/chunks/react-BD15wPcO.js\":\"91882550d456fb28\",\"/knowledge-medium/pr-preview/pr-1943/chunks/react-Cmz3tZj1.js\":\"d0340a8a9a30afdd\",\"/knowledge-medium/pr-preview/pr-1943/chunks/react-DEX8n7cn.js\":\"b2dd49bfd77ad950\",\"/knowledge-medium/pr-preview/pr-1943/chunks/react-Di_SjPF6.js\":\"56bf60040c8264c1\",\"/knowledge-medium/pr-preview/pr-1943/chunks/react-DrXBU8Dk.js\":\"c0bd90979fac3936\",\"/knowledge-medium/pr-preview/pr-1943/chunks/react-M3a7q2ib.js\":\"c49863d0f1c181ed\",\"/knowledge-medium/pr-preview/pr-1943/chunks/react-dom-server-legacy.browser.production-BvTP0O-v.js\":\"bd1fede74de618f1\",\"/knowledge-medium/pr-preview/pr-1943/chunks/react-dom-server.browser.production-Dmnum9ws.js\":\"87b25d575739a419\",\"/knowledge-medium/pr-preview/pr-1943/chunks/react-dom-server.edge.production-BmcvDxYo.js\":\"8c9982f41988f740\",\"/knowledge-medium/pr-preview/pr-1943/chunks/server.browser-3vznzHbF.js\":\"761ccd9e3ca82283\",\"/knowledge-medium/pr-preview/pr-1943/chunks/textarea-CJvHEDOu.js\":\"798a784db835b9ec\",\"/knowledge-medium/pr-preview/pr-1943/chunks/ui-eICPHz-k.js\":\"093ce1a8661b764c\",\"/knowledge-medium/pr-preview/pr-1943/chunks/wa-sqlite-CB2uz_SD.js\":\"2498cf3ce492c79c\",\"/knowledge-medium/pr-preview/pr-1943/chunks/wa-sqlite-async-DAjBkNWH.js\":\"351665056ab5d592\",\"/knowledge-medium/pr-preview/pr-1943/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1943/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1943/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1943/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1943/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1943/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1943/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1943/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1943/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1943/src/App.js\":\"06ffbef60e117533\",\"/knowledge-medium/pr-preview/pr-1943/src/appUpdate.js\":\"0dfeb70693e529f2\",\"/knowledge-medium/pr-preview/pr-1943/src/appVersion.js\":\"c7d074287b4cf831\",\"/knowledge-medium/pr-preview/pr-1943/src/bootstrap/initialLayout.js\":\"bad0a4a400f84d9a\",\"/knowledge-medium/pr-preview/pr-1943/src/bootstrap/openWorkspaceData.js\":\"7ed00a54c0b489ce\",\"/knowledge-medium/pr-preview/pr-1943/src/bootstrap/resolveWorkspace.js\":\"0c15dc62cc778078\",\"/knowledge-medium/pr-preview/pr-1943/src/bootstrap/workspaceBootstrap.js\":\"512ebecde45be157\",\"/knowledge-medium/pr-preview/pr-1943/src/components/BlockComponent.js\":\"a7737776c96259a6\",\"/knowledge-medium/pr-preview/pr-1943/src/components/BlockCrumbs.js\":\"178a7a28497422ad\",\"/knowledge-medium/pr-preview/pr-1943/src/components/BlockEditor.js\":\"f9364e1d3ba01ed7\",\"/knowledge-medium/pr-preview/pr-1943/src/components/BlockLoadingPlaceholder.js\":\"ac80e8bbd160c3f6\",\"/knowledge-medium/pr-preview/pr-1943/src/components/BlockProperties.js\":\"d06a243316de4300\",\"/knowledge-medium/pr-preview/pr-1943/src/components/BlockSearchPicker.js\":\"79a90785d69d19de\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ConfirmBulkDeleteDialog.js\":\"9fe2860f37a43ba1\",\"/knowledge-medium/pr-preview/pr-1943/src/components/DividerHandle.js\":\"d30f3473f9ff340a\",\"/knowledge-medium/pr-preview/pr-1943/src/components/DraftEditor.js\":\"265d1cf8dc68d930\",\"/knowledge-medium/pr-preview/pr-1943/src/components/GutterPill.js\":\"546e50564c62002e\",\"/knowledge-medium/pr-preview/pr-1943/src/components/Header.js\":\"4432071c1c78b45a\",\"/knowledge-medium/pr-preview/pr-1943/src/components/LazyBlockComponent.js\":\"5501dfb92ec78a7f\",\"/knowledge-medium/pr-preview/pr-1943/src/components/Login.js\":\"a836e7e8b5b5843a\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ZoomableSurface.js\":\"a75aad6c28ed09ab\",\"/knowledge-medium/pr-preview/pr-1943/src/components/editModeKeepalive.js\":\"8dadd92cc405e5c3\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyDisplay/PropertyDisplayScope.js\":\"c3bb237ff82fe4bb\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"74c4a912086062f6\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyEditors/RefPropertyEditor.js\":\"e3d64f2443257195\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyEditors/RefTargetTypePicker.js\":\"2271b83088b6d49e\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyEditors/SelectPropertyEditor.js\":\"8de83c27fdf74254\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyEditors/TypesPropertyEditor.js\":\"10b7eee840663774\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyEditors/defaults.js\":\"add9dcb9f4fbfa9d\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyEditors/kernelValuePresets.js\":\"b696debbadb5a43f\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyEditors/selectablePresets.js\":\"d1c00a10cbf06d5c\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyEditors/typesPropertyUi.js\":\"463f160db776029c\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyPanel/AddPropertyForm.js\":\"e2892b270e416ba9\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyPanel/PropertyPicker.js\":\"2f9bce5ba416c8a0\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyPanel/PropertyRow.js\":\"c8f0be4dd2d90b50\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyPanel/Rows.js\":\"2aa6650cc8051afb\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyPanel/actions.js\":\"377f256ba698b78f\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyPanel/declarationOnly.js\":\"462ed7ef3eee15b0\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyPanel/layout.js\":\"2c99df4fd350d75f\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyPanel/model.js\":\"778c0dc5c9d2459b\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyPanel/shapeUi.js\":\"8bd7f50415f1475e\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyPanel/shapes.js\":\"0a299ed862f8aef2\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyPanel/usePropertyEditingActivation.js\":\"0b9b57b6178691c4\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyPanel/visibility.js\":\"7a3b5602e74c653d\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyPanelSections.js\":\"4de5977763229782\",\"/knowledge-medium/pr-preview/pr-1943/src/components/references/BlockEmbed.js\":\"b624b3cfd8b88936\",\"/knowledge-medium/pr-preview/pr-1943/src/components/references/BlockLink.js\":\"e420e38a37f103f0\",\"/knowledge-medium/pr-preview/pr-1943/src/components/references/BlockRef.js\":\"769199c2d32298c8\",\"/knowledge-medium/pr-preview/pr-1943/src/components/references/CompactReferenceLink.js\":\"05067cf2c7b5a607\",\"/knowledge-medium/pr-preview/pr-1943/src/components/references/ReferenceLink.js\":\"8075a4f39313cc8a\",\"/knowledge-medium/pr-preview/pr-1943/src/components/references/cycleGuard.js\":\"628ab558be2a7a9a\",\"/knowledge-medium/pr-preview/pr-1943/src/components/references/cycleGuardContext.js\":\"a466f1e2701a5e3e\",\"/knowledge-medium/pr-preview/pr-1943/src/components/references/linkInteraction.js\":\"1d5b3a3628720e68\",\"/knowledge-medium/pr-preview/pr-1943/src/components/references/referenceLayout.js\":\"1f9be72d65d96392\",\"/knowledge-medium/pr-preview/pr-1943/src/components/references/useBlockRefAncestors.js\":\"2284a75e2550ea36\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/BlockGutter.js\":\"4be8217615424e83\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/BlockInfoDialog.js\":\"0d8dcb400e5d5aec\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/BlockReadText.js\":\"3f411bd9320761d8\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/BlockTypeBlockRenderer.js\":\"97fdac97bfad295c\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/BulletHoverCard.js\":\"c0ec3bba32b43d3e\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/CodeMirrorContentRenderer.js\":\"b9003f6a80b54d06\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"49d0074b0418530a\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/ColumnResizeHandles.js\":\"ccebf6530ad4d57f\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"f5b6d406a79ab3df\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/DefaultBlockRenderer.js\":\"0517e3be6765e41a\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/LayoutRenderer.js\":\"ba4290ad5e357609\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/MarkdownContentRenderer.js\":\"41729e4f0dec71c8\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/MissingDataRenderer.js\":\"26388512eca5fd75\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/PanelRenderer.js\":\"e27d169a8201b548\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/PropertySchemaBlockRenderer.js\":\"dd06c60694581d4a\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/TopLevelRenderer.js\":\"57571c9883b8b5ba\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/blockGutterMode.js\":\"edb9086e7475d09e\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/blockTitleText.js\":\"1fd82f8b5f02ca34\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/fieldCreationKeydown.js\":\"f8cddeedec0359bc\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/layoutRootContext.js\":\"92e0271136f9574c\",\"/knowledge-medium/pr-preview/pr-1943/src/components/typeChip/TypeChip.js\":\"a80b8acd208af85b\",\"/knowledge-medium/pr-preview/pr-1943/src/components/typeChip/chipStyle.js\":\"d2c7023c684ae803\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/anchored-floating.js\":\"e03092422c55dda9\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/button.js\":\"4e805307237813d1\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/card.js\":\"2314d12fff2753de\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/checkbox.js\":\"162e32c2aa36c01f\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/collapsible.js\":\"2ef14118a1dc6808\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/command.js\":\"2681e08610a6367a\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/context-menu.js\":\"f3fbb4cf5fc9b7d8\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/dialog.js\":\"4aaa83f49cb712d1\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/dropdown-menu.js\":\"e230af460da6cd6c\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/floating-listbox.js\":\"9cba379c7f9bd0b9\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/index.js\":\"78d64d2344d228ec\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/input.js\":\"16004e163a813699\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/kbd.js\":\"a0a29b68cd380883\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/label.js\":\"c1c0162229b2c30a\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/textarea.js\":\"b1a81258b0aa5ec8\",\"/knowledge-medium/pr-preview/pr-1943/src/components/useEditModeYieldKeepalive.js\":\"0c384fe80c656eea\",\"/knowledge-medium/pr-preview/pr-1943/src/components/util/BootFallback.js\":\"3636f845f733dd16\",\"/knowledge-medium/pr-preview/pr-1943/src/components/util/FocusedRowLazyMount.js\":\"bd905b9ca398091b\",\"/knowledge-medium/pr-preview/pr-1943/src/components/util/LazyViewportMount.js\":\"c05e8e3aabc5ac56\",\"/knowledge-medium/pr-preview/pr-1943/src/components/util/LocalDbCorruptionFallback.js\":\"7166a131cff8eb73\",\"/knowledge-medium/pr-preview/pr-1943/src/components/util/error.js\":\"46eac6ff11db8051\",\"/knowledge-medium/pr-preview/pr-1943/src/components/util/lazyMountRegistry.js\":\"f7a18e26a49950c0\",\"/knowledge-medium/pr-preview/pr-1943/src/components/util/suspense.js\":\"62498cc119df5721\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/CreateWorkspaceDialog.js\":\"5430c8fa8e6bf926\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/PendingInvitations.js\":\"b96f30890a54cceb\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/SyncProgress.js\":\"0a2452e874bec04a\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/UnlockProgress.js\":\"93a8163addb40667\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/WorkspaceKeyGate.js\":\"d1ce1fdd386033f7\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/WorkspaceSettingsDialog.js\":\"23f5cf025db03043\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/WorkspaceSwitcher.js\":\"d247e1649fb42d1b\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/WorkspaceSyncGate.js\":\"e65de308bcc9d9f8\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/conversion/ConversionFlow.js\":\"02da0ceb6bf34c0f\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/conversion/ConversionFlowHost.js\":\"493ae6bdfd6147b2\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/conversion/EncryptionSection.js\":\"d87f175a4587856b\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/conversion/attachmentPrompts.js\":\"6bb2d9d96c52fda0\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/conversion/bundleFolderPrompts.js\":\"9806e149854afcc9\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/conversion/conversionFlowDeps.js\":\"b1433945c814a4cd\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/conversion/conversionFlowStore.js\":\"8b0c67a53390fa15\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/conversion/flowUi.js\":\"7e92e0cd592b6a98\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/conversion/useConversionRun.js\":\"a120695c6b42c9c5\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/keyUi.js\":\"2e209802eecf9109\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/useCloseOnKeyLoss.js\":\"b53df85a04cf7d90\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/useCloseOnServerE2ee.js\":\"af0fd104573bf8d7\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/workspaceUnlocked.js\":\"9bca9b1044a54467\",\"/knowledge-medium/pr-preview/pr-1943/src/context/backgroundSubtree.js\":\"642bea30c4ddb241\",\"/knowledge-medium/pr-preview/pr-1943/src/context/block.js\":\"20605547837262ed\",\"/knowledge-medium/pr-preview/pr-1943/src/context/layoutWsContext.js\":\"66c8c3072fb58933\",\"/knowledge-medium/pr-preview/pr-1943/src/context/propertyDisplay.js\":\"499751dc2b4ce8d4\",\"/knowledge-medium/pr-preview/pr-1943/src/context/repo.js\":\"5fc9a64dbe1f6905\",\"/knowledge-medium/pr-preview/pr-1943/src/data/aliasClaim.js\":\"f82dbdb621e0a4fa\",\"/knowledge-medium/pr-preview/pr-1943/src/data/aliasSeatNamespace.js\":\"ef9fa6149c223ad3\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/blockData.js\":\"d71ea43a2e068e4d\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/blockType.js\":\"b6d2cf55ed0872b0\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/changeScope.js\":\"98ff252281aa27ce\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/codecs.js\":\"305b405ed069ac83\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/derivedData.js\":\"3ccba800ecc3fd9d\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/errors.js\":\"90eee549bfff64bc\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/events.js\":\"499471c85411baf5\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/handle.js\":\"4e8d046d78d68aa1\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/index.js\":\"005ed0004d52a4c4\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/mutator.js\":\"b02736550c49aba7\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/processor.js\":\"28c60b5e998d896f\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/propertySchema.js\":\"5d9a2af3c7633250\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/query.js\":\"3c91cd7b2b0fe278\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/sameTxProcessor.js\":\"ac614624719a9ebf\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/schema.js\":\"4e8d046d78d68aa1\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/tx.js\":\"4e8d046d78d68aa1\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/typedBlockQuery.js\":\"e3a7d91dbe728777\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/user.js\":\"f4232c6a8cdd5ce8\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/valuePresetCore.js\":\"930ba7211568b233\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/valuePresets.js\":\"8ccb18d3b6358ba1\",\"/knowledge-medium/pr-preview/pr-1943/src/data/attachmentCleanerIOVerb.js\":\"fc73cddab5b64cd6\",\"/knowledge-medium/pr-preview/pr-1943/src/data/block.js\":\"ff0112b2287e3468\",\"/knowledge-medium/pr-preview/pr-1943/src/data/blockCache.js\":\"564206b62f20bb85\",\"/knowledge-medium/pr-preview/pr-1943/src/data/blockId.js\":\"5f2c698350a449a5\",\"/knowledge-medium/pr-preview/pr-1943/src/data/blockLiveness.js\":\"602086cbe6eb630c\",\"/knowledge-medium/pr-preview/pr-1943/src/data/blockMerge.js\":\"76af13bc3917934f\",\"/knowledge-medium/pr-preview/pr-1943/src/data/blockSchema.js\":\"b515119b629596c6\",\"/knowledge-medium/pr-preview/pr-1943/src/data/blockTypeLookup.js\":\"7dd6fa74dda61f29\",\"/knowledge-medium/pr-preview/pr-1943/src/data/blockTypes.js\":\"4d1946662a5c0fa6\",\"/knowledge-medium/pr-preview/pr-1943/src/data/childrenView.js\":\"15b15ed50836c2dc\",\"/knowledge-medium/pr-preview/pr-1943/src/data/clientContext.js\":\"58f851ea3ba264f3\",\"/knowledge-medium/pr-preview/pr-1943/src/data/dbFileSiblings.js\":\"7aa57a7408180bb5\",\"/knowledge-medium/pr-preview/pr-1943/src/data/definitionSeeds.js\":\"e6de8413dc0bd4fc\",\"/knowledge-medium/pr-preview/pr-1943/src/data/derivedIds.js\":\"c44a83b66686af28\",\"/knowledge-medium/pr-preview/pr-1943/src/data/drawnSubtree.js\":\"a9c072ce6962f031\",\"/knowledge-medium/pr-preview/pr-1943/src/data/facetBridge.js\":\"fa79a2f72684e480\",\"/knowledge-medium/pr-preview/pr-1943/src/data/facets.js\":\"598f76d28077b371\",\"/knowledge-medium/pr-preview/pr-1943/src/data/globalState.js\":\"500287afdcaefa88\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/aliasClaimRederiveProcessor.js\":\"7e12563d79eab4e9\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/ancestorBatch.js\":\"31c6d74d47a81572\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/blockTypeTypeifyProcessor.js\":\"9166c3eea52bbdc7\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/clientSchema.js\":\"53059945235e8a1f\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/commitPipeline.js\":\"6346d389ed1a5853\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/devAssertions.js\":\"da47625349cb00a3\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/firstSync.js\":\"291dca3d4f3fdf9c\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/freshInitialLoad.js\":\"469d5b473a061b0f\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/graphBackfillClaim.js\":\"961e8a7d799d1c53\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/handleStore.js\":\"6822536ee5d14082\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/idleMarkerJobs.js\":\"ac9f044bc5772da8\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/initialDownload.js\":\"e0a0676be476f88f\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/initializeClientDatabase.js\":\"731d56fec58c80d2\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/jsonCanonical.js\":\"d1739962579c2c4e\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/kernelInvalidation.js\":\"a311bf61251bbd10\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/kernelProcessors.js\":\"98855b242f379301\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/kernelQueries.js\":\"a7cf08e80a96af2c\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/mergeTypeMembershipProcessor.js\":\"ff808f3f5cc8b165\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/normalizeReferencesProcessor.js\":\"46e5ba36e0af59cb\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/poolInstrumentation.js\":\"c3599a87b83c748b\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/processorRunner.js\":\"004bf4e2d54b7208\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/propertyCellBackfill.js\":\"2957a8d87644ec03\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/propertyChildMint.js\":\"99d5a5770efdf6f7\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/propertyChildrenProcessor.js\":\"3608ae4b8caf7b66\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/propertyDefinitionChangeProcessor.js\":\"75a982ba57669288\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/propertyDefinitionSynthesis.js\":\"d756ea7ac5d437a5\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/propertyKeyScan.js\":\"d51deb1c4cf0075f\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/propertySchemaResolution.js\":\"2876cc0e667458f5\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/propertyValueEdits.js\":\"2844c35dc1cecca0\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/raiseProtocol.js\":\"ff3b863900206e00\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/readBatch.js\":\"8dc65c528962218b\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/refProjection.js\":\"3097326c6934b4d8\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/referenceTargetLookups.js\":\"eace5ebd388138cb\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/referenceTargetProcessor.js\":\"0f185be1258b9174\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/replayMerge.js\":\"08b78ec5f73227be\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/sqlBinds.js\":\"255e117cf7b528b4\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"f1fc4e06be87dfd8\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/syncObserver/arrivalProcessors.js\":\"56907f2b6b3a7c67\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/syncObserver/invalidate.js\":\"43c0bfb6515dcacc\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/syncObserver/materialize.js\":\"cf607df073de7935\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/syncObserver/observer.js\":\"2833a26d18ba87ff\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/syncObserver/reconcile.js\":\"dce675ef2e00ef3a\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/timingMetrics.js\":\"f6570d73ec7a3716\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/treeQueries.js\":\"e7b9e17954c64cb3\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/txEngine.js\":\"e7fc8367ed951d13\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/txSnapshots.js\":\"90d7cfb0512e1e28\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/typedBlockQuery.js\":\"6d8cb5099252669f\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/undoManager.js\":\"452ebc1b660a43c6\",\"/knowledge-medium/pr-preview/pr-1943/src/data/invalidation.js\":\"839a25858805da07\",\"/knowledge-medium/pr-preview/pr-1943/src/data/kernelDataExtension.js\":\"b5664451e1c2a4cb\",\"/knowledge-medium/pr-preview/pr-1943/src/data/kernelPage.js\":\"8a35cb9ed0af4d5c\",\"/knowledge-medium/pr-preview/pr-1943/src/data/kernelValuePresetCores.js\":\"99638903682886d5\",\"/knowledge-medium/pr-preview/pr-1943/src/data/localDbCorruptionSignal.js\":\"cc3da0697a34577d\",\"/knowledge-medium/pr-preview/pr-1943/src/data/localDbStorage.js\":\"2210bdd29f86259d\",\"/knowledge-medium/pr-preview/pr-1943/src/data/localDbVfs.js\":\"ed5e6744a021639b\",\"/knowledge-medium/pr-preview/pr-1943/src/data/localSchema.js\":\"5a51575a69087dd2\",\"/knowledge-medium/pr-preview/pr-1943/src/data/maintenance.js\":\"5b96c88a6ce141a0\",\"/knowledge-medium/pr-preview/pr-1943/src/data/mergeProperties.js\":\"e7fdb52f2654b8cd\",\"/knowledge-medium/pr-preview/pr-1943/src/data/metricsConsoleHook.js\":\"8fd7ce33e9307607\",\"/knowledge-medium/pr-preview/pr-1943/src/data/migrationsPage.js\":\"8448cd5edd927927\",\"/knowledge-medium/pr-preview/pr-1943/src/data/mutators.js\":\"da78775b1d1a9d7e\",\"/knowledge-medium/pr-preview/pr-1943/src/data/orderKey.js\":\"108712a67e4b7da5\",\"/knowledge-medium/pr-preview/pr-1943/src/data/orderKeyPlacement.js\":\"3a99eec8e5267404\",\"/knowledge-medium/pr-preview/pr-1943/src/data/outlineSurface.js\":\"d87064f202f3634e\",\"/knowledge-medium/pr-preview/pr-1943/src/data/pendingEditorContent.js\":\"8af7726140670e79\",\"/knowledge-medium/pr-preview/pr-1943/src/data/pendingUploadsSql.js\":\"b0150d40a638b77c\",\"/knowledge-medium/pr-preview/pr-1943/src/data/pluginStateExtensions.js\":\"5287aa4b7de66e28\",\"/knowledge-medium/pr-preview/pr-1943/src/data/powerSyncLogger.js\":\"2a146a78ff19712d\",\"/knowledge-medium/pr-preview/pr-1943/src/data/projectorRuntime.js\":\"7d56b208240ab5c4\",\"/knowledge-medium/pr-preview/pr-1943/src/data/properties.js\":\"d9a88bdaa603ccc2\",\"/knowledge-medium/pr-preview/pr-1943/src/data/propertiesPage.js\":\"232cfd0934045fcc\",\"/knowledge-medium/pr-preview/pr-1943/src/data/propertyChildren.js\":\"6f88faab1d9d6df9\",\"/knowledge-medium/pr-preview/pr-1943/src/data/propertyDefinitionFanout.js\":\"4f325ae92e503250\",\"/knowledge-medium/pr-preview/pr-1943/src/data/propertyDefinitionMetadata.js\":\"836c867a129da4ed\",\"/knowledge-medium/pr-preview/pr-1943/src/data/propertyDefinitionRegistry.js\":\"23bdd79e481921fa\",\"/knowledge-medium/pr-preview/pr-1943/src/data/propertyDisplayMode.js\":\"af2274fd75ecfcc9\",\"/knowledge-medium/pr-preview/pr-1943/src/data/propertyRowCreation.js\":\"a750caf89a3d7609\",\"/knowledge-medium/pr-preview/pr-1943/src/data/propertySchemaCreation.js\":\"b467c28c29bf9945\",\"/knowledge-medium/pr-preview/pr-1943/src/data/propertySeeds.js\":\"c03e632d209a47f8\",\"/knowledge-medium/pr-preview/pr-1943/src/data/recentsPage.js\":\"de00f2de36a693b0\",\"/knowledge-medium/pr-preview/pr-1943/src/data/refTargetComparableProperty.js\":\"923bc25cfd50b4ef\",\"/knowledge-medium/pr-preview/pr-1943/src/data/referenceBlock.js\":\"44a97e0462e1b13c\",\"/knowledge-medium/pr-preview/pr-1943/src/data/rejectedUploads.js\":\"6df33ab3d8363df4\",\"/knowledge-medium/pr-preview/pr-1943/src/data/releasePowerSyncConnection.js\":\"c9198a2cc522ac6f\",\"/knowledge-medium/pr-preview/pr-1943/src/data/repo.js\":\"42f62753ed4b6482\",\"/knowledge-medium/pr-preview/pr-1943/src/data/repoProvider.js\":\"eb4ba3d49178d864\",\"/knowledge-medium/pr-preview/pr-1943/src/data/rowProperty.js\":\"582d543d5656b537\",\"/knowledge-medium/pr-preview/pr-1943/src/data/searchFilter.js\":\"2daf70355be259f7\",\"/knowledge-medium/pr-preview/pr-1943/src/data/seedIdentityLedger.js\":\"03d62033edf57674\",\"/knowledge-medium/pr-preview/pr-1943/src/data/stateBlocks.js\":\"df1a6f7f76892320\",\"/knowledge-medium/pr-preview/pr-1943/src/data/structuralEditPolicy.js\":\"83c7295dc2b029ea\",\"/knowledge-medium/pr-preview/pr-1943/src/data/structuralInsert.js\":\"0d959598913a8f24\",\"/knowledge-medium/pr-preview/pr-1943/src/data/subtreeDelete.js\":\"dad8e7de5f218fef\",\"/knowledge-medium/pr-preview/pr-1943/src/data/syncStreamLock.js\":\"3ec7e4547a16ffe6\",\"/knowledge-medium/pr-preview/pr-1943/src/data/syncedTableSqlRecognizer.js\":\"03b25be43aba8a90\",\"/knowledge-medium/pr-preview/pr-1943/src/data/syncedTableWriteGuard.js\":\"b6c052e278b979f3\",\"/knowledge-medium/pr-preview/pr-1943/src/data/targets.js\":\"3bf4fef52bea7f93\",\"/knowledge-medium/pr-preview/pr-1943/src/data/typeColors.js\":\"631ccb4a2a06b07a\",\"/knowledge-medium/pr-preview/pr-1943/src/data/typeDefinitionMetadata.js\":\"18940463df479a2e\",\"/knowledge-medium/pr-preview/pr-1943/src/data/typeDefinitionRegistry.js\":\"accd2e835f5f54ec\",\"/knowledge-medium/pr-preview/pr-1943/src/data/typeExtraction.js\":\"a40253f30667fdf2\",\"/knowledge-medium/pr-preview/pr-1943/src/data/typeInitialValues.js\":\"657fdd633dfec0ca\",\"/knowledge-medium/pr-preview/pr-1943/src/data/typePropertyGroups.js\":\"5978b7dca71c3caf\",\"/knowledge-medium/pr-preview/pr-1943/src/data/typeSeeds.js\":\"972af51778964ba8\",\"/knowledge-medium/pr-preview/pr-1943/src/data/typeTagger.js\":\"4cf21fbcc2cd15e6\",\"/knowledge-medium/pr-preview/pr-1943/src/data/typedRecords.js\":\"d23fc5b3dbd19987\",\"/knowledge-medium/pr-preview/pr-1943/src/data/typesPage.js\":\"4ab1d5274be33b99\",\"/knowledge-medium/pr-preview/pr-1943/src/data/userPrefs.js\":\"d2ca73afd631f039\",\"/knowledge-medium/pr-preview/pr-1943/src/data/userSchemasService.js\":\"308a0b23da72ca08\",\"/knowledge-medium/pr-preview/pr-1943/src/data/userTypesService.js\":\"36cc619a8cca49cb\",\"/knowledge-medium/pr-preview/pr-1943/src/data/valuePresetRegistry.js\":\"ce5bcca3a233dc73\",\"/knowledge-medium/pr-preview/pr-1943/src/data/visibleChildren.js\":\"c7c7cc4202f58d9c\",\"/knowledge-medium/pr-preview/pr-1943/src/data/workspaceConversion.js\":\"cb8d8fbef23a77bc\",\"/knowledge-medium/pr-preview/pr-1943/src/data/workspaceFirstSync.js\":\"79ed4a234cb6a869\",\"/knowledge-medium/pr-preview/pr-1943/src/data/workspaceIdNamespace.js\":\"83a98d28411592ad\",\"/knowledge-medium/pr-preview/pr-1943/src/data/workspaceSchema.js\":\"48114ca2dd271eb5\",\"/knowledge-medium/pr-preview/pr-1943/src/data/workspaces.js\":\"951c52703e825631\",\"/knowledge-medium/pr-preview/pr-1943/src/data/writeAheadLog.js\":\"09771ef5330e2df8\",\"/knowledge-medium/pr-preview/pr-1943/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1943/src/editor/BlockPasteShellDecorator.js\":\"0751048628caec39\",\"/knowledge-medium/pr-preview/pr-1943/src/editor/atTrigger.js\":\"f8be046572e15d87\",\"/knowledge-medium/pr-preview/pr-1943/src/editor/autocomplete.js\":\"b6823c098ce16d5c\",\"/knowledge-medium/pr-preview/pr-1943/src/editor/codeMirrorExtensions.js\":\"f2ad6f540b6f3ce1\",\"/knowledge-medium/pr-preview/pr-1943/src/editor/contentFlush.js\":\"1218ede42e33ad29\",\"/knowledge-medium/pr-preview/pr-1943/src/editor/defaultInteractions.js\":\"e5b6dc3b089c7a11\",\"/knowledge-medium/pr-preview/pr-1943/src/editor/editSettleSignal.js\":\"296e15ae1dd2ab5c\",\"/knowledge-medium/pr-preview/pr-1943/src/editor/insertImage.js\":\"dcbc9dd06128a42f\",\"/knowledge-medium/pr-preview/pr-1943/src/editor/referenceCompletionRange.js\":\"a770301219870dbf\",\"/knowledge-medium/pr-preview/pr-1943/src/editor/referenceTargetTypes.js\":\"c093602b7e0f2ff1\",\"/knowledge-medium/pr-preview/pr-1943/src/editor/syntaxContext.js\":\"e943685e682637d2\",\"/knowledge-medium/pr-preview/pr-1943/src/editor/triggerMatch.js\":\"7f2b3dda9d796450\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/AppRuntimeProvider.js\":\"1b3dacf17b4a3022\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/BlockFocusShellDecorator.js\":\"3c3570827bd406e1\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/ExtensionRenderBoundary.js\":\"7dc8d2ee5822845b\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/PanelContentRecovery.js\":\"253542e3d8a563f7\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/apiCatalog.js\":\"fb8c3a8d764d06f6\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/appRuntimeController.js\":\"0849223375c3cdf5\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/approveExtensionHere.js\":\"620c8a218ac6f102\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/armedCutAppMount.js\":\"0190ad9ec93576d7\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/batchableKeyedStore.js\":\"629a58f391b3ee9f\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/blockInteraction.js\":\"c345c1a7a7552406\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/blockSelectionAction.js\":\"90742c1fefa5f2fb\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/buildApprovalRecord.js\":\"a74eb0e1b5573abf\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/compileExtensionModule.js\":\"cfdaa8198270f3df\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/compiledModuleCache.js\":\"b9a3eb1fd0243383\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/continuousGestures.js\":\"cd8193800809a2f7\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/core.js\":\"406c4aaa5588a4dd\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/defaultRenderers.js\":\"a5a6dceaf8887aaa\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/definitionFanoutAppMount.js\":\"f54946ebe02bf742\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/dialogAppMount.js\":\"07225c49e0e8db45\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/dynamicExtensionSeeds.js\":\"78ea42284c722f38\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/dynamicExtensions.js\":\"bf385fb5ad4757cf\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/exampleExtensions.js\":\"e9d716aaef73b6b7\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/extensionApprovalStatus.js\":\"9cde5f4ab2a049d6\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/extensionImportPolicy.js\":\"91d75aeeaee8d421\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/extensionLoadErrorToast.js\":\"dc48f6daeb31b3a3\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/extensionLoadErrors.js\":\"8a79e27053bfdf40\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/extensionLookup.js\":\"c09caf9cc9f8cf46\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/extensionToggles.js\":\"e6b9e2af1ae41482\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/extensionUtilitiesCss.js\":\"d174a7a29f01a221\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/kernelPageDeletionGuard.js\":\"7e5b3a898462b04f\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/liveRuntime.js\":\"969880ff54355044\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/normalizeExtensionSource.js\":\"48b11911b2bd0860\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/openExtensionsSettings.js\":\"0f18fa37c496afc9\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/overridesCache.js\":\"1952b1d7a51d8d8e\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/pluginIds.js\":\"61fc555a67458f9a\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/processorRejectionToast.js\":\"da06d4fa1e483149\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/runtimeActions.js\":\"eb3b33aaa613a2bf\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/runtimeContext.js\":\"4b284e92939e5082\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/staticAppExtensions.js\":\"d94735ebb4d73ec2\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/staticDataExtensions.js\":\"36ca59362ca6886d\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/toastAppMount.js\":\"27c447ca9549a2b4\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/transpileExtension.js\":\"03a09f45ecebd892\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/useOverrides.js\":\"98a085eabbae9835\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/useShortcutSurfaceActivations.js\":\"78d50db6ae25372e\",\"/knowledge-medium/pr-preview/pr-1943/src/facets/discoverToggleTree.js\":\"385d6342ab8633e9\",\"/knowledge-medium/pr-preview/pr-1943/src/facets/facet.js\":\"f9c45a99bc4d7a8a\",\"/knowledge-medium/pr-preview/pr-1943/src/facets/resolveAppRuntime.js\":\"38a8f340b3306466\",\"/knowledge-medium/pr-preview/pr-1943/src/facets/runtimeEvents.js\":\"b9e561c9b2807bc9\",\"/knowledge-medium/pr-preview/pr-1943/src/facets/togglable.js\":\"dcf606ca4c790083\",\"/knowledge-medium/pr-preview/pr-1943/src/facets/variantFacet.js\":\"e631411465ed6c36\",\"/knowledge-medium/pr-preview/pr-1943/src/facets/verbFacet.js\":\"1f41b823bdfa3622\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/block.js\":\"0437c14166703539\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/focusedChild.js\":\"5a61fccb8b0fd68b\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/propertySchemas.js\":\"c1072d893c08c07c\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/typeRegistry.js\":\"7f6151c2bb35d316\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/useAncestorCrumbs.js\":\"1ddab09e99e95a84\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/useAutocompleteListbox.js\":\"7f9e45805c677f57\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/useDebouncedSearch.js\":\"6e6c185aff4bcfcf\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/useDebouncedValue.js\":\"0fdac50618aacad0\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/useFacetValue.js\":\"190ea467ae795fc4\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/useIsFocalRender.js\":\"f6024f4f5377d24f\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/useIsReadOnly.js\":\"2ad43296411f3eea\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/useMaterializeBacklog.js\":\"94f9195ba97aeb06\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/useMinuteClock.js\":\"eb08b09ea3b21f5d\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/usePanelLayoutProjection.js\":\"55246ae0fce89de5\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/usePendingInvitations.js\":\"8fe015411d3099d5\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/useRendererRegistry.js\":\"58710adaa12a4aca\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/useRetainedFieldRows.js\":\"aea757adfcb08d0f\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/useWorkspaces.js\":\"a10810c56e7ce5ec\",\"/knowledge-medium/pr-preview/pr-1943/src/lib/utils.js\":\"2c6ef616e0704a4c\",\"/knowledge-medium/pr-preview/pr-1943/src/main.js\":\"3394e953d6a4756d\",\"/knowledge-medium/pr-preview/pr-1943/src/markdown/MarkdownImage.js\":\"8316702474faf712\",\"/knowledge-medium/pr-preview/pr-1943/src/markdown/blockSeparators.js\":\"1016fc9a6a5c433c\",\"/knowledge-medium/pr-preview/pr-1943/src/markdown/context.js\":\"e96155f0cea14752\",\"/knowledge-medium/pr-preview/pr-1943/src/markdown/defaultMarkdownExtension.js\":\"e785987bf2dee345\",\"/knowledge-medium/pr-preview/pr-1943/src/markdown/extensions.js\":\"b83061840cd3ae7c\",\"/knowledge-medium/pr-preview/pr-1943/src/markdown/renderMarkdownHtml.js\":\"0a470bc4afbab39c\",\"/knowledge-medium/pr-preview/pr-1943/src/minimal-editor.js\":\"5c19dd6970051c55\",\"/knowledge-medium/pr-preview/pr-1943/src/paste/armedCut.js\":\"825e1fc27d69dae5\",\"/knowledge-medium/pr-preview/pr-1943/src/paste/captureMediaVerb.js\":\"b3e5c816b339266a\",\"/knowledge-medium/pr-preview/pr-1943/src/paste/clipboard.js\":\"4156bf72baa192a7\",\"/knowledge-medium/pr-preview/pr-1943/src/paste/decision.js\":\"fe118766a0e9bd8b\",\"/knowledge-medium/pr-preview/pr-1943/src/paste/operations.js\":\"f0ed9a67018ceb83\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/account-header/AccountHeaderItem.js\":\"51905b055837ea8c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/account-header/index.js\":\"a5aa02ba98422a57\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"b1c9dbb45fd8a1bf\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-dispatch-companion/askAgent.js\":\"2bfc1f71ee8bb40a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-dispatch-companion/askedStore.js\":\"cf1ce34771f886f4\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"70b573ba0c72a8e6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-dispatch-companion/chipState.js\":\"15551e8738fa335f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-dispatch-companion/dataExtension.js\":\"212540ee1eb561f4\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-dispatch-companion/index.js\":\"bdc243998ef4bea9\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"84f610cd7f283d77\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-dispatch-companion/retryAgent.js\":\"69b14dfe97bdd643\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-dispatch-companion/schema.js\":\"02a2050ff65e201d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/AgentTokensDialog.js\":\"6d7776968954ed7d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/BridgePairingDialog.js\":\"a1587e0907a09e16\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/addMedia.js\":\"f74b5e219796da0f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/agentViews/backlinks.js\":\"d81c8b06b54c01ec\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/agentViews/block.js\":\"817ebdab0f7c3aaa\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/agentViews/context.js\":\"43e8cf648a320292\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/agentViews/displayIds.js\":\"7d4c0735a11c7778\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/agentViews/index.js\":\"5766ea169a267603\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/agentViews/outline.js\":\"b87302636fc064a1\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/agentViews/properties.js\":\"1206146057e4fc17\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/agentViews/refs.js\":\"8b1b6e14167fd23c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"c95ccce96238eb06\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/agentViews/search.js\":\"aa047d21b85af57a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/agentViews/shared.js\":\"9fe92aba01f7cce8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"bc9de8f283be6765\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/agentViews/text.js\":\"c13acdd3933ac162\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/agentWrites.js\":\"8eb9d8ba83b63360\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/authoringCatalog.js\":\"d3a03355a0b78912\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/blockRefTargets.js\":\"f745b14794b50658\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/bridge.js\":\"243506118abe388c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/bridgeLoop.js\":\"62d3d08951c347cf\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/changeHistory.js\":\"ed70d23a49740c5a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/commands.js\":\"84d81d6d98db2938\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/commentsCommands.js\":\"ff7c37b3e208d9dd\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/dataExtension.js\":\"04f99c19170596a7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/dataModelGuide.js\":\"424ba60d30bff35c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/dayPropertyInputs.js\":\"b3cbc6a20c5c56e1\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/describeRuntime.js\":\"db97e58d0cde846f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/extensionLint.js\":\"61b4099ba34da7c4\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/grainAudit.js\":\"e47673574169d1e6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/healthCommand.js\":\"1bfb6d48ccbc0cf8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/index.js\":\"7809880e32df8274\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/presetIdentity.js\":\"5cd94734cfa55ab3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"b9cf61cbb7da7d91\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/readMedia.js\":\"2957cfb3bc9ecbd6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/schema.js\":\"7f759a5c34fb67a4\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/serialization.js\":\"498800cda39c4da2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/targets.js\":\"f00a3401ee57a798\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/tokens.js\":\"35f80a25b93c606f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/watchEvents.js\":\"2de1471a1c6f917c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/workspaceGuard.js\":\"2f428304b43ae500\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/writeCommands.js\":\"c8213e57bf7b89f5\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/alias/AliasCollisionToast.js\":\"4f44bcdc71f596fa\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/alias/DuplicateNameBanner.js\":\"1e68cd255f08bd23\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/alias/collisionMerge.js\":\"ff80af65105b9bfa\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/alias/dataExtension.js\":\"00ba99f4cafcf4a4\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/alias/index.js\":\"ced18e911affa94d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/alias/mergeCollisionAction.js\":\"744016d9158ab2fa\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/alias/pageStyling.js\":\"d7453b734b74980f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/alias/rejectionToast.js\":\"2a0c508d9471acaf\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/alias/syncProcessor.js\":\"3fda624104ffa9ff\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/actions.js\":\"9607e2da73807d9e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/addComment.js\":\"9831da300cbf117b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/anchor.js\":\"87467c5d4f09fd59\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/anchorState.js\":\"4abbd594acaa2062\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/commentCard.js\":\"1339deedad328059\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/commentLinks.js\":\"c0a1ba28240937ca\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/commentMoveActions.js\":\"c73e81c9e81b30b6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/commentTargetPicker.js\":\"ae5ce88e7e811e36\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/confirmThreadDeletion.js\":\"3c6fd4f8e7e51e44\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/container.js\":\"0743dd8cea11becb\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/dataExtension.js\":\"004a6782a330995f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/deleteComment.js\":\"31bdc5dfe798551c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/highlights.js\":\"6c1ce1c96089c4d8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/index.js\":\"0f68c9c0df4be8a2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/linkedCommentsPill.js\":\"759d67a2c3131bca\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/margin.js\":\"c3edefc1c4bceb6b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/marginAnchorLinks.js\":\"9cbfdb4a911946d0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/marginSchema.js\":\"baee3ca68f22c1af\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/newComment.js\":\"25a86e5f16328660\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/placement.js\":\"fd81299b806ae3ac\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/queries.js\":\"914700fc07374167\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/quotePosition.js\":\"a0380f1c19956e52\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/quotedIn.js\":\"1da5f61e27b23167\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/quotedRange.js\":\"3adaea69d5ac2b42\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/rangeRefs.js\":\"6c4068b6ba38e420\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/readHighlights.js\":\"049432cb57f3352d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/readSelection.js\":\"ea74872bb144fdd7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/readSelectionUi.js\":\"a9dd58d04aaa7b79\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/reanchor.js\":\"1069fd1746ad8086\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/schema.js\":\"67e2deacaea665d5\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/scope.js\":\"e9635e199939c6e3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/scopeThreads.js\":\"5be3b13e4d40b047\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/splitRetarget.js\":\"24bdf388f31bc2a0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/suggestionCard.js\":\"41e6897a8e4171d9\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/suggestions.js\":\"832e6012089d1d54\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/summaries.js\":\"9a915e0b338225f3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/summaryBatch.js\":\"2b236058d628f701\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/surface.js\":\"0fb4f8f4db24ef16\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/threadNavigation.js\":\"069a224f7a6ad6a9\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/threads.js\":\"3a12cb753131cb5b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/ui.js\":\"7cc4cbfc5e22589b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/uiStore.js\":\"2a7d27169c0cc088\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/app-intents/appIntents.js\":\"828ecc9432d2e60f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/app-intents/index.js\":\"0dabd9a12de20760\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/app-update-prompt/index.js\":\"fbc7c17a1ee85ed8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/app-update-prompt/status.js\":\"078d990198c1515c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"70fdcba10a4baf11\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/MediaBlockRenderer.js\":\"5a99fc78d9685b53\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/MediaDownLaneReplicator.js\":\"b0208d23bd951fc2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/MediaUploadReconciler.js\":\"9612652175ee562d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/assetDownLane.js\":\"53bf8617860481f7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/assetResolver.js\":\"727302dc51f906ad\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/assetUpload.js\":\"58b8cacba6a6eac9\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/attachmentCleanerIO.js\":\"339cd3b8fbdb60f2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/audit/supabaseAuditIO.js\":\"8a52be9a8f52344e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/blobStore.js\":\"8bae740e5ce97fd1\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/browserMedia.js\":\"6744f29c85999bdc\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/byteStore.js\":\"2e163addfbf9c6b8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/cleanerIO.js\":\"40047fe792edd45e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/cleanupAttachments.js\":\"98e85bfff7a353ed\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/dataExtension.js\":\"e3bb17e539e0bf5f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/downLane.js\":\"63e3cd1edf72216a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/index.js\":\"1bfb1335f2f4cb48\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/insertImageContribution.js\":\"24768d36b5cd6196\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/laneArming.js\":\"4348eb3d889369a2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/laneLock.js\":\"fbe2823a49801359\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/mediaBlock.js\":\"707aa9d3c745a7fa\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/mediaCapture.js\":\"ee151aacf385bc1f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/mediaLanes.js\":\"1f1981ba212aa563\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/mediaViewers.js\":\"dddaaa9934bfa2a0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/mediaViewersFacet.js\":\"1ea4ef8c165b1362\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/pasteCapture.js\":\"4566141f8446ea50\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/resolver.js\":\"9d3920c326085cf3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/retryUploadsAction.js\":\"85539dff24ef8b8c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/storagePaths.js\":\"b69860bcf857802c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/uploadDrain.js\":\"31fdc435bbe94397\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/uploadLaneStatus.js\":\"bdd8d7297d8f8bca\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/uploadReconcile.js\":\"d4ffca94da6e6c46\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/uploadRecovery.js\":\"5df91442ca4e39b4\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/uploadStore.js\":\"6e0ef837e07e8283\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/useAssetObjectUrl.js\":\"b66cae542031edf7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"af0445b22ecf1744\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks-view/BacklinksViewSection.js\":\"f421621ac527d30a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks-view/facet.js\":\"4ac45ffc290c6e14\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks-view/index.js\":\"182985250141c7e2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks-view/prop.js\":\"1350dd349d70ecef\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/BacklinkFilters.js\":\"1798393f93d171b9\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"004c34eddd892def\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/BlockEntry.js\":\"453af8fcee922a29\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/LinkedReferences.js\":\"0faab3ea8ffc6d18\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"e4508ebdfdf3fce4\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/dailyNoteDefaults.js\":\"e57a3b8c1ee527b6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/dataExtension.js\":\"b20a98c688c7be5a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/edgeExclusions.js\":\"cd185de90c49e43d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/filterProperty.js\":\"914252abb7519115\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/index.js\":\"115f59a6032414b4\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"7d5978b6055ebada\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/inline-counts/applies.js\":\"20f38c5f66d4918a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/inline-counts/countQuery.js\":\"916a8a5941b746c1\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/inline-counts/expansionStore.js\":\"8eba591b9992bb52\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/inline-counts/index.js\":\"fb6ae3210238f5a8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"e120d75c66123d5d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/presentationInvalidation.js\":\"c919d97adf522eb9\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/propertyEditorOverride.js\":\"e318297fdaf77bc0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/propertyFilter.js\":\"1d312bb053c8f230\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/query.js\":\"4678ae4141513c26\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/resolveFilter.js\":\"aebc372769abca9a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/sourceBatch.js\":\"192eeb9e34f71fe3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/sources.js\":\"ec04e6d0524c9372\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/useBacklinks.js\":\"5fbf090a18222760\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"e6569746a9dc25ce\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/birthday/BirthdayCelebration.js\":\"e625d711d5efe477\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/birthday/BirthdayOverlay.js\":\"fc960916fe5a15bf\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/birthday/gate.js\":\"c6fbeed49129f68d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/birthday/index.js\":\"06d22c8273af2a28\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/birthday/wolfTheme.js\":\"0e3b8961bc172ba1\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-drag/BlockDragLayer.js\":\"0f3993093f6468f7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-drag/dragController.js\":\"06dc0537a197d4cc\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-drag/dropTarget.js\":\"bde59e9a290a4ed9\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-drag/index.js\":\"9d6c1c5360c8de1f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-drag/projection.js\":\"f8b4c6eb2cb2154b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-info/BlockMetaCard.js\":\"6448e3754dd16259\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-info/index.js\":\"b0ab1dc6fdb63d03\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-tagging/AddTagDialog.js\":\"02f56d283b2a894b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"3c188e9ff8143881\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-tagging/TagNameIssueHint.js\":\"06f1d4942dc77859\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-tagging/addTagAction.js\":\"d1ec1f22bc3e3220\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-tagging/appendTag.js\":\"1f4e430482700823\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-tagging/config.js\":\"dd57ddf776ef143d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-tagging/dataExtension.js\":\"3003cdf4e0518048\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-tagging/index.js\":\"524932128cc41fab\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-tagging/propertyEditorOverride.js\":\"9eca2012c39512ab\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/breadcrumbs/BreadcrumbList.js\":\"4a67502dfa4cee5d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"84952cb3d9418aa2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/breadcrumbs/Breadcrumbs.js\":\"046655039e6290ee\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"85be1a2f926f5fc9\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"0d0daebe7b911ad3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/breadcrumbs/index.js\":\"3f6381e80cafb107\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"2dc39d5d5ba62e7f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/character-counter/CharacterCountItem.js\":\"cd3f18fd1108c66c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/character-counter/ProfilePropertyEditor.js\":\"2ed9006b016bbd5f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/character-counter/actions.js\":\"552e630be10cb2b5\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/character-counter/blockType.js\":\"9055e810b5bbca95\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/character-counter/charCount.js\":\"610607f11bdc4566\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/character-counter/dataExtension.js\":\"ce81b10389493d73\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/character-counter/index.js\":\"b5301960a401bf63\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/character-counter/profiles.js\":\"adfff3382ce11797\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/character-counter/properties.js\":\"5192b18cfc685796\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/character-counter/subtree.js\":\"d76a461a9ddc0c9b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/character-counter/textCounts.js\":\"7ef431c65217956e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/colemak-keybindings/index.js\":\"610a2bdd41640bdd\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/command-palette/CommandPalette.js\":\"9a456166ba65bae8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/command-palette/HeaderItem.js\":\"6e06c72906974ad2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/command-palette/context.js\":\"5ec746e2fdf42df7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/command-palette/index.js\":\"785c1a00f17a38a5\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/command-palette/selection.js\":\"9dd0569fabd4fecd\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/command-palette/toggleStore.js\":\"418c86959a320d70\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/command-palette/useCommandPaletteActions.js\":\"e9bb505a8fa63a8d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/contributors/ContributorBadges.js\":\"e67e6845ecd5c3ed\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/contributors/ProfilePicture.js\":\"b7bac588f99836c5\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/contributors/author.js\":\"ebf87527714d64d0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/contributors/codeMirrorExtensions.js\":\"04c3ced5d358d0b8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/contributors/dataExtension.js\":\"056a346536b75756\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/contributors/index.js\":\"a0ee97239dccfc92\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/contributors/mentionAutocomplete.js\":\"de968cf39f466122\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/contributors/processor.js\":\"9d715d8bee8b4894\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/contributors/profiles.js\":\"7b3277b9036abd34\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/contributors/queries.js\":\"68166a4573c31aa0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/contributors/schema.js\":\"11f19d73cf2abeb2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/contributors/useCommentAuthor.js\":\"470915ead0615ef9\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"5a69589fbed1a0a4\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/cursor-follows-scroll/followOrigin.js\":\"b278bc51d89fd1ff\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/cursor-follows-scroll/index.js\":\"85f37843c05e3c1d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"31113154c5fada98\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"8cb34d95adb05954\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/CalendarGrid.js\":\"811dc78f2d305cf6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/DailyNotePicker.js\":\"b5f036b33c329dad\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"0eb4ac4f37c8a64f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/DateNavDecorator.js\":\"f34fbf5ccace75d3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/DateScrubOverlay.js\":\"62b0b8d8a4ab8ff0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/DayPropertyControl.js\":\"b651ee19b21bb766\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/DayValueReferenceControl.js\":\"d1ad8a97c7e3a9cd\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/HeaderItem.js\":\"c23c90a2d5eb05bc\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/ReschedulePicker.js\":\"90e55ca7d6a00955\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/SpreadDatesDialog.js\":\"65710774f47a797d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/actions.js\":\"37889d0df325306d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/blockDateAdapter.js\":\"843522ca577eb232\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/calendar.js\":\"903712a8f821b276\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/dailyNotes.js\":\"f555ba662c51c48f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/dataExtension.js\":\"5616f442d33cda79\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/dateScrubActions.js\":\"bea5172a0a8f8480\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/dateScrubGesture.js\":\"f68deb78cd5d121a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/dateScrubGestureActions.js\":\"dc7b13fb6f43b744\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/dateScrubRecognizer.js\":\"8ad44317402fe561\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/dayProperty.js\":\"c9c088c8438f369f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"a1d724d3505defca\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/deletionGuard.js\":\"0802ff322ec5b550\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/dueQuery.js\":\"adaad80ee642c2af\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/index.js\":\"00014e581ace8683\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/landing.js\":\"3914b1bf0a744caa\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/localSchema.js\":\"525bfe467c121fd8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/referenceDateAdapter.js\":\"26a697368ff96df3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/rescheduleAction.js\":\"fc5820e2e6587d4f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/schema.js\":\"2e18867b977b0451\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/spreadBlockDates.js\":\"e0fdd172218870d6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/spreadDatesAction.js\":\"c97f4a3659992080\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/today.js\":\"37fc0bb98dd2de8b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"3e6a0dd63b3e10c7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"66edf621208ae1c8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/data-integrity/audit.js\":\"577cc1e454fec09f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/data-integrity/auditAction.js\":\"52bc76e06db671ed\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/data-integrity/auditRanges.js\":\"7381139507d97892\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/data-integrity/diagnosticsSource.js\":\"aecfaec0179ae2a2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/data-integrity/divergenceScan.js\":\"f2affe999509779e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/data-integrity/index.js\":\"13ebad69a16c83c3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/data-integrity/propertyChildrenChecks.js\":\"e490f53873b59a61\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/data-integrity/referencesMirror.js\":\"882e2ad0bbcc8b53\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/data-integrity/rowJson.js\":\"a9a8f8e86034d066\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/data-integrity/schedule.js\":\"b85854d996455ba5\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/data-integrity/store.js\":\"8a5c66c891866f5e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-maintenance/action.js\":\"b0192fd87fcab464\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-maintenance/index.js\":\"e2d2302beaf2efa9\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-maintenance/plugin.js\":\"0e57537b988fc75d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"34c702f1f1c47dc0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-mirror/actions.js\":\"bebe518b21662608\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-mirror/changeMarker.js\":\"566a87ec6a4924e4\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-mirror/diagnostics.js\":\"6493c41b638e6d15\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-mirror/fileSystemAccess.js\":\"0da49baa0e316505\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-mirror/filenames.js\":\"ebbe76e0090fff78\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-mirror/index.js\":\"8d50ac1921dd5bf0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-mirror/mirror.js\":\"563516a649d927f1\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-mirror/runLock.js\":\"480e36c5a2b8e92e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-mirror/runtimeHealth.js\":\"1ab18d8e4cbccb09\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-mirror/schedule.js\":\"f8523552b3ccd78b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-mirror/store.js\":\"22a22485918a3cd4\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/default-themes/index.js\":\"4692f018db726bdb\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/default-themes/themes.js\":\"457bdd354008a380\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/diagnostics/facet.js\":\"d1623a53896a441e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/diagnostics/useDiagnostics.js\":\"4e00a4e65e06a829\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extension-prompts/dismissals.js\":\"6cf56faeda42f5c4\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extension-prompts/index.js\":\"ced61328ae171e85\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extension-prompts/status.js\":\"1b554ef08cb72666\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extension-prompts/store.js\":\"c2af469ebd6ef453\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"c1ea1242068e83e1\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extensions-settings/ExtensionsSettings.js\":\"7e5b0331b9aa4ceb\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extensions-settings/actions.js\":\"93c5ff0b13c54890\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extensions-settings/config.js\":\"b7fbf04f3612022b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extensions-settings/dataExtension.js\":\"ae6cc604a9689d21\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extensions-settings/effect.js\":\"52db495d414cd565\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extensions-settings/index.js\":\"7113edcf100541b0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extensions-settings/propertyEditorOverride.js\":\"cc83cd0be02c13e0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extensions-settings/useToggleTree.js\":\"0032623a55d9845f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extract-type/ExtractTypeDialog.js\":\"b50999390779c6a8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"e8699902e1a19433\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extract-type/PropertyShapePicker.js\":\"d4611cb306cc5fc2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extract-type/action.js\":\"249052c2381a9f53\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extract-type/index.js\":\"410f8a7deb579b52\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/find-replace/FindReplaceDialog.js\":\"904a0486aa733881\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/find-replace/HeaderItem.js\":\"ec8a31ac251b57ef\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/find-replace/dataExtension.js\":\"fdc3880b342f2149\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/find-replace/index.js\":\"70da19afeeaa7be3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/find-replace/search.js\":\"a4024d0cdb870b08\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/find-replace/toggleStore.js\":\"3765bca59457b2ec\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/LocationPropertyEditor.js\":\"d51e0b4db495c782\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/MapView.js\":\"af3b1f00828fcaa8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/blockTypes.js\":\"0d2138e2492e602d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/codeMirrorExtensions.js\":\"0519c56dc24da376\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/createOrFindPlace.js\":\"1ec5df3b42dfeceb\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/currentLocation.js\":\"bec3b99108086743\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/dataExtension.js\":\"6f884f61c5882503\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/geoContentDecorator.js\":\"cea1b9a63922262c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/googlePlacesClient.js\":\"9a7d8727936f4b8b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/index.js\":\"3e15541801395c7a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/locationsPage.js\":\"ad3afeb1f48c7613\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/mapViewport.js\":\"4edc8addf4450cc1\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/pickCurrentLocation.js\":\"935c339365124bc2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/placeAutocomplete.js\":\"b8629bece8c17806\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/placeNameCollision.js\":\"15694ca535a3a23c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/properties.js\":\"296d4887164840fa\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/propertyEditorOverrides.js\":\"edf21b63ab2b6efa\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/query.js\":\"c44efaa5bf425c27\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/usePlaceSearch.js\":\"b1abc7bf65b1b4af\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"ffa5f52827bc1b81\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"f1808299d7c09965\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"1147503fb163dc70\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/grouped-backlinks/config.js\":\"9947ff864aa89352\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/grouped-backlinks/dataExtension.js\":\"5954c3458c3f5872\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/grouped-backlinks/facet.js\":\"e9c359b61f6d1e10\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/grouped-backlinks/grouping.js\":\"a30ee5dd0aa2b006\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/grouped-backlinks/index.js\":\"f93fb607ac22142f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"968b12390d162099\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/grouped-backlinks/query.js\":\"567b361e41d06c7d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/grouped-backlinks/resolveConfig.js\":\"107c1edc4428f5a7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"1327a27426a23ad3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"cabd3969aa27a543\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/html-document/HtmlDocumentContent.js\":\"2e3ffae64aeadbcf\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/html-document/HtmlFrame.js\":\"9b60b9314cbf4056\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/html-document/actions.js\":\"f6524eec1029f691\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/html-document/blockType.js\":\"d91d549876710198\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/html-document/confirmRunScripts.js\":\"ba621c930c610171\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/html-document/dataExtension.js\":\"895e0521310419ac\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/html-document/frameAnnotations.js\":\"c9b122398bab71c4\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/html-document/frameDocument.js\":\"6cae7a53b9712948\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/html-document/frameTheme.js\":\"91fa34d45be98383\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/html-document/index.js\":\"f9d53ac4cba720a8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/html-document/scriptConsent.js\":\"ddb847944d5d804d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/html-document/sourceMap.js\":\"f92f64d430e64004\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/html-document/useDocumentScripts.js\":\"29151ec61eae8a9c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/interaction-metrics/index.js\":\"fb0b53572a8f5208\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/interaction-metrics/record.js\":\"2ffc6189999dcfc2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/interaction-metrics/recordStore.js\":\"f105edee8fc110f9\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/interaction-metrics/responsiveness.js\":\"b7319e58c5ef5ef7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/interaction-metrics/schedule.js\":\"27a91eb9d75d260a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/interaction-metrics/sessionContext.js\":\"0ba7bc2b3c90a264\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"b9cf72a9d9c6827c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"e31832dc886d3222\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/keybindings-settings/actions.js\":\"7ffd799695c3d18b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/keybindings-settings/config.js\":\"e6fbe2514cd9c905\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/keybindings-settings/dataExtension.js\":\"f3cbf94d4a4fcd25\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/keybindings-settings/effect.js\":\"0d6d47f59ed9c898\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/keybindings-settings/index.js\":\"db2243dcfb3ae8b2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/keybindings-settings/keyCapture.js\":\"7110fa20a7b391b7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/keybindings-settings/overrideStore.js\":\"7fcede9833270c8d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"e20000a173b27b85\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/left-sidebar/HeaderItem.js\":\"3d38cb99084f0b01\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/left-sidebar/LeftSidebar.js\":\"086e433c22238189\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/left-sidebar/actions.js\":\"7f6afbc2652bc3f7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/left-sidebar/facet.js\":\"16e179dae5a7ad19\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/left-sidebar/index.js\":\"a10a00afd72f914c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/left-sidebar/shortcuts.js\":\"d59a235bdc3fda0d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/left-sidebar/toggleStore.js\":\"d6e08800d2280446\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/merge-blocks/MergePicker.js\":\"3c0f39e8f1d17681\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/merge-blocks/index.js\":\"118251667f91aa43\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/merge-blocks/mergeAction.js\":\"29dfdd2aaee9638c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/merge-blocks/strategy.js\":\"cf2a17883db377cf\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/mobile-bottom-nav/Button.js\":\"ed224c0c16da3578\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"eb446bb332807bfe\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/mobile-bottom-nav/defaultItems.js\":\"c0e29e9cf5cbde3f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/mobile-bottom-nav/facet.js\":\"e40349464c15cbbb\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/mobile-bottom-nav/index.js\":\"1e7b3dc57961b0b8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"481fb36f147059f6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/mobile-keyboard-toolbar/actions.js\":\"1cf9f1f194ada28f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"bc946e8c66c49c39\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/mobile-keyboard-toolbar/facet.js\":\"2e01d3d93cad5d4a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/mobile-keyboard-toolbar/index.js\":\"c83eeab57e0ec151\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/move-blocks/MoveDestinationPicker.js\":\"5df44e7b5b984350\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/move-blocks/blockSubtreeMembership.js\":\"0e54444dd56a4e22\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/move-blocks/contextMenuItem.js\":\"56633e1467cad9b8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/move-blocks/index.js\":\"bdabcdba51fa9326\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/move-blocks/moveAction.js\":\"fcefb38fa236bcbf\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/move-blocks/moveBlocks.js\":\"0989d9e3d52e71cd\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/move-blocks/selectionAfterMove.js\":\"c75207205bec2c6a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/onboarding/TutorialBanner.js\":\"72a1bdf2a6143e8b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/onboarding/action.js\":\"9d8ce7763cdc9191\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/onboarding/bannerDismissal.js\":\"554bcd356ce664ea\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/onboarding/documents/cheatSheet.js\":\"6c2b963e942b667a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/onboarding/index.js\":\"1ef5269238745a02\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/onboarding/keys.js\":\"048385237be5ad0f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/onboarding/landing.js\":\"7ab18c3171e90014\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/onboarding/outline.js\":\"96402e94e1858b13\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/onboarding/seed.js\":\"cd369e2808247590\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/perf-monitor/PerfTrendDialog.js\":\"689931de1be7bb69\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/perf-monitor/analyze.js\":\"c2920f16caeec7b6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/perf-monitor/diagnosticsSource.js\":\"370bfbfb8ce4d709\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/perf-monitor/index.js\":\"0d4211ff32b27852\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/perf-monitor/load.js\":\"199b00db4ff8b229\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/perf-monitor/monitorRun.js\":\"88d537cdac625d57\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/perf-monitor/schedule.js\":\"5b6acfff76e1854b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/perf-monitor/series.js\":\"bae9e4b4e6bdf33a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/perf-monitor/store.js\":\"d811c1424f145ad6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/perf-monitor/trendAction.js\":\"58c50f84a172a936\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/perf-monitor/verdict.js\":\"0fde458c5dc49ada\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/plain-outliner/clickToEditAction.js\":\"c5b3331725699ab2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/plain-outliner/index.js\":\"767cc5e600e635c6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/plain-outliner/interactions.js\":\"c762ac37f58816e6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"6a3d17877e5f5889\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/properties-migration/MigrationGate.js\":\"f07f5fc161492b78\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/properties-migration/MigrationGateDialog.js\":\"0253d3125440cba6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/properties-migration/action.js\":\"a778259f53526d68\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/properties-migration/index.js\":\"bb55d96f3fc4a647\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/properties-migration/localRunMessage.js\":\"831fbea1438479b8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/properties-migration/plugin.js\":\"db18b778fb16ec7a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/properties-migration/progressReport.js\":\"b7b81701a2bfc3e8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/properties-migration/sweepProgress.js\":\"97d67791e29ccdef\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/property-rows/FieldRowRenderer.js\":\"a949e6e7d6728e5c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/property-rows/ValueRowRenderer.js\":\"7e34dfcc69537827\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/property-rows/actions.js\":\"a1b259c40f5d33f0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/property-rows/autocomplete.js\":\"35feb92eac461dc7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/property-rows/fieldRow.js\":\"d649941f612ff3f3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/property-rows/index.js\":\"42e16e572075bda0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/property-rows/referenceWarning.js\":\"2f4ee6f97f5fc7dc\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/property-rows/valueAutocomplete.js\":\"45b8d665c4734d63\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/property-rows/valueSchema.js\":\"dc19feb45b5c1652\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/quick-find/HeaderItem.js\":\"176118e262e18a3c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/quick-find/QuickFind.js\":\"c1d6f3bf2706c22c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/quick-find/index.js\":\"88682d524a85cf81\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/quick-find/recents.js\":\"92d4f74c149c787a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/quick-find/resultItems.js\":\"84eeb2012aa84577\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/quick-find/selection.js\":\"709d94b3f306f2ba\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/quick-find/toggleStore.js\":\"ff9fcf4fef21a00d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/recents/HeaderItem.js\":\"42a923a59330a133\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/recents/RecentsPageBlockRenderer.js\":\"6d71efcb5584aca3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/recents/grouping.js\":\"1b1a05e76bf093ee\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/recents/index.js\":\"e79b9c4d6513d294\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/recents/target.js\":\"08bb677bc42bac74\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/codeMirrorExtensions.js\":\"dc39d10824a025af\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/contentPrefill.js\":\"6f8067314cbcc584\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/dataExtension.js\":\"8ac11f06f7469aed\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/index.js\":\"85ecfc4adc7af28a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"1380fd7826215721\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/invalidation.js\":\"2d7632ff33280896\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/localSchema.js\":\"52a5ddabff94b7cc\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/markdown/blockrefs/index.js\":\"b83c96e52a937d5f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"34a66064bd1db9f5\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/markdown/index.js\":\"07aa653f6413a5c2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/markdown/referenceNode.js\":\"bf364d5ded98b46d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/markdown/remark-reference-occurrences.js\":\"b8c0164516ff0798\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"2a9757e98b7fd494\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/markdown/wikilinks/index.js\":\"96fae75f02cfb4ff\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"bc5b6b0fbbd8b9af\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"b1d3ae9ffcac3654\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/mergeRetargetProcessor.js\":\"ac7c9bb072169bab\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/parseFence.js\":\"3c3a1729e56d33b7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/referenceParser.js\":\"04d3fa3256aea013\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/referenceProjection.js\":\"2975b41c53445cad\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/referencesProcessor.js\":\"41e49e087b3153c7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/renameProcessor.js\":\"d90457ffce0ff2bb\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/spanReplacement.js\":\"4aaf22b9a54d9011\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/rich-paste/htmlToOutline.js\":\"40bad97f918f119a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/rich-paste/index.js\":\"e82a27a42a1dfb47\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/rich-paste/normalizeClipboardDom.js\":\"e9b63154e2b5f453\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/rich-paste/pasteDecision.js\":\"5af788a777c42a79\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/action.js\":\"e46b5a64af5c0159\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/blockIds.js\":\"591cce88ce0f271e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/content.js\":\"2f127150d0731c63\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/effect.js\":\"b4c18e68fa8af7a7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/ids.js\":\"d986f48226667359\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/import.js\":\"ca30f103cc377c5b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/index.js\":\"3e6a0c378ab502ef\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/plan.js\":\"17f238489dae5252\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/plugin.js\":\"8bc405ac704338fa\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/promotion.js\":\"60d29147d236880b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/properties.js\":\"00dbb19a86a6bd45\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/references.js\":\"cd2e6afc692b6fa9\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/report.js\":\"e396b6e8ad98d43f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/roamMemo.js\":\"c28f73b63dcdfe80\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/runtime.js\":\"2d9778ae7e26bf72\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/schemaReconciliation.js\":\"08bb9b70493c8a99\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/srsMarkers.js\":\"9d67bfc22f92cfe5\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/todo.js\":\"98e7778a5697dce3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/typeCandidates.js\":\"691899dd93760b06\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/types.js\":\"cbf0dcb8e24ff31d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/search-health/index.js\":\"a8b0f5cdaa24bb39\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/search-health/store.js\":\"e13530b2d6f102c2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/shortcut-help/HeaderItem.js\":\"f3b85d9381fa45b5\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"d3a66d07741b48cc\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/shortcut-help/index.js\":\"ee2710ebba0d2e9c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/shortcut-help/model.js\":\"a1747243ff28646d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/shortcut-help/toggleStore.js\":\"52c9cd5c0e994c92\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/shortcut-help/useKeyInspector.js\":\"91dc3068bfc821cd\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"b25c32fd2101e528\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/spatial-navigation/ShellDecorator.js\":\"02b76d6ba80e085f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/spatial-navigation/actions.js\":\"5e98ebd8810128d8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/spatial-navigation/exclusionsFacet.js\":\"631511e08ad0cfa3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/spatial-navigation/index.js\":\"958818f57b0cb351\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/spatial-navigation/shell.js\":\"32a2a9f20fe768ef\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/spatial-navigation/surface.js\":\"160c369b15011ee3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/spatial-navigation/walker.js\":\"c8df40adf685b51f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-rescheduling/RescheduleToast.js\":\"4586314ded5ab7f0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-rescheduling/dataExtension.js\":\"cffe7c60cc81a64a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-rescheduling/index.js\":\"c6d9bfdc192e803e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-rescheduling/indicator.js\":\"81941cc7a453fe46\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-rescheduling/moveSrsState.js\":\"81cbd45141dcd81b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"208055c2115d0a88\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-rescheduling/scheduler.js\":\"77f6b8915716b4af\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-rescheduling/schema.js\":\"b8251c725e0b08ba\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"6c3551f9e681428d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-rescheduling/srsClipboard.js\":\"5ec9a53ddac7fbc2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"05f4d742689e5188\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/DailyNoteReviewHint.js\":\"bc10194b8c28c33c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/DeckPicker.js\":\"da7d7472967d3cde\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/ReviewControls.js\":\"196103279209d8ae\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/ReviewDeckRenderer.js\":\"658ac2325e2bb5b4\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/ReviewSession.js\":\"b266a9a09d0b36cc\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/actions.js\":\"0c755aa87e4e229f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/archive.js\":\"96c6c1049eca0d1b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/dataExtension.js\":\"58a6ed0838acd070\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/deck.js\":\"896e9281c3805c89\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/dueQuery.js\":\"4c5f584ddd2b88d0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/gradeDecision.js\":\"18187c98a591fec0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/index.js\":\"bed62c95e35f1323\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/keyHints.js\":\"ace4a8451d4b049d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/reviewCardLayout.js\":\"2d358267206682c5\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/reviewProgress.js\":\"b44be4190ccd87f4\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/schema.js\":\"0903e5dc80398f42\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/useDueCards.js\":\"22cf4245db3955cf\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/startup-metrics/index.js\":\"39ad6d54bedcf355\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/startup-metrics/record.js\":\"49c1eb7cca10acb2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/storage-persistence/index.js\":\"b459952eb3a57c3e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/storage-persistence/persistenceStatus.js\":\"7ff809df2d95006a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/storage-persistence/requestAction.js\":\"31e88cd2912318ef\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/supertags/TypeChipsDecorator.js\":\"ab85cb9f940143d8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/supertags/codeMirrorExtensions.js\":\"7b7f83931e16aa87\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/supertags/index.js\":\"96e3caa42c84a7a2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/supertags/typeAutocomplete.js\":\"b9fb24de1941aa7d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"d0a8e6e834898a63\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/swipe-quick-actions/actions.js\":\"24cbf61027aef1ed\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/swipe-quick-actions/anchor.js\":\"6e10d204ba21c301\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/swipe-quick-actions/events.js\":\"c4c9969968216a83\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/swipe-quick-actions/gestureActions.js\":\"7b25785508e4afff\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/swipe-quick-actions/index.js\":\"4e577e737a4de889\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"9173791f44122bb6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/sync-metrics/collect.js\":\"b4981583412d86c3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/sync-metrics/index.js\":\"5a9fcb3af3af6f65\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/sync-metrics/record.js\":\"11165c9280801c0e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/system-status/RejectionDialog.js\":\"bf916fc16134c964\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/system-status/SystemStatusHeaderItem.js\":\"cfd09e06ab981a68\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/system-status/index.js\":\"aca000a622a90896\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/system-status/model.js\":\"8c853ba4cd1acf9a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/system-status/queueCounts.js\":\"2a9194bf9b4882b8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/system-status/rejectedHelpers.js\":\"da717a2888281ae2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/system-status/rematerializeAction.js\":\"2392e7984fde326d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/system-status/useHysteresis.js\":\"821cfea778432c30\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/ColumnHeaders.js\":\"4b0c9bde506224a6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/QueryUi.js\":\"2536f31ea5bfe8ca\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/TableLayout.js\":\"cf58a5c9ff028102\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/actions.js\":\"61723dd450493583\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/cellEdits.js\":\"62694fa33f701912\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/childrenViews.js\":\"708f0cdfb5a51bcc\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/columns.js\":\"03341a167aca656c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/controller.js\":\"def0fd894377c6aa\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/convert.js\":\"2270d8eafaa14419\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/dataExtension.js\":\"ef8a3adbc6ca6e9a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/index.js\":\"7f58de7f036914d3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/keys.js\":\"d1004cae65a1e8e0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/model.js\":\"cc7b99e7cbaf7423\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/query/QueryText.js\":\"095ff23171a74435\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/query/backfill.js\":\"6156a8c0e03022c8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/query/completion.js\":\"330b1f9bda45390d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/query/format.js\":\"47e586daa967d573\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/query/parse.js\":\"e74844bc237761d3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/query/queryValue.js\":\"0e824ce7c7fcd369\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/query/registrations.js\":\"30a53eaa641770ad\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/query/source.js\":\"4cefe189443c3dcf\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/registry.js\":\"95c6d25165732f8e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/rowGutter.js\":\"d0221583c3affdd4\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/rowVerbs.js\":\"901ad8efffa0ed8a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/schema.js\":\"78184bebba25644d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/sort.js\":\"0b9a4ab053e74d01\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/theme-toggle/effect.js\":\"3cb4f9ad7554eb62\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/theme-toggle/index.js\":\"aceda54d40ae35a5\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/theme-toggle/theme.js\":\"3454a26d8ad8dcba\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/todo/actions.js\":\"e40e7506897511e4\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/todo/dataExtension.js\":\"491e6b4882365c0a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/todo/index.js\":\"ed852d808566b023\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/todo/schema.js\":\"46419513f01b8e71\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/touch-selection/TouchSelectionLayer.js\":\"30b81d99df2661be\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/touch-selection/actions.js\":\"f437cb896fd47c11\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/touch-selection/defaultItems.js\":\"f3a8f593f9ba839c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/touch-selection/facet.js\":\"84dbb8e7fefb7106\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/touch-selection/holdRecognizer.js\":\"6faefb5402ba6c58\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/touch-selection/index.js\":\"63289f399c081a10\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/update-indicator/UpdateIndicator.js\":\"76b48831c57de75a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/update-indicator/index.js\":\"63c750e9ced19ae7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/update-indicator/loadTimes.js\":\"edfba95dd3872c40\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/video-player/VideoNotesRenderer.js\":\"f972a72f97699c3a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/video-player/VideoPlayerRenderer.js\":\"b263d3b0fd8a6e86\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/video-player/VideoTimeStamp.js\":\"f0c62a0594c3a108\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/video-player/actions.js\":\"a48801e8ab1a4f52\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/video-player/index.js\":\"b6a60b5748c7af6b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/video-player/markdown.js\":\"a3c07a8cef477652\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/video-player/notes.js\":\"5fa8b54fd52fc255\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/video-player/registry.js\":\"da1f60d273e3b935\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/video-player/remark-timestamps.js\":\"d8bd7a91942ed207\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/video-player/view.js\":\"302728595824c33b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/vim-link-hints/LinkHints.js\":\"d63c86c1f518ba79\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/vim-link-hints/index.js\":\"9a93c923b1740bfd\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/vim-link-hints/model.js\":\"5afb6a19abfd4829\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/vim-link-hints/settings.js\":\"6bf88e6a3333bfe1\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/vim-normal-mode/actions.js\":\"a7850d9080a951e7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/vim-normal-mode/index.js\":\"d5503f84a88025b5\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/vim-normal-mode/interactions.js\":\"de31f3c112d40f0a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/workspace-header/index.js\":\"8021bb2abb95a4fe\",\"/knowledge-medium/pr-preview/pr-1943/src/registerServiceWorker.js\":\"ec176c9b77485b64\",\"/knowledge-medium/pr-preview/pr-1943/src/requestPersistentStorage.js\":\"f64de7d3d8c504b7\",\"/knowledge-medium/pr-preview/pr-1943/src/services/authRequestDeadline.js\":\"ff5a75ad4663a2f4\",\"/knowledge-medium/pr-preview/pr-1943/src/services/authStorage.js\":\"5e0d310400d1a9a2\",\"/knowledge-medium/pr-preview/pr-1943/src/services/powersync.js\":\"d0b1e9bd9d45f7b3\",\"/knowledge-medium/pr-preview/pr-1943/src/services/supabase.js\":\"05ad8f32c733b742\",\"/knowledge-medium/pr-preview/pr-1943/src/services/uploadErrorClassifier.js\":\"6afc2d71385b77ae\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/ActiveContexts.js\":\"eb63e5ee791d763e\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/HotkeyReconciler.js\":\"d4572057332b0afa\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/WipeLocalDataDialog.js\":\"a27dce80a174549a\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/actionDispatch.js\":\"4a7ef61827aed9c3\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/actionKeyHints.js\":\"ee3a45810d5e4608\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/actionRefItems.js\":\"81f04f30a2354dfa\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/applyKeybindingOverrides.js\":\"627eaf9402b8b1c3\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/blockActions.js\":\"f1e120711b350fd2\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/blockMergeGesture.js\":\"c7799cf9cf43d0c2\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/canonicalizeChord.js\":\"836463397a9d93d6\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/defaultContexts.js\":\"4f38c8d2a30cb62e\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/defaultShortcuts.js\":\"d58f3c7e835c2dcf\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/effectiveActions.js\":\"9906c7c123cbad7d\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/formatChord.js\":\"6a1a4ffe8fe7c1ac\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/gestureAction.js\":\"d44e54f90bde9e17\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/gestureBinding.js\":\"c80abec44d9b8a6e\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/holdRegistry.js\":\"8b84909ac1fa7ebe\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/keybindingConflicts.js\":\"746d99b2ca04ef4e\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/keybindingOverrides.js\":\"e0d823f05c179c45\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/pointerAction.js\":\"9a196c58aa0dcfc5\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/resolve.js\":\"de660211b8add069\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/runAction.js\":\"273c7d1dd12c16dd\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/sequenceMatcher.js\":\"9b01fb40c624e678\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/types.js\":\"eb786b70650924a8\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/useActionContext.js\":\"4691b506341666c0\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/useActionDiscovery.js\":\"e503507f4a935922\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/utils.js\":\"76288ab9605795cd\",\"/knowledge-medium/pr-preview/pr-1943/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1943/src/sw/bootStore.js\":\"dcfc44ecb3295cc6\",\"/knowledge-medium/pr-preview/pr-1943/src/sw/previewDatabases.js\":\"6857e5e22f0ad96b\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/byteTransform.js\":\"bbdec1b7239a2fcd\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/attachmentCleaner.js\":\"2eec03fdd6645c5b\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/bundle/attachmentParts.js\":\"3afd18002858e04a\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/bundle/bundleParts.js\":\"568c3153f8221306\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/bundle/bundleRecord.js\":\"81bb160b2b01cf91\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/bundle/manifest.js\":\"9cea3701f991fcf6\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/bundle/takeBundle.js\":\"a496a4e8a4f38afc\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/bundle/verifyBundle.js\":\"5dd8358e242852c3\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/cleaningStage.js\":\"c5d34cd2986b8238\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/conversionKey.js\":\"61ffe3c352e43b8c\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/conversionServer.js\":\"65e1f1183e82b88c\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/flip.js\":\"79ee97fcb597d3b2\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/flipAttempts.js\":\"931fec9b6b61867f\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/pages.js\":\"79f24570948287c2\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/preflight.js\":\"0ee84388e6820511\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/reseal.js\":\"e4c8f1011e6bc3fb\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/runConversion.js\":\"3b7b8bc5a6eead8b\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/runLock.js\":\"051d04d7ea6dab14\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/sealing.js\":\"7697fb014d82fd1d\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/sealingStage.js\":\"58ed1b87752dc63a\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/stage.js\":\"1c5d153fe4514296\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/verifyReseal.js\":\"9c23ceba1a89b971\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/crypto/aad.js\":\"2b934046cd00408c\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/crypto/aead.js\":\"d8270fe15557365e\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/crypto/base32.js\":\"f1ad9b8fdb4308c9\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/crypto/base64url.js\":\"6fad4ce50e84ede4\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/crypto/binaryEnvelope.js\":\"ff2233cc1a50be9e\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/crypto/byteAead.js\":\"b1859949658cf145\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/crypto/canary.js\":\"23df2d5e81fbb667\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/crypto/contentHash.js\":\"431bcc0fd0faadd3\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/crypto/contentKey.js\":\"fc12bb7886681160\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/crypto/derivedIdNamespace.js\":\"1b1698ccfb527291\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/crypto/envelope.js\":\"1352924901690b14\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/crypto/hex.js\":\"7128d51848124eef\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/crypto/sha256Hex.js\":\"aa9627c4b86d7242\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/crypto/workspaceKey.js\":\"7d6e909e39670eef\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/keys/conversionState.js\":\"276ebe32a5755407\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/keys/flows/createEncryptedWorkspace.js\":\"d9e9d2db279b4a98\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/keys/flows/pastedKey.js\":\"675cfe5516624055\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"05ec44224c544428\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/keys/flows/upgradeWorkspacePin.js\":\"49df4015b69afbda\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/keys/keyStore.js\":\"8432a58e1ec35ed0\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/keys/mintWorkspaceKey.js\":\"6c606192354fba36\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/keys/modePin.js\":\"a28d30c2a3328d21\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/keys/openWorkspaceKeys.js\":\"33b5fa15feee5e2b\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/keys/resolveWorkspaceEntry.js\":\"b1f35f7d50c1a4f6\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/keys/resolver.js\":\"a5e00aa2b657b39d\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/keys/workspaceAccess.js\":\"7ce6c2a555ee8421\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/transform.js\":\"26fabfdce7f3c7ae\",\"/knowledge-medium/pr-preview/pr-1943/src/themeBootDefaults.js\":\"f5a940040625b16c\",\"/knowledge-medium/pr-preview/pr-1943/src/types.js\":\"d24a24019d2f8f3a\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/ClientLocalSettings.js\":\"1f9acc8559b30d2f\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/abortableSleep.js\":\"183042811d228a8c\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/array.js\":\"4e1a1c85b1bb65c6\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/backlinkAutocomplete.js\":\"39c9b53c9bf7ea81\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/blockCrumbs.js\":\"0d548212df04b070\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/blockrefAutocomplete.js\":\"3a06468a7a9346f6\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/cadencedIdleJob.js\":\"6935997b4a1c6ad8\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/callbackSet.js\":\"ddee1344b6e096cb\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/clientId.js\":\"87dce365367b2546\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/codemirror.js\":\"b5f9bd2873fde2ce\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/codemirrorCompletion.js\":\"17f02eac00f18b3a\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/copy.js\":\"f50ab5193c0e8e2a\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/dailyPage.js\":\"564c9c8bf3619cc0\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/dbForensics.js\":\"a639324fb2ba88e2\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/dbForensicsHooks.js\":\"2c941c526de7e840\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/deleteBlockThroughUi.js\":\"05628da58c45d155\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/dialogs.js\":\"b31761a4fff9567d\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/dom.js\":\"eac0a6d551e9469b\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/downloadBlob.js\":\"411a8893e9ae9533\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/drawnWalk.js\":\"68968a61834930f0\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/exportSqliteDb.js\":\"569efbcae0aa9d4a\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/fileSystemAccess.js\":\"6a1caf6a34488d80\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/flipSlide.js\":\"18013f9a6e739f02\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/fnv1a.js\":\"25bd55efe019e92d\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/formatBytes.js\":\"910c1e99140ae68e\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/fuzzyRank.js\":\"c7570ab905d9c588\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/idbKeyedStore.js\":\"d378ad545997324e\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/idleCallbackPolyfill.js\":\"f5023ddb1b5b110b\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/keyboardAwareScroll.js\":\"8992daea99e750ed\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/keyboardViewport.js\":\"16f61345a69329ca\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/lastWorkspace.js\":\"3a3af096d169ed38\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/layoutColumns.js\":\"3b62aaf16302dfc3\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/layoutSessionDom.js\":\"c37eae96eb5831cd\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/layoutSessionId.js\":\"dea7b88e6e0ab357\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/linkClickGestures.js\":\"5cd6ac6656ead3ca\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/linkTargetAutocomplete.js\":\"9f595323589d2ac4\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/localDbCorruption.js\":\"a649549df80772be\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/localDbRecovery.js\":\"06d941398c2ab10c\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/markdownParser.js\":\"9a3f19233e1bb23f\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/memoize.js\":\"f575145b6193fdfd\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/nameFieldCommit.js\":\"12fc0a773c52d924\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/nameList.js\":\"92c165c5b77d1a12\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/navigation.js\":\"37a5e667b05d410c\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/omnilinerNamespace.js\":\"7a43f710273e9caa\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/opfsPageScan.js\":\"4c297bb5fa67d4e2\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/panelClearance.js\":\"eb6c536e4d476e48\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/panelHistory.js\":\"9f2feb8a7276154c\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/panelLanes.js\":\"586f5c51d56d6d8e\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/panelLayoutProjection.js\":\"a039333826f4742f\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/panelScrollAnchor.js\":\"dea12aa1e4768959\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/panelUrlFlags.js\":\"258fe9d123050165\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/platform.js\":\"3e374dcd483bdf4a\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/pluralize.js\":\"eb6f4b15778171a3\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/propertyCreation.js\":\"71499367303e35a9\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/propertyNavigation.js\":\"ad437223e11feb75\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/propertyValueContext.js\":\"4fc91c98af960045\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/react.js\":\"891ed24d03685405\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/relativeDate.js\":\"c3923e655bcfe0f7\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/relativeTime.js\":\"5e2f1d83480a71aa\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/renderScope.js\":\"12e5c3d29cb03fd2\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/resolvedThenable.js\":\"05eb87225318e41d\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/routing.js\":\"acb2c2243c5e2d50\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/safeMode.js\":\"a7c6ae294540067e\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/scheduleIdle.js\":\"845bb760dcba1b00\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/screenWakeLock.js\":\"9bff10a8fa9134e6\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/selection.js\":\"09d6503da8fbea01\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/softKeyboardGrab.js\":\"a47613a646a14027\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/startupTimeline.js\":\"9296303b9c7ad5db\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/state.js\":\"cf9fcc0445fb46b8\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/string.js\":\"d3f3b898ce7f204a\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/surfaceZoom.js\":\"4989f77f6e6e2e78\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/time.js\":\"3b63a2bf138d9582\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/toast.js\":\"d7654e52aba5c2d9\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/toggleStore.js\":\"12138bc09eb2bb0f\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/untilStopped.js\":\"284965f2823dbae7\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/userActivity.js\":\"a42594e918021023\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/viewTransition.js\":\"54e2000c72724315\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/viewport.js\":\"9effacdd29ea31b2\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/webLock.js\":\"188cf8de466df1f3\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/workspaceRecovery.js\":\"e9db0660134b1ccf\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/workspaceSnapshotStore.js\":\"8b5eebfb9c142de5\",\"/knowledge-medium/pr-preview/pr-1943/src/vendor/react-compiler-runtime.js\":\"155577f465c1a0f4\",\"/knowledge-medium/pr-preview/pr-1943/src/vendor/react-dom-client.js\":\"1a0c9a9546ded0fd\",\"/knowledge-medium/pr-preview/pr-1943/src/vendor/react-dom-server-edge.js\":\"9b41a272ce366dbd\",\"/knowledge-medium/pr-preview/pr-1943/src/vendor/react-dom-server.js\":\"e426a60050a72441\",\"/knowledge-medium/pr-preview/pr-1943/src/vendor/react-dom-static-edge.js\":\"a3a0fa8f23519254\",\"/knowledge-medium/pr-preview/pr-1943/src/vendor/react-dom-static.js\":\"b394bd5dbd92c28c\",\"/knowledge-medium/pr-preview/pr-1943/src/vendor/react-dom-test-utils.js\":\"dae2e68632dfd45f\",\"/knowledge-medium/pr-preview/pr-1943/src/vendor/react-dom.js\":\"ceef846ff99d6a66\",\"/knowledge-medium/pr-preview/pr-1943/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1943/src/vendor/react-jsx-runtime.js\":\"46ab01c426b340f3\",\"/knowledge-medium/pr-preview/pr-1943/src/vendor/react.js\":\"6099c91e5e89d0fa\",\"/knowledge-medium/pr-preview/pr-1943/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1943/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1943/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

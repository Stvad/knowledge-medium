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
		buildId: "f3f919d822ab-2791c32c",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1943/\":\"58d3be0d89d5564c\",\"/knowledge-medium/pr-preview/pr-1943/index.html\":\"58d3be0d89d5564c\",\"/knowledge-medium/pr-preview/pr-1943/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1943/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1943/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1943/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1943/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1943/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1943/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1943/assets/FacadeVFS-CZwfSbhx.js\":\"4c3d198e4d3877fc\",\"/knowledge-medium/pr-preview/pr-1943/assets/OPFSCoopSyncVFS-CsNFRZmv.js\":\"ab3ace68ba51b208\",\"/knowledge-medium/pr-preview/pr-1943/assets/OPFSWriteAheadVFS-Bdv4Bklo.js\":\"d31bcb1f909982aa\",\"/knowledge-medium/pr-preview/pr-1943/assets/wa-sqlite-BibhcxaU.js\":\"a912d8ce473152aa\",\"/knowledge-medium/pr-preview/pr-1943/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1943/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1943/assets/wa-sqlite-async-DuUFGsyt.js\":\"57db620bbb9cfa48\",\"/knowledge-medium/pr-preview/pr-1943/assets/worker-CfCHbgIf.js\":\"d994756c6a8a03a3\",\"/knowledge-medium/pr-preview/pr-1943/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1943/chunks/app-BpH8iV2B.js\":\"43ca557162a4a6d5\",\"/knowledge-medium/pr-preview/pr-1943/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1943/index.js\":\"aed254f423916b14\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1943/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1943/assets/AccessHandlePoolVFS-EG4vkZxv.js\":\"87309814373470a3\",\"/knowledge-medium/pr-preview/pr-1943/assets/IDBBatchAtomicVFS-kqWTL1-w.js\":\"50c1ffea5c0d0b79\",\"/knowledge-medium/pr-preview/pr-1943/assets/MemoryVFS-ChslB9-b.js\":\"04f90bb8d70cb94c\",\"/knowledge-medium/pr-preview/pr-1943/assets/SimpleOpfsFileSystem-POLq9WAv.js\":\"94118a046a1df1af\",\"/knowledge-medium/pr-preview/pr-1943/assets/mc-wa-sqlite-B6K4Twpe.js\":\"7b7e3d8f7798f1a3\",\"/knowledge-medium/pr-preview/pr-1943/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1943/assets/mc-wa-sqlite-async-C06ywcJs.js\":\"92db8f30bbaac653\",\"/knowledge-medium/pr-preview/pr-1943/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1943/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1943/chunks/AccessHandlePoolVFS-CovOw2C6.js\":\"8b69f2c17025ca45\",\"/knowledge-medium/pr-preview/pr-1943/chunks/FacadeVFS-G60sLT15.js\":\"de9fd746eb5a6320\",\"/knowledge-medium/pr-preview/pr-1943/chunks/IDBBatchAtomicVFS-BoUfZhFW.js\":\"10f4faddb12f3b40\",\"/knowledge-medium/pr-preview/pr-1943/chunks/MemoryVFS-D4dChOj1.js\":\"d8e3ff2c70ec2c01\",\"/knowledge-medium/pr-preview/pr-1943/chunks/OPFSCoopSyncVFS-8ZY97NbM.js\":\"4ee4a3e50bdcd285\",\"/knowledge-medium/pr-preview/pr-1943/chunks/OPFSWriteAheadVFS-BRUK0gJs.js\":\"7a6a265ef2595319\",\"/knowledge-medium/pr-preview/pr-1943/chunks/Preview-DEEbQBpo.js\":\"dc84d3bd1f5b8ed5\",\"/knowledge-medium/pr-preview/pr-1943/chunks/SimpleOpfsFileSystem-6WPkqfJN.js\":\"62ee3e27a2a9d6a6\",\"/knowledge-medium/pr-preview/pr-1943/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1943/chunks/card-DvSoom7I.js\":\"0ef09be9e03f0b5a\",\"/knowledge-medium/pr-preview/pr-1943/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1943/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1943/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1943/chunks/dist-Cfj2wta7.js\":\"f44a3077ad7c19e4\",\"/knowledge-medium/pr-preview/pr-1943/chunks/freezeExtensionImports-DLYon3pR.js\":\"e1ab3fbb80d8d24c\",\"/knowledge-medium/pr-preview/pr-1943/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1943/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1943/chunks/mc-wa-sqlite-SQj49Elh.js\":\"f60b00cbb67f6f40\",\"/knowledge-medium/pr-preview/pr-1943/chunks/mc-wa-sqlite-async-BPutPtUk.js\":\"4ed00784d2c685e2\",\"/knowledge-medium/pr-preview/pr-1943/chunks/react-AAZF2wIN.js\":\"4cf66dcdffcdaa71\",\"/knowledge-medium/pr-preview/pr-1943/chunks/react-BCCyujH9.js\":\"6a2e41f8927a8b81\",\"/knowledge-medium/pr-preview/pr-1943/chunks/react-BN1jucbH.js\":\"bdfad4f620f94aef\",\"/knowledge-medium/pr-preview/pr-1943/chunks/react-CX1EHkEz.js\":\"659f3d9cafbecdd3\",\"/knowledge-medium/pr-preview/pr-1943/chunks/react-Dhn5UqsB.js\":\"ae71bac141488c64\",\"/knowledge-medium/pr-preview/pr-1943/chunks/react-JcNZXSdb.js\":\"72a9460f64b036c6\",\"/knowledge-medium/pr-preview/pr-1943/chunks/react-dom-server-legacy.browser.production-C0QEypHS.js\":\"72a67e34990ab82c\",\"/knowledge-medium/pr-preview/pr-1943/chunks/react-dom-server.browser.production-DyMEPmiG.js\":\"4b5ea368c1df769f\",\"/knowledge-medium/pr-preview/pr-1943/chunks/react-dom-server.edge.production-D6nGt1PH.js\":\"1a1ffe28f21ca32d\",\"/knowledge-medium/pr-preview/pr-1943/chunks/react-fzDflm4W.js\":\"7afdd65655873ada\",\"/knowledge-medium/pr-preview/pr-1943/chunks/react-kWQvpNVg.js\":\"8e1e97558f291287\",\"/knowledge-medium/pr-preview/pr-1943/chunks/server.browser-K49z2GNc.js\":\"68494d16973d80a3\",\"/knowledge-medium/pr-preview/pr-1943/chunks/textarea-C0rV0i2H.js\":\"de3efa75b6a99503\",\"/knowledge-medium/pr-preview/pr-1943/chunks/ui-DmtXAtvS.js\":\"a8bdffc2213bb72a\",\"/knowledge-medium/pr-preview/pr-1943/chunks/wa-sqlite-CB2uz_SD.js\":\"2498cf3ce492c79c\",\"/knowledge-medium/pr-preview/pr-1943/chunks/wa-sqlite-async-DAjBkNWH.js\":\"351665056ab5d592\",\"/knowledge-medium/pr-preview/pr-1943/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1943/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1943/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1943/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1943/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1943/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1943/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1943/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1943/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1943/src/App.js\":\"7822fbc57c21db83\",\"/knowledge-medium/pr-preview/pr-1943/src/appUpdate.js\":\"e753e1b4ae0e17db\",\"/knowledge-medium/pr-preview/pr-1943/src/appVersion.js\":\"8f22f607fe1210fd\",\"/knowledge-medium/pr-preview/pr-1943/src/bootstrap/initialLayout.js\":\"320e6f3dec51199f\",\"/knowledge-medium/pr-preview/pr-1943/src/bootstrap/openWorkspaceData.js\":\"ae5eafc1778bc2ca\",\"/knowledge-medium/pr-preview/pr-1943/src/bootstrap/resolveWorkspace.js\":\"1056f3b63f85989f\",\"/knowledge-medium/pr-preview/pr-1943/src/bootstrap/workspaceBootstrap.js\":\"f997434405de4ab2\",\"/knowledge-medium/pr-preview/pr-1943/src/components/BlockComponent.js\":\"5b8636d0b71dd127\",\"/knowledge-medium/pr-preview/pr-1943/src/components/BlockCrumbs.js\":\"b1625212901b7c3a\",\"/knowledge-medium/pr-preview/pr-1943/src/components/BlockEditor.js\":\"fbac5a64ffa3d776\",\"/knowledge-medium/pr-preview/pr-1943/src/components/BlockLoadingPlaceholder.js\":\"047102c19a8e666c\",\"/knowledge-medium/pr-preview/pr-1943/src/components/BlockProperties.js\":\"b4912f58ec831f00\",\"/knowledge-medium/pr-preview/pr-1943/src/components/BlockSearchPicker.js\":\"7714593be57d648a\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ConfirmBulkDeleteDialog.js\":\"8e37730d1b6aff0d\",\"/knowledge-medium/pr-preview/pr-1943/src/components/DividerHandle.js\":\"9b1200149632234d\",\"/knowledge-medium/pr-preview/pr-1943/src/components/DraftEditor.js\":\"d241fdbfade6f28e\",\"/knowledge-medium/pr-preview/pr-1943/src/components/GutterPill.js\":\"dbebab9d15bda348\",\"/knowledge-medium/pr-preview/pr-1943/src/components/Header.js\":\"dfade1a9d2b127e8\",\"/knowledge-medium/pr-preview/pr-1943/src/components/LazyBlockComponent.js\":\"cb4e29054ef605b2\",\"/knowledge-medium/pr-preview/pr-1943/src/components/Login.js\":\"ea720897bb6deb6f\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ZoomableSurface.js\":\"d11ae8befb96a978\",\"/knowledge-medium/pr-preview/pr-1943/src/components/editModeKeepalive.js\":\"15f7b97c755e571d\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyDisplay/PropertyDisplayScope.js\":\"b5a23b6750b23bcf\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"60a53a252c053b48\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyEditors/RefPropertyEditor.js\":\"6402a8d3350fbd60\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyEditors/RefTargetTypePicker.js\":\"561fcac54a044f00\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyEditors/SelectPropertyEditor.js\":\"82d0f3b2054f355e\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyEditors/TypesPropertyEditor.js\":\"38215088ccbeeafd\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyEditors/defaults.js\":\"2f8a87a08844bc8b\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyEditors/kernelValuePresets.js\":\"42f2fd4a44297d4e\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyEditors/selectablePresets.js\":\"8811d1924b098c5d\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyEditors/typesPropertyUi.js\":\"5f5ac2cbeefc3b5d\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyPanel/AddPropertyForm.js\":\"24b4d1fd592a0f59\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyPanel/PropertyPicker.js\":\"d7f0a6c13620a2d5\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyPanel/PropertyRow.js\":\"4b2c78a9dcf6f38d\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyPanel/Rows.js\":\"63e9e23e40e3fb0e\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyPanel/actions.js\":\"8256bb8e2a9ef137\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyPanel/declarationOnly.js\":\"8998d88d5e36079b\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyPanel/layout.js\":\"365e7b17bde8efdf\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyPanel/model.js\":\"1efbda4d9895a3d3\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyPanel/shapeUi.js\":\"f833a42e88750911\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyPanel/shapes.js\":\"29ca571780ff6ff2\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyPanel/usePropertyEditingActivation.js\":\"374cdba57d3b2a0f\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyPanel/visibility.js\":\"85e78a30649f3b1a\",\"/knowledge-medium/pr-preview/pr-1943/src/components/propertyPanelSections.js\":\"86f12af8d52afe40\",\"/knowledge-medium/pr-preview/pr-1943/src/components/references/BlockEmbed.js\":\"dce0847d7d1e9baa\",\"/knowledge-medium/pr-preview/pr-1943/src/components/references/BlockLink.js\":\"389c0c76acbb9afe\",\"/knowledge-medium/pr-preview/pr-1943/src/components/references/BlockRef.js\":\"feb16ae00323cb84\",\"/knowledge-medium/pr-preview/pr-1943/src/components/references/CompactReferenceLink.js\":\"dee1e86b2cd10ecd\",\"/knowledge-medium/pr-preview/pr-1943/src/components/references/ReferenceLink.js\":\"6b368f3ad163fae2\",\"/knowledge-medium/pr-preview/pr-1943/src/components/references/cycleGuard.js\":\"ff2e6a61b2448fbd\",\"/knowledge-medium/pr-preview/pr-1943/src/components/references/cycleGuardContext.js\":\"1270f998aee56ae0\",\"/knowledge-medium/pr-preview/pr-1943/src/components/references/linkInteraction.js\":\"5c8dcc5ee3302ef2\",\"/knowledge-medium/pr-preview/pr-1943/src/components/references/referenceLayout.js\":\"67bbfd5c50f1f79d\",\"/knowledge-medium/pr-preview/pr-1943/src/components/references/useBlockRefAncestors.js\":\"6670917556d71241\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/BlockGutter.js\":\"7816098e4bc34ca8\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/BlockInfoDialog.js\":\"237cdccbdca47648\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/BlockReadText.js\":\"b7d91808a7946500\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/BlockTypeBlockRenderer.js\":\"3ec7cb3ce0d67cc6\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/BulletHoverCard.js\":\"d9d4e8c8d14b8cf5\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/CodeMirrorContentRenderer.js\":\"61b9042967e05560\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"90b78fa831a26c7d\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/ColumnResizeHandles.js\":\"c41f8047058f46df\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"741b66cd2b728070\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/DefaultBlockRenderer.js\":\"8ab49c1fa7834dff\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/LayoutRenderer.js\":\"f4a0a537050cafb1\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/MarkdownContentRenderer.js\":\"890fda61dabb3b97\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/MissingDataRenderer.js\":\"3fe32a3a0ac7ccc2\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/PanelRenderer.js\":\"302821a0a23e916e\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/PropertySchemaBlockRenderer.js\":\"4644c47fdef92c43\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/TopLevelRenderer.js\":\"c598066b0f87a8b6\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/blockGutterMode.js\":\"081082a5acf2f150\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/blockTitleText.js\":\"58b1c3b60f626898\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/fieldCreationKeydown.js\":\"9f7d0d90d2ff72d3\",\"/knowledge-medium/pr-preview/pr-1943/src/components/renderer/layoutRootContext.js\":\"3e1d08a3afc0be33\",\"/knowledge-medium/pr-preview/pr-1943/src/components/typeChip/TypeChip.js\":\"896aec8981622489\",\"/knowledge-medium/pr-preview/pr-1943/src/components/typeChip/chipStyle.js\":\"b0a2fde1063df9cf\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/anchored-floating.js\":\"5b324c223e4ec610\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/button.js\":\"a6ebbbc50648da15\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/card.js\":\"725673d6f244ffbd\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/checkbox.js\":\"1d20519001b0f583\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/collapsible.js\":\"43da7c8cf0d1645f\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/command.js\":\"7b1d81be15f67b0e\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/context-menu.js\":\"256b25734328ce64\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/dialog.js\":\"2ea3481c19083b33\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/dropdown-menu.js\":\"575d27e3658df29f\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/floating-listbox.js\":\"97d6c79b4874241b\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/index.js\":\"f3f08040c1c64df5\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/input.js\":\"3ff6864ed82219f3\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/kbd.js\":\"44ccf03ad84be811\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/label.js\":\"b5f6df793964b445\",\"/knowledge-medium/pr-preview/pr-1943/src/components/ui/textarea.js\":\"48f4134e2d388bf8\",\"/knowledge-medium/pr-preview/pr-1943/src/components/useEditModeYieldKeepalive.js\":\"7170ae5890e7835c\",\"/knowledge-medium/pr-preview/pr-1943/src/components/util/BootFallback.js\":\"4cf13011905ef203\",\"/knowledge-medium/pr-preview/pr-1943/src/components/util/FocusedRowLazyMount.js\":\"7cb154285a146234\",\"/knowledge-medium/pr-preview/pr-1943/src/components/util/LazyViewportMount.js\":\"6e9c01f2658480ec\",\"/knowledge-medium/pr-preview/pr-1943/src/components/util/LocalDbCorruptionFallback.js\":\"9af3ab67c9bcf46c\",\"/knowledge-medium/pr-preview/pr-1943/src/components/util/error.js\":\"5893c667af9e0e06\",\"/knowledge-medium/pr-preview/pr-1943/src/components/util/lazyMountRegistry.js\":\"cc11a508d7e13179\",\"/knowledge-medium/pr-preview/pr-1943/src/components/util/suspense.js\":\"7869282de78fcdd0\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/CreateWorkspaceDialog.js\":\"976453f9dfec3c80\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/PendingInvitations.js\":\"812b89a4cb806c05\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/SyncProgress.js\":\"64b996ee26075e37\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/UnlockProgress.js\":\"d77a52e5ce7e01b1\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/WorkspaceKeyGate.js\":\"c884170d6684600e\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/WorkspaceSettingsDialog.js\":\"14a2c057bfed20a5\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/WorkspaceSwitcher.js\":\"34e2d2784f0ae7d6\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/WorkspaceSyncGate.js\":\"56159f285c35f70b\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/conversion/ConversionFlow.js\":\"5106c3c41b4bd96a\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/conversion/ConversionFlowHost.js\":\"e1e1bbaffd058133\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/conversion/EncryptionSection.js\":\"d10182c10f83c26e\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/conversion/attachmentPrompts.js\":\"68785d7059f2acd5\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/conversion/bundleFolderPrompts.js\":\"fdb3db58abc7aeb5\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/conversion/conversionFlowDeps.js\":\"02772d6a6516d2e3\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/conversion/conversionFlowStore.js\":\"099f5cead2dbf11f\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/conversion/flowUi.js\":\"cef8a05cbabc8fdd\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/conversion/useConversionRun.js\":\"032a7b67cc03d0eb\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/keyUi.js\":\"31e3c6475466cf43\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/useCloseOnKeyLoss.js\":\"77bf39d01ee50968\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/useCloseOnServerE2ee.js\":\"bc93330cbeeb0262\",\"/knowledge-medium/pr-preview/pr-1943/src/components/workspace/workspaceUnlocked.js\":\"a0550b3651d74403\",\"/knowledge-medium/pr-preview/pr-1943/src/context/backgroundSubtree.js\":\"6b455ee0617d4754\",\"/knowledge-medium/pr-preview/pr-1943/src/context/block.js\":\"ae1552ae7114d3da\",\"/knowledge-medium/pr-preview/pr-1943/src/context/layoutWsContext.js\":\"f6f87dc662f862c0\",\"/knowledge-medium/pr-preview/pr-1943/src/context/propertyDisplay.js\":\"a29f94814f48c7a8\",\"/knowledge-medium/pr-preview/pr-1943/src/context/repo.js\":\"03b444663dcb190e\",\"/knowledge-medium/pr-preview/pr-1943/src/data/aliasClaim.js\":\"91b3838992179740\",\"/knowledge-medium/pr-preview/pr-1943/src/data/aliasSeatNamespace.js\":\"c8789e080f211d19\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/blockData.js\":\"7466e20e00c3c05c\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/blockType.js\":\"66760072c5281b50\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/changeScope.js\":\"d1e48d21120493b7\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/codecs.js\":\"5f227cc733b96857\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/derivedData.js\":\"0c7ea980cb5d0752\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/errors.js\":\"dda4013a385e4b6d\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/events.js\":\"2267961e47a77d07\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/handle.js\":\"ab150d8ba6e4c366\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/index.js\":\"ca2f9235bd1d4a67\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/mutator.js\":\"ac7afc8ac5016745\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/processor.js\":\"17e5f5cf64292250\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/propertySchema.js\":\"a86d0a5c69a6c319\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/query.js\":\"f929ca202264790f\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/sameTxProcessor.js\":\"97c15778e2d354af\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/schema.js\":\"ab150d8ba6e4c366\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/tx.js\":\"ab150d8ba6e4c366\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/typedBlockQuery.js\":\"9354b2a2080bfba7\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/user.js\":\"12b8099bbcdedf84\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/valuePresetCore.js\":\"c27de81f07626963\",\"/knowledge-medium/pr-preview/pr-1943/src/data/api/valuePresets.js\":\"a29b19c4460101f5\",\"/knowledge-medium/pr-preview/pr-1943/src/data/attachmentCleanerIOVerb.js\":\"92c4910ed3846b64\",\"/knowledge-medium/pr-preview/pr-1943/src/data/block.js\":\"2b45a174755697ff\",\"/knowledge-medium/pr-preview/pr-1943/src/data/blockCache.js\":\"a88b336a6077177c\",\"/knowledge-medium/pr-preview/pr-1943/src/data/blockId.js\":\"05e4e4adabbe6d16\",\"/knowledge-medium/pr-preview/pr-1943/src/data/blockLiveness.js\":\"8671b9ef0317eb19\",\"/knowledge-medium/pr-preview/pr-1943/src/data/blockMerge.js\":\"bfa37fd2c6364d64\",\"/knowledge-medium/pr-preview/pr-1943/src/data/blockSchema.js\":\"af93c0178cc021a5\",\"/knowledge-medium/pr-preview/pr-1943/src/data/blockTypeLookup.js\":\"3c55256343d61349\",\"/knowledge-medium/pr-preview/pr-1943/src/data/blockTypes.js\":\"f12bfa109ad9cd35\",\"/knowledge-medium/pr-preview/pr-1943/src/data/childrenView.js\":\"19c28af235ff1eaf\",\"/knowledge-medium/pr-preview/pr-1943/src/data/clientContext.js\":\"2f6587276d43e0f7\",\"/knowledge-medium/pr-preview/pr-1943/src/data/dbFileSiblings.js\":\"a5ead9089b64ed52\",\"/knowledge-medium/pr-preview/pr-1943/src/data/definitionSeeds.js\":\"70eb6f34700f7924\",\"/knowledge-medium/pr-preview/pr-1943/src/data/derivedIds.js\":\"eedf2613ad9c5d72\",\"/knowledge-medium/pr-preview/pr-1943/src/data/drawnSubtree.js\":\"9f19b59d0a9b3b2b\",\"/knowledge-medium/pr-preview/pr-1943/src/data/facetBridge.js\":\"a9542dab0177f21f\",\"/knowledge-medium/pr-preview/pr-1943/src/data/facets.js\":\"49d368743c6a639f\",\"/knowledge-medium/pr-preview/pr-1943/src/data/globalState.js\":\"57a8307fbf2d80a3\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/aliasClaimRederiveProcessor.js\":\"ff88a09b1ad4d020\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/ancestorBatch.js\":\"0c07019102d8c5c1\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/blockTypeTypeifyProcessor.js\":\"a3eb449096b47156\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/clientSchema.js\":\"c38c48a99553ccd5\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/commitPipeline.js\":\"f8ff35dc86591d8e\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/devAssertions.js\":\"180530574f7f9eab\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/firstSync.js\":\"1b239e355cccf8c3\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/freshInitialLoad.js\":\"7f534d2baee520e0\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/graphBackfillClaim.js\":\"449f9da68577d8e0\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/handleStore.js\":\"b577d39ce9d33f50\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/idleMarkerJobs.js\":\"a5cbd8cf72bff3b5\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/initialDownload.js\":\"d334003b453dec25\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/initializeClientDatabase.js\":\"8a906a6f447ee547\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/jsonCanonical.js\":\"4de69a178ec3f8fc\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/kernelInvalidation.js\":\"b37f3cf4c278ef6d\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/kernelProcessors.js\":\"e0766dd07a618e44\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/kernelQueries.js\":\"9e7ace1d58935e0d\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/mergeTypeMembershipProcessor.js\":\"4ff4f422ada2e38d\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/normalizeReferencesProcessor.js\":\"1665a512ef1b0509\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/poolInstrumentation.js\":\"b6b34a43a2cc65b9\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/processorRunner.js\":\"e0177a133bbd5cce\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/propertyCellBackfill.js\":\"a9517b0fe169ab9d\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/propertyChildMint.js\":\"4c8e8b0f0685eb80\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/propertyChildrenProcessor.js\":\"f2ebbfd9c7e2cd26\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/propertyDefinitionChangeProcessor.js\":\"64ca447bf335b129\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/propertyDefinitionSynthesis.js\":\"51d15caf67d3fc3e\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/propertyKeyScan.js\":\"1f31ad84243627f4\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/propertySchemaResolution.js\":\"24be4953135ac015\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/propertyValueEdits.js\":\"c7daf057aeed0e67\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/raiseProtocol.js\":\"f06b3e1a682f421d\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/readBatch.js\":\"da9a1e31e45885cf\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/refProjection.js\":\"036daae054e991fb\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/referenceTargetLookups.js\":\"c786609c8d430479\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/referenceTargetProcessor.js\":\"9209897cd9b19071\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/replayMerge.js\":\"3ed0dc6f920df72e\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/sqlBinds.js\":\"6668ce8464730d07\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"7baad30f99837359\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/syncObserver/arrivalProcessors.js\":\"d1e7e576f45f4cfa\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/syncObserver/invalidate.js\":\"f9cef95c13cb965e\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/syncObserver/materialize.js\":\"8c3cbe2ada9b4315\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/syncObserver/observer.js\":\"12cd65db3d2a5101\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/syncObserver/reconcile.js\":\"7aaa57c538372ac2\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/timingMetrics.js\":\"8e49eba06f280dc2\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/treeQueries.js\":\"c550028440edef4b\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/txEngine.js\":\"80ffb89812c185af\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/txSnapshots.js\":\"071fd92d77cdbbf9\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/typedBlockQuery.js\":\"2d8f61b3d49483c4\",\"/knowledge-medium/pr-preview/pr-1943/src/data/internals/undoManager.js\":\"af4e1227aaa23462\",\"/knowledge-medium/pr-preview/pr-1943/src/data/invalidation.js\":\"3b1759f2a09aa436\",\"/knowledge-medium/pr-preview/pr-1943/src/data/kernelDataExtension.js\":\"baa7f6164a202238\",\"/knowledge-medium/pr-preview/pr-1943/src/data/kernelPage.js\":\"ab536d257da6823e\",\"/knowledge-medium/pr-preview/pr-1943/src/data/kernelValuePresetCores.js\":\"ea0c79a72309098a\",\"/knowledge-medium/pr-preview/pr-1943/src/data/localDbCorruptionSignal.js\":\"422a35ba413a1849\",\"/knowledge-medium/pr-preview/pr-1943/src/data/localDbStorage.js\":\"88c447f0f166c954\",\"/knowledge-medium/pr-preview/pr-1943/src/data/localDbVfs.js\":\"d889492028c242f8\",\"/knowledge-medium/pr-preview/pr-1943/src/data/localSchema.js\":\"0c394cbb83101086\",\"/knowledge-medium/pr-preview/pr-1943/src/data/maintenance.js\":\"effa20cfb9b833b6\",\"/knowledge-medium/pr-preview/pr-1943/src/data/mergeProperties.js\":\"b5544cb7b605a68a\",\"/knowledge-medium/pr-preview/pr-1943/src/data/metricsConsoleHook.js\":\"30ba9e03e6d4755a\",\"/knowledge-medium/pr-preview/pr-1943/src/data/migrationsPage.js\":\"a1d940e692160972\",\"/knowledge-medium/pr-preview/pr-1943/src/data/mutators.js\":\"3c410cbd896aaefa\",\"/knowledge-medium/pr-preview/pr-1943/src/data/orderKey.js\":\"92ef3167f530b4ee\",\"/knowledge-medium/pr-preview/pr-1943/src/data/orderKeyPlacement.js\":\"774b3db83aa547fa\",\"/knowledge-medium/pr-preview/pr-1943/src/data/outlineSurface.js\":\"c6f10b39d5eea3b1\",\"/knowledge-medium/pr-preview/pr-1943/src/data/pendingEditorContent.js\":\"1e0ba0f9bb002187\",\"/knowledge-medium/pr-preview/pr-1943/src/data/pendingUploadsSql.js\":\"430bf3ccf2c6be7f\",\"/knowledge-medium/pr-preview/pr-1943/src/data/pluginStateExtensions.js\":\"d96263e9899937c5\",\"/knowledge-medium/pr-preview/pr-1943/src/data/powerSyncLogger.js\":\"0fca7c590572da3f\",\"/knowledge-medium/pr-preview/pr-1943/src/data/projectorRuntime.js\":\"a7eefcd93370a1b3\",\"/knowledge-medium/pr-preview/pr-1943/src/data/properties.js\":\"91335e4225511adb\",\"/knowledge-medium/pr-preview/pr-1943/src/data/propertiesPage.js\":\"ddea5a2a618fc640\",\"/knowledge-medium/pr-preview/pr-1943/src/data/propertyChildren.js\":\"e8c9e1e3a63d7e60\",\"/knowledge-medium/pr-preview/pr-1943/src/data/propertyDefinitionFanout.js\":\"729d7d06504a9d85\",\"/knowledge-medium/pr-preview/pr-1943/src/data/propertyDefinitionMetadata.js\":\"80a111f11fadca66\",\"/knowledge-medium/pr-preview/pr-1943/src/data/propertyDefinitionRegistry.js\":\"941f98cc233bb532\",\"/knowledge-medium/pr-preview/pr-1943/src/data/propertyDisplayMode.js\":\"c4e48b3efebbf0e7\",\"/knowledge-medium/pr-preview/pr-1943/src/data/propertyRowCreation.js\":\"55122dc21e115c1c\",\"/knowledge-medium/pr-preview/pr-1943/src/data/propertySchemaCreation.js\":\"76c77cca53a95380\",\"/knowledge-medium/pr-preview/pr-1943/src/data/propertySeeds.js\":\"24ab26a9024b8228\",\"/knowledge-medium/pr-preview/pr-1943/src/data/recentsPage.js\":\"6f06365c1ef5ebaf\",\"/knowledge-medium/pr-preview/pr-1943/src/data/refTargetComparableProperty.js\":\"5579239542252b49\",\"/knowledge-medium/pr-preview/pr-1943/src/data/referenceBlock.js\":\"dcf8a51d1d358790\",\"/knowledge-medium/pr-preview/pr-1943/src/data/rejectedUploads.js\":\"305f40b22742d2a3\",\"/knowledge-medium/pr-preview/pr-1943/src/data/releasePowerSyncConnection.js\":\"1f91fa5b5972cfcb\",\"/knowledge-medium/pr-preview/pr-1943/src/data/repo.js\":\"1b217d55c56eeaee\",\"/knowledge-medium/pr-preview/pr-1943/src/data/repoProvider.js\":\"5d9fc257e164f95c\",\"/knowledge-medium/pr-preview/pr-1943/src/data/rowProperty.js\":\"e854616db1ef42e1\",\"/knowledge-medium/pr-preview/pr-1943/src/data/searchFilter.js\":\"736831c582b6845e\",\"/knowledge-medium/pr-preview/pr-1943/src/data/seedIdentityLedger.js\":\"eaaa00353b4e993a\",\"/knowledge-medium/pr-preview/pr-1943/src/data/stateBlocks.js\":\"6431d70a5d746b67\",\"/knowledge-medium/pr-preview/pr-1943/src/data/structuralEditPolicy.js\":\"a1a9f5581af87e3e\",\"/knowledge-medium/pr-preview/pr-1943/src/data/structuralInsert.js\":\"2816c09fa2f883fb\",\"/knowledge-medium/pr-preview/pr-1943/src/data/subtreeDelete.js\":\"1e8825291fce98d9\",\"/knowledge-medium/pr-preview/pr-1943/src/data/syncStreamLock.js\":\"b69a2ced6de773cd\",\"/knowledge-medium/pr-preview/pr-1943/src/data/syncedTableSqlRecognizer.js\":\"919e064293028e67\",\"/knowledge-medium/pr-preview/pr-1943/src/data/syncedTableWriteGuard.js\":\"392fde66a23babe9\",\"/knowledge-medium/pr-preview/pr-1943/src/data/targets.js\":\"0f94b0aedca2a336\",\"/knowledge-medium/pr-preview/pr-1943/src/data/typeColors.js\":\"b86f82353f0e951e\",\"/knowledge-medium/pr-preview/pr-1943/src/data/typeDefinitionMetadata.js\":\"c11a63e8c1511dda\",\"/knowledge-medium/pr-preview/pr-1943/src/data/typeDefinitionRegistry.js\":\"e3e6985a7d12fd05\",\"/knowledge-medium/pr-preview/pr-1943/src/data/typeExtraction.js\":\"7af3017baebaa57c\",\"/knowledge-medium/pr-preview/pr-1943/src/data/typeInitialValues.js\":\"6ff6c07a697c3025\",\"/knowledge-medium/pr-preview/pr-1943/src/data/typePropertyGroups.js\":\"81d34d833503d522\",\"/knowledge-medium/pr-preview/pr-1943/src/data/typeSeeds.js\":\"46da43c1a4b66820\",\"/knowledge-medium/pr-preview/pr-1943/src/data/typeTagger.js\":\"280b036571c56304\",\"/knowledge-medium/pr-preview/pr-1943/src/data/typedRecords.js\":\"cc20b4155c14ed40\",\"/knowledge-medium/pr-preview/pr-1943/src/data/typesPage.js\":\"f90ee3c7e77d088f\",\"/knowledge-medium/pr-preview/pr-1943/src/data/userPrefs.js\":\"8fbf38062a738992\",\"/knowledge-medium/pr-preview/pr-1943/src/data/userSchemasService.js\":\"76d832f996ab8b1f\",\"/knowledge-medium/pr-preview/pr-1943/src/data/userTypesService.js\":\"dda5864fad18fa11\",\"/knowledge-medium/pr-preview/pr-1943/src/data/valuePresetRegistry.js\":\"bfb3e8db6b7d89c9\",\"/knowledge-medium/pr-preview/pr-1943/src/data/visibleChildren.js\":\"af056c5e76a23d89\",\"/knowledge-medium/pr-preview/pr-1943/src/data/workspaceConversion.js\":\"d9c97462879fe05a\",\"/knowledge-medium/pr-preview/pr-1943/src/data/workspaceFirstSync.js\":\"171a6e7f8276d142\",\"/knowledge-medium/pr-preview/pr-1943/src/data/workspaceIdNamespace.js\":\"ce52b75fcda36e3f\",\"/knowledge-medium/pr-preview/pr-1943/src/data/workspaceSchema.js\":\"43406887edc72031\",\"/knowledge-medium/pr-preview/pr-1943/src/data/workspaces.js\":\"4bed489216c4446f\",\"/knowledge-medium/pr-preview/pr-1943/src/data/writeAheadLog.js\":\"38eef616fbc2ee6d\",\"/knowledge-medium/pr-preview/pr-1943/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1943/src/editor/BlockPasteShellDecorator.js\":\"5f0a752cdb8628f9\",\"/knowledge-medium/pr-preview/pr-1943/src/editor/atTrigger.js\":\"33461025b5984af4\",\"/knowledge-medium/pr-preview/pr-1943/src/editor/autocomplete.js\":\"25ce2e033c9dbb31\",\"/knowledge-medium/pr-preview/pr-1943/src/editor/codeMirrorExtensions.js\":\"3a34d1b355c802a0\",\"/knowledge-medium/pr-preview/pr-1943/src/editor/contentFlush.js\":\"ee44c318d2921d33\",\"/knowledge-medium/pr-preview/pr-1943/src/editor/defaultInteractions.js\":\"47b9d1098ddcd33b\",\"/knowledge-medium/pr-preview/pr-1943/src/editor/editSettleSignal.js\":\"dd29652e20aaea92\",\"/knowledge-medium/pr-preview/pr-1943/src/editor/insertImage.js\":\"562dd04613e2ab29\",\"/knowledge-medium/pr-preview/pr-1943/src/editor/referenceCompletionRange.js\":\"576e2f1c20c54c97\",\"/knowledge-medium/pr-preview/pr-1943/src/editor/referenceTargetTypes.js\":\"9ed50ad418b31cc1\",\"/knowledge-medium/pr-preview/pr-1943/src/editor/syntaxContext.js\":\"bca51967d8385654\",\"/knowledge-medium/pr-preview/pr-1943/src/editor/triggerMatch.js\":\"c983ab8398c033e0\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/AppRuntimeProvider.js\":\"a83311625826fa67\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/BlockFocusShellDecorator.js\":\"f1bad67892b49170\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/ExtensionRenderBoundary.js\":\"fa0e6585bab82fc8\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/PanelContentRecovery.js\":\"395e09fb34405cc5\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/apiCatalog.js\":\"dde3ac8be7d2b73b\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/appRuntimeController.js\":\"93388bbfdc883f3d\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/approveExtensionHere.js\":\"ad9ef25a2c22ab36\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/armedCutAppMount.js\":\"f169359ff3c6380c\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/batchableKeyedStore.js\":\"397e8b8f3573aff5\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/blockInteraction.js\":\"99e3d7b2cabb3c99\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/blockSelectionAction.js\":\"f18b633f69c7c1aa\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/buildApprovalRecord.js\":\"9f6e5936b4de20c0\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/compileExtensionModule.js\":\"f3cc0443e1ee1044\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/compiledModuleCache.js\":\"80169dd7a7309bf8\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/continuousGestures.js\":\"a6be7ea2b001f854\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/core.js\":\"c9ffdbfb1c3b3577\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/defaultRenderers.js\":\"bff3f19bf3a6ff07\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/definitionFanoutAppMount.js\":\"440ea71f1ff9a522\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/dialogAppMount.js\":\"a0c24b2a61eef624\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/dynamicExtensionSeeds.js\":\"20e2f259879f4c6b\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/dynamicExtensions.js\":\"5dd896ad3051a1e7\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/exampleExtensions.js\":\"c1361020fa034af7\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/extensionApprovalStatus.js\":\"4400662dab6e87bd\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/extensionImportPolicy.js\":\"1b084eb94532360e\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/extensionLoadErrorToast.js\":\"5819c4928df3c25c\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/extensionLoadErrors.js\":\"a7f2beb4a5f88ef6\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/extensionLookup.js\":\"ffcffe35cfb33643\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/extensionToggles.js\":\"b3e85e9198046d0f\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/extensionUtilitiesCss.js\":\"9617fb385f78ddc2\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/kernelPageDeletionGuard.js\":\"6fc5c93de437320a\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/liveRuntime.js\":\"32a1bb3222bb6840\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/normalizeExtensionSource.js\":\"bb72d73620f3f1cc\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/openExtensionsSettings.js\":\"d06d3712052f64ed\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/overridesCache.js\":\"5a45144312f0025d\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/pluginIds.js\":\"b81ea0c0bc8707df\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/processorRejectionToast.js\":\"2032565a1218f53b\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/runtimeActions.js\":\"64cbc5e531d48173\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/runtimeContext.js\":\"cef21b23b2227c06\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/staticAppExtensions.js\":\"b585b4fa8bbfb6c5\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/staticDataExtensions.js\":\"1234f917249db273\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/toastAppMount.js\":\"502167a1a7f51e48\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/transpileExtension.js\":\"2b8eb994cede6eb0\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/useOverrides.js\":\"731b0e74207390f2\",\"/knowledge-medium/pr-preview/pr-1943/src/extensions/useShortcutSurfaceActivations.js\":\"a9895a8e575ff8e7\",\"/knowledge-medium/pr-preview/pr-1943/src/facets/discoverToggleTree.js\":\"cf4d8be2ec3df57d\",\"/knowledge-medium/pr-preview/pr-1943/src/facets/facet.js\":\"3d008f08a63eb601\",\"/knowledge-medium/pr-preview/pr-1943/src/facets/resolveAppRuntime.js\":\"4fb544319fedf4c6\",\"/knowledge-medium/pr-preview/pr-1943/src/facets/runtimeEvents.js\":\"fcf4570a20500c1e\",\"/knowledge-medium/pr-preview/pr-1943/src/facets/togglable.js\":\"4ef6e8157e03c54e\",\"/knowledge-medium/pr-preview/pr-1943/src/facets/variantFacet.js\":\"57bae8e00a1c813e\",\"/knowledge-medium/pr-preview/pr-1943/src/facets/verbFacet.js\":\"465f73473c3063f9\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/block.js\":\"bfd84e4c94321465\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/focusedChild.js\":\"d4a8ffbef2ae18f2\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/propertySchemas.js\":\"09ce9ab310663b1c\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/typeRegistry.js\":\"55ae6482938b260f\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/useAncestorCrumbs.js\":\"753f7a0ce5c83a00\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/useAutocompleteListbox.js\":\"29fad46ea2ce9872\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/useDebouncedSearch.js\":\"4d890b0e57ee97f5\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/useDebouncedValue.js\":\"1cf29b040d439194\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/useFacetValue.js\":\"a1d6609e42dd947a\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/useIsFocalRender.js\":\"93f84d834987240e\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/useIsReadOnly.js\":\"dacf43a15ee45295\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/useMaterializeBacklog.js\":\"17980e4ae6372dae\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/useMinuteClock.js\":\"bcbcbd22e497753c\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/usePanelLayoutProjection.js\":\"21947b3176f3e87a\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/usePendingInvitations.js\":\"fb7008583d270fa2\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/useRendererRegistry.js\":\"da990cae73559e70\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/useRetainedFieldRows.js\":\"25ff331e72390c21\",\"/knowledge-medium/pr-preview/pr-1943/src/hooks/useWorkspaces.js\":\"2d4ea83e8f500c13\",\"/knowledge-medium/pr-preview/pr-1943/src/lib/utils.js\":\"77e5b31016bd9d34\",\"/knowledge-medium/pr-preview/pr-1943/src/main.js\":\"2c2562a06101572e\",\"/knowledge-medium/pr-preview/pr-1943/src/markdown/MarkdownImage.js\":\"6b57f5ad83a28632\",\"/knowledge-medium/pr-preview/pr-1943/src/markdown/blockSeparators.js\":\"1b2928bbc928799f\",\"/knowledge-medium/pr-preview/pr-1943/src/markdown/context.js\":\"81d7119be34fa32c\",\"/knowledge-medium/pr-preview/pr-1943/src/markdown/defaultMarkdownExtension.js\":\"94c5a3f88c8e56f7\",\"/knowledge-medium/pr-preview/pr-1943/src/markdown/extensions.js\":\"f94b27e9882be0c2\",\"/knowledge-medium/pr-preview/pr-1943/src/markdown/renderMarkdownHtml.js\":\"4c398526a3684578\",\"/knowledge-medium/pr-preview/pr-1943/src/minimal-editor.js\":\"9163617e796269fe\",\"/knowledge-medium/pr-preview/pr-1943/src/paste/armedCut.js\":\"deefd18c683e03a8\",\"/knowledge-medium/pr-preview/pr-1943/src/paste/captureMediaVerb.js\":\"215e1c508397346e\",\"/knowledge-medium/pr-preview/pr-1943/src/paste/clipboard.js\":\"f095e53cda397f9a\",\"/knowledge-medium/pr-preview/pr-1943/src/paste/decision.js\":\"50ee737f4cfa4cad\",\"/knowledge-medium/pr-preview/pr-1943/src/paste/operations.js\":\"23316dec8d552134\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/account-header/AccountHeaderItem.js\":\"00cee255de66eac2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/account-header/index.js\":\"656ffda61a9cddaa\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"be9d75e1a24fe489\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-dispatch-companion/askAgent.js\":\"c1bad7dcc0253d1b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-dispatch-companion/askedStore.js\":\"eae8460d5132722e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"a104cb4b52fc59e7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-dispatch-companion/chipState.js\":\"87985385ebf22295\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-dispatch-companion/dataExtension.js\":\"1c41c573f5419905\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-dispatch-companion/index.js\":\"fade49835c7240cd\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"0f535b5647d0fcba\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-dispatch-companion/retryAgent.js\":\"119d88db2a6e4bee\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-dispatch-companion/schema.js\":\"fbe5a6e49be32594\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/AgentTokensDialog.js\":\"f8fa17a389a9bcae\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/BridgePairingDialog.js\":\"2db6e8c4c74aac41\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/addMedia.js\":\"4ebaaaf78fde2e60\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/agentViews/backlinks.js\":\"33e5fa18b4b699f3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/agentViews/block.js\":\"3c736f01e7d961cb\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/agentViews/context.js\":\"f505e7d2f3a3d366\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/agentViews/displayIds.js\":\"c0d4ec0f87a8a61c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/agentViews/index.js\":\"42787328247e9e51\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/agentViews/outline.js\":\"344f72b7419c39e9\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/agentViews/properties.js\":\"3835396d33108e21\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/agentViews/refs.js\":\"cd6a0a834174af0f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"0b3550f491b64f46\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/agentViews/search.js\":\"406f3f48c30df764\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/agentViews/shared.js\":\"fd617390d4da9f7a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"03f496b5f9003ec9\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/agentViews/text.js\":\"b906d0708f6954db\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/agentWrites.js\":\"0c42d1542d338073\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/authoringCatalog.js\":\"5102071bc001b25f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/blockRefTargets.js\":\"c180d69948206c92\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/bridge.js\":\"1ec8c23df94c0265\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/bridgeLoop.js\":\"153df4ecea48e8e0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/changeHistory.js\":\"fcb3dc7eb921acdf\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/commands.js\":\"4cb8743c9896ac90\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/commentsCommands.js\":\"0123667a55e47f54\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/dataExtension.js\":\"8ae553d40189e0bc\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/dataModelGuide.js\":\"c650726ca060bea9\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/dayPropertyInputs.js\":\"c159068d05721792\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/describeRuntime.js\":\"871babc538c19610\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/extensionLint.js\":\"c092cc22768c5b2a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/grainAudit.js\":\"d1acd8880a21895f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/healthCommand.js\":\"f9a07551b62583f7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/index.js\":\"baad7983d26279fd\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/presetIdentity.js\":\"693d8e3023433937\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"8378bc0b7704111f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/readMedia.js\":\"340eefe66ae92c82\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/schema.js\":\"1181ca6d8bca0861\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/serialization.js\":\"7302f7d6a2de5ada\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/targets.js\":\"46461799a2b20703\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/tokens.js\":\"8f90521b7ee7e694\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/watchEvents.js\":\"a6e9b84de9444344\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/workspaceGuard.js\":\"e2ed439b25a09b53\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/agent-runtime/writeCommands.js\":\"57c7faa05c469c9d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/alias/AliasCollisionToast.js\":\"34a0c83cbbab54bf\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/alias/DuplicateNameBanner.js\":\"cc11bd02d2b1bbfa\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/alias/collisionMerge.js\":\"92197ec37e2d4ecd\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/alias/dataExtension.js\":\"2ed92f8141a363c3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/alias/index.js\":\"81f71acb8f0fb66b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/alias/mergeCollisionAction.js\":\"406bc1e7f517b325\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/alias/pageStyling.js\":\"ef0a2b1e1a775490\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/alias/rejectionToast.js\":\"3d5a8795777b8d88\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/alias/syncProcessor.js\":\"a5501f933f41d3fd\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/actions.js\":\"1fea0436e18f16e7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/addComment.js\":\"71858ea3707ce7a4\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/anchor.js\":\"57db74e03acd1e55\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/anchorState.js\":\"e28d0e61dbbb9f11\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/commentCard.js\":\"68a16c3454ad9946\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/commentLinks.js\":\"ddb214d410696079\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/commentMoveActions.js\":\"6a3118852f28eb9c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/commentTargetPicker.js\":\"b249fedbe8639a8d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/confirmThreadDeletion.js\":\"e01e21be420295b0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/container.js\":\"d897ef871b78ebae\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/dataExtension.js\":\"b02c8b9731b8149a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/deleteComment.js\":\"608e75c5bb13324c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/highlights.js\":\"3cc93028752a57b3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/index.js\":\"ce7495ba1a05c968\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/linkedCommentsPill.js\":\"201647c117b4f86b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/margin.js\":\"c97bd3a931008322\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/marginAnchorLinks.js\":\"70559b2296058bf8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/marginSchema.js\":\"accc2c33502a1b11\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/newComment.js\":\"817c5bdb3d1d9821\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/placement.js\":\"a5ebae268b7cd5d2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/queries.js\":\"4f41711f4227d364\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/quotePosition.js\":\"dd222ec0667fa7d6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/quotedIn.js\":\"4710af856cc1648e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/quotedRange.js\":\"870c94fa39ee1444\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/rangeRefs.js\":\"420dcd0f45d1a1c6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/readHighlights.js\":\"5845035fb643f1a7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/readSelection.js\":\"e52f58dadc1fa5da\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/readSelectionUi.js\":\"9b16c7bf04ea1835\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/reanchor.js\":\"3322773a18e1acae\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/schema.js\":\"3a7a2e26733614f6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/scope.js\":\"4d5d3758fd2c0d28\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/scopeThreads.js\":\"6ef0fc02ad2b7f3b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/splitRetarget.js\":\"971ebf58f421289c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/suggestionCard.js\":\"fdd292d2a2b81207\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/suggestions.js\":\"8cd9830cdf65f4f2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/summaries.js\":\"ea87dc3d4ad09a10\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/summaryBatch.js\":\"5a963443d703936d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/surface.js\":\"05e7369f66faa5c5\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/threadNavigation.js\":\"cd3650aab6a14917\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/threads.js\":\"cb920b2b018441b5\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/ui.js\":\"276acab5ca3650d6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/annotations/uiStore.js\":\"7d853cb848bf98eb\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/app-intents/appIntents.js\":\"5eb82ea0f9bcc6b7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/app-intents/index.js\":\"7c1964762df128d2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/app-update-prompt/index.js\":\"a4389a693307b832\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/app-update-prompt/status.js\":\"8d8d645cc44cc9a9\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"00476abaf6b3558a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/MediaBlockRenderer.js\":\"91402e9ae1a83e6e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/MediaDownLaneReplicator.js\":\"1afa87bdae4910be\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/MediaUploadReconciler.js\":\"858a345e45229e3d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/assetDownLane.js\":\"ab5a9b9edd977368\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/assetResolver.js\":\"ea80aab86933fc74\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/assetUpload.js\":\"10050711325a8c48\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/attachmentCleanerIO.js\":\"cb66c27bab008399\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/audit/supabaseAuditIO.js\":\"05bed01f46c58685\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/blobStore.js\":\"7cb2d7f3679b3d9f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/browserMedia.js\":\"283060adb7522266\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/byteStore.js\":\"94efbecf4d544cd7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/cleanerIO.js\":\"75cd7e0dcf5644cc\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/cleanupAttachments.js\":\"87fce4ee61057e25\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/dataExtension.js\":\"171db29d31cb6630\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/downLane.js\":\"b2784294084abf0e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/index.js\":\"426ba9c4ff5af486\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/insertImageContribution.js\":\"fd6769684e04125b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/laneArming.js\":\"bb99cc167eb76244\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/laneLock.js\":\"375deea1f9b15672\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/mediaBlock.js\":\"cbcd87d6f5ad7712\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/mediaCapture.js\":\"d689d746324fee14\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/mediaLanes.js\":\"d1aaac10ecd0a4e3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/mediaViewers.js\":\"6635027761b4fcbe\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/mediaViewersFacet.js\":\"09b5dcb52c264428\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/pasteCapture.js\":\"3a41219fee5c2933\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/resolver.js\":\"6c7459a590b418dc\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/retryUploadsAction.js\":\"290240297f7faa15\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/storagePaths.js\":\"04925b0ccad38525\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/uploadDrain.js\":\"83fad041e9849f2f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/uploadLaneStatus.js\":\"6d43e653d5b0d86f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/uploadReconcile.js\":\"e4f1f0dcfb5a7e59\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/uploadRecovery.js\":\"33c1ebcacaa40d50\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/uploadStore.js\":\"44652a703fa17c58\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/attachments/useAssetObjectUrl.js\":\"0db365061185c0f4\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"0cd91fef64e872f8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks-view/BacklinksViewSection.js\":\"5ca3acbdbe6d252b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks-view/facet.js\":\"8da7405e27860009\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks-view/index.js\":\"725b77fda4e05245\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks-view/prop.js\":\"18797e34ebfd60bd\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/BacklinkFilters.js\":\"624abb737dfec711\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"41855f62e3b49b1f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/BlockEntry.js\":\"9ecc7d37ffeb4634\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/LinkedReferences.js\":\"15343c0e7405febc\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"13738c025aea291f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/dailyNoteDefaults.js\":\"506b34a28bb277ff\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/dataExtension.js\":\"aa80675c2c89a619\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/edgeExclusions.js\":\"3d6e1d7eb417db3b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/filterProperty.js\":\"58e50dfddcf0c99a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/index.js\":\"6713f1617043fc7e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"68e363d38d64062f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/inline-counts/applies.js\":\"8626c1fabf4f251d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/inline-counts/countQuery.js\":\"247d5f1d5ff8756f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/inline-counts/expansionStore.js\":\"a3823bdedfa5ebb9\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/inline-counts/index.js\":\"ae3b8fff8b186e61\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"14cdbd58a319360e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/presentationInvalidation.js\":\"a835e2059cb90660\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/propertyEditorOverride.js\":\"cb758c7f3a85f447\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/propertyFilter.js\":\"18dc10657a1de509\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/query.js\":\"2227725b38bc832e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/resolveFilter.js\":\"3d5ef2dd305e6720\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/sourceBatch.js\":\"896a96c1b3f01ce1\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/sources.js\":\"9c548fc3328ca4d9\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/useBacklinks.js\":\"46c4a6a9e74979e6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"04763a663567c297\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/birthday/BirthdayCelebration.js\":\"20c61c835b7f940b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/birthday/BirthdayOverlay.js\":\"3ff7e5aca9c07f32\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/birthday/gate.js\":\"f3ee88e1c691c8b0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/birthday/index.js\":\"755f2663d03ae314\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/birthday/wolfTheme.js\":\"96763e3ded1dfdd0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-drag/BlockDragLayer.js\":\"03653fd70917071c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-drag/dragController.js\":\"7f2ab7cdf0b8545b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-drag/dropTarget.js\":\"f1b9ec573c131d74\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-drag/index.js\":\"f2203e7fa014bd09\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-drag/projection.js\":\"bfb464c156ce9d1a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-info/BlockMetaCard.js\":\"82386153f2061f22\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-info/index.js\":\"91f21c302b993032\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-tagging/AddTagDialog.js\":\"1bd4d7d58711a6f4\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"295acabe80a7f23c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-tagging/TagNameIssueHint.js\":\"21af3817da7fc926\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-tagging/addTagAction.js\":\"f429a0496f1cd79f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-tagging/appendTag.js\":\"1f1e01fc39e3cb0a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-tagging/config.js\":\"ffd3bd180035c33f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-tagging/dataExtension.js\":\"76048ca9fd0ef97d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-tagging/index.js\":\"01c424aebfbee66b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/block-tagging/propertyEditorOverride.js\":\"cf5bd75756a68180\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/breadcrumbs/BreadcrumbList.js\":\"995aefff91b4747a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"05ed9ef52028fb70\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/breadcrumbs/Breadcrumbs.js\":\"aebd763a797ed7a8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"475aacf1339c0b83\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"d5018c4ad490dfdf\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/breadcrumbs/index.js\":\"c6491715f415818a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"810cd5fb76ede9d0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/character-counter/CharacterCountItem.js\":\"3bba9ae4d1416e00\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/character-counter/ProfilePropertyEditor.js\":\"2dbc1cf39410db58\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/character-counter/actions.js\":\"fcefd0f75bd2cde8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/character-counter/blockType.js\":\"a2c2d387ce9876bb\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/character-counter/charCount.js\":\"2a977b2d26d79084\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/character-counter/dataExtension.js\":\"44cf2c1f351d3756\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/character-counter/index.js\":\"551934b7b8fc9ffb\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/character-counter/profiles.js\":\"a2d594f82820fc5c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/character-counter/properties.js\":\"43a657a1b3310c0b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/character-counter/subtree.js\":\"35a72eac870804ff\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/character-counter/textCounts.js\":\"b9df502b2cabd212\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/colemak-keybindings/index.js\":\"cb4b114640f80067\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/command-palette/CommandPalette.js\":\"c39c245bcfc1d913\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/command-palette/HeaderItem.js\":\"2755160463677798\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/command-palette/context.js\":\"1f0dbbc057956100\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/command-palette/index.js\":\"8a2b19be4b6c48b9\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/command-palette/selection.js\":\"9f183c2f9b829dd0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/command-palette/toggleStore.js\":\"1ff18cb23567a48b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/command-palette/useCommandPaletteActions.js\":\"09159386b0521b81\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/contributors/ContributorBadges.js\":\"dc0b218c3d269b05\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/contributors/ProfilePicture.js\":\"9f833f7ff5c95778\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/contributors/author.js\":\"4443f157b994f82f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/contributors/codeMirrorExtensions.js\":\"0cd88de82bff32fe\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/contributors/dataExtension.js\":\"5b73fc01ca9a21d2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/contributors/index.js\":\"60bfa9b0ffb7b84d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/contributors/mentionAutocomplete.js\":\"a9ce83a00fad232e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/contributors/processor.js\":\"673719f6fa2e3dd0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/contributors/profiles.js\":\"6bc8f46d5e09719a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/contributors/queries.js\":\"927ef9bbd1d6103f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/contributors/schema.js\":\"78cc98a21fe96881\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/contributors/useCommentAuthor.js\":\"106c9c779f1dd679\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"973aeb53b4c0e137\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/cursor-follows-scroll/followOrigin.js\":\"b8ddb01e76dc4ecc\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/cursor-follows-scroll/index.js\":\"17ded6ad56e4640f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"f753f58033013335\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"1088fd850de1d931\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/CalendarGrid.js\":\"37ce6cf344d4f9ae\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/DailyNotePicker.js\":\"cecd9234603d6975\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"15176bf7501385d3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/DateNavDecorator.js\":\"93b418ff87aa6807\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/DateScrubOverlay.js\":\"ab95f46a6ad9bd98\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/DayPropertyControl.js\":\"2b2bc5ecda6170d6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/DayValueReferenceControl.js\":\"acb0346ccc9328e5\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/HeaderItem.js\":\"ddc9de104c83bc1a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/ReschedulePicker.js\":\"95ea259f0d8d612f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/SpreadDatesDialog.js\":\"52d3f172b19a1f4e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/actions.js\":\"8e5c9c6d2ed67749\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/blockDateAdapter.js\":\"2524a1de294c1c85\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/calendar.js\":\"3d4ef4f9b6adced6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/dailyNotes.js\":\"7a5e65bc0087ce03\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/dataExtension.js\":\"8b54a343ce4b7dad\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/dateScrubActions.js\":\"2b503a7f525e5713\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/dateScrubGesture.js\":\"e5cc4b884b2dfb71\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/dateScrubGestureActions.js\":\"9e1cf1859bf1a3b8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/dateScrubRecognizer.js\":\"7f424e9e52286d17\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/dayProperty.js\":\"d05abfcd3404c60a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"18f46aad17c1206d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/deletionGuard.js\":\"58f6e4bf7c0be209\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/dueQuery.js\":\"2ff9605081a8ba40\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/index.js\":\"fc133d5ff05f696b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/landing.js\":\"a39c627152476ece\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/localSchema.js\":\"3cb3b82d6352132d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/referenceDateAdapter.js\":\"47bc61cf9d32e661\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/rescheduleAction.js\":\"84c632ccfbc1c9d6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/schema.js\":\"cf2362bbd1e3faec\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/spreadBlockDates.js\":\"01ae2838aca007bf\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/spreadDatesAction.js\":\"a703ac899fa990b5\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/today.js\":\"92bcf749447134a6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"7bf5fb7676d2c964\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"32c9c7947d94673f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/data-integrity/audit.js\":\"6ade8bcb6a7533a3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/data-integrity/auditAction.js\":\"5caf196d3a5b7274\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/data-integrity/auditRanges.js\":\"c3cffb5f666cd0fe\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/data-integrity/diagnosticsSource.js\":\"04d26ed49e1c921c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/data-integrity/divergenceScan.js\":\"42d592bb0924703b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/data-integrity/index.js\":\"af54811a98773667\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/data-integrity/propertyChildrenChecks.js\":\"35cfa0561119e1ca\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/data-integrity/referencesMirror.js\":\"e894e21a54e9f97c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/data-integrity/rowJson.js\":\"bf032fc714393b5c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/data-integrity/schedule.js\":\"bfab0d5bb932c8bb\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/data-integrity/store.js\":\"6071de2f409ca48f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-maintenance/action.js\":\"4f015bd72eb3a85b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-maintenance/index.js\":\"a22031aa96b3cfa9\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-maintenance/plugin.js\":\"8aeb90b6b89cd7b0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"8eda5af63d194cff\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-mirror/actions.js\":\"1d9517187e810c2c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-mirror/changeMarker.js\":\"9fdc507e40d1eacf\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-mirror/diagnostics.js\":\"a02075c5d0eae528\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-mirror/fileSystemAccess.js\":\"f23aac107619aa72\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-mirror/filenames.js\":\"90344780c63dcc26\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-mirror/index.js\":\"f2dee5d9b5b0cd63\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-mirror/mirror.js\":\"fe4bb14cce60551c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-mirror/runLock.js\":\"4c775c4825e44d99\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-mirror/runtimeHealth.js\":\"eeb8e40f709bb0ac\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-mirror/schedule.js\":\"a8e05c4c966ad9b1\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/db-mirror/store.js\":\"074e4ec01bc6088e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/default-themes/index.js\":\"ba5a5837168d1f08\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/default-themes/themes.js\":\"3c6dbfd676a00009\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/diagnostics/facet.js\":\"8fe84fedd33c89a8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/diagnostics/useDiagnostics.js\":\"01ed3f661403d226\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extension-prompts/dismissals.js\":\"f1f822f25564babd\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extension-prompts/index.js\":\"95c536fa48e7dcef\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extension-prompts/status.js\":\"9b74612e9640614f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extension-prompts/store.js\":\"ba9d0931004fda83\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"1a4f3f4ff11e37a7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extensions-settings/ExtensionsSettings.js\":\"4030a63f6faa76b5\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extensions-settings/actions.js\":\"51e3b59243d0496d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extensions-settings/config.js\":\"3459c7f3967a240b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extensions-settings/dataExtension.js\":\"5d3cb86a3fdce3d0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extensions-settings/effect.js\":\"33beb00a4e4dfcf6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extensions-settings/index.js\":\"e96836470d3ccff2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extensions-settings/propertyEditorOverride.js\":\"0218ad31892ee1f7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extensions-settings/useToggleTree.js\":\"33458868ccddc677\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extract-type/ExtractTypeDialog.js\":\"916bab0f5fd19d2e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"1ee35602392bb75d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extract-type/PropertyShapePicker.js\":\"c8235a63eb131291\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extract-type/action.js\":\"198e034723824d2e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/extract-type/index.js\":\"7c45b50ee0906955\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/find-replace/FindReplaceDialog.js\":\"745cb3056d4aa4d4\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/find-replace/HeaderItem.js\":\"7009dcf7de84a320\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/find-replace/dataExtension.js\":\"30218e14f2ec0445\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/find-replace/index.js\":\"3e11cf79c36e5b81\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/find-replace/search.js\":\"af7ed16290136586\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/find-replace/toggleStore.js\":\"7d70073161d7b5f6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/LocationPropertyEditor.js\":\"a9e5f7b4f56175b4\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/MapView.js\":\"c37c99f47fcd1ebc\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/blockTypes.js\":\"668b1696de5d90f0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/codeMirrorExtensions.js\":\"29ab3fcdca2aae00\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/createOrFindPlace.js\":\"0bc595e9e860380a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/currentLocation.js\":\"1dc26fba30ca6e93\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/dataExtension.js\":\"d8efc5a7758b6aea\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/geoContentDecorator.js\":\"917724b7f7359f80\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/googlePlacesClient.js\":\"899e9df70025a3ec\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/index.js\":\"d2d927c264b50a02\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/locationsPage.js\":\"ec6c4ebf541fc491\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/mapViewport.js\":\"f05df23df860aa17\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/pickCurrentLocation.js\":\"142605798d2ce3e1\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/placeAutocomplete.js\":\"b23344cbd9ee1daf\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/placeNameCollision.js\":\"801564c8c001e654\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/properties.js\":\"0ac1ec1b18eb612a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/propertyEditorOverrides.js\":\"1ad472f2ca5158e2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/query.js\":\"52db179f01e924b6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/geo/usePlaceSearch.js\":\"cae092d54f957598\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"fe7dabd6ea620389\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"3b3ef059beae4494\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"b558628c52911bbd\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/grouped-backlinks/config.js\":\"bb97ff509a1a9223\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/grouped-backlinks/dataExtension.js\":\"7303bb119bb14588\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/grouped-backlinks/facet.js\":\"a2d3068f19bd8966\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/grouped-backlinks/grouping.js\":\"03a0644495b88e34\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/grouped-backlinks/index.js\":\"2c1c8898b08e8d3e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"695d441f1b3c9229\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/grouped-backlinks/query.js\":\"9e67635b81000e7a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/grouped-backlinks/resolveConfig.js\":\"02c48e09e0c15181\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"8be9f3a79da017a4\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"71d04e131841f200\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/html-document/HtmlDocumentContent.js\":\"00a2b5a2854a8e19\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/html-document/HtmlFrame.js\":\"b711f8c21b3f08ff\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/html-document/actions.js\":\"a83611c6d8305160\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/html-document/blockType.js\":\"1e0c1d5ad6fa44ee\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/html-document/confirmRunScripts.js\":\"944f561cef7bfca0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/html-document/dataExtension.js\":\"00f242cd6d5cabf4\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/html-document/frameAnnotations.js\":\"70d33cb9c2296b45\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/html-document/frameDocument.js\":\"a0a548161ff5bfbf\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/html-document/frameTheme.js\":\"61ec81f6a96d1059\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/html-document/index.js\":\"9d76ae28994f1997\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/html-document/scriptConsent.js\":\"8a0bc6c9a025319b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/html-document/sourceMap.js\":\"6a78ded3ad4de1f7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/html-document/useDocumentScripts.js\":\"3acc4d3b6f26fe9a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/interaction-metrics/index.js\":\"23e5c1c152f822ee\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/interaction-metrics/record.js\":\"bd81a20291faea35\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/interaction-metrics/recordStore.js\":\"f19c55b9068cdbff\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/interaction-metrics/responsiveness.js\":\"2db547319e047394\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/interaction-metrics/schedule.js\":\"13a5bba5b82f4854\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/interaction-metrics/sessionContext.js\":\"7aacd33d980e5cb8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"bb8c9133362cd7c3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"8ff5bbab969ab123\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/keybindings-settings/actions.js\":\"260850d2526d8d20\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/keybindings-settings/config.js\":\"ddc881ee92a5bea4\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/keybindings-settings/dataExtension.js\":\"e3bcec99060b3cba\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/keybindings-settings/effect.js\":\"11db9557a3cf30c5\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/keybindings-settings/index.js\":\"3c28c85e7b6a384f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/keybindings-settings/keyCapture.js\":\"bc05210e32120ca5\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/keybindings-settings/overrideStore.js\":\"3c7c1419aa831d4b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"e090e1815b4ba62b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/left-sidebar/HeaderItem.js\":\"ddeca32db68f936b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/left-sidebar/LeftSidebar.js\":\"9ff4b89e006b6adb\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/left-sidebar/actions.js\":\"ae64f4e227c8df68\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/left-sidebar/facet.js\":\"96bb5f7f66e7ecc9\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/left-sidebar/index.js\":\"1c57f4505b147bae\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/left-sidebar/shortcuts.js\":\"4d200d62175e5fcc\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/left-sidebar/toggleStore.js\":\"eac141dd4cfb0ce3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/merge-blocks/MergePicker.js\":\"229f5aff1e4d0f99\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/merge-blocks/index.js\":\"5212fe940f4f19c8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/merge-blocks/mergeAction.js\":\"3e926d21cd939a2a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/merge-blocks/strategy.js\":\"216b8bc2188723b8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/mobile-bottom-nav/Button.js\":\"21328e774edbeecc\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"d32124e5871351d2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/mobile-bottom-nav/defaultItems.js\":\"f0ba21b402e53eb0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/mobile-bottom-nav/facet.js\":\"92b3b8d714f75cb3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/mobile-bottom-nav/index.js\":\"6bb034212ead9475\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"86361546e05fb577\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/mobile-keyboard-toolbar/actions.js\":\"55bf48a2978337ad\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"17207507b5682064\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/mobile-keyboard-toolbar/facet.js\":\"92fd0d4c86edfd3c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/mobile-keyboard-toolbar/index.js\":\"c40218273938df51\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/move-blocks/MoveDestinationPicker.js\":\"c46cac7b28be197d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/move-blocks/blockSubtreeMembership.js\":\"3fa6bd10aeb10a6d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/move-blocks/contextMenuItem.js\":\"a04865e18d3d8a3b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/move-blocks/index.js\":\"5a8d0e0952be9313\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/move-blocks/moveAction.js\":\"e448414319fa2565\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/move-blocks/moveBlocks.js\":\"7e83b378e85008ff\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/move-blocks/selectionAfterMove.js\":\"956f17f4be1d9d40\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/onboarding/TutorialBanner.js\":\"a1da5d719de8bc0b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/onboarding/action.js\":\"695e037fad626462\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/onboarding/bannerDismissal.js\":\"9ea44f6f143774cd\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/onboarding/documents/cheatSheet.js\":\"23e056072e484646\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/onboarding/index.js\":\"345b6e1d40e4cd20\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/onboarding/keys.js\":\"839ceb7362f09e79\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/onboarding/landing.js\":\"ceb06e4726732574\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/onboarding/outline.js\":\"d58463f0889ca896\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/onboarding/seed.js\":\"f627238290d59371\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/perf-monitor/PerfTrendDialog.js\":\"7a6452f5333edc67\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/perf-monitor/analyze.js\":\"5d710d87cfc68d47\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/perf-monitor/diagnosticsSource.js\":\"4579745ee79a1539\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/perf-monitor/index.js\":\"e193e04033286b9b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/perf-monitor/load.js\":\"fe7b698c097711d7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/perf-monitor/monitorRun.js\":\"24169481acfc519f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/perf-monitor/schedule.js\":\"05ec3cd78caffc81\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/perf-monitor/series.js\":\"e60bc0da727afc65\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/perf-monitor/store.js\":\"f84481e92c4d3b9c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/perf-monitor/trendAction.js\":\"69b0ee1a5e6873db\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/perf-monitor/verdict.js\":\"594f345b723d1f46\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/plain-outliner/clickToEditAction.js\":\"3800417911b071e8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/plain-outliner/index.js\":\"882f151b93a8c2b5\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/plain-outliner/interactions.js\":\"6af30dd7ba317803\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"db11190bca767db3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/properties-migration/MigrationGate.js\":\"d9c5098065368b2d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/properties-migration/MigrationGateDialog.js\":\"8248159263540bc7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/properties-migration/action.js\":\"4467c74c6ea2e181\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/properties-migration/index.js\":\"a155654899d05444\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/properties-migration/localRunMessage.js\":\"d42e2117dcc8a20b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/properties-migration/plugin.js\":\"41631acb4f269e74\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/properties-migration/progressReport.js\":\"1c76d4ab5b668f77\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/properties-migration/sweepProgress.js\":\"6f600da67ef1dfa9\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/property-rows/FieldRowRenderer.js\":\"efe0fce85893ad92\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/property-rows/ValueRowRenderer.js\":\"f1c7fdb082b95d07\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/property-rows/actions.js\":\"9ee8ee565b601863\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/property-rows/autocomplete.js\":\"3f07c25c61c78721\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/property-rows/fieldRow.js\":\"af8ce98f46a56aa3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/property-rows/index.js\":\"2305cea6db9e2aee\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/property-rows/referenceWarning.js\":\"d6bec509407b39af\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/property-rows/valueAutocomplete.js\":\"bf8245e0b34c56e6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/property-rows/valueSchema.js\":\"3e160c1e0d7a76d2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/quick-find/HeaderItem.js\":\"dff1c16930afe3eb\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/quick-find/QuickFind.js\":\"d938b1ab707015db\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/quick-find/index.js\":\"19a8e4a5b7d34637\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/quick-find/recents.js\":\"bdfb02a968757b12\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/quick-find/resultItems.js\":\"236bb46b8aa964d6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/quick-find/selection.js\":\"6baf1cc855eec857\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/quick-find/toggleStore.js\":\"ca4a8d4460be1a34\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/recents/HeaderItem.js\":\"e7e0f2a27b53627f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/recents/RecentsPageBlockRenderer.js\":\"6fc8f92fb23e6e1c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/recents/grouping.js\":\"ed2add1ac06ec732\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/recents/index.js\":\"fbb8f31a4dfc07a7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/recents/target.js\":\"fdad3cfe4013b6d6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/codeMirrorExtensions.js\":\"e91c8bab5249f1cd\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/contentPrefill.js\":\"f5ff585a06f20ec1\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/dataExtension.js\":\"dfcd6353519bf335\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/index.js\":\"7e455e47d7f88282\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"4236d62d2e5ee2f6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/invalidation.js\":\"61a6bdb34c17f9f1\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/localSchema.js\":\"0e386b6c7ef5bb7f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/markdown/blockrefs/index.js\":\"d68f0005d884f0bd\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"2f5948dc947edf35\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/markdown/index.js\":\"ee64abcda1c8f65f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/markdown/referenceNode.js\":\"c22b144479eb9648\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/markdown/remark-reference-occurrences.js\":\"370370139b8dd202\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"ba7150941c36f975\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/markdown/wikilinks/index.js\":\"7550a7005d13595c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"86955a932b62113d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"d7fe86a2dc142602\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/mergeRetargetProcessor.js\":\"670802836bab4254\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/parseFence.js\":\"2ab8a09256732758\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/referenceParser.js\":\"ba8e9b750250582d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/referenceProjection.js\":\"075b9abca7a956f1\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/referencesProcessor.js\":\"314c9667d8e3d1ba\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/renameProcessor.js\":\"c4fa51fafad334f8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/references/spanReplacement.js\":\"873d170e0272e02d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/rich-paste/htmlToOutline.js\":\"0dc5d58df46184c8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/rich-paste/index.js\":\"89d56a3d7f666891\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/rich-paste/normalizeClipboardDom.js\":\"45101678e52cc619\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/rich-paste/pasteDecision.js\":\"86f569ee1fff6f3b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/action.js\":\"27aa5506d84f1320\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/blockIds.js\":\"6fbe3d4014730e4a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/content.js\":\"98aefeb0dfeb4e98\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/effect.js\":\"737c88baf7a03227\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/ids.js\":\"259f87c93a62f487\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/import.js\":\"0b348d2392f73788\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/index.js\":\"437498b547b091cf\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/plan.js\":\"3d037c5173ee3e1a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/plugin.js\":\"da3194274b3450ce\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/promotion.js\":\"f25d6f3215f2aeaf\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/properties.js\":\"86b1d6493d299055\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/references.js\":\"bf46ce8904c72b26\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/report.js\":\"0bb0b4f955f1ce30\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/roamMemo.js\":\"dff36aa3011cbfcc\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/runtime.js\":\"889c97ad74642d86\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/schemaReconciliation.js\":\"1bd40162e13359b4\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/srsMarkers.js\":\"cb823e2b4e4ee06d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/todo.js\":\"5717ac957a0d0d94\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/typeCandidates.js\":\"1a956d24658bd578\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/roam-import/types.js\":\"bcca7c9921ada605\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/search-health/index.js\":\"a2ad35abcff8e557\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/search-health/store.js\":\"0679d4bd2b1abbfa\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/shortcut-help/HeaderItem.js\":\"f86802e3c2e2595f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"48cd06d79cd751dd\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/shortcut-help/index.js\":\"2575175257b8a817\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/shortcut-help/model.js\":\"4151d1798a2bbdf9\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/shortcut-help/toggleStore.js\":\"144a299f432d7830\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/shortcut-help/useKeyInspector.js\":\"d67d34a7b796c8a2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"92c6e23003b1a491\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/spatial-navigation/ShellDecorator.js\":\"7c8fd69e4f15284f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/spatial-navigation/actions.js\":\"9beba23269bae686\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/spatial-navigation/exclusionsFacet.js\":\"e7c016993054dd6e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/spatial-navigation/index.js\":\"6dc3e9b774c4829f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/spatial-navigation/shell.js\":\"9bbc5b6cd412a726\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/spatial-navigation/surface.js\":\"f1b3fd615407ab96\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/spatial-navigation/walker.js\":\"904b3de0d0d4ceca\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-rescheduling/RescheduleToast.js\":\"1520725987d3deb8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-rescheduling/dataExtension.js\":\"506ac9e314ed66e3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-rescheduling/index.js\":\"277f61c7dbe9384b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-rescheduling/indicator.js\":\"7ea55bac82edab62\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-rescheduling/moveSrsState.js\":\"50d8e0524793f1ab\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"0d23957e03d1f6a3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-rescheduling/scheduler.js\":\"5d86a361ca5f5a13\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-rescheduling/schema.js\":\"deb1f5ca14a69de5\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"010ff1f5a35a4e86\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-rescheduling/srsClipboard.js\":\"89172b320933e376\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"bb5433c300c42afe\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/DailyNoteReviewHint.js\":\"94a5738e77bbf586\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/DeckPicker.js\":\"3ae7a75c5523fbb9\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/ReviewControls.js\":\"b2f2e2b248ed1a7c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/ReviewDeckRenderer.js\":\"fe6df4ec6ef12d71\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/ReviewSession.js\":\"aaaf4e07e796ec09\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/actions.js\":\"24677114721cb560\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/archive.js\":\"5637eb4561aa8267\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/dataExtension.js\":\"2aca6be4f13cca6a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/deck.js\":\"1eb76602339bb6ab\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/dueQuery.js\":\"91a953cfeaa4e50e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/gradeDecision.js\":\"cb2b1d40c6f00fa8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/index.js\":\"81065ee612dba18b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/keyHints.js\":\"a726a1e90f6de242\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/reviewCardLayout.js\":\"2fa0eff89d69c6d9\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/reviewProgress.js\":\"0f137da0c262d924\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/schema.js\":\"549c51cb01c14cec\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/srs-review/useDueCards.js\":\"d9c0853167e25502\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/startup-metrics/index.js\":\"c9e8fa9e87646451\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/startup-metrics/record.js\":\"46c74befb99e56ce\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/storage-persistence/index.js\":\"dd2ad2aa25482b2d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/storage-persistence/persistenceStatus.js\":\"e823d40508bbb957\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/storage-persistence/requestAction.js\":\"63b73b1603d6666c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/supertags/TypeChipsDecorator.js\":\"d5dbda78ad88e0a9\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/supertags/codeMirrorExtensions.js\":\"0c1db88cf2359827\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/supertags/index.js\":\"aa1cfb782b82241f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/supertags/typeAutocomplete.js\":\"06ad8001a8dd6de6\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"3c0110fe929c5a2c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/swipe-quick-actions/actions.js\":\"990b032cb2dd5b52\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/swipe-quick-actions/anchor.js\":\"ec955ba747429caa\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/swipe-quick-actions/events.js\":\"d66dae77d3b05128\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/swipe-quick-actions/gestureActions.js\":\"bc8568bbe3d01014\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/swipe-quick-actions/index.js\":\"b344675c6a863859\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"6890e7f75ccc7a45\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/sync-metrics/collect.js\":\"279483da719976ab\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/sync-metrics/index.js\":\"f6d9b611b9910907\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/sync-metrics/record.js\":\"4bae018f9e00fda8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/system-status/RejectionDialog.js\":\"cb068b4e7b981e33\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/system-status/SystemStatusHeaderItem.js\":\"2bbcbdc6bafb1c0e\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/system-status/index.js\":\"4245258815a20d03\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/system-status/model.js\":\"811f9eb99c3807a5\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/system-status/queueCounts.js\":\"c5359056303504dd\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/system-status/rejectedHelpers.js\":\"3f28e5a5a8381bcf\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/system-status/rematerializeAction.js\":\"0d280c74aafaef52\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/system-status/useHysteresis.js\":\"e2ebbec7ef4a8528\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/ColumnHeaders.js\":\"7cd14d0f0b8291c5\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/QueryUi.js\":\"8ab219b860361332\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/TableLayout.js\":\"2b535a63901f03d8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/actions.js\":\"0f892bb9a07b0889\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/cellEdits.js\":\"3905e857dab2892d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/childrenViews.js\":\"e93532dabbb6a701\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/columns.js\":\"ada96db77e354dd2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/controller.js\":\"61e17710cb90f1a7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/convert.js\":\"ccb64bac2229a670\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/dataExtension.js\":\"b37002e6c3b9e684\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/index.js\":\"367197172a223da3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/keys.js\":\"37fad0d76164cc64\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/model.js\":\"44d8d4271b06ad2f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/query/QueryText.js\":\"e9e50492a001ebfb\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/query/backfill.js\":\"b4dd8e369938d412\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/query/completion.js\":\"ce7479503b7c0ab8\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/query/format.js\":\"cfb1f6cabd06d077\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/query/parse.js\":\"201986159f98f22b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/query/queryValue.js\":\"b1ac0e0899fd7d3d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/query/registrations.js\":\"b41f22e3b6c318d4\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/query/source.js\":\"9b4d4ab91123c0d5\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/registry.js\":\"ff4c1f2181dcf6b0\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/rowGutter.js\":\"d38e5ba0cce529ce\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/rowVerbs.js\":\"49663b22b1073f3b\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/schema.js\":\"d408e59fc3786a71\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/tables/sort.js\":\"91137eb22a66dfe7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/theme-toggle/effect.js\":\"805140870b1a97d2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/theme-toggle/index.js\":\"df9dfcac62f576fb\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/theme-toggle/theme.js\":\"b4a0e819ea00dcfe\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/todo/actions.js\":\"7060432dbc853ded\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/todo/dataExtension.js\":\"7b0d4dc23911cf1c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/todo/index.js\":\"e12a6f640c42a829\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/todo/schema.js\":\"ed935131afa9c9f9\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/touch-selection/TouchSelectionLayer.js\":\"f447570838fe585d\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/touch-selection/actions.js\":\"fdeb8505f5a73dc2\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/touch-selection/defaultItems.js\":\"117aad1c076c5f8a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/touch-selection/facet.js\":\"72ea45c19143edbe\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/touch-selection/holdRecognizer.js\":\"16975a6721d41565\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/touch-selection/index.js\":\"550de8829042becc\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/update-indicator/UpdateIndicator.js\":\"90a56ee707d0fdc7\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/update-indicator/index.js\":\"4c8ce587760987b5\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/update-indicator/loadTimes.js\":\"c7f1ae267a853551\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/video-player/VideoNotesRenderer.js\":\"db760163212dae26\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/video-player/VideoPlayerRenderer.js\":\"1d1f3027af81cdb4\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/video-player/VideoTimeStamp.js\":\"1d693e18c7b1bf75\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/video-player/actions.js\":\"4022e32808055794\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/video-player/index.js\":\"dd5a04b7d3bc3172\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/video-player/markdown.js\":\"96c831611983287c\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/video-player/notes.js\":\"84ffc58052082e3a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/video-player/registry.js\":\"2a48aaf1c4129a47\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/video-player/remark-timestamps.js\":\"93489ff3522fae0a\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/video-player/view.js\":\"113cb1960523fad3\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/vim-link-hints/LinkHints.js\":\"25ed54a30a0553cf\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/vim-link-hints/index.js\":\"393bd208992d7fe9\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/vim-link-hints/model.js\":\"3e3212c4cce2f380\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/vim-link-hints/settings.js\":\"a8087c2a4bcb112f\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/vim-normal-mode/actions.js\":\"865722a7f02d9f32\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/vim-normal-mode/index.js\":\"80471a7ab6764dc4\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/vim-normal-mode/interactions.js\":\"f63ec82ad244cdaa\",\"/knowledge-medium/pr-preview/pr-1943/src/plugins/workspace-header/index.js\":\"88e6e31068c3c1d0\",\"/knowledge-medium/pr-preview/pr-1943/src/registerServiceWorker.js\":\"e01508ba059ba2bb\",\"/knowledge-medium/pr-preview/pr-1943/src/requestPersistentStorage.js\":\"1f23ef18e5f6cb4f\",\"/knowledge-medium/pr-preview/pr-1943/src/services/authRequestDeadline.js\":\"7b7ed58b8a701af2\",\"/knowledge-medium/pr-preview/pr-1943/src/services/authStorage.js\":\"983e16c8f94690ea\",\"/knowledge-medium/pr-preview/pr-1943/src/services/powersync.js\":\"861ecfd922347b3d\",\"/knowledge-medium/pr-preview/pr-1943/src/services/supabase.js\":\"76189dc51dde055f\",\"/knowledge-medium/pr-preview/pr-1943/src/services/uploadErrorClassifier.js\":\"58a91cf667436748\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/ActiveContexts.js\":\"9182531960a86075\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/HotkeyReconciler.js\":\"c4e59d435e4910c4\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/WipeLocalDataDialog.js\":\"1a5dd8d3b06e594d\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/actionDispatch.js\":\"eecf23ec34a84f23\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/actionKeyHints.js\":\"d86f08bf49563d7e\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/actionRefItems.js\":\"1e20b4247b04053b\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/applyKeybindingOverrides.js\":\"de277cd74ce4b8d1\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/blockActions.js\":\"d16974dd3c4f7139\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/blockMergeGesture.js\":\"ea16bedf0e9e39b8\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/canonicalizeChord.js\":\"7597ebfcd3e3b94c\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/defaultContexts.js\":\"f205c02cd3f741ef\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/defaultShortcuts.js\":\"04d4fdab33731c77\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/effectiveActions.js\":\"9100471c106ccdef\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/formatChord.js\":\"2c33721c5a1a187b\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/gestureAction.js\":\"64f8cfc706554f39\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/gestureBinding.js\":\"4b20f0c6a3dc9d42\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/holdRegistry.js\":\"1cb26256a13cdee7\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/keybindingConflicts.js\":\"1767cbfee2a9a58c\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/keybindingOverrides.js\":\"c53dca2b848c513e\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/pointerAction.js\":\"3ecc59b92b0b67ee\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/resolve.js\":\"93f9a27b7d96c246\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/runAction.js\":\"57cd2ff8966254ca\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/sequenceMatcher.js\":\"bce69f2d8e255474\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/types.js\":\"703847a17d6805b1\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/useActionContext.js\":\"2f7a22b3f05cef3c\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/useActionDiscovery.js\":\"6b92e0dd12ad6674\",\"/knowledge-medium/pr-preview/pr-1943/src/shortcuts/utils.js\":\"08096c8df637c5ca\",\"/knowledge-medium/pr-preview/pr-1943/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1943/src/sw/bootStore.js\":\"6ca79104df68574a\",\"/knowledge-medium/pr-preview/pr-1943/src/sw/previewDatabases.js\":\"e8eb8218a39a50b3\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/byteTransform.js\":\"0e5ab1898f2ead81\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/attachmentCleaner.js\":\"e54f4e0d1588e16e\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/bundle/attachmentParts.js\":\"9339e07d08c5bff8\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/bundle/bundleParts.js\":\"73f53b70979f6c06\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/bundle/bundleRecord.js\":\"b399f2be0324e2bd\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/bundle/manifest.js\":\"15883a3c12308af9\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/bundle/takeBundle.js\":\"2bc1d2333539bf1a\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/bundle/verifyBundle.js\":\"af88e85f5626315b\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/cleaningStage.js\":\"9fcbdbd9f5f137c7\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/conversionKey.js\":\"9b3edccea941a366\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/conversionServer.js\":\"7669990fbfa5e777\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/flip.js\":\"75dea6690c9c4a49\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/flipAttempts.js\":\"ebfe395c37a60a3b\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/pages.js\":\"e1f036efb1f8ad2a\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/preflight.js\":\"1a1ac835e51aff21\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/reseal.js\":\"bcaaf5edfa0f73b6\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/runConversion.js\":\"59be259e94803a9d\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/runLock.js\":\"468b321e6f08261b\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/sealing.js\":\"5a9a54527f484ac4\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/sealingStage.js\":\"65c83e7eda77b430\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/stage.js\":\"6e31abb6af54e6f6\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/conversion/verifyReseal.js\":\"96ddeca7af2be51f\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/crypto/aad.js\":\"a5fad5f3792f5f2e\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/crypto/aead.js\":\"3f1061b23de8c377\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/crypto/base32.js\":\"c87c472bf7de1078\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/crypto/base64url.js\":\"0a36727904675e7c\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/crypto/binaryEnvelope.js\":\"ca14736043b7ce23\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/crypto/byteAead.js\":\"4fc8fa61372e8ed9\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/crypto/canary.js\":\"f18a07ed6ba13ce1\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/crypto/contentHash.js\":\"11d89a8613586ebe\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/crypto/contentKey.js\":\"ab3e8bba7dca3054\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/crypto/derivedIdNamespace.js\":\"7c9e4d53627e8e03\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/crypto/envelope.js\":\"677c090ceb6181f1\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/crypto/hex.js\":\"121085b2b1d8d9e9\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/crypto/sha256Hex.js\":\"63fc4e210e37c5f3\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/crypto/workspaceKey.js\":\"026f1bd1391c314b\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/keys/conversionState.js\":\"0d83a728854733a2\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/keys/flows/createEncryptedWorkspace.js\":\"75b82d2db6880fcc\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/keys/flows/pastedKey.js\":\"75fda1cd9e056911\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"4922fa87f9d70e20\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/keys/flows/upgradeWorkspacePin.js\":\"dac7d711411f1d50\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/keys/keyStore.js\":\"d45ce404db9abce9\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/keys/mintWorkspaceKey.js\":\"0d8e255132b687b4\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/keys/modePin.js\":\"ad87f3937af9fc8e\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/keys/openWorkspaceKeys.js\":\"d60fbcf6d7ca1129\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/keys/resolveWorkspaceEntry.js\":\"4b061e43ab8a41c8\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/keys/resolver.js\":\"27bbf3ef08958f89\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/keys/workspaceAccess.js\":\"1057cb9714023a56\",\"/knowledge-medium/pr-preview/pr-1943/src/sync/transform.js\":\"02e19357a7d5f1a9\",\"/knowledge-medium/pr-preview/pr-1943/src/themeBootDefaults.js\":\"1d697b1066b36379\",\"/knowledge-medium/pr-preview/pr-1943/src/types.js\":\"6b3e28cac1c158c6\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/ClientLocalSettings.js\":\"af0cc2dc4507a2e9\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/abortableSleep.js\":\"0e1df9deea7e5e32\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/array.js\":\"cb926d5e1772990c\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/backlinkAutocomplete.js\":\"da6282cdcf719562\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/blockCrumbs.js\":\"c48cc54495306926\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/blockrefAutocomplete.js\":\"6c17e4d41330409e\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/cadencedIdleJob.js\":\"f1ee4ef28c9fa1f8\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/callbackSet.js\":\"dc625a91855e082c\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/clientId.js\":\"a92f98a29731a6d6\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/codemirror.js\":\"ab2f02badaa2a729\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/codemirrorCompletion.js\":\"80dd52eaa922ee33\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/copy.js\":\"885da9606bab47d2\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/dailyPage.js\":\"7aaf978cc1118569\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/dbForensics.js\":\"1c45336a76110883\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/dbForensicsHooks.js\":\"0d017a7514aa395e\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/deleteBlockThroughUi.js\":\"abebeee025ac4f23\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/dialogs.js\":\"a73be55ffdccaf69\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/dom.js\":\"9b34d678a7c36b40\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/downloadBlob.js\":\"94c227fd0a971133\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/drawnWalk.js\":\"7c37d97d7b2fe0ec\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/exportSqliteDb.js\":\"46029445e61cd708\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/fileSystemAccess.js\":\"bf431ad94e58a8b9\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/flipSlide.js\":\"0c4c3b37d0cb57f9\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/fnv1a.js\":\"e8ec412b03a68a66\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/formatBytes.js\":\"a64f2c197772c6d4\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/fuzzyRank.js\":\"359501eae74e3770\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/idbKeyedStore.js\":\"c7a68c89e355a014\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/idleCallbackPolyfill.js\":\"08d7a08970e67f6a\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/keyboardAwareScroll.js\":\"ec447091ead8510e\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/keyboardViewport.js\":\"c9c36d1b0cde0d60\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/lastWorkspace.js\":\"1f997fa264baee6a\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/layoutColumns.js\":\"4a068bd1087b824e\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/layoutSessionDom.js\":\"e6b64287888e18c9\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/layoutSessionId.js\":\"a25df5c429753bc2\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/linkClickGestures.js\":\"0552bd305b1c5eab\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/linkTargetAutocomplete.js\":\"c3bf2ea23b580621\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/localDbCorruption.js\":\"121609956573a8bf\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/localDbRecovery.js\":\"6ca9ba2a33f75dc7\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/markdownParser.js\":\"a5d6d6849c63bfa1\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/memoize.js\":\"6fcde48ad1a9140a\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/nameFieldCommit.js\":\"a78af2d8b6624ea0\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/nameList.js\":\"62243a1569e30fea\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/navigation.js\":\"bf7f5515a4c313a5\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/omnilinerNamespace.js\":\"79fcc36ef5574444\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/opfsPageScan.js\":\"70c85b1b45a950a7\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/panelClearance.js\":\"0680f655ff0a27d2\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/panelHistory.js\":\"478f7ebde1f2d540\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/panelLanes.js\":\"726a61fb062aa66e\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/panelLayoutProjection.js\":\"afd132bf2fa15ffe\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/panelScrollAnchor.js\":\"44f9d96575dc657f\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/panelUrlFlags.js\":\"55a58fde95531a5e\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/platform.js\":\"95d170d7cba34321\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/pluralize.js\":\"d62e2fe7b78f8ff7\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/propertyCreation.js\":\"763c3580d340c15e\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/propertyNavigation.js\":\"23bd8fef73466455\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/propertyValueContext.js\":\"f3210eaff97e3e01\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/react.js\":\"203ea451938e8663\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/relativeDate.js\":\"402bdce3b183bbe0\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/relativeTime.js\":\"425cdff3b2f84c77\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/renderScope.js\":\"f8b7e09d88b935d6\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/resolvedThenable.js\":\"e64bb4df716b23b8\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/routing.js\":\"ea89d609ff61f52c\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/safeMode.js\":\"043900bf893bd268\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/scheduleIdle.js\":\"b3e2509f95d95fa0\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/screenWakeLock.js\":\"bb9ab22eb58f6831\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/selection.js\":\"080cc81542eaba1e\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/softKeyboardGrab.js\":\"548f0a01ec850f3c\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/startupTimeline.js\":\"123e6391ffbe5083\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/state.js\":\"9e4d8ba83d4bae10\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/string.js\":\"53399ea72ee931a2\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/surfaceZoom.js\":\"dfb945d449b269c7\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/time.js\":\"4c8b2c9cf815c316\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/toast.js\":\"f7f2432457ab7127\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/toggleStore.js\":\"7b7d4791a1f783d3\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/untilStopped.js\":\"eeb27fd32f2df55b\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/userActivity.js\":\"e263d5e308616bd9\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/viewTransition.js\":\"93fb57da36d53f06\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/viewport.js\":\"ee86262cec5e6e81\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/webLock.js\":\"30835dd5cd1ef86b\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/workspaceRecovery.js\":\"acb1f824b813709b\",\"/knowledge-medium/pr-preview/pr-1943/src/utils/workspaceSnapshotStore.js\":\"8fc330446c4466e2\",\"/knowledge-medium/pr-preview/pr-1943/src/vendor/react-compiler-runtime.js\":\"769712dbf39ca2cc\",\"/knowledge-medium/pr-preview/pr-1943/src/vendor/react-dom-client.js\":\"189963867998477a\",\"/knowledge-medium/pr-preview/pr-1943/src/vendor/react-dom-server-edge.js\":\"4035ca92d52fa22e\",\"/knowledge-medium/pr-preview/pr-1943/src/vendor/react-dom-server.js\":\"7a483e0a1f0511ba\",\"/knowledge-medium/pr-preview/pr-1943/src/vendor/react-dom-static-edge.js\":\"af0c8d7668c47481\",\"/knowledge-medium/pr-preview/pr-1943/src/vendor/react-dom-static.js\":\"545add35ee2087e4\",\"/knowledge-medium/pr-preview/pr-1943/src/vendor/react-dom-test-utils.js\":\"ee69bc262a2450dd\",\"/knowledge-medium/pr-preview/pr-1943/src/vendor/react-dom.js\":\"66554c997d4898dc\",\"/knowledge-medium/pr-preview/pr-1943/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1943/src/vendor/react-jsx-runtime.js\":\"3e163f3ed345c3e6\",\"/knowledge-medium/pr-preview/pr-1943/src/vendor/react.js\":\"498ca6badab15480\",\"/knowledge-medium/pr-preview/pr-1943/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1943/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1943/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

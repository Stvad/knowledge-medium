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
		buildId: "0eaccffc5361-bbd5be59",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1944/\":\"13cae08f1ce39fc5\",\"/knowledge-medium/pr-preview/pr-1944/index.html\":\"13cae08f1ce39fc5\",\"/knowledge-medium/pr-preview/pr-1944/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1944/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1944/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1944/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1944/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1944/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1944/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1944/assets/FacadeVFS-CVepqer_.js\":\"7cd16df454f4f959\",\"/knowledge-medium/pr-preview/pr-1944/assets/OPFSCoopSyncVFS-l4ztl7vg.js\":\"574b78c0f1abc9a3\",\"/knowledge-medium/pr-preview/pr-1944/assets/OPFSWriteAheadVFS-CxatCtoH.js\":\"df9afc2e2266c02c\",\"/knowledge-medium/pr-preview/pr-1944/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1944/assets/wa-sqlite-CnSyKa_E.js\":\"7b842390d2d30390\",\"/knowledge-medium/pr-preview/pr-1944/assets/wa-sqlite-async-B-1xGSyI.js\":\"10c9a0184c6c3d3d\",\"/knowledge-medium/pr-preview/pr-1944/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1944/assets/worker-CXpNjeqC.js\":\"a9a3f2e03ec4f935\",\"/knowledge-medium/pr-preview/pr-1944/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1944/chunks/app-Dk9GSEff.js\":\"3a97bec4dd5e890f\",\"/knowledge-medium/pr-preview/pr-1944/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1944/index.js\":\"3280f5597502a285\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1944/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1944/assets/AccessHandlePoolVFS-DLUVkiGe.js\":\"6e1c234e3b91bc2c\",\"/knowledge-medium/pr-preview/pr-1944/assets/IDBBatchAtomicVFS-DPF_dUvs.js\":\"e1b6f87cd1293a11\",\"/knowledge-medium/pr-preview/pr-1944/assets/MemoryVFS-Cn7Cd9OM.js\":\"28a5d7aaf712eea7\",\"/knowledge-medium/pr-preview/pr-1944/assets/SimpleOpfsFileSystem-CCeq5ZCt.js\":\"572937332b866c1c\",\"/knowledge-medium/pr-preview/pr-1944/assets/mc-wa-sqlite-CIevTGOD.js\":\"23415eadc7478668\",\"/knowledge-medium/pr-preview/pr-1944/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1944/assets/mc-wa-sqlite-async-CnMwQs17.js\":\"111194f127666a5d\",\"/knowledge-medium/pr-preview/pr-1944/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1944/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1944/chunks/AccessHandlePoolVFS-B-HJQC5N.js\":\"c20b29ce93cbe811\",\"/knowledge-medium/pr-preview/pr-1944/chunks/FacadeVFS-CgkOFfqZ.js\":\"aee035f943204100\",\"/knowledge-medium/pr-preview/pr-1944/chunks/IDBBatchAtomicVFS-Dovo4oEm.js\":\"1423afcea051e66f\",\"/knowledge-medium/pr-preview/pr-1944/chunks/MemoryVFS-C5p3zV0g.js\":\"c9554b03f8063a32\",\"/knowledge-medium/pr-preview/pr-1944/chunks/OPFSCoopSyncVFS-BWoxjI1U.js\":\"4bdf07a4f7a04bf6\",\"/knowledge-medium/pr-preview/pr-1944/chunks/OPFSWriteAheadVFS-Cu553Ye3.js\":\"4695cd5a4c11b7b7\",\"/knowledge-medium/pr-preview/pr-1944/chunks/Preview-DAenSxYI.js\":\"052d88111df98d0a\",\"/knowledge-medium/pr-preview/pr-1944/chunks/SimpleOpfsFileSystem-DzbjrNa5.js\":\"e8f22679949ea145\",\"/knowledge-medium/pr-preview/pr-1944/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1944/chunks/card-CCChi6pI.js\":\"8f920681d544a45f\",\"/knowledge-medium/pr-preview/pr-1944/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1944/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1944/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1944/chunks/dist-IDaOUJp5.js\":\"4c09d725566ca2c8\",\"/knowledge-medium/pr-preview/pr-1944/chunks/freezeExtensionImports-XGSBZZcY.js\":\"f6ddf035cc09aeef\",\"/knowledge-medium/pr-preview/pr-1944/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1944/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1944/chunks/mc-wa-sqlite-BCTB3wDy.js\":\"821aaa6c961ff667\",\"/knowledge-medium/pr-preview/pr-1944/chunks/mc-wa-sqlite-async-XqguakzB.js\":\"8a72a228a27719b6\",\"/knowledge-medium/pr-preview/pr-1944/chunks/react-7xRJSU6Y.js\":\"53f619f42bcdfca0\",\"/knowledge-medium/pr-preview/pr-1944/chunks/react-BG8wYJz1.js\":\"d20a8d33200bf9e8\",\"/knowledge-medium/pr-preview/pr-1944/chunks/react-BVySs5V5.js\":\"5b52f5a24d3c14e4\",\"/knowledge-medium/pr-preview/pr-1944/chunks/react-BXELJkXt.js\":\"3e12ff82454b555f\",\"/knowledge-medium/pr-preview/pr-1944/chunks/react-BlTFq_hU.js\":\"c643591d19883530\",\"/knowledge-medium/pr-preview/pr-1944/chunks/react-D9BvV1lD.js\":\"74391955aff83473\",\"/knowledge-medium/pr-preview/pr-1944/chunks/react-U8eNAXhT.js\":\"8fff189392a90872\",\"/knowledge-medium/pr-preview/pr-1944/chunks/react-UifAYwQs.js\":\"818dad8b0bf3d95b\",\"/knowledge-medium/pr-preview/pr-1944/chunks/react-dom-server-legacy.browser.production-B4xPLpoX.js\":\"a725debf43760d87\",\"/knowledge-medium/pr-preview/pr-1944/chunks/react-dom-server.browser.production-CZiS9G7x.js\":\"82c1b3c3df860a0d\",\"/knowledge-medium/pr-preview/pr-1944/chunks/react-dom-server.edge.production-C2c3--3e.js\":\"1b7c69aebd6f3424\",\"/knowledge-medium/pr-preview/pr-1944/chunks/server.browser-C4oOXZ9Z.js\":\"ccbcb2d660c9eb38\",\"/knowledge-medium/pr-preview/pr-1944/chunks/textarea-CoYbbys-.js\":\"148cc26dbfa85c3a\",\"/knowledge-medium/pr-preview/pr-1944/chunks/ui-B1XIE450.js\":\"dea3aadbbbab4fe2\",\"/knowledge-medium/pr-preview/pr-1944/chunks/wa-sqlite-BzC90GhP.js\":\"a09ae17921c55326\",\"/knowledge-medium/pr-preview/pr-1944/chunks/wa-sqlite-async-DCFheOJc.js\":\"c78a0ef2d5adceba\",\"/knowledge-medium/pr-preview/pr-1944/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1944/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1944/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1944/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1944/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1944/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1944/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1944/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1944/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1944/src/App.js\":\"d61faea0555a7337\",\"/knowledge-medium/pr-preview/pr-1944/src/appUpdate.js\":\"1f04df3beb5d28a0\",\"/knowledge-medium/pr-preview/pr-1944/src/appVersion.js\":\"77a0df19e1b4d9e4\",\"/knowledge-medium/pr-preview/pr-1944/src/bootstrap/initialLayout.js\":\"4b0ec07a6b6432ab\",\"/knowledge-medium/pr-preview/pr-1944/src/bootstrap/openWorkspaceData.js\":\"50af657a17dd58ea\",\"/knowledge-medium/pr-preview/pr-1944/src/bootstrap/resolveWorkspace.js\":\"2c52da195f83a1cf\",\"/knowledge-medium/pr-preview/pr-1944/src/bootstrap/workspaceBootstrap.js\":\"55e59d999aa3ca64\",\"/knowledge-medium/pr-preview/pr-1944/src/components/BlockComponent.js\":\"285b12f62eeb0628\",\"/knowledge-medium/pr-preview/pr-1944/src/components/BlockCrumbs.js\":\"188c6d891b089ed9\",\"/knowledge-medium/pr-preview/pr-1944/src/components/BlockEditor.js\":\"1a305b5e77adf4c1\",\"/knowledge-medium/pr-preview/pr-1944/src/components/BlockLoadingPlaceholder.js\":\"d3225d3ba9cfe385\",\"/knowledge-medium/pr-preview/pr-1944/src/components/BlockProperties.js\":\"c85622e2faf60c40\",\"/knowledge-medium/pr-preview/pr-1944/src/components/BlockSearchPicker.js\":\"89fb97e370770f44\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ConfirmBulkDeleteDialog.js\":\"4acf45da05c82408\",\"/knowledge-medium/pr-preview/pr-1944/src/components/DividerHandle.js\":\"0359b6fc938d40dd\",\"/knowledge-medium/pr-preview/pr-1944/src/components/DraftEditor.js\":\"1a0656cab5a9a7bf\",\"/knowledge-medium/pr-preview/pr-1944/src/components/GutterPill.js\":\"dd135e0352817e95\",\"/knowledge-medium/pr-preview/pr-1944/src/components/Header.js\":\"338e875d18edc6b8\",\"/knowledge-medium/pr-preview/pr-1944/src/components/LazyBlockComponent.js\":\"f94de002784e463a\",\"/knowledge-medium/pr-preview/pr-1944/src/components/Login.js\":\"6105c7b720e2a75a\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ZoomableSurface.js\":\"5bb894959d4d8036\",\"/knowledge-medium/pr-preview/pr-1944/src/components/editModeKeepalive.js\":\"601ce3e28ee20c6a\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyDisplay/PropertyDisplayScope.js\":\"cfd2a72b99c5da53\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"6d3fde822f70687a\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyEditors/RefPropertyEditor.js\":\"aad9a37974091a53\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyEditors/RefTargetTypePicker.js\":\"016fca49cde55028\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyEditors/SelectPropertyEditor.js\":\"04a48a57bd710d1a\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyEditors/TypesPropertyEditor.js\":\"4e586b15b92a720f\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyEditors/defaults.js\":\"7a3d96e4e0069437\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyEditors/kernelValuePresets.js\":\"6ce1ee81debebd65\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyEditors/selectablePresets.js\":\"00d29ead96e3d66d\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyEditors/typesPropertyUi.js\":\"60ae1f2f140c2fbc\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyPanel/AddPropertyForm.js\":\"e77a5afc6b73679f\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyPanel/PropertyPicker.js\":\"57a505ee84367671\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyPanel/PropertyRow.js\":\"baa35cafd8a5b76b\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyPanel/Rows.js\":\"85924cfad33291b5\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyPanel/actions.js\":\"092e9bc49933a947\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyPanel/declarationOnly.js\":\"87cb05128149bf43\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyPanel/layout.js\":\"39dc349c571d8480\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyPanel/model.js\":\"b597758ff8d6c3a1\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyPanel/shapeUi.js\":\"dad7f3427934f43c\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyPanel/shapes.js\":\"4111bcf0d34da7e0\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyPanel/usePropertyEditingActivation.js\":\"e2fd77a85c9ffa9e\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyPanel/visibility.js\":\"290c469aac50c726\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyPanelSections.js\":\"d6e883e86ba49578\",\"/knowledge-medium/pr-preview/pr-1944/src/components/references/BlockEmbed.js\":\"408472936ede146c\",\"/knowledge-medium/pr-preview/pr-1944/src/components/references/BlockLink.js\":\"1cbec9b7496d2083\",\"/knowledge-medium/pr-preview/pr-1944/src/components/references/BlockRef.js\":\"8a50a54b1525e2e5\",\"/knowledge-medium/pr-preview/pr-1944/src/components/references/CompactReferenceLink.js\":\"1de846d19dfe340c\",\"/knowledge-medium/pr-preview/pr-1944/src/components/references/ReferenceLink.js\":\"89fe3be33a5f1b6d\",\"/knowledge-medium/pr-preview/pr-1944/src/components/references/cycleGuard.js\":\"05ffaf71b3f0fe02\",\"/knowledge-medium/pr-preview/pr-1944/src/components/references/cycleGuardContext.js\":\"aeffe54c3f1b8f97\",\"/knowledge-medium/pr-preview/pr-1944/src/components/references/linkInteraction.js\":\"f02cae90925631bc\",\"/knowledge-medium/pr-preview/pr-1944/src/components/references/referenceLayout.js\":\"194080ac30fbac1b\",\"/knowledge-medium/pr-preview/pr-1944/src/components/references/useBlockRefAncestors.js\":\"c5b33ebe57ff5b99\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/BlockGutter.js\":\"4bd327969cdec898\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/BlockInfoDialog.js\":\"33dfef3140289a52\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/BlockReadText.js\":\"d3c2e616e6879005\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/BlockTypeBlockRenderer.js\":\"463f1c41250d2228\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/BulletHoverCard.js\":\"93223eedcbaa34c6\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/CodeMirrorContentRenderer.js\":\"b45fcc8285ccca54\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"036fb6367d6b53d9\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/ColumnResizeHandles.js\":\"e65d972917342de6\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"36bbad40c81787d0\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/DefaultBlockRenderer.js\":\"1c19442b75e9f474\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/LayoutRenderer.js\":\"88e603c7d4826fc1\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/MarkdownContentRenderer.js\":\"8e27f11bae856e6e\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/MissingDataRenderer.js\":\"c32a7e7faca0d430\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/PanelRenderer.js\":\"ffaaeed11ac65044\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/PropertySchemaBlockRenderer.js\":\"f330be45fed48f0b\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/TopLevelRenderer.js\":\"3add2182f4c0618b\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/blockGutterMode.js\":\"c0ca551529fa8d72\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/blockTitleText.js\":\"b83cee03ebc110c5\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/fieldCreationKeydown.js\":\"329b0f4ed75dfd74\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/layoutRootContext.js\":\"08907ed90420082e\",\"/knowledge-medium/pr-preview/pr-1944/src/components/typeChip/TypeChip.js\":\"fa1ea4bbbb030576\",\"/knowledge-medium/pr-preview/pr-1944/src/components/typeChip/chipStyle.js\":\"1ddedf2786cb223c\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/anchored-floating.js\":\"c78752266441cd87\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/button.js\":\"5af99d8211e794e7\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/card.js\":\"d35e21e808790d85\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/checkbox.js\":\"0dab5d1d492227a0\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/collapsible.js\":\"925a1b74f5da2fac\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/command.js\":\"709b9a3089982bce\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/context-menu.js\":\"1ab2bc2a8c1fcaf0\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/dialog.js\":\"eacc5eb65bdf1bb7\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/dropdown-menu.js\":\"e6250a907f50d9cc\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/floating-listbox.js\":\"7ca70320a9680601\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/index.js\":\"537423aca938b55d\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/input.js\":\"154827539c893c98\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/kbd.js\":\"f3678e7c52e9c26c\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/label.js\":\"350a18fed91a17fa\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/textarea.js\":\"ba7e53ba541a27dd\",\"/knowledge-medium/pr-preview/pr-1944/src/components/useEditModeYieldKeepalive.js\":\"37944bd8d6ee4eae\",\"/knowledge-medium/pr-preview/pr-1944/src/components/util/BootFallback.js\":\"8ee256729ea4fdfc\",\"/knowledge-medium/pr-preview/pr-1944/src/components/util/FocusedRowLazyMount.js\":\"7e021142c8736c4d\",\"/knowledge-medium/pr-preview/pr-1944/src/components/util/LazyViewportMount.js\":\"a0b54d9b84485008\",\"/knowledge-medium/pr-preview/pr-1944/src/components/util/LocalDbCorruptionFallback.js\":\"67de0f455aa9070a\",\"/knowledge-medium/pr-preview/pr-1944/src/components/util/error.js\":\"a3d3a52c3ac9fd03\",\"/knowledge-medium/pr-preview/pr-1944/src/components/util/lazyMountRegistry.js\":\"0418b84f23715eb9\",\"/knowledge-medium/pr-preview/pr-1944/src/components/util/suspense.js\":\"5f6309865494968b\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/CreateWorkspaceDialog.js\":\"5567e874d2378f94\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/PendingInvitations.js\":\"e9aecdc5a22f818f\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/SyncProgress.js\":\"8e637949c5ecdbc4\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/UnlockProgress.js\":\"28c96b7f846c5a87\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/WorkspaceKeyGate.js\":\"14f2ea88e53cde28\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/WorkspaceSettingsDialog.js\":\"13eaf18934afc5e3\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/WorkspaceSwitcher.js\":\"5870e4977b388dc3\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/WorkspaceSyncGate.js\":\"d4d04a57bdaed91b\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/conversion/ConversionFlow.js\":\"dd98085019897b64\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/conversion/ConversionFlowHost.js\":\"efa901a4e63b08ee\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/conversion/EncryptionSection.js\":\"3275bfbdd7610f7b\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/conversion/attachmentPrompts.js\":\"aca23df5b6dfbeec\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/conversion/bundleFolderPrompts.js\":\"f9474f808a4179ce\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/conversion/conversionFlowDeps.js\":\"9fa26f8039fe443b\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/conversion/conversionFlowStore.js\":\"1db17d7403395650\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/conversion/flowUi.js\":\"db0bc86448b975fd\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/conversion/useConversionRun.js\":\"7f05658f98b5d949\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/keyUi.js\":\"4dc6bc486cedf1f0\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/useCloseOnKeyLoss.js\":\"c011b2ce312ab6a5\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/useCloseOnServerE2ee.js\":\"eccf47c2f3eafebb\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/workspaceUnlocked.js\":\"55e66f66b3d6354c\",\"/knowledge-medium/pr-preview/pr-1944/src/context/backgroundSubtree.js\":\"e0c9b9466ed1ed00\",\"/knowledge-medium/pr-preview/pr-1944/src/context/block.js\":\"44c903933085218f\",\"/knowledge-medium/pr-preview/pr-1944/src/context/layoutWsContext.js\":\"4d1ef87b7bd5d2be\",\"/knowledge-medium/pr-preview/pr-1944/src/context/propertyDisplay.js\":\"dfb343bf4504385f\",\"/knowledge-medium/pr-preview/pr-1944/src/context/repo.js\":\"806d67816f97d54b\",\"/knowledge-medium/pr-preview/pr-1944/src/data/aliasClaim.js\":\"ab29901b07c187a5\",\"/knowledge-medium/pr-preview/pr-1944/src/data/aliasSeatNamespace.js\":\"50a81f3d54d668ec\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/blockData.js\":\"cc653d44abdbc61f\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/blockType.js\":\"f1c83a73516f4fbd\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/changeScope.js\":\"26efc99450bed6d9\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/codecs.js\":\"c4fc4ea83b3ac087\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/derivedData.js\":\"54bbba4e7cd520ed\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/errors.js\":\"d5eea01889def7d3\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/events.js\":\"3f500bff9fb22c42\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/handle.js\":\"98d510114508a281\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/index.js\":\"2628f8b26ecd5b74\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/mutator.js\":\"874ed4f039b8011d\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/processor.js\":\"b2deb15ecf11b721\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/propertySchema.js\":\"370f64392d182aa9\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/query.js\":\"8e18f8b57f8e3147\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/sameTxProcessor.js\":\"b8ae66a135f8e8f0\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/schema.js\":\"98d510114508a281\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/tx.js\":\"98d510114508a281\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/typedBlockQuery.js\":\"918108486e9008b0\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/user.js\":\"634d081e1afcf114\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/valuePresetCore.js\":\"cef3b39b3fb1b78d\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/valuePresets.js\":\"67a9f1620e79dfff\",\"/knowledge-medium/pr-preview/pr-1944/src/data/attachmentCleanerIOVerb.js\":\"c8f17e13b5997a94\",\"/knowledge-medium/pr-preview/pr-1944/src/data/block.js\":\"cb1c200b0d91f693\",\"/knowledge-medium/pr-preview/pr-1944/src/data/blockCache.js\":\"485da98c471cd68c\",\"/knowledge-medium/pr-preview/pr-1944/src/data/blockId.js\":\"67ae07d1c15af794\",\"/knowledge-medium/pr-preview/pr-1944/src/data/blockLiveness.js\":\"b1d5e7ceb4f992c6\",\"/knowledge-medium/pr-preview/pr-1944/src/data/blockMerge.js\":\"6299a72738909f71\",\"/knowledge-medium/pr-preview/pr-1944/src/data/blockSchema.js\":\"0b8dce20e737a61b\",\"/knowledge-medium/pr-preview/pr-1944/src/data/blockTypeLookup.js\":\"831a1fd75edc0b51\",\"/knowledge-medium/pr-preview/pr-1944/src/data/blockTypes.js\":\"d681937d3025415d\",\"/knowledge-medium/pr-preview/pr-1944/src/data/childrenView.js\":\"1a27f6f21f101028\",\"/knowledge-medium/pr-preview/pr-1944/src/data/clientContext.js\":\"5362a435d6a0177b\",\"/knowledge-medium/pr-preview/pr-1944/src/data/dbFileSiblings.js\":\"3be9fa1f624acce6\",\"/knowledge-medium/pr-preview/pr-1944/src/data/definitionSeeds.js\":\"0373e11ec81aaf64\",\"/knowledge-medium/pr-preview/pr-1944/src/data/derivedIds.js\":\"bddf826d3b15eb4e\",\"/knowledge-medium/pr-preview/pr-1944/src/data/drawnSubtree.js\":\"8a03e99a6c9b7de0\",\"/knowledge-medium/pr-preview/pr-1944/src/data/facetBridge.js\":\"f97a33347fa75af5\",\"/knowledge-medium/pr-preview/pr-1944/src/data/facets.js\":\"b28cfb0a3c6dccd2\",\"/knowledge-medium/pr-preview/pr-1944/src/data/globalState.js\":\"e9f4a0aa9691eef3\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/aliasClaimRederiveProcessor.js\":\"e695abdc03470900\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/ancestorBatch.js\":\"70d8830fbf700a1a\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/blockTypeTypeifyProcessor.js\":\"fd5b5e3289e9aecd\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/clientSchema.js\":\"df89ab4d1116dfbc\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/commitPipeline.js\":\"1c38b5ee62664e67\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/devAssertions.js\":\"216d694dbbc1c74f\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/firstSync.js\":\"9bd0268aa4bb830f\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/freshInitialLoad.js\":\"3f3a6db47bc4981f\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/graphBackfillClaim.js\":\"91df06fbf5dfc58b\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/handleStore.js\":\"8d583d57289ff1c8\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/idleMarkerJobs.js\":\"27b25ad447569d2e\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/initialDownload.js\":\"028644d6ff0adf38\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/initializeClientDatabase.js\":\"fa262632ecb1ec72\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/jsonCanonical.js\":\"790a9e6e1b24b02f\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/kernelInvalidation.js\":\"00388d337891f18d\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/kernelProcessors.js\":\"689c7fb22b560fb1\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/kernelQueries.js\":\"75b2755c4b0439dd\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/mergeTypeMembershipProcessor.js\":\"fca5bd20d28c91ab\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/normalizeReferencesProcessor.js\":\"57fa89cd43d4c471\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/poolInstrumentation.js\":\"e96eb69f7138a058\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/processorRunner.js\":\"3c9d8bfdeef409dc\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/propertyCellBackfill.js\":\"f56baf47d5d248bb\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/propertyChildMint.js\":\"6c01b05a4a810d0c\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/propertyChildrenProcessor.js\":\"0a913cd81a19c815\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/propertyDefinitionChangeProcessor.js\":\"132f3f167ea022eb\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/propertyDefinitionSynthesis.js\":\"44a5b818d836f9b0\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/propertyKeyScan.js\":\"a8f52471c33e612f\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/propertySchemaResolution.js\":\"55dcd7d5a3bb7b8b\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/propertyValueEdits.js\":\"1db2c185094ad866\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/raiseProtocol.js\":\"87084b0fdf23b47f\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/readBatch.js\":\"d06739f30ee54a26\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/readerCatchUp.js\":\"a4d753f07870cc1f\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/refProjection.js\":\"5e181d9a712100ff\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/referenceTargetLookups.js\":\"2b54f73203175fab\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/referenceTargetProcessor.js\":\"251cdef533ff3fc9\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/replayMerge.js\":\"a6093985512cc300\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/sqlBinds.js\":\"4675491343dc438f\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"36f0c77884ba6ad9\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/syncObserver/arrivalProcessors.js\":\"686850e6f51b1468\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/syncObserver/invalidate.js\":\"a812755b62cb70f6\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/syncObserver/materialize.js\":\"d34ae9e2026ffc8c\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/syncObserver/observer.js\":\"224da90b06790f75\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/syncObserver/reconcile.js\":\"a2f7735552c5c7cc\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/timingMetrics.js\":\"4b26bb0d2bcbb26a\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/treeQueries.js\":\"36b4ab87570afa77\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/txEngine.js\":\"24295f8037beb20f\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/txSnapshots.js\":\"c3034bf925d53742\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/typedBlockQuery.js\":\"cfa63b5a928ae8e4\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/undoManager.js\":\"22473a0469024295\",\"/knowledge-medium/pr-preview/pr-1944/src/data/invalidation.js\":\"a3650747d2e31f9e\",\"/knowledge-medium/pr-preview/pr-1944/src/data/kernelDataExtension.js\":\"392fc8df6fe2ae1f\",\"/knowledge-medium/pr-preview/pr-1944/src/data/kernelPage.js\":\"47e36a791b77d3f9\",\"/knowledge-medium/pr-preview/pr-1944/src/data/kernelValuePresetCores.js\":\"7880c30bc906f820\",\"/knowledge-medium/pr-preview/pr-1944/src/data/localDbCorruptionSignal.js\":\"f09461c332c93183\",\"/knowledge-medium/pr-preview/pr-1944/src/data/localDbStorage.js\":\"915f2e39ea8225f8\",\"/knowledge-medium/pr-preview/pr-1944/src/data/localDbVfs.js\":\"9cb1dd19c0156f2e\",\"/knowledge-medium/pr-preview/pr-1944/src/data/localSchema.js\":\"d12344190fff1ca1\",\"/knowledge-medium/pr-preview/pr-1944/src/data/maintenance.js\":\"0f3780e89825da9c\",\"/knowledge-medium/pr-preview/pr-1944/src/data/mergeProperties.js\":\"dcae3744860456fb\",\"/knowledge-medium/pr-preview/pr-1944/src/data/metricsConsoleHook.js\":\"8a324c737e8d76cd\",\"/knowledge-medium/pr-preview/pr-1944/src/data/migrationsPage.js\":\"61e443ae21f1db96\",\"/knowledge-medium/pr-preview/pr-1944/src/data/mutators.js\":\"2f1028874f4cc395\",\"/knowledge-medium/pr-preview/pr-1944/src/data/orderKey.js\":\"3f5d4b8e4c50db46\",\"/knowledge-medium/pr-preview/pr-1944/src/data/orderKeyPlacement.js\":\"f828834f8d4ed3bc\",\"/knowledge-medium/pr-preview/pr-1944/src/data/outlineSurface.js\":\"74152d3d0d0ed471\",\"/knowledge-medium/pr-preview/pr-1944/src/data/pendingEditorContent.js\":\"d6213292462847c5\",\"/knowledge-medium/pr-preview/pr-1944/src/data/pendingUploadsSql.js\":\"358aa4c073e26e58\",\"/knowledge-medium/pr-preview/pr-1944/src/data/pluginStateExtensions.js\":\"77e8cb7974f68b0a\",\"/knowledge-medium/pr-preview/pr-1944/src/data/powerSyncLogger.js\":\"f3813fc98c0aa2ea\",\"/knowledge-medium/pr-preview/pr-1944/src/data/projectorRuntime.js\":\"79a06ff4bd28f944\",\"/knowledge-medium/pr-preview/pr-1944/src/data/properties.js\":\"771320e230a77aa6\",\"/knowledge-medium/pr-preview/pr-1944/src/data/propertiesPage.js\":\"ffc3732be0b2e612\",\"/knowledge-medium/pr-preview/pr-1944/src/data/propertyChildren.js\":\"627eb01e85113132\",\"/knowledge-medium/pr-preview/pr-1944/src/data/propertyDefinitionFanout.js\":\"a3b1731d219dd2bd\",\"/knowledge-medium/pr-preview/pr-1944/src/data/propertyDefinitionMetadata.js\":\"ca27b427e51477c3\",\"/knowledge-medium/pr-preview/pr-1944/src/data/propertyDefinitionRegistry.js\":\"6020ae275c48b332\",\"/knowledge-medium/pr-preview/pr-1944/src/data/propertyDisplayMode.js\":\"f58baea472ca2110\",\"/knowledge-medium/pr-preview/pr-1944/src/data/propertyRowCreation.js\":\"48fe86bce555b384\",\"/knowledge-medium/pr-preview/pr-1944/src/data/propertySchemaCreation.js\":\"1398a81b8253bcdc\",\"/knowledge-medium/pr-preview/pr-1944/src/data/propertySeeds.js\":\"bdaf185030d7668e\",\"/knowledge-medium/pr-preview/pr-1944/src/data/recentsPage.js\":\"270a3dcc2178dfa5\",\"/knowledge-medium/pr-preview/pr-1944/src/data/refTargetComparableProperty.js\":\"ed2aeba9b70f4333\",\"/knowledge-medium/pr-preview/pr-1944/src/data/referenceBlock.js\":\"f51f7fee07c08a3f\",\"/knowledge-medium/pr-preview/pr-1944/src/data/rejectedUploads.js\":\"c417147aeefb6633\",\"/knowledge-medium/pr-preview/pr-1944/src/data/releasePowerSyncConnection.js\":\"75ab7c7f04a2d060\",\"/knowledge-medium/pr-preview/pr-1944/src/data/repo.js\":\"eca1a7a889a657e5\",\"/knowledge-medium/pr-preview/pr-1944/src/data/repoProvider.js\":\"7d4b01f90728f2a7\",\"/knowledge-medium/pr-preview/pr-1944/src/data/rowProperty.js\":\"52863ff46d43c417\",\"/knowledge-medium/pr-preview/pr-1944/src/data/searchFilter.js\":\"01721c3f88f0d2a7\",\"/knowledge-medium/pr-preview/pr-1944/src/data/seedIdentityLedger.js\":\"7bbddee47b997192\",\"/knowledge-medium/pr-preview/pr-1944/src/data/stateBlocks.js\":\"349c358e3d372923\",\"/knowledge-medium/pr-preview/pr-1944/src/data/structuralEditPolicy.js\":\"b20b2a434a0bb67f\",\"/knowledge-medium/pr-preview/pr-1944/src/data/structuralInsert.js\":\"d5f770bca53dc674\",\"/knowledge-medium/pr-preview/pr-1944/src/data/subtreeDelete.js\":\"5f84ca29051403a9\",\"/knowledge-medium/pr-preview/pr-1944/src/data/syncStreamLock.js\":\"63bf2b5869825a02\",\"/knowledge-medium/pr-preview/pr-1944/src/data/syncedTableSqlRecognizer.js\":\"28222cfd124b9bfa\",\"/knowledge-medium/pr-preview/pr-1944/src/data/syncedTableWriteGuard.js\":\"acefdbc79b5c0294\",\"/knowledge-medium/pr-preview/pr-1944/src/data/targets.js\":\"75495683d0d5f252\",\"/knowledge-medium/pr-preview/pr-1944/src/data/typeColors.js\":\"1d29c8ee1a63c669\",\"/knowledge-medium/pr-preview/pr-1944/src/data/typeDefinitionMetadata.js\":\"da347401d1909338\",\"/knowledge-medium/pr-preview/pr-1944/src/data/typeDefinitionRegistry.js\":\"43bdb3aecad2124c\",\"/knowledge-medium/pr-preview/pr-1944/src/data/typeExtraction.js\":\"d6600e6cfe34afef\",\"/knowledge-medium/pr-preview/pr-1944/src/data/typeInitialValues.js\":\"15b55898b6cd3218\",\"/knowledge-medium/pr-preview/pr-1944/src/data/typePropertyGroups.js\":\"7303fceaf2add0ca\",\"/knowledge-medium/pr-preview/pr-1944/src/data/typeSeeds.js\":\"d7f234caf7c434e7\",\"/knowledge-medium/pr-preview/pr-1944/src/data/typeTagger.js\":\"c7433911c0987041\",\"/knowledge-medium/pr-preview/pr-1944/src/data/typedRecords.js\":\"eec506d101ccfc2a\",\"/knowledge-medium/pr-preview/pr-1944/src/data/typesPage.js\":\"8fa0dcb42d7a5793\",\"/knowledge-medium/pr-preview/pr-1944/src/data/userPrefs.js\":\"d92c375ce6ff2416\",\"/knowledge-medium/pr-preview/pr-1944/src/data/userSchemasService.js\":\"06bb23d2f31b2b7c\",\"/knowledge-medium/pr-preview/pr-1944/src/data/userTypesService.js\":\"8f349c8e311e0d06\",\"/knowledge-medium/pr-preview/pr-1944/src/data/valuePresetRegistry.js\":\"60f7c3f3a9ac671c\",\"/knowledge-medium/pr-preview/pr-1944/src/data/visibleChildren.js\":\"3218502ebc593740\",\"/knowledge-medium/pr-preview/pr-1944/src/data/workspaceConversion.js\":\"38636d7eb7822964\",\"/knowledge-medium/pr-preview/pr-1944/src/data/workspaceFirstSync.js\":\"a80dc2688a7221cb\",\"/knowledge-medium/pr-preview/pr-1944/src/data/workspaceIdNamespace.js\":\"acd8463c48d2c7a0\",\"/knowledge-medium/pr-preview/pr-1944/src/data/workspaceSchema.js\":\"eefa21febce5e963\",\"/knowledge-medium/pr-preview/pr-1944/src/data/workspaces.js\":\"0f5bc0df951d754e\",\"/knowledge-medium/pr-preview/pr-1944/src/data/writeAheadLog.js\":\"0c4362d6931dbab0\",\"/knowledge-medium/pr-preview/pr-1944/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1944/src/editor/BlockPasteShellDecorator.js\":\"945d47dc568b85a1\",\"/knowledge-medium/pr-preview/pr-1944/src/editor/atTrigger.js\":\"a16d1b0e9c6d3b9d\",\"/knowledge-medium/pr-preview/pr-1944/src/editor/autocomplete.js\":\"c03b2dc754c13b2a\",\"/knowledge-medium/pr-preview/pr-1944/src/editor/codeMirrorExtensions.js\":\"34da41b2bbf0433e\",\"/knowledge-medium/pr-preview/pr-1944/src/editor/contentFlush.js\":\"85501d6054502e31\",\"/knowledge-medium/pr-preview/pr-1944/src/editor/defaultInteractions.js\":\"f6f4f399734d3182\",\"/knowledge-medium/pr-preview/pr-1944/src/editor/editSettleSignal.js\":\"5fb3498d12fb3e81\",\"/knowledge-medium/pr-preview/pr-1944/src/editor/insertImage.js\":\"2dc1444caed5ae52\",\"/knowledge-medium/pr-preview/pr-1944/src/editor/referenceCompletionRange.js\":\"122868de5a2d438e\",\"/knowledge-medium/pr-preview/pr-1944/src/editor/referenceTargetTypes.js\":\"d1cb7f5707d673e1\",\"/knowledge-medium/pr-preview/pr-1944/src/editor/syntaxContext.js\":\"ce3fc0f4b220cb24\",\"/knowledge-medium/pr-preview/pr-1944/src/editor/triggerMatch.js\":\"2ab7c89299c028a4\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/AppRuntimeProvider.js\":\"5d4201a1df7b477d\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/BlockFocusShellDecorator.js\":\"8bbb233850fbd115\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/ExtensionRenderBoundary.js\":\"d9447973f9d97ff0\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/PanelContentRecovery.js\":\"b7fea46af11211ad\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/apiCatalog.js\":\"743bb04379c6d42f\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/appRuntimeController.js\":\"9638e1813b567fee\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/approveExtensionHere.js\":\"f649971fcc31dd87\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/armedCutAppMount.js\":\"099cc7b784138008\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/batchableKeyedStore.js\":\"9fe47ec5dfb1e064\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/blockInteraction.js\":\"337f447e0d02b0f9\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/blockSelectionAction.js\":\"39ef2fe6d1d86415\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/buildApprovalRecord.js\":\"6941334fbbc7b084\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/compileExtensionModule.js\":\"f1d1b97c9380fa2b\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/compiledModuleCache.js\":\"f884dd0d41915d76\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/continuousGestures.js\":\"f331070af0e98520\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/core.js\":\"3f23236b21c05deb\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/defaultRenderers.js\":\"a77d94f258e7e026\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/definitionFanoutAppMount.js\":\"b978e2b5ddfb1eb1\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/dialogAppMount.js\":\"c6817d5251fcdd42\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/dynamicExtensionSeeds.js\":\"d555661c00c4322c\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/dynamicExtensions.js\":\"66a9bc664e047df2\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/exampleExtensions.js\":\"a8c7d98b4fe10952\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/extensionApprovalStatus.js\":\"aba54b76076c4ed4\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/extensionImportPolicy.js\":\"ded37aef7f07e1c6\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/extensionLoadErrorToast.js\":\"259209edca0411e1\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/extensionLoadErrors.js\":\"cf415f74dfe77d21\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/extensionLookup.js\":\"5dc114408258ca4a\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/extensionToggles.js\":\"3d5c34e10eabf1d9\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/extensionUtilitiesCss.js\":\"6dd238bc100a008f\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/kernelPageDeletionGuard.js\":\"0c8562584c05386a\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/liveRuntime.js\":\"8f1f0218371dcc05\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/normalizeExtensionSource.js\":\"0e9707e2c219ae98\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/openExtensionsSettings.js\":\"e8025594b0a231a9\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/overridesCache.js\":\"0b8b50bdb0a0965a\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/pluginIds.js\":\"1fdbfb14d9fc117d\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/processorRejectionToast.js\":\"c5f67c80abbe24dd\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/runtimeActions.js\":\"d21d4ff6eb2f3fad\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/runtimeContext.js\":\"6b0332a97df42abb\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/staticAppExtensions.js\":\"8635d1ab0bd6e8c9\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/staticDataExtensions.js\":\"2f77b0d003ade119\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/toastAppMount.js\":\"d0c0f7cdb8df008f\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/transpileExtension.js\":\"1497fab6a474efe2\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/useOverrides.js\":\"8827fecf644f7d8f\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/useShortcutSurfaceActivations.js\":\"a41ada1ff2c50d23\",\"/knowledge-medium/pr-preview/pr-1944/src/facets/discoverToggleTree.js\":\"7d7b5d15a6c50e2d\",\"/knowledge-medium/pr-preview/pr-1944/src/facets/facet.js\":\"3f9dcebf16fa5174\",\"/knowledge-medium/pr-preview/pr-1944/src/facets/resolveAppRuntime.js\":\"30a4583c942b91ac\",\"/knowledge-medium/pr-preview/pr-1944/src/facets/runtimeEvents.js\":\"8d3baf8ecfc670ac\",\"/knowledge-medium/pr-preview/pr-1944/src/facets/togglable.js\":\"7d56c132a286c6de\",\"/knowledge-medium/pr-preview/pr-1944/src/facets/variantFacet.js\":\"7c60609f8cb41dda\",\"/knowledge-medium/pr-preview/pr-1944/src/facets/verbFacet.js\":\"8877f34f7df1adfd\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/block.js\":\"17f052b59cc947d1\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/focusedChild.js\":\"e314f3392dd5d84f\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/propertySchemas.js\":\"ae77660a455d0cb9\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/typeRegistry.js\":\"798cfbd396c24103\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/useAncestorCrumbs.js\":\"788ad5cf2b0ebbf5\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/useAutocompleteListbox.js\":\"90ae4916307b726f\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/useDebouncedSearch.js\":\"0a3bfbb558f19d59\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/useDebouncedValue.js\":\"9bb9bd569f4a044c\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/useFacetValue.js\":\"ad6ae852a2de24e6\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/useIsFocalRender.js\":\"f5ea9cee2384dfb6\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/useIsReadOnly.js\":\"f67b618bc6de2521\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/useMaterializeBacklog.js\":\"dd7aebc103b4196a\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/useMinuteClock.js\":\"88aca07768c90078\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/usePanelLayoutProjection.js\":\"553d82e1d4a59189\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/usePendingInvitations.js\":\"9c6d4691f2ab6946\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/useRendererRegistry.js\":\"2816fba17f0b02e1\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/useRetainedFieldRows.js\":\"0c3b5570f8c17a78\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/useWorkspaces.js\":\"a8f3c538e586e92a\",\"/knowledge-medium/pr-preview/pr-1944/src/lib/utils.js\":\"3e37517b62937152\",\"/knowledge-medium/pr-preview/pr-1944/src/main.js\":\"aa5b1077f7c6b1c5\",\"/knowledge-medium/pr-preview/pr-1944/src/markdown/MarkdownImage.js\":\"05ef8ab0597d9c06\",\"/knowledge-medium/pr-preview/pr-1944/src/markdown/blockSeparators.js\":\"5efe6b33f99d45fd\",\"/knowledge-medium/pr-preview/pr-1944/src/markdown/context.js\":\"ea107234486638f3\",\"/knowledge-medium/pr-preview/pr-1944/src/markdown/defaultMarkdownExtension.js\":\"58e3899501bb3941\",\"/knowledge-medium/pr-preview/pr-1944/src/markdown/extensions.js\":\"992195b711858bde\",\"/knowledge-medium/pr-preview/pr-1944/src/markdown/renderMarkdownHtml.js\":\"cc1114606a2be160\",\"/knowledge-medium/pr-preview/pr-1944/src/minimal-editor.js\":\"7f0e80c936880310\",\"/knowledge-medium/pr-preview/pr-1944/src/paste/armedCut.js\":\"c65d96c0d8fd0d48\",\"/knowledge-medium/pr-preview/pr-1944/src/paste/captureMediaVerb.js\":\"6924819f91f90b9f\",\"/knowledge-medium/pr-preview/pr-1944/src/paste/clipboard.js\":\"3a0f946ce4797935\",\"/knowledge-medium/pr-preview/pr-1944/src/paste/decision.js\":\"1d1f40695de88722\",\"/knowledge-medium/pr-preview/pr-1944/src/paste/operations.js\":\"a02946174a21fcbe\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/account-header/AccountHeaderItem.js\":\"7cb32df7db1a81e3\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/account-header/index.js\":\"c52b9e23ea730cef\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"11882f1d48d659ef\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-dispatch-companion/askAgent.js\":\"4ba1222a98bb1843\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-dispatch-companion/askedStore.js\":\"a612b414516c3192\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"931856187de6ef57\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-dispatch-companion/chipState.js\":\"8a0874c168728a09\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-dispatch-companion/dataExtension.js\":\"ff9561adde7085a8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-dispatch-companion/index.js\":\"c807ef41af99ca87\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"3b945cfee082dd0d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-dispatch-companion/retryAgent.js\":\"4f69ca426b2995c8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-dispatch-companion/schema.js\":\"036dfca92095585b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/AgentTokensDialog.js\":\"231da62758ae50d2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/BridgePairingDialog.js\":\"3e7f441da4a4e854\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/addMedia.js\":\"01fc45fae01ad149\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/agentViews/backlinks.js\":\"6a58749c4e1182c1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/agentViews/block.js\":\"13c2de89e6da1f1e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/agentViews/context.js\":\"641118d6db426889\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/agentViews/displayIds.js\":\"a823be32038f85b1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/agentViews/index.js\":\"a5d487fbe3511c5d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/agentViews/outline.js\":\"36b6c0813ca78ecd\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/agentViews/properties.js\":\"0211259b62638af9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/agentViews/refs.js\":\"1f4957e377fb9703\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"0c91d2a2d884c5c1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/agentViews/search.js\":\"35d073999908a430\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/agentViews/shared.js\":\"6884b99005e9e5f8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"f0ebd9c02de4137a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/agentViews/text.js\":\"4075c6de48f824fb\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/agentWrites.js\":\"f38eba8a9b9caef0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/authoringCatalog.js\":\"04f515e7594bfea5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/blockRefTargets.js\":\"89a5c9dcf8ebbbb3\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/bridge.js\":\"52e39441429890c4\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/bridgeLoop.js\":\"6f546ac151e81b2b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/changeHistory.js\":\"7958c4b1baa7f092\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/commands.js\":\"591046cf6428913e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/commentsCommands.js\":\"9b6214859fc87cf8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/dataExtension.js\":\"8cd131fb5695ba29\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/dataModelGuide.js\":\"78f6ec713c387fea\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/dayPropertyInputs.js\":\"83b17637818c1f5a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/describeRuntime.js\":\"d02592efe6b6e5d1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/extensionLint.js\":\"87db503a65a502ea\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/grainAudit.js\":\"09f100f795c0d462\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/healthCommand.js\":\"2cda6accb82992ff\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/index.js\":\"24e8dfc5de8fd625\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/presetIdentity.js\":\"251a11e49f0a7093\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"975df17adb0abb05\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/readMedia.js\":\"6ccaeaf633397a3b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/schema.js\":\"e3a1a754e4cd6af5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/serialization.js\":\"98051df784835c73\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/targets.js\":\"abbc6c8ad5d6dab0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/tokens.js\":\"ce3132618a5dad58\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/watchEvents.js\":\"128e63984c6753c8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/workspaceGuard.js\":\"73bce5dbacb6857d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/writeCommands.js\":\"c631cd3c76dff261\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/alias/AliasCollisionToast.js\":\"8dc13c865a0e7574\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/alias/DuplicateNameBanner.js\":\"363435ff78214404\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/alias/collisionMerge.js\":\"bee0300e549ea2aa\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/alias/dataExtension.js\":\"1730cfc745ae8df8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/alias/index.js\":\"eefade23d1c0f34c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/alias/mergeCollisionAction.js\":\"255c29697e7cc102\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/alias/pageStyling.js\":\"62e048cd87106605\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/alias/rejectionToast.js\":\"2ca7536a4fa309d5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/alias/syncProcessor.js\":\"8c4c8054c183818b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/actions.js\":\"6c554df6930905be\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/addComment.js\":\"2c092b8b612585f5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/anchor.js\":\"1083520a121b7134\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/anchorState.js\":\"99e3c77541f583e1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/commentCard.js\":\"e046da05cd31a1a6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/commentLinks.js\":\"ffc37fca1676e97d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/commentMoveActions.js\":\"579a9f122b470a6b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/commentTargetPicker.js\":\"b87be1545b3001e6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/confirmThreadDeletion.js\":\"c2b0081eb450ceeb\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/container.js\":\"bbfb953df3ec714e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/dataExtension.js\":\"b7d209750792671d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/deleteComment.js\":\"4cca4b99d3c9d396\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/highlights.js\":\"3a61e09d222a5b41\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/index.js\":\"55138f97585b0be9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/linkedCommentsPill.js\":\"7f6859aad9be010c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/margin.js\":\"010a23b37c9f6f42\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/marginAnchorLinks.js\":\"4f66be6d0c035da7\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/marginSchema.js\":\"26100ca2af238194\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/newComment.js\":\"61ef9dd222e321fa\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/placement.js\":\"3a683a50a13f4929\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/queries.js\":\"b42b47656038d3ae\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/quotePosition.js\":\"7c49291c2079efcd\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/quotedIn.js\":\"d02b73fb9a0b1521\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/quotedRange.js\":\"4f34bd09bd832ca4\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/rangeRefs.js\":\"ffd2a211dc88dfa7\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/readHighlights.js\":\"c67dfba81b9d85ed\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/readSelection.js\":\"eeab65b052e2544a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/readSelectionUi.js\":\"6470631b1095d208\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/reanchor.js\":\"68a107b8dd1f6811\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/schema.js\":\"2ce880040f4483a8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/scope.js\":\"ac46c5273a278953\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/scopeThreads.js\":\"742f98c07cee8281\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/splitRetarget.js\":\"eddeeadefbc03f3b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/suggestionCard.js\":\"faab762d2a78f5e9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/suggestions.js\":\"61209f8202a8b448\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/summaries.js\":\"bae4d250470c520f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/summaryBatch.js\":\"3f4a23a1a73c9482\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/surface.js\":\"9b87f9923fad28d4\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/threadNavigation.js\":\"8bc23726b31f11b8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/threads.js\":\"9e68648bf1e93cf1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/ui.js\":\"40270d6ac104b6e6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/uiStore.js\":\"cfed7be8d0d238b8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/app-intents/appIntents.js\":\"cbb8f8261c2df620\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/app-intents/index.js\":\"e0b8e58a5d6dc2e6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/app-update-prompt/index.js\":\"c58ce1f83966be64\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/app-update-prompt/status.js\":\"fa92dd25c61cacc0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"c09172e3ea3193b5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/MediaBlockRenderer.js\":\"fc784c8da0f87feb\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/MediaDownLaneReplicator.js\":\"7e444f6fe9dc1b3b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/MediaUploadReconciler.js\":\"81e885e9969d092e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/assetDownLane.js\":\"d79d74ca56d217a2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/assetResolver.js\":\"8a9a03ef2b66e632\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/assetUpload.js\":\"f2bfdf8768241175\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/attachmentCleanerIO.js\":\"1afa56d918fc4393\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/audit/supabaseAuditIO.js\":\"b8dfa5026ac04ea5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/blobStore.js\":\"4db97d4f08b72a3e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/browserMedia.js\":\"9aee5e9c5656382a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/byteStore.js\":\"5288181dc6b081c7\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/cleanerIO.js\":\"7992b2180a6e4185\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/cleanupAttachments.js\":\"d6bb8c9aa94f3da3\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/dataExtension.js\":\"64c3d86d5b3cb06b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/downLane.js\":\"fd1ebb12b1a82940\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/index.js\":\"e4aec40733d0f38f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/insertImageContribution.js\":\"d88c8e612ef12ae7\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/laneArming.js\":\"009d627f8a3e99f4\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/laneLock.js\":\"99e917aba26b0ad6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/mediaBlock.js\":\"a7b269c297877aaf\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/mediaCapture.js\":\"596efe4721999165\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/mediaLanes.js\":\"2ebbd39b12676f39\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/mediaViewers.js\":\"b60e2bbd188caced\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/mediaViewersFacet.js\":\"4441bb212b1b3fe4\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/pasteCapture.js\":\"7497f9aee615f51e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/resolver.js\":\"c90d8efaeb9111b4\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/retryUploadsAction.js\":\"ef192cabf9a1f6f2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/storagePaths.js\":\"e601cdeecb1e09f1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/uploadDrain.js\":\"0d3703a54131612f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/uploadLaneStatus.js\":\"e776d6fd5eaa34ae\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/uploadReconcile.js\":\"8891f85c1fd9d0d5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/uploadRecovery.js\":\"ed555f57e4e909f1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/uploadStore.js\":\"104f97593b82b36c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/useAssetObjectUrl.js\":\"6c314a9028ff6d69\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"26c07f5404914af6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks-view/BacklinksViewSection.js\":\"51459e425b097e07\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks-view/facet.js\":\"0985f5ae67f64ee8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks-view/index.js\":\"8d9efc262bea803e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks-view/prop.js\":\"0c6310610cc09b4f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/BacklinkFilters.js\":\"8eb8721ebb51c40c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"f0173d65c48575ff\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/BlockEntry.js\":\"0aaf915f9f81516c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/LinkedReferences.js\":\"19652c59945622c2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"125e52da2f8745ba\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/dailyNoteDefaults.js\":\"613ddc32cd7c8315\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/dataExtension.js\":\"41d0fbc90cd809bc\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/edgeExclusions.js\":\"c31c58a63f040133\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/filterProperty.js\":\"12e31cf37eff4acf\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/index.js\":\"84eb6f15c0f83122\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"4334ee40bba9a7cb\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/inline-counts/applies.js\":\"76b0a777e610ac50\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/inline-counts/countQuery.js\":\"30695340abce4ebf\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/inline-counts/expansionStore.js\":\"39849b2d139124e2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/inline-counts/index.js\":\"577ca35ef9a11584\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"07949457dadc3003\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/presentationInvalidation.js\":\"9be375bd6f7de0f2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/propertyEditorOverride.js\":\"9135d7342ddb38d1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/propertyFilter.js\":\"a029a62f6c034c38\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/query.js\":\"83ba2b499d12c600\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/resolveFilter.js\":\"9f7d1804dbfa81ed\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/sourceBatch.js\":\"f8b72228724a33eb\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/sources.js\":\"74eb087ba3c0b3db\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/useBacklinks.js\":\"8b2ae2e76676bb7c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"49e2229542304254\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/birthday/BirthdayCelebration.js\":\"55b06372ab44611c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/birthday/BirthdayOverlay.js\":\"22693fbe7a44f221\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/birthday/gate.js\":\"6d18ab7245b4fdd1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/birthday/index.js\":\"14b1bddd4e76dc63\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/birthday/wolfTheme.js\":\"33a61e20ea084abd\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-drag/BlockDragLayer.js\":\"35d78d2a6db868b6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-drag/dragController.js\":\"d62ebe8bbe836148\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-drag/dropTarget.js\":\"72955b371ef3ef4b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-drag/index.js\":\"9c6dcf25e3103ece\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-drag/projection.js\":\"eaf61c19cf3275bd\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-info/BlockMetaCard.js\":\"a52fed229f0b545d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-info/index.js\":\"a58e3d6c3d906bdf\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-tagging/AddTagDialog.js\":\"a0ef76cc266fbc5f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"887c6023ac02067e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-tagging/TagNameIssueHint.js\":\"097193aabec36b22\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-tagging/addTagAction.js\":\"d52b7fa7b7aecc89\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-tagging/appendTag.js\":\"2f70ecc7b317394d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-tagging/config.js\":\"418503a5deb11db5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-tagging/dataExtension.js\":\"f39061ca2c819500\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-tagging/index.js\":\"a35284e0b1945a78\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-tagging/propertyEditorOverride.js\":\"311f241505fb1bcf\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/breadcrumbs/BreadcrumbList.js\":\"446dd40467616bca\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"dc6177420d68a401\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/breadcrumbs/Breadcrumbs.js\":\"6e8e90dd26b9b343\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"e56c16673bf8644c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"38ea5ee515c6ac17\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/breadcrumbs/index.js\":\"b1236e12b82ca30f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"1e6b69349579475c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/character-counter/CharacterCountItem.js\":\"55b628d76e844ee8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/character-counter/ProfilePropertyEditor.js\":\"a195cdea5b13cae0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/character-counter/actions.js\":\"919012eafedd7768\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/character-counter/blockType.js\":\"8910c2fccf67ba73\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/character-counter/charCount.js\":\"fc5a65aadd8906e6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/character-counter/dataExtension.js\":\"d04d07ea8c7f388c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/character-counter/index.js\":\"6b2ffbf8490e90e3\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/character-counter/profiles.js\":\"77f0f94f95edb984\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/character-counter/properties.js\":\"a367286fff94a511\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/character-counter/subtree.js\":\"26a98db34327436c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/character-counter/textCounts.js\":\"d9b747fbd963b126\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/colemak-keybindings/index.js\":\"e103f6875c260e81\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/command-palette/CommandPalette.js\":\"311bc70baa90dd5a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/command-palette/HeaderItem.js\":\"7b2c6a39952a7100\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/command-palette/context.js\":\"46985b531d8cf976\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/command-palette/index.js\":\"2bb4212cefc34e80\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/command-palette/selection.js\":\"64bacaeec0848580\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/command-palette/toggleStore.js\":\"b37e6692efa873f6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/command-palette/useCommandPaletteActions.js\":\"1e069b6c799936f5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/contributors/ContributorBadges.js\":\"0db3065543a87f07\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/contributors/ProfilePicture.js\":\"57829b24cd8f6dba\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/contributors/author.js\":\"cb446ce106c215c4\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/contributors/codeMirrorExtensions.js\":\"c52b92172562aa95\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/contributors/dataExtension.js\":\"312ea901cf8576dc\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/contributors/index.js\":\"1b40d6e3758588f3\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/contributors/mentionAutocomplete.js\":\"81cb7c974c091cac\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/contributors/processor.js\":\"f1d27c95a4cadd5d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/contributors/profiles.js\":\"4d0093781082d229\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/contributors/queries.js\":\"ca211378ba531c43\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/contributors/schema.js\":\"9fb389b8b3585296\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/contributors/useCommentAuthor.js\":\"fc0c0ff7bd3887fc\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"7056bf597b039986\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/cursor-follows-scroll/followOrigin.js\":\"04e171184911ab38\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/cursor-follows-scroll/index.js\":\"f3dc0af083e294a4\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"835a4a28f7006abd\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"ec8b2e95ea59f36d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/CalendarGrid.js\":\"bef27ebb7deb7d78\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/DailyNotePicker.js\":\"572a6af9cdf56d1a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"f29f7492df7c6c43\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/DateNavDecorator.js\":\"589e19c3a0da07d1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/DateScrubOverlay.js\":\"841ab8ebb2c0e8c0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/DayPropertyControl.js\":\"e1f4810769c5f1c2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/DayValueReferenceControl.js\":\"db571ad2fa05d1c2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/HeaderItem.js\":\"7bbcfa52dbe685ab\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/ReschedulePicker.js\":\"de5150af7b2a13f3\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/SpreadDatesDialog.js\":\"63735f5cc72ed0ce\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/actions.js\":\"9f9ff3326b237735\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/blockDateAdapter.js\":\"0ef36563f95eeec1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/calendar.js\":\"ee316a106976bccb\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/dailyNotes.js\":\"633129b1cc2d0651\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/dataExtension.js\":\"13112430908d731a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/dateScrubActions.js\":\"03a910083babf159\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/dateScrubGesture.js\":\"d8eb48b1cbdac16a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/dateScrubGestureActions.js\":\"fcc7c6c9b45c0414\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/dateScrubRecognizer.js\":\"b398ed3619f7170c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/dayProperty.js\":\"ece12aeebfe5964c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"24932e123ccafc35\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/deletionGuard.js\":\"312e14b9ba52f630\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/dueQuery.js\":\"1e0a009897558ba5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/index.js\":\"27373808ac4ef07b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/landing.js\":\"a48fd3fb7721077f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/localSchema.js\":\"1d46bb5443dad6cd\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/referenceDateAdapter.js\":\"0cf902d8c4cb20dd\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/rescheduleAction.js\":\"876ea0470cbdacaf\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/schema.js\":\"97cfe988d6d61f33\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/spreadBlockDates.js\":\"071e46d9734f723c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/spreadDatesAction.js\":\"d30e20e7f501000f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/today.js\":\"14bc0f6fdc4d79f4\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"70c52d1c5fae1e9b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"533c0a7f54e5fedb\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/data-integrity/audit.js\":\"5b2b292d6a952f49\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/data-integrity/auditAction.js\":\"3329002802a6ecce\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/data-integrity/auditRanges.js\":\"d3ae3132374fa172\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/data-integrity/diagnosticsSource.js\":\"4ae18b19e708d413\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/data-integrity/divergenceScan.js\":\"d4f59f11e3cdd286\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/data-integrity/index.js\":\"01e5b63a0ecae06d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/data-integrity/propertyChildrenChecks.js\":\"20bb47b4af3f63d5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/data-integrity/referencesMirror.js\":\"51b6fc3f75c78705\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/data-integrity/rowJson.js\":\"8b6e65a8468ae1d0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/data-integrity/schedule.js\":\"67780a1a97402037\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/data-integrity/store.js\":\"25914779825b38d2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-maintenance/action.js\":\"66254196d449a30d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-maintenance/index.js\":\"a842d9d384f3c7b0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-maintenance/plugin.js\":\"12042d4d090cca06\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"6b840da900656021\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-mirror/actions.js\":\"69f08f761fc2cd47\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-mirror/changeMarker.js\":\"dc0e1594d1567526\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-mirror/diagnostics.js\":\"654a826d9e71e1b7\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-mirror/fileSystemAccess.js\":\"e68ece34393dafe1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-mirror/filenames.js\":\"847763985ccbe154\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-mirror/index.js\":\"730ff011e404da5b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-mirror/mirror.js\":\"57de568a2f4fe9ab\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-mirror/runLock.js\":\"b27f8207164e8896\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-mirror/runtimeHealth.js\":\"90f8704c08bf9bf1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-mirror/schedule.js\":\"d64f9a51c07c2600\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-mirror/store.js\":\"ad5c6fb68cc3d177\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/default-themes/index.js\":\"031f8708ed453073\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/default-themes/themes.js\":\"e45bce5a5788228e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/diagnostics/facet.js\":\"18d6f1a625edbdfa\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/diagnostics/useDiagnostics.js\":\"e60046b54d159b31\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extension-prompts/dismissals.js\":\"9aed0762adae2582\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extension-prompts/index.js\":\"6482ed6f24426e6e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extension-prompts/status.js\":\"2616282c199c54b4\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extension-prompts/store.js\":\"9578e34388476317\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"37bd0b4a6093dd7b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extensions-settings/ExtensionsSettings.js\":\"aee6bd067c370c87\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extensions-settings/actions.js\":\"71cd7294616fd880\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extensions-settings/config.js\":\"f20d0b88d3762f98\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extensions-settings/dataExtension.js\":\"2b95d5a975157836\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extensions-settings/effect.js\":\"529be96740a5df18\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extensions-settings/index.js\":\"7b631c518ec42c80\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extensions-settings/propertyEditorOverride.js\":\"38dd9de1bc5737f2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extensions-settings/useToggleTree.js\":\"72a4f92d04ac3f17\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extract-type/ExtractTypeDialog.js\":\"f8cf4c53964b1b65\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"0ce9f7224476d0aa\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extract-type/PropertyShapePicker.js\":\"4541bf0e936fd074\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extract-type/action.js\":\"4583dd1fc05d16ee\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extract-type/index.js\":\"107a52c069e57e88\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/find-replace/FindReplaceDialog.js\":\"d4edda0088c0243a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/find-replace/HeaderItem.js\":\"925290891e4a2691\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/find-replace/dataExtension.js\":\"75663f1d29e86884\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/find-replace/index.js\":\"819a93f5e8de82eb\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/find-replace/search.js\":\"af4b12f0b2631294\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/find-replace/toggleStore.js\":\"0a91dab827f31752\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/LocationPropertyEditor.js\":\"8e31f170ccc57b0d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/MapView.js\":\"2a95cf35805cdff9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/blockTypes.js\":\"5ad2a9b0269dff9a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/codeMirrorExtensions.js\":\"b7c589833d6a92d0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/createOrFindPlace.js\":\"ff6e706a520912ab\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/currentLocation.js\":\"11db2afbccc4aa35\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/dataExtension.js\":\"6c01fb65e841d891\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/geoContentDecorator.js\":\"58cfffbbf3aef1ae\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/googlePlacesClient.js\":\"d734a7124eaa3221\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/index.js\":\"bab91069dfa984c3\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/locationsPage.js\":\"f64ec325489f838f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/mapViewport.js\":\"cc15da867c6e8d67\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/pickCurrentLocation.js\":\"dc291d649869344d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/placeAutocomplete.js\":\"c26c721b51c8740a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/placeNameCollision.js\":\"95010165d7a31724\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/properties.js\":\"d0a8cbc462b5ed6e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/propertyEditorOverrides.js\":\"a4d710a676b295aa\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/query.js\":\"9eb4c699fe698ff6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/usePlaceSearch.js\":\"835a77cc5877eca4\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"70a5b3ca3038a162\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"964dcd20776c9882\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"20a73968455c6303\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/grouped-backlinks/config.js\":\"ffdfa6f3b7e8d7b7\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/grouped-backlinks/dataExtension.js\":\"d8b834989091e542\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/grouped-backlinks/facet.js\":\"cc21fb0006f59c6a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/grouped-backlinks/grouping.js\":\"1b388e4d8114aada\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/grouped-backlinks/index.js\":\"0f391eb376607fb6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"09291c9c94db88ce\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/grouped-backlinks/query.js\":\"4b85636f3f15a263\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/grouped-backlinks/resolveConfig.js\":\"d79cbcbf25df44af\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"030fd438dc9c3c7e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"7d405c06931231e5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/html-document/HtmlDocumentContent.js\":\"da220b43977f4f75\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/html-document/HtmlFrame.js\":\"411f6db89b283340\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/html-document/actions.js\":\"d7abe5cecf899d83\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/html-document/blockType.js\":\"77c0407b14b059d2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/html-document/confirmRunScripts.js\":\"8bfb7d4f42f2bd50\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/html-document/dataExtension.js\":\"6cfe43ab0dfa9829\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/html-document/frameAnnotations.js\":\"444c5aac9e97285e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/html-document/frameDocument.js\":\"f26274afdf0a68af\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/html-document/frameTheme.js\":\"f7cb103271fbee6b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/html-document/index.js\":\"e1ac22a117309ab0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/html-document/scriptConsent.js\":\"924e98481b08305c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/html-document/sourceMap.js\":\"d9dee6d1b9775a01\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/html-document/useDocumentScripts.js\":\"030605b6ccb44764\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/interaction-metrics/index.js\":\"0f1876a13b5cebd3\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/interaction-metrics/record.js\":\"0636156bc8c80cd7\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/interaction-metrics/recordStore.js\":\"db6150c2bb3c3e54\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/interaction-metrics/responsiveness.js\":\"7116f5dd74aa7925\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/interaction-metrics/schedule.js\":\"1b787d744170285f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/interaction-metrics/sessionContext.js\":\"443f4885ba4a6046\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"071cac76b76260ad\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"8f7ce895759106aa\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/keybindings-settings/actions.js\":\"1e88a8d39be75c33\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/keybindings-settings/config.js\":\"89be40a35617aa79\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/keybindings-settings/dataExtension.js\":\"0561d6128f409679\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/keybindings-settings/effect.js\":\"201d51c5941cfeae\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/keybindings-settings/index.js\":\"4250d9c24c0aa1d0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/keybindings-settings/keyCapture.js\":\"111bb5f2ebe6ca68\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/keybindings-settings/overrideStore.js\":\"245e139eb376068b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"a3657e67b2cd580a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/left-sidebar/HeaderItem.js\":\"7c58a3d31c6a2dda\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/left-sidebar/LeftSidebar.js\":\"22a35f17f35712a4\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/left-sidebar/actions.js\":\"cf2506c4498296e2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/left-sidebar/facet.js\":\"2953f710a45f2c94\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/left-sidebar/index.js\":\"370a35bf3aa13690\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/left-sidebar/shortcuts.js\":\"ce7066b1a01ad39d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/left-sidebar/toggleStore.js\":\"3aa978d96ee6facd\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/merge-blocks/MergePicker.js\":\"88221188b36d4549\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/merge-blocks/index.js\":\"4f48449311dc12d2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/merge-blocks/mergeAction.js\":\"ceeca87c43f599b3\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/merge-blocks/strategy.js\":\"289fa46f990a9677\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/mobile-bottom-nav/Button.js\":\"259e72c84538bd03\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"2e0ef56f2dc738a8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/mobile-bottom-nav/defaultItems.js\":\"cc85160d143b7705\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/mobile-bottom-nav/facet.js\":\"a22c4b53c5823198\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/mobile-bottom-nav/index.js\":\"f8253eb5ae7187e6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"d350dc58b9ddeb79\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/mobile-keyboard-toolbar/actions.js\":\"681ce6c8a1235f4f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"c4f90fb945f6b3ac\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/mobile-keyboard-toolbar/facet.js\":\"d359f4dd06f7abd3\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/mobile-keyboard-toolbar/index.js\":\"0baaf2d9e86e1ad7\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/move-blocks/MoveDestinationPicker.js\":\"d0299021e3f99ce9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/move-blocks/blockSubtreeMembership.js\":\"07568302bc5ed81a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/move-blocks/contextMenuItem.js\":\"d36f252b4f6e6fd5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/move-blocks/index.js\":\"45daeb62004d1b9b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/move-blocks/moveAction.js\":\"7c3076f7f5f331ea\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/move-blocks/moveBlocks.js\":\"ee965df44598a18c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/move-blocks/selectionAfterMove.js\":\"929d713aea4d5d73\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/onboarding/TutorialBanner.js\":\"3680866e295d054a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/onboarding/action.js\":\"8abc2fcc5fbbe473\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/onboarding/bannerDismissal.js\":\"e5266daf772e6a23\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/onboarding/documents/cheatSheet.js\":\"fd07334487673719\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/onboarding/index.js\":\"67e5776c61868838\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/onboarding/keys.js\":\"e456d695bca1dd36\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/onboarding/landing.js\":\"8b94eced9feaf904\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/onboarding/outline.js\":\"81e39e8953e523e9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/onboarding/seed.js\":\"d179dfc623a4475a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/perf-monitor/PerfTrendDialog.js\":\"9bf84753ba635e5a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/perf-monitor/analyze.js\":\"60eef53144038d85\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/perf-monitor/diagnosticsSource.js\":\"e365581fa7586f34\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/perf-monitor/index.js\":\"835e92c1d9bf8cea\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/perf-monitor/load.js\":\"97727ea920fd01c8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/perf-monitor/monitorRun.js\":\"74eb85f056d48a6b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/perf-monitor/schedule.js\":\"b32221c6b33b8677\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/perf-monitor/series.js\":\"5320415cf327be6b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/perf-monitor/store.js\":\"98cd42485f9799e2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/perf-monitor/trendAction.js\":\"4166435101fdafd3\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/perf-monitor/verdict.js\":\"2eef30e507f91012\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/plain-outliner/clickToEditAction.js\":\"1e07558760e882f0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/plain-outliner/index.js\":\"e519b32e2132b530\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/plain-outliner/interactions.js\":\"8a257ddc889b3964\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"a835a0089f2da00f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/properties-migration/MigrationGate.js\":\"05d42d4d648ce800\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/properties-migration/MigrationGateDialog.js\":\"b16de55fcbd47007\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/properties-migration/action.js\":\"084269becb51d0ac\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/properties-migration/index.js\":\"9aa33e31180c1d69\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/properties-migration/localRunMessage.js\":\"00c078f186cf8d18\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/properties-migration/plugin.js\":\"e9e9bce40317adef\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/properties-migration/progressReport.js\":\"85ff344bf93d25f0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/properties-migration/sweepProgress.js\":\"635a095f0d2e7bed\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/property-rows/FieldRowRenderer.js\":\"d4b50205eeb30beb\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/property-rows/ValueRowRenderer.js\":\"8f2ae73175d70131\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/property-rows/actions.js\":\"6bb6b3491fbe5a01\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/property-rows/autocomplete.js\":\"09ed44eccf7a4db9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/property-rows/fieldRow.js\":\"9c173fdad1edfec6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/property-rows/index.js\":\"10a0da7b7d142f15\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/property-rows/referenceWarning.js\":\"5a9dd150c4057a8f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/property-rows/valueAutocomplete.js\":\"12e6c5bda0344e79\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/property-rows/valueSchema.js\":\"4fd94029f9a5f2e6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/quick-find/HeaderItem.js\":\"4e3b6a66d15cd54a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/quick-find/QuickFind.js\":\"fdeda3731ee382b4\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/quick-find/index.js\":\"8ffe9d3a13c720a6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/quick-find/recents.js\":\"608363da9b45ef5e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/quick-find/resultItems.js\":\"1aab91954a40c5d5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/quick-find/selection.js\":\"35a2987de9362218\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/quick-find/toggleStore.js\":\"273772fa058fa979\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/recents/HeaderItem.js\":\"e64cf41509d5daff\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/recents/RecentsPageBlockRenderer.js\":\"65eae97f679151fa\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/recents/grouping.js\":\"d7074d90ab626be6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/recents/index.js\":\"5f6d1b016809e76c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/recents/target.js\":\"bb9361e0a14d2b06\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/codeMirrorExtensions.js\":\"b144e6a0b14dc629\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/contentPrefill.js\":\"8f1c754b8432399d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/dataExtension.js\":\"67311ed2e065b80a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/index.js\":\"da311ca79649a033\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"824d532a543ba81b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/invalidation.js\":\"d6bd3d3bd5132359\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/localSchema.js\":\"680b3485545d32af\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/markdown/blockrefs/index.js\":\"86000bc826c0e710\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"53d48771cee746de\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/markdown/index.js\":\"5fc2b35ae32b226c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/markdown/referenceNode.js\":\"30edb69b1ba20e14\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/markdown/remark-reference-occurrences.js\":\"b13eca2c58b8a068\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"c2a1c6f63d78febd\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/markdown/wikilinks/index.js\":\"2e1f1ebe8881fdbe\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"f99ece27fbb3a211\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"02badec1ddd985d7\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/mergeRetargetProcessor.js\":\"40e602c7221709ef\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/parseFence.js\":\"8f8be938432d6886\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/referenceParser.js\":\"3b33f5ece9bf457e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/referenceProjection.js\":\"4ccf9691afdeb3ef\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/referencesProcessor.js\":\"a63ecde45f415dbc\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/renameProcessor.js\":\"26c15e4dc3792386\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/spanReplacement.js\":\"378de3f00605bb10\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/rich-paste/htmlToOutline.js\":\"e0c224570b1e1ae2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/rich-paste/index.js\":\"c11dcd87d58636a5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/rich-paste/normalizeClipboardDom.js\":\"50934991956c9650\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/rich-paste/pasteDecision.js\":\"573eb8af0db03e2a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/action.js\":\"5388944b09cdd5bb\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/blockIds.js\":\"0b56c1e10b92242f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/content.js\":\"e5f5b0919e071f3b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/effect.js\":\"7766a9aa5eaf1a65\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/ids.js\":\"1a9fbfe3cc85a36e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/import.js\":\"bd7ec7def283a990\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/index.js\":\"bca8b3ee8952f0b7\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/plan.js\":\"7fe0379e90445c23\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/plugin.js\":\"3cddffa80372dc2c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/promotion.js\":\"1254deee6d7b47ee\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/properties.js\":\"e9a6775c71ae0f23\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/references.js\":\"df5ad78f963a0a22\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/report.js\":\"5d487f686cb4641f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/roamMemo.js\":\"4a8a2cf632b50528\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/runtime.js\":\"b9e215db27b134aa\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/schemaReconciliation.js\":\"143d5d572fd610f1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/srsMarkers.js\":\"ad2023af5c04ecc3\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/todo.js\":\"fd3968c4a02591ed\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/typeCandidates.js\":\"812b9ed511d46871\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/types.js\":\"4f619b0dd40dcea6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/search-health/index.js\":\"43db121daac01fe7\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/search-health/store.js\":\"ea6352222428d17a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/shortcut-help/HeaderItem.js\":\"fd1be2524e2f8f8a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"b98d79d0344aebc6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/shortcut-help/index.js\":\"9190cea75aeede1a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/shortcut-help/model.js\":\"d6f405502b4b5f3a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/shortcut-help/toggleStore.js\":\"1c5cf41e7a130c49\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/shortcut-help/useKeyInspector.js\":\"bf38001eb394df0d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"dd0bc2825877c60b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/spatial-navigation/ShellDecorator.js\":\"3c589ba251a561d8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/spatial-navigation/actions.js\":\"e0340ad9a9bf8fa1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/spatial-navigation/exclusionsFacet.js\":\"39fcb09bb953574b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/spatial-navigation/index.js\":\"d740acab5a203dfe\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/spatial-navigation/shell.js\":\"409101e612c6a731\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/spatial-navigation/surface.js\":\"815f72a61bbaee91\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/spatial-navigation/walker.js\":\"acb88e361b72b0b5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-rescheduling/RescheduleToast.js\":\"1edc107dd26d8348\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-rescheduling/dataExtension.js\":\"3502e20b8848e2da\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-rescheduling/index.js\":\"cd84b77541eea37e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-rescheduling/indicator.js\":\"e6f4e82026819e10\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-rescheduling/moveSrsState.js\":\"21b2ef0a30246cc6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"230542b940d2e8bf\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-rescheduling/scheduler.js\":\"d5b23182ad5bdd24\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-rescheduling/schema.js\":\"e047f016b9120029\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"4e0ee4a07ca54aa4\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-rescheduling/srsClipboard.js\":\"890326c027745bca\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"89147e9fd8498c31\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/DailyNoteReviewHint.js\":\"0836c614d714c86e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/DeckPicker.js\":\"aa07d89a76ab742d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/ReviewControls.js\":\"0f2c0e5ab2d2d132\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/ReviewDeckRenderer.js\":\"6e8a7335511369e9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/ReviewSession.js\":\"a9f92d4176f91638\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/actions.js\":\"cfd8e63fc35c1e53\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/archive.js\":\"809f7f5237c2a2f8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/dataExtension.js\":\"ee6a743eca93f38b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/deck.js\":\"8dc678b124ccc7c3\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/dueQuery.js\":\"860b80bea520fd09\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/gradeDecision.js\":\"2e958df9705c80a3\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/index.js\":\"3227923463ed5bf5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/keyHints.js\":\"9e5ab52d10413b18\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/reviewCardLayout.js\":\"eeaec12f6900b465\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/reviewProgress.js\":\"9345bd94ca7db409\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/schema.js\":\"6a838bef69c5c9f1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/useDueCards.js\":\"b070b8f0842f9030\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/startup-metrics/index.js\":\"708527e83849f3c8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/startup-metrics/record.js\":\"0cc938caee82425c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/storage-persistence/index.js\":\"852e1b4ee4b683a9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/storage-persistence/persistenceStatus.js\":\"caccd652c86b9292\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/storage-persistence/requestAction.js\":\"abd6aacfa3099d64\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/supertags/TypeChipsDecorator.js\":\"3ba7804ecb04affb\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/supertags/codeMirrorExtensions.js\":\"f16fd9e20e34df42\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/supertags/index.js\":\"8cfa553c49152045\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/supertags/typeAutocomplete.js\":\"bb5f367910688bc6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"9f78540fcb42554b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/swipe-quick-actions/actions.js\":\"3ba89db7af638089\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/swipe-quick-actions/anchor.js\":\"337d81b809618a41\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/swipe-quick-actions/events.js\":\"a766e4fd4024db36\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/swipe-quick-actions/gestureActions.js\":\"bc846fc6ea8cce9e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/swipe-quick-actions/index.js\":\"55ac2c9ecc2cd738\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"b8e9e4b0e0158133\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/sync-metrics/collect.js\":\"a2ebe581c0b01fba\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/sync-metrics/index.js\":\"f69e28b1f4b98b80\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/sync-metrics/record.js\":\"cd3f94e2874bfd18\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/system-status/RejectionDialog.js\":\"29afdb6a48e3dcc0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/system-status/SystemStatusHeaderItem.js\":\"ebc6a5c50385c0a4\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/system-status/index.js\":\"766a479ec04c1a57\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/system-status/model.js\":\"e17d9a028ce62671\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/system-status/queueCounts.js\":\"66c3cab18e30b34e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/system-status/rejectedHelpers.js\":\"c4159e128d87fbb3\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/system-status/rematerializeAction.js\":\"890176a96438f74d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/system-status/useHysteresis.js\":\"2799ed55b7a4d7b4\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/ColumnHeaders.js\":\"3e9cc91142da1aed\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/QueryUi.js\":\"6131924a5d7219f7\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/TableLayout.js\":\"20d17e58f99f0dc6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/actions.js\":\"52826e20d6192085\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/cellEdits.js\":\"bf73b0285b4ab787\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/childrenViews.js\":\"e60c8e5ea3f83a00\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/columns.js\":\"75223990461d3fc1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/controller.js\":\"375ec1ad683c6a3d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/convert.js\":\"e7533808ebf30944\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/dataExtension.js\":\"3f841e3a6d1f7afb\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/index.js\":\"885a513ad6941c0b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/keys.js\":\"0f9a057c21a3aa6f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/model.js\":\"32fd4644fdc72ab3\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/query/QueryText.js\":\"ad0e1374b333120e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/query/backfill.js\":\"d1ebac9c61bab81d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/query/completion.js\":\"7c026757504217d0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/query/format.js\":\"40bd166a30d43823\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/query/parse.js\":\"b0583411fb098ade\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/query/queryValue.js\":\"13ff1b2062206f34\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/query/registrations.js\":\"c5baf92c8b1b7f29\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/query/source.js\":\"aec912a16a179d9b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/registry.js\":\"658b70e028e38f5d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/rowGutter.js\":\"11ff343d6f333024\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/rowVerbs.js\":\"1e89fe9b4ecf674b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/schema.js\":\"3f4757b79950a389\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/sort.js\":\"6bdc4746460429f9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/theme-toggle/effect.js\":\"4fe5c0cf78c463b8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/theme-toggle/index.js\":\"a4b9657e6e590fae\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/theme-toggle/theme.js\":\"75b52dee29a36134\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/todo/actions.js\":\"2b8b62907ef073e3\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/todo/dataExtension.js\":\"a2b79d50b87de527\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/todo/index.js\":\"c0b429bec3bae078\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/todo/schema.js\":\"449761b624117310\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/touch-selection/TouchSelectionLayer.js\":\"a2af6e157c196336\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/touch-selection/actions.js\":\"a88f30a118c5350a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/touch-selection/defaultItems.js\":\"23cdf72f0b214ac3\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/touch-selection/facet.js\":\"8fbb5b5e779228e0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/touch-selection/holdRecognizer.js\":\"be349eb4b0721cd9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/touch-selection/index.js\":\"dda2513411ac49cc\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/update-indicator/UpdateIndicator.js\":\"7f3b55cefb375e95\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/update-indicator/index.js\":\"c2bbab26549c108e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/update-indicator/loadTimes.js\":\"bde2cee798351e20\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/video-player/VideoNotesRenderer.js\":\"cdf518419bdd2632\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/video-player/VideoPlayerRenderer.js\":\"019b5a8dea544a4f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/video-player/VideoTimeStamp.js\":\"40963791b5360364\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/video-player/actions.js\":\"2cf4ff619084c4fc\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/video-player/index.js\":\"3de6e2e739527b33\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/video-player/markdown.js\":\"f1c0b7001ef35778\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/video-player/notes.js\":\"1e2b336c3f74a88e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/video-player/registry.js\":\"69616a65f8dbc523\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/video-player/remark-timestamps.js\":\"2d75f911214ada7a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/video-player/view.js\":\"78b675d7e0e8ac3b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/vim-link-hints/LinkHints.js\":\"829ce718296e841b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/vim-link-hints/index.js\":\"5e4fd709d6d835a8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/vim-link-hints/model.js\":\"3d137ecaac6d9d4d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/vim-link-hints/settings.js\":\"3646d7dba83e5ec3\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/vim-normal-mode/actions.js\":\"78f824b3bde7ba5f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/vim-normal-mode/index.js\":\"53d440575e40c4d4\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/vim-normal-mode/interactions.js\":\"dc5c1548a330888a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/workspace-header/index.js\":\"2ac3c3e838354bb8\",\"/knowledge-medium/pr-preview/pr-1944/src/registerServiceWorker.js\":\"429aa07bf7f5548c\",\"/knowledge-medium/pr-preview/pr-1944/src/requestPersistentStorage.js\":\"fa62531a2bf565d9\",\"/knowledge-medium/pr-preview/pr-1944/src/services/authRequestDeadline.js\":\"e2626bc4daafacb5\",\"/knowledge-medium/pr-preview/pr-1944/src/services/authStorage.js\":\"57cef373aae57daa\",\"/knowledge-medium/pr-preview/pr-1944/src/services/powersync.js\":\"03b178482f0bbed0\",\"/knowledge-medium/pr-preview/pr-1944/src/services/supabase.js\":\"82b03e205080871e\",\"/knowledge-medium/pr-preview/pr-1944/src/services/uploadErrorClassifier.js\":\"7800c67a4b62fa38\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/ActiveContexts.js\":\"c77452b449ce262c\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/HotkeyReconciler.js\":\"86ac0ca83bfe0839\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/WipeLocalDataDialog.js\":\"9379e52c695c6e2f\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/actionDispatch.js\":\"00d44e7d635dec53\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/actionKeyHints.js\":\"dd31e97933f13034\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/actionRefItems.js\":\"3d082964a4edfdbd\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/applyKeybindingOverrides.js\":\"d85cdae77dc31c72\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/blockActions.js\":\"83b14f341a63f5f0\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/blockMergeGesture.js\":\"69ac460873025003\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/canonicalizeChord.js\":\"3e580178fef40e60\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/defaultContexts.js\":\"2f951da9d24881c3\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/defaultShortcuts.js\":\"430211b6feeb3dee\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/effectiveActions.js\":\"06fee8b6f81d7670\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/formatChord.js\":\"c609be25636b2f65\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/gestureAction.js\":\"68668ff37678a024\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/gestureBinding.js\":\"f1af1d0b62779bb4\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/holdRegistry.js\":\"caaa5d08f41f84b7\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/keybindingConflicts.js\":\"4cce1fbdbb42150e\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/keybindingOverrides.js\":\"4555566b6bef7959\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/pointerAction.js\":\"83e493a250cfffac\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/resolve.js\":\"2d66855a4e4f12e6\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/runAction.js\":\"e2eec060df43b89b\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/sequenceMatcher.js\":\"1a4c670085eb5327\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/types.js\":\"e806d61bbe6fb53a\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/useActionContext.js\":\"3e6ef5823aca8290\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/useActionDiscovery.js\":\"d4907c02cfc3e44b\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/utils.js\":\"73b374225557a7e3\",\"/knowledge-medium/pr-preview/pr-1944/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1944/src/sw/bootStore.js\":\"99656e165d039bf1\",\"/knowledge-medium/pr-preview/pr-1944/src/sw/previewDatabases.js\":\"8d6877795c12c02e\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/byteTransform.js\":\"bf17184f14277453\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/attachmentCleaner.js\":\"92986e78229847b8\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/bundle/attachmentParts.js\":\"e053b0282e338d5e\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/bundle/bundleParts.js\":\"1d8ae004c3a6e4d7\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/bundle/bundleRecord.js\":\"f8819a996aebcb4c\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/bundle/manifest.js\":\"dc6a1f8b1c59830c\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/bundle/takeBundle.js\":\"572ecf790fa0a8fe\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/bundle/verifyBundle.js\":\"901d83fc87366c64\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/cleaningStage.js\":\"784b378ad8bb2ca9\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/conversionKey.js\":\"59360f9e7b31cd27\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/conversionServer.js\":\"9870212043cde71d\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/flip.js\":\"c6d0ef60ac023bc7\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/flipAttempts.js\":\"58998964e906961b\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/pages.js\":\"04d3de9c7f016560\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/preflight.js\":\"135e7368577904ec\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/reseal.js\":\"d7db9b0699e8c20f\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/runConversion.js\":\"8d9dada68dc1ac9f\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/runLock.js\":\"7c6b3b9df67d73d0\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/sealing.js\":\"dd48bf58a297f83e\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/sealingStage.js\":\"3893c7ab2773e596\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/stage.js\":\"03ad6622075305c2\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/verifyReseal.js\":\"573423e5cde3d1f3\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/crypto/aad.js\":\"6e141c2c35d23356\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/crypto/aead.js\":\"d0f3a5d649fd543a\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/crypto/base32.js\":\"42477b3d4177f284\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/crypto/base64url.js\":\"f1aab65d429bd6e4\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/crypto/binaryEnvelope.js\":\"39ac25e595bcaa73\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/crypto/byteAead.js\":\"e11f02fb3b11eee6\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/crypto/canary.js\":\"d6ed1014443d6f3d\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/crypto/contentHash.js\":\"7037ad36602bcb5e\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/crypto/contentKey.js\":\"86c0c4b1cbd36a35\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/crypto/derivedIdNamespace.js\":\"0349c152a6e02bd1\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/crypto/envelope.js\":\"900e64fa79c4b314\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/crypto/hex.js\":\"163c01a1082902a4\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/crypto/sha256Hex.js\":\"4913f267dbe53816\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/crypto/workspaceKey.js\":\"5040229fff60c165\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/keys/conversionState.js\":\"9c4aeaef4cce51e6\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/keys/flows/createEncryptedWorkspace.js\":\"1feffc00ee6a9aca\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/keys/flows/pastedKey.js\":\"babee52b498ed69a\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"463db55ed9eece90\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/keys/flows/upgradeWorkspacePin.js\":\"e147089923d9648c\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/keys/keyStore.js\":\"245e489295898e47\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/keys/mintWorkspaceKey.js\":\"30f9e520a7e74440\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/keys/modePin.js\":\"8ccca22c21898ced\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/keys/openWorkspaceKeys.js\":\"dacc9b41b65a4c8c\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/keys/resolveWorkspaceEntry.js\":\"e2400f52c89306d6\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/keys/resolver.js\":\"6e55b670d4a686b8\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/keys/workspaceAccess.js\":\"6b1c512c72711b34\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/transform.js\":\"984aefdd7b294d61\",\"/knowledge-medium/pr-preview/pr-1944/src/themeBootDefaults.js\":\"e6b19b8a84f50065\",\"/knowledge-medium/pr-preview/pr-1944/src/types.js\":\"fa5f14f34e8fda65\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/ClientLocalSettings.js\":\"ae9bc13933f244ef\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/abortableSleep.js\":\"51491728a5de7fb0\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/array.js\":\"9502fd894290dbf3\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/backlinkAutocomplete.js\":\"8e46b5e5c2b0fba5\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/blockCrumbs.js\":\"1debc2033ba091e7\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/blockrefAutocomplete.js\":\"2c062dd77d3bd055\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/cadencedIdleJob.js\":\"a88456ef9f55c6af\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/callbackSet.js\":\"65744ea0052ce97f\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/clientId.js\":\"c89e7dbb6e0d4a79\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/codemirror.js\":\"abe0c9ea914fc672\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/codemirrorCompletion.js\":\"e6ed2f8a0e6faef2\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/copy.js\":\"107aef4e42bde7d9\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/dailyPage.js\":\"b9429562e2f90f7c\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/dbForensics.js\":\"5391fdb7a998f8f4\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/dbForensicsHooks.js\":\"70332b3de075e998\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/deleteBlockThroughUi.js\":\"af66c3c1735a55e9\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/dialogs.js\":\"1b63d79a8f11eca4\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/dom.js\":\"c0db3a028245d27d\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/downloadBlob.js\":\"91573ce80bc7d9ea\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/drawnWalk.js\":\"e334fc0751648000\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/exportSqliteDb.js\":\"31cce42c5aeebbb2\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/fileSystemAccess.js\":\"602222fd9c100e15\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/flipSlide.js\":\"c1f4c62203028814\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/fnv1a.js\":\"077f140845f7fb96\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/formatBytes.js\":\"8c2842f9c8402aff\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/fuzzyRank.js\":\"6106c2a85214f197\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/idbKeyedStore.js\":\"1f5df7984e3916c5\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/idleCallbackPolyfill.js\":\"97f15e03bf911590\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/keyboardAwareScroll.js\":\"702e07f6fd9235df\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/keyboardViewport.js\":\"225f2d957d9b8102\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/lastWorkspace.js\":\"767f1c9ef99887ab\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/layoutColumns.js\":\"a0cebaac484814e6\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/layoutSessionDom.js\":\"a6225f7b9be0ac64\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/layoutSessionId.js\":\"f8c02784e2d3b49c\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/linkClickGestures.js\":\"ff6657c54fb01482\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/linkTargetAutocomplete.js\":\"60e1b11e1e826465\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/localDbCorruption.js\":\"c383189b44a8178d\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/localDbRecovery.js\":\"557bc28a2d273a7a\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/markdownParser.js\":\"0747d1f9d09b7857\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/memoize.js\":\"59eb36c03d233592\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/nameFieldCommit.js\":\"2abd9aa6a3990fd6\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/nameList.js\":\"4d9af41a2bc766d8\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/navigation.js\":\"3b2d1957c12f2202\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/omnilinerNamespace.js\":\"a7b3de9b0e63bbf2\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/opfsPageScan.js\":\"d85d783d581e8b37\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/panelClearance.js\":\"520790189f9efdfb\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/panelHistory.js\":\"98b21b335b749078\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/panelLanes.js\":\"17c7390f2150e383\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/panelLayoutProjection.js\":\"9410ec048bc1ea07\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/panelScrollAnchor.js\":\"98201655371ca927\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/panelUrlFlags.js\":\"dbe88ac32ad29e72\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/platform.js\":\"637ede55215680f8\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/pluralize.js\":\"fde7ff7a84f47088\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/propertyCreation.js\":\"e6a591ea42f0f7b6\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/propertyNavigation.js\":\"2f1dcf7994390acc\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/propertyValueContext.js\":\"36e2e1e48776cf24\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/react.js\":\"2b70140338bd8ede\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/relativeDate.js\":\"3f146002de91c825\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/relativeTime.js\":\"e89501ee815bb4c9\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/renderScope.js\":\"15618cb98ac78399\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/resolvedThenable.js\":\"9d34699c2cab6b4f\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/routing.js\":\"7899b16bc1b43b75\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/safeMode.js\":\"923859e0afbc7a6b\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/scheduleIdle.js\":\"aa44b3639d1914c9\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/screenWakeLock.js\":\"19ff85d9150a7eb5\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/selection.js\":\"8d5f0a972bbcd305\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/softKeyboardGrab.js\":\"7266539c1a0f371d\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/startupTimeline.js\":\"9adcc3f6a8356163\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/state.js\":\"aa541f874996b824\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/string.js\":\"5151bd95e464a3df\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/surfaceZoom.js\":\"165bd46d67e88994\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/time.js\":\"5c2465eaea26285a\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/toast.js\":\"a0ca61d46cf8b416\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/toggleStore.js\":\"3860d24e10e1b9d9\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/untilStopped.js\":\"4effa64108cb68fe\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/userActivity.js\":\"04cf93307e9d2c2b\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/viewTransition.js\":\"c841e4c74e9f4b69\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/viewport.js\":\"8f7a7d808032c472\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/webLock.js\":\"b19721908c0bd6aa\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/workspaceRecovery.js\":\"4b78acfc115d4383\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/workspaceSnapshotStore.js\":\"28e27fa6a8266c0b\",\"/knowledge-medium/pr-preview/pr-1944/src/vendor/react-compiler-runtime.js\":\"c851aa4e03116bd9\",\"/knowledge-medium/pr-preview/pr-1944/src/vendor/react-dom-client.js\":\"7378582dff0eff3f\",\"/knowledge-medium/pr-preview/pr-1944/src/vendor/react-dom-server-edge.js\":\"4449a962fbf61a88\",\"/knowledge-medium/pr-preview/pr-1944/src/vendor/react-dom-server.js\":\"2068ebddeb8fa545\",\"/knowledge-medium/pr-preview/pr-1944/src/vendor/react-dom-static-edge.js\":\"c3310684402c8487\",\"/knowledge-medium/pr-preview/pr-1944/src/vendor/react-dom-static.js\":\"06ec8d6102763420\",\"/knowledge-medium/pr-preview/pr-1944/src/vendor/react-dom-test-utils.js\":\"0f948e08a4d44b33\",\"/knowledge-medium/pr-preview/pr-1944/src/vendor/react-dom.js\":\"e30bcc58266e18d4\",\"/knowledge-medium/pr-preview/pr-1944/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1944/src/vendor/react-jsx-runtime.js\":\"e21a0bade1149dce\",\"/knowledge-medium/pr-preview/pr-1944/src/vendor/react.js\":\"42b8b145c13e8d5a\",\"/knowledge-medium/pr-preview/pr-1944/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1944/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1944/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

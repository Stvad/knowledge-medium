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
		buildId: "7c80a18a3493-97e74f56",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1944/\":\"6c82a5fc683be2e2\",\"/knowledge-medium/pr-preview/pr-1944/index.html\":\"6c82a5fc683be2e2\",\"/knowledge-medium/pr-preview/pr-1944/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1944/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1944/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1944/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1944/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1944/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1944/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1944/assets/FacadeVFS-CVepqer_.js\":\"7cd16df454f4f959\",\"/knowledge-medium/pr-preview/pr-1944/assets/OPFSCoopSyncVFS-l4ztl7vg.js\":\"574b78c0f1abc9a3\",\"/knowledge-medium/pr-preview/pr-1944/assets/OPFSWriteAheadVFS-CxatCtoH.js\":\"df9afc2e2266c02c\",\"/knowledge-medium/pr-preview/pr-1944/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1944/assets/wa-sqlite-CnSyKa_E.js\":\"7b842390d2d30390\",\"/knowledge-medium/pr-preview/pr-1944/assets/wa-sqlite-async-B-1xGSyI.js\":\"10c9a0184c6c3d3d\",\"/knowledge-medium/pr-preview/pr-1944/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1944/assets/worker-CXpNjeqC.js\":\"a9a3f2e03ec4f935\",\"/knowledge-medium/pr-preview/pr-1944/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1944/chunks/app-D8J_FiMQ.js\":\"aa12b98ff9a2914e\",\"/knowledge-medium/pr-preview/pr-1944/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1944/index.js\":\"dd7817b48548bd8e\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1944/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1944/assets/AccessHandlePoolVFS-DLUVkiGe.js\":\"6e1c234e3b91bc2c\",\"/knowledge-medium/pr-preview/pr-1944/assets/IDBBatchAtomicVFS-DPF_dUvs.js\":\"e1b6f87cd1293a11\",\"/knowledge-medium/pr-preview/pr-1944/assets/MemoryVFS-Cn7Cd9OM.js\":\"28a5d7aaf712eea7\",\"/knowledge-medium/pr-preview/pr-1944/assets/SimpleOpfsFileSystem-CCeq5ZCt.js\":\"572937332b866c1c\",\"/knowledge-medium/pr-preview/pr-1944/assets/mc-wa-sqlite-CIevTGOD.js\":\"23415eadc7478668\",\"/knowledge-medium/pr-preview/pr-1944/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1944/assets/mc-wa-sqlite-async-CnMwQs17.js\":\"111194f127666a5d\",\"/knowledge-medium/pr-preview/pr-1944/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1944/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1944/chunks/AccessHandlePoolVFS-DTqNpmAa.js\":\"b5ece7c2aaeedb4a\",\"/knowledge-medium/pr-preview/pr-1944/chunks/FacadeVFS-B7RYxqmk.js\":\"a3fad7d0feb4e66a\",\"/knowledge-medium/pr-preview/pr-1944/chunks/IDBBatchAtomicVFS-Bz7vQODl.js\":\"b9670a77febf085f\",\"/knowledge-medium/pr-preview/pr-1944/chunks/MemoryVFS-Bj7deXUR.js\":\"53a2c56beac3861b\",\"/knowledge-medium/pr-preview/pr-1944/chunks/OPFSCoopSyncVFS-CRQ6mU7z.js\":\"65bf01b497ab6366\",\"/knowledge-medium/pr-preview/pr-1944/chunks/OPFSWriteAheadVFS-CODF3dlx.js\":\"780d750c829cf30b\",\"/knowledge-medium/pr-preview/pr-1944/chunks/Preview-BXFPDHcw.js\":\"f3810c86ccc4f46b\",\"/knowledge-medium/pr-preview/pr-1944/chunks/SimpleOpfsFileSystem-QU_HBnKm.js\":\"f5fe84675caac659\",\"/knowledge-medium/pr-preview/pr-1944/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1944/chunks/card-k6Tm9th4.js\":\"0e40d4dbef5d53ef\",\"/knowledge-medium/pr-preview/pr-1944/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1944/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1944/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1944/chunks/dist-DKJcMiG7.js\":\"f1299981a93f41ab\",\"/knowledge-medium/pr-preview/pr-1944/chunks/freezeExtensionImports-m8UVenJe.js\":\"0144cb3dbb1d3e29\",\"/knowledge-medium/pr-preview/pr-1944/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1944/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1944/chunks/mc-wa-sqlite-BCTB3wDy.js\":\"821aaa6c961ff667\",\"/knowledge-medium/pr-preview/pr-1944/chunks/mc-wa-sqlite-async-XqguakzB.js\":\"8a72a228a27719b6\",\"/knowledge-medium/pr-preview/pr-1944/chunks/react-BSKtzzRj.js\":\"c0adb8d8c45e77cf\",\"/knowledge-medium/pr-preview/pr-1944/chunks/react-CLImGOVs.js\":\"5d6832142a94dc2f\",\"/knowledge-medium/pr-preview/pr-1944/chunks/react-CPe2G_Fz.js\":\"0fb6d628faa905c5\",\"/knowledge-medium/pr-preview/pr-1944/chunks/react-CjuMn-x1.js\":\"6da4a44107630d72\",\"/knowledge-medium/pr-preview/pr-1944/chunks/react-CkIzfDov.js\":\"1599b2bcf2c61a71\",\"/knowledge-medium/pr-preview/pr-1944/chunks/react-CzvRaphc.js\":\"6807ea2235122913\",\"/knowledge-medium/pr-preview/pr-1944/chunks/react-NklnWZnU.js\":\"00def7e3daa74a40\",\"/knowledge-medium/pr-preview/pr-1944/chunks/react-dom-server-legacy.browser.production-C2VnLfVN.js\":\"ee369806b45c6960\",\"/knowledge-medium/pr-preview/pr-1944/chunks/react-dom-server.browser.production-1OcdwE-2.js\":\"4b2e265c8ed8f3b9\",\"/knowledge-medium/pr-preview/pr-1944/chunks/react-dom-server.edge.production-BqgDDw9c.js\":\"b159dc35f5b92a0e\",\"/knowledge-medium/pr-preview/pr-1944/chunks/react-mEyWoyc-.js\":\"669fbc99057c5f06\",\"/knowledge-medium/pr-preview/pr-1944/chunks/server.browser-Cb7gYmyu.js\":\"b121c543e52a4311\",\"/knowledge-medium/pr-preview/pr-1944/chunks/textarea-CU4ghOgk.js\":\"28c5651ec881e42b\",\"/knowledge-medium/pr-preview/pr-1944/chunks/ui-DTcleV1P.js\":\"93bdc348df2acf72\",\"/knowledge-medium/pr-preview/pr-1944/chunks/wa-sqlite-BzC90GhP.js\":\"a09ae17921c55326\",\"/knowledge-medium/pr-preview/pr-1944/chunks/wa-sqlite-async-DCFheOJc.js\":\"c78a0ef2d5adceba\",\"/knowledge-medium/pr-preview/pr-1944/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1944/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1944/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1944/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1944/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1944/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1944/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1944/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1944/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1944/src/App.js\":\"7ae5fd58952a558c\",\"/knowledge-medium/pr-preview/pr-1944/src/appUpdate.js\":\"cfc5207de932d6cc\",\"/knowledge-medium/pr-preview/pr-1944/src/appVersion.js\":\"7f2ae9265df257cd\",\"/knowledge-medium/pr-preview/pr-1944/src/bootstrap/initialLayout.js\":\"1e619e9ce5a5942b\",\"/knowledge-medium/pr-preview/pr-1944/src/bootstrap/openWorkspaceData.js\":\"38ea19895f75c230\",\"/knowledge-medium/pr-preview/pr-1944/src/bootstrap/resolveWorkspace.js\":\"a7bedcb3a4b60d0b\",\"/knowledge-medium/pr-preview/pr-1944/src/bootstrap/workspaceBootstrap.js\":\"c89ac20fcc20e7da\",\"/knowledge-medium/pr-preview/pr-1944/src/components/BlockComponent.js\":\"2d78fbeda9a338c2\",\"/knowledge-medium/pr-preview/pr-1944/src/components/BlockCrumbs.js\":\"04d2124aa8bd494a\",\"/knowledge-medium/pr-preview/pr-1944/src/components/BlockEditor.js\":\"da9bd6fd04ad6fbb\",\"/knowledge-medium/pr-preview/pr-1944/src/components/BlockLoadingPlaceholder.js\":\"bd6f35d2162e3c65\",\"/knowledge-medium/pr-preview/pr-1944/src/components/BlockProperties.js\":\"a776e55721033df5\",\"/knowledge-medium/pr-preview/pr-1944/src/components/BlockSearchPicker.js\":\"7222fcb14c03ee85\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ConfirmBulkDeleteDialog.js\":\"b9a40975f301f3be\",\"/knowledge-medium/pr-preview/pr-1944/src/components/DividerHandle.js\":\"616534ee903ad88e\",\"/knowledge-medium/pr-preview/pr-1944/src/components/DraftEditor.js\":\"858490b3293ea519\",\"/knowledge-medium/pr-preview/pr-1944/src/components/GutterPill.js\":\"0069b62988e3d260\",\"/knowledge-medium/pr-preview/pr-1944/src/components/Header.js\":\"bd22eb964745637e\",\"/knowledge-medium/pr-preview/pr-1944/src/components/LazyBlockComponent.js\":\"76548b5c95ae3892\",\"/knowledge-medium/pr-preview/pr-1944/src/components/Login.js\":\"5068d8d80eaa9788\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ZoomableSurface.js\":\"8d8481b28c9c5b26\",\"/knowledge-medium/pr-preview/pr-1944/src/components/editModeKeepalive.js\":\"eaa4ab50594f796e\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyDisplay/PropertyDisplayScope.js\":\"97b05eb45234f151\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"bf2abe14fb9d4646\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyEditors/RefPropertyEditor.js\":\"c5ba6db3cc3cfb29\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyEditors/RefTargetTypePicker.js\":\"b34a6bc5d72057c9\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyEditors/SelectPropertyEditor.js\":\"c166e24fd9f50e24\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyEditors/TypesPropertyEditor.js\":\"78f2e51209d3d9de\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyEditors/defaults.js\":\"d162d4c764c5d57d\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyEditors/kernelValuePresets.js\":\"8117f457a3f39fba\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyEditors/selectablePresets.js\":\"cba69c69404415b3\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyEditors/typesPropertyUi.js\":\"12608fcd49ed7e5c\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyPanel/AddPropertyForm.js\":\"1933352c339cfd09\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyPanel/PropertyPicker.js\":\"718dbd1c6e04e05d\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyPanel/PropertyRow.js\":\"9a5d90c971dbb76c\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyPanel/Rows.js\":\"6a6ecc45a5d875c9\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyPanel/actions.js\":\"ae15af6ee1a2fe09\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyPanel/declarationOnly.js\":\"0b1909a93c598143\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyPanel/layout.js\":\"6038fa52ddac48b3\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyPanel/model.js\":\"9f6fda14a97bf392\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyPanel/shapeUi.js\":\"5e9abf26f30ad5cf\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyPanel/shapes.js\":\"7909cd6e9483109c\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyPanel/usePropertyEditingActivation.js\":\"13cacb6a6252e40c\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyPanel/visibility.js\":\"5c673a0f5e03116e\",\"/knowledge-medium/pr-preview/pr-1944/src/components/propertyPanelSections.js\":\"38c096a7b3dbdcb9\",\"/knowledge-medium/pr-preview/pr-1944/src/components/references/BlockEmbed.js\":\"0c56f093e21e284b\",\"/knowledge-medium/pr-preview/pr-1944/src/components/references/BlockLink.js\":\"376ecb444c73ac02\",\"/knowledge-medium/pr-preview/pr-1944/src/components/references/BlockRef.js\":\"1ecabea400435ee6\",\"/knowledge-medium/pr-preview/pr-1944/src/components/references/CompactReferenceLink.js\":\"235f56e41b31506d\",\"/knowledge-medium/pr-preview/pr-1944/src/components/references/ReferenceLink.js\":\"9ebb0ad1d5f1da7c\",\"/knowledge-medium/pr-preview/pr-1944/src/components/references/cycleGuard.js\":\"89c6d96ddead3cf8\",\"/knowledge-medium/pr-preview/pr-1944/src/components/references/cycleGuardContext.js\":\"b3dbd7cfcbb4db69\",\"/knowledge-medium/pr-preview/pr-1944/src/components/references/linkInteraction.js\":\"83537efb36ae1e3b\",\"/knowledge-medium/pr-preview/pr-1944/src/components/references/referenceLayout.js\":\"b9afe51ed30e96e1\",\"/knowledge-medium/pr-preview/pr-1944/src/components/references/useBlockRefAncestors.js\":\"35df6d20969c18cb\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/BlockGutter.js\":\"fda00392515cbeca\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/BlockInfoDialog.js\":\"7276c3c44ecd3f7c\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/BlockReadText.js\":\"79d1a6ef9ac57bc6\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/BlockTypeBlockRenderer.js\":\"ad858460bbd09940\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/BulletHoverCard.js\":\"22c4a2b93bc67856\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/CodeMirrorContentRenderer.js\":\"4277f347d9476e25\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"2cdea37ebb75a896\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/ColumnResizeHandles.js\":\"c4db012bb17c9e6d\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"3361525377be6eae\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/DefaultBlockRenderer.js\":\"337931f30e1cdd8b\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/LayoutRenderer.js\":\"44a4c7b5cc8dc4c2\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/MarkdownContentRenderer.js\":\"9eca7ba7012bb172\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/MissingDataRenderer.js\":\"c8864a406961ad38\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/PanelRenderer.js\":\"edb3c3f1d3177303\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/PropertySchemaBlockRenderer.js\":\"86f252adda07417a\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/TopLevelRenderer.js\":\"2c7ac7df84e7d6f6\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/blockGutterMode.js\":\"df94052d5c50b29d\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/blockTitleText.js\":\"20134d0f2c6fe7b8\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/fieldCreationKeydown.js\":\"06ab6fd11c810f67\",\"/knowledge-medium/pr-preview/pr-1944/src/components/renderer/layoutRootContext.js\":\"2503173cc1556360\",\"/knowledge-medium/pr-preview/pr-1944/src/components/typeChip/TypeChip.js\":\"4e1a860990c9bba8\",\"/knowledge-medium/pr-preview/pr-1944/src/components/typeChip/chipStyle.js\":\"6d56050c154c36b6\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/anchored-floating.js\":\"695ea0e6be069094\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/button.js\":\"f5254e783efe664d\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/card.js\":\"ca2c61b720be6afb\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/checkbox.js\":\"75c6fbcb35e5129b\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/collapsible.js\":\"4215960a6b854e10\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/command.js\":\"5d182f1c36c4bbf8\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/context-menu.js\":\"cfa4c0137bfbc61b\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/dialog.js\":\"d9043bbf46a77aec\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/dropdown-menu.js\":\"042b752bf2b1158b\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/floating-listbox.js\":\"264225f6a4c20850\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/index.js\":\"9e66bbe8794eef0a\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/input.js\":\"e62b32a4a3c72cf7\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/kbd.js\":\"9a1633338ec4a5e7\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/label.js\":\"776a9f5d7c8f1f03\",\"/knowledge-medium/pr-preview/pr-1944/src/components/ui/textarea.js\":\"9c0d87371bfbc533\",\"/knowledge-medium/pr-preview/pr-1944/src/components/useEditModeYieldKeepalive.js\":\"da481f355e392663\",\"/knowledge-medium/pr-preview/pr-1944/src/components/util/BootFallback.js\":\"7eb6b575c6cf2be3\",\"/knowledge-medium/pr-preview/pr-1944/src/components/util/FocusedRowLazyMount.js\":\"4b36f7f9143f3aa7\",\"/knowledge-medium/pr-preview/pr-1944/src/components/util/LazyViewportMount.js\":\"85605bb1373e67d0\",\"/knowledge-medium/pr-preview/pr-1944/src/components/util/LocalDbCorruptionFallback.js\":\"2b8e09856a7d5567\",\"/knowledge-medium/pr-preview/pr-1944/src/components/util/error.js\":\"1ce5f2510240b939\",\"/knowledge-medium/pr-preview/pr-1944/src/components/util/lazyMountRegistry.js\":\"1ac0440b7b0ad325\",\"/knowledge-medium/pr-preview/pr-1944/src/components/util/suspense.js\":\"220ba09372d3ccb3\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/CreateWorkspaceDialog.js\":\"297d29f0b3c73ff6\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/PendingInvitations.js\":\"42d3950e8b6d8a10\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/SyncProgress.js\":\"00a8e82f8f85ec8c\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/UnlockProgress.js\":\"806d3084c795a77b\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/WorkspaceKeyGate.js\":\"8b08360b449cbac5\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/WorkspaceSettingsDialog.js\":\"005254afab6c79d5\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/WorkspaceSwitcher.js\":\"c59b1476d855ce48\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/WorkspaceSyncGate.js\":\"51b90eb6ae5cd6c8\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/conversion/ConversionFlow.js\":\"cc005e3db3929802\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/conversion/ConversionFlowHost.js\":\"da4fc13afd41e267\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/conversion/EncryptionSection.js\":\"ec0ec95ffd09ebda\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/conversion/attachmentPrompts.js\":\"7ee8a001ba292404\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/conversion/bundleFolderPrompts.js\":\"cda63087400f567e\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/conversion/conversionFlowDeps.js\":\"433ba78aa4a4dc05\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/conversion/conversionFlowStore.js\":\"309daade58aef613\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/conversion/flowUi.js\":\"acdbaca81a0c9678\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/conversion/useConversionRun.js\":\"3780ff1a450e41cc\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/keyUi.js\":\"4aa605346dae244a\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/useCloseOnKeyLoss.js\":\"7f14e9cf32e5d5c4\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/useCloseOnServerE2ee.js\":\"24b2d6d7e7a4d9d0\",\"/knowledge-medium/pr-preview/pr-1944/src/components/workspace/workspaceUnlocked.js\":\"72b9c5fdedac4cf8\",\"/knowledge-medium/pr-preview/pr-1944/src/context/backgroundSubtree.js\":\"4c84b956021c71b4\",\"/knowledge-medium/pr-preview/pr-1944/src/context/block.js\":\"2e7eb5b009ebf6c1\",\"/knowledge-medium/pr-preview/pr-1944/src/context/layoutWsContext.js\":\"95e9b4842801bca1\",\"/knowledge-medium/pr-preview/pr-1944/src/context/propertyDisplay.js\":\"dcb9d3bff0fb90bc\",\"/knowledge-medium/pr-preview/pr-1944/src/context/repo.js\":\"326ceae85099800b\",\"/knowledge-medium/pr-preview/pr-1944/src/data/aliasClaim.js\":\"f7b02a89a2a2460d\",\"/knowledge-medium/pr-preview/pr-1944/src/data/aliasSeatNamespace.js\":\"ac24661eef7c8c28\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/blockData.js\":\"de738732f0457ff0\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/blockType.js\":\"3a15bda55f644598\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/changeScope.js\":\"c8f0d329139b3271\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/codecs.js\":\"8ebbd77930d7bba5\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/derivedData.js\":\"791822099129c8cc\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/errors.js\":\"48575758074be5c8\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/events.js\":\"9fa23f754ce31c45\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/handle.js\":\"918bc72c9c695ef9\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/index.js\":\"5c5b8df9ae008a8a\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/mutator.js\":\"947ffec37381dde6\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/processor.js\":\"3ab0cc26cdaef4f1\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/propertySchema.js\":\"0278df58d0626630\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/query.js\":\"1584af0f324bcb3d\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/sameTxProcessor.js\":\"d4c85336955c6a56\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/schema.js\":\"918bc72c9c695ef9\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/tx.js\":\"918bc72c9c695ef9\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/typedBlockQuery.js\":\"f2774e5518c32ae0\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/user.js\":\"bfc86ae465b617fb\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/valuePresetCore.js\":\"1d79fd523d1aa3b1\",\"/knowledge-medium/pr-preview/pr-1944/src/data/api/valuePresets.js\":\"21f86bf34b132bc2\",\"/knowledge-medium/pr-preview/pr-1944/src/data/attachmentCleanerIOVerb.js\":\"c674b0bfc98d9fe4\",\"/knowledge-medium/pr-preview/pr-1944/src/data/block.js\":\"66f1bd333be5aa8d\",\"/knowledge-medium/pr-preview/pr-1944/src/data/blockCache.js\":\"ce2fee67d67862ac\",\"/knowledge-medium/pr-preview/pr-1944/src/data/blockId.js\":\"d1d42960e8f72bf5\",\"/knowledge-medium/pr-preview/pr-1944/src/data/blockLiveness.js\":\"82dcafd5943d410c\",\"/knowledge-medium/pr-preview/pr-1944/src/data/blockMerge.js\":\"f152d4e8eccfcb0a\",\"/knowledge-medium/pr-preview/pr-1944/src/data/blockSchema.js\":\"ee9d51b8e192f808\",\"/knowledge-medium/pr-preview/pr-1944/src/data/blockTypeLookup.js\":\"1fc56c6678ceab21\",\"/knowledge-medium/pr-preview/pr-1944/src/data/blockTypes.js\":\"bf325deebe54aca7\",\"/knowledge-medium/pr-preview/pr-1944/src/data/childrenView.js\":\"b4305bda19b4c03d\",\"/knowledge-medium/pr-preview/pr-1944/src/data/clientContext.js\":\"da1338ac2899a2b5\",\"/knowledge-medium/pr-preview/pr-1944/src/data/dbFileSiblings.js\":\"8048235a3c2ddef3\",\"/knowledge-medium/pr-preview/pr-1944/src/data/definitionSeeds.js\":\"f5676c19af98c3aa\",\"/knowledge-medium/pr-preview/pr-1944/src/data/derivedIds.js\":\"d4f799cd126e4e66\",\"/knowledge-medium/pr-preview/pr-1944/src/data/drawnSubtree.js\":\"6f1e091da2fd49c2\",\"/knowledge-medium/pr-preview/pr-1944/src/data/facetBridge.js\":\"b60e61eeb2d276e3\",\"/knowledge-medium/pr-preview/pr-1944/src/data/facets.js\":\"448b58006f365bcb\",\"/knowledge-medium/pr-preview/pr-1944/src/data/globalState.js\":\"41768fcdeedcfb3d\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/aliasClaimRederiveProcessor.js\":\"18c793d5296922a9\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/ancestorBatch.js\":\"5571f975aadd5c54\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/blockTypeTypeifyProcessor.js\":\"fe27217cb2042fc2\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/clientSchema.js\":\"0af48dca7bd8de53\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/commitPipeline.js\":\"926c752135517c90\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/devAssertions.js\":\"e65adec3ba4e1ba7\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/firstSync.js\":\"5c9e71d6ea0f3c34\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/freshInitialLoad.js\":\"ade065f1aa6f4442\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/graphBackfillClaim.js\":\"e99c74497cea812e\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/handleStore.js\":\"931b800ecfa86045\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/idleMarkerJobs.js\":\"42188bbfc54ef7b3\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/initialDownload.js\":\"3c8f7902278af5c6\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/initializeClientDatabase.js\":\"b3ce3fc2c39b9ce6\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/jsonCanonical.js\":\"8f14c6c37b6e78c7\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/kernelInvalidation.js\":\"e8d6e77caa1a571c\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/kernelProcessors.js\":\"c7d50a94ce20deb6\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/kernelQueries.js\":\"31d764bcc035d1cb\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/mergeTypeMembershipProcessor.js\":\"699eafdb24485290\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/normalizeReferencesProcessor.js\":\"90fb7e5f7eecc5c0\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/poolInstrumentation.js\":\"8321072993c64510\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/processorRunner.js\":\"69de00ac696200f2\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/propertyCellBackfill.js\":\"839bd1bc936953a9\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/propertyChildMint.js\":\"01153bc76982dfc5\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/propertyChildrenProcessor.js\":\"f8c855837cd0b9e7\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/propertyDefinitionChangeProcessor.js\":\"f35f265446dc67c2\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/propertyDefinitionSynthesis.js\":\"678acc1568ed72a1\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/propertyKeyScan.js\":\"6b04a760bd1f8632\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/propertySchemaResolution.js\":\"e6c0cb0f39f0676b\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/propertyValueEdits.js\":\"2ed192e04cb99b4a\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/raiseProtocol.js\":\"f5773db61ac8bafd\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/readBatch.js\":\"6ef236a5038a43be\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/readerCatchUp.js\":\"4ef5d084fbfec58d\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/refProjection.js\":\"1a1556b2c6fd1e32\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/referenceTargetLookups.js\":\"ed229e0af9d19b13\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/referenceTargetProcessor.js\":\"594a419a4db11ca8\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/replayMerge.js\":\"7116576a61f7abb4\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/sqlBinds.js\":\"5efa7d15a00759a4\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"7e00d2a54353a714\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/syncObserver/arrivalProcessors.js\":\"90f1cae6bced7498\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/syncObserver/invalidate.js\":\"e2c469e97a573992\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/syncObserver/materialize.js\":\"d36f8871f098872b\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/syncObserver/observer.js\":\"843c8c8fbe678726\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/syncObserver/reconcile.js\":\"8e9f7eb910689875\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/timingMetrics.js\":\"ed4a86621933d030\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/treeQueries.js\":\"46f80273dd27a49c\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/txEngine.js\":\"a98118a720c3da4f\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/txSnapshots.js\":\"03a4c0690eae7b08\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/typedBlockQuery.js\":\"b5c694cd6bddf106\",\"/knowledge-medium/pr-preview/pr-1944/src/data/internals/undoManager.js\":\"564e67157ef95b35\",\"/knowledge-medium/pr-preview/pr-1944/src/data/invalidation.js\":\"8f49e1fe4dd5a735\",\"/knowledge-medium/pr-preview/pr-1944/src/data/kernelDataExtension.js\":\"6ad5732ebd3ff67d\",\"/knowledge-medium/pr-preview/pr-1944/src/data/kernelPage.js\":\"573307be6e7a1636\",\"/knowledge-medium/pr-preview/pr-1944/src/data/kernelValuePresetCores.js\":\"781f157919051628\",\"/knowledge-medium/pr-preview/pr-1944/src/data/localDbCorruptionSignal.js\":\"8aadc9ca76a536b4\",\"/knowledge-medium/pr-preview/pr-1944/src/data/localDbStorage.js\":\"25c2d466d59ec650\",\"/knowledge-medium/pr-preview/pr-1944/src/data/localDbVfs.js\":\"5fab04e49bc63dea\",\"/knowledge-medium/pr-preview/pr-1944/src/data/localSchema.js\":\"f7a2d599053267c2\",\"/knowledge-medium/pr-preview/pr-1944/src/data/maintenance.js\":\"7906a9d179393176\",\"/knowledge-medium/pr-preview/pr-1944/src/data/mergeProperties.js\":\"ecd70238df9d00aa\",\"/knowledge-medium/pr-preview/pr-1944/src/data/metricsConsoleHook.js\":\"c62d380df9570d0d\",\"/knowledge-medium/pr-preview/pr-1944/src/data/migrationsPage.js\":\"6d57a95f4db0efcf\",\"/knowledge-medium/pr-preview/pr-1944/src/data/mutators.js\":\"825a4f9014870b69\",\"/knowledge-medium/pr-preview/pr-1944/src/data/orderKey.js\":\"24546e02225663b4\",\"/knowledge-medium/pr-preview/pr-1944/src/data/orderKeyPlacement.js\":\"b833c175a771a396\",\"/knowledge-medium/pr-preview/pr-1944/src/data/outlineSurface.js\":\"37a5301c90c14ecf\",\"/knowledge-medium/pr-preview/pr-1944/src/data/pendingEditorContent.js\":\"b47770d8254fd13d\",\"/knowledge-medium/pr-preview/pr-1944/src/data/pendingUploadsSql.js\":\"cc80dcd1375828dc\",\"/knowledge-medium/pr-preview/pr-1944/src/data/pluginStateExtensions.js\":\"15f2e2b798282f69\",\"/knowledge-medium/pr-preview/pr-1944/src/data/powerSyncLogger.js\":\"b65fb75cdee29199\",\"/knowledge-medium/pr-preview/pr-1944/src/data/projectorRuntime.js\":\"1c28e9cc99f73c0b\",\"/knowledge-medium/pr-preview/pr-1944/src/data/properties.js\":\"ab70b818bace2b67\",\"/knowledge-medium/pr-preview/pr-1944/src/data/propertiesPage.js\":\"070e2868c5ea5806\",\"/knowledge-medium/pr-preview/pr-1944/src/data/propertyChildren.js\":\"43964d3916a689a9\",\"/knowledge-medium/pr-preview/pr-1944/src/data/propertyDefinitionFanout.js\":\"d85fdd0d8491dbe4\",\"/knowledge-medium/pr-preview/pr-1944/src/data/propertyDefinitionMetadata.js\":\"fb7ddf31253229fb\",\"/knowledge-medium/pr-preview/pr-1944/src/data/propertyDefinitionRegistry.js\":\"0c0350c12017e031\",\"/knowledge-medium/pr-preview/pr-1944/src/data/propertyDisplayMode.js\":\"b696a601b622794c\",\"/knowledge-medium/pr-preview/pr-1944/src/data/propertyRowCreation.js\":\"b22b1ad1f6547b30\",\"/knowledge-medium/pr-preview/pr-1944/src/data/propertySchemaCreation.js\":\"c8a43326bd03359a\",\"/knowledge-medium/pr-preview/pr-1944/src/data/propertySeeds.js\":\"7af197b97ecda440\",\"/knowledge-medium/pr-preview/pr-1944/src/data/recentsPage.js\":\"0e21101a7ff540d5\",\"/knowledge-medium/pr-preview/pr-1944/src/data/refTargetComparableProperty.js\":\"1634175b2a75d057\",\"/knowledge-medium/pr-preview/pr-1944/src/data/referenceBlock.js\":\"b6452e6584b24c8c\",\"/knowledge-medium/pr-preview/pr-1944/src/data/rejectedUploads.js\":\"333cde64cc16fda7\",\"/knowledge-medium/pr-preview/pr-1944/src/data/releasePowerSyncConnection.js\":\"73871c1d7cc24ef2\",\"/knowledge-medium/pr-preview/pr-1944/src/data/repo.js\":\"322c2fe1a52f838b\",\"/knowledge-medium/pr-preview/pr-1944/src/data/repoProvider.js\":\"6c8c966be6309045\",\"/knowledge-medium/pr-preview/pr-1944/src/data/rowProperty.js\":\"9923e2298de41fb7\",\"/knowledge-medium/pr-preview/pr-1944/src/data/searchFilter.js\":\"683b6373a3c40496\",\"/knowledge-medium/pr-preview/pr-1944/src/data/seedIdentityLedger.js\":\"d247a1cd54a5ec5d\",\"/knowledge-medium/pr-preview/pr-1944/src/data/stateBlocks.js\":\"79f3f5726e07f86e\",\"/knowledge-medium/pr-preview/pr-1944/src/data/structuralEditPolicy.js\":\"9d3a6892deaf7fca\",\"/knowledge-medium/pr-preview/pr-1944/src/data/structuralInsert.js\":\"ed9cc516d8063b2b\",\"/knowledge-medium/pr-preview/pr-1944/src/data/subtreeDelete.js\":\"07834fcee11f7950\",\"/knowledge-medium/pr-preview/pr-1944/src/data/syncStreamLock.js\":\"290e0453f71b8d8c\",\"/knowledge-medium/pr-preview/pr-1944/src/data/syncedTableSqlRecognizer.js\":\"27c0a786ecb8e219\",\"/knowledge-medium/pr-preview/pr-1944/src/data/syncedTableWriteGuard.js\":\"c57e29d852a278be\",\"/knowledge-medium/pr-preview/pr-1944/src/data/targets.js\":\"32bd7dc138274675\",\"/knowledge-medium/pr-preview/pr-1944/src/data/typeColors.js\":\"4314630dd9d58a09\",\"/knowledge-medium/pr-preview/pr-1944/src/data/typeDefinitionMetadata.js\":\"2ec4578a2c72c352\",\"/knowledge-medium/pr-preview/pr-1944/src/data/typeDefinitionRegistry.js\":\"e39ada80c92a24d6\",\"/knowledge-medium/pr-preview/pr-1944/src/data/typeExtraction.js\":\"4f6695bf34441106\",\"/knowledge-medium/pr-preview/pr-1944/src/data/typeInitialValues.js\":\"85b2ff0395d86601\",\"/knowledge-medium/pr-preview/pr-1944/src/data/typePropertyGroups.js\":\"5736029810e9c19f\",\"/knowledge-medium/pr-preview/pr-1944/src/data/typeSeeds.js\":\"ead21a2bfc7dfa60\",\"/knowledge-medium/pr-preview/pr-1944/src/data/typeTagger.js\":\"01403f7db0aa4e96\",\"/knowledge-medium/pr-preview/pr-1944/src/data/typedRecords.js\":\"da0f4e6085271200\",\"/knowledge-medium/pr-preview/pr-1944/src/data/typesPage.js\":\"50c62abfd9d6aac4\",\"/knowledge-medium/pr-preview/pr-1944/src/data/userPrefs.js\":\"42e9583409ccdd34\",\"/knowledge-medium/pr-preview/pr-1944/src/data/userSchemasService.js\":\"689b44788dd9a3f1\",\"/knowledge-medium/pr-preview/pr-1944/src/data/userTypesService.js\":\"02534d58c70c02f2\",\"/knowledge-medium/pr-preview/pr-1944/src/data/valuePresetRegistry.js\":\"4b4808a2a8126af7\",\"/knowledge-medium/pr-preview/pr-1944/src/data/visibleChildren.js\":\"1d7d9f7d6fbcd43d\",\"/knowledge-medium/pr-preview/pr-1944/src/data/workspaceConversion.js\":\"a49c7f82e8d91651\",\"/knowledge-medium/pr-preview/pr-1944/src/data/workspaceFirstSync.js\":\"699b3c0f62703f54\",\"/knowledge-medium/pr-preview/pr-1944/src/data/workspaceIdNamespace.js\":\"d3b690977b848c16\",\"/knowledge-medium/pr-preview/pr-1944/src/data/workspaceSchema.js\":\"093a349ca398579a\",\"/knowledge-medium/pr-preview/pr-1944/src/data/workspaces.js\":\"f5cf024094a52090\",\"/knowledge-medium/pr-preview/pr-1944/src/data/writeAheadLog.js\":\"9e35e2ff62d823a8\",\"/knowledge-medium/pr-preview/pr-1944/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1944/src/editor/BlockPasteShellDecorator.js\":\"01e8fae67f910acc\",\"/knowledge-medium/pr-preview/pr-1944/src/editor/atTrigger.js\":\"d49399a3d2fe65bd\",\"/knowledge-medium/pr-preview/pr-1944/src/editor/autocomplete.js\":\"317c8894db2588ad\",\"/knowledge-medium/pr-preview/pr-1944/src/editor/codeMirrorExtensions.js\":\"2340cf494cc21d1a\",\"/knowledge-medium/pr-preview/pr-1944/src/editor/contentFlush.js\":\"75ea896dd812dea5\",\"/knowledge-medium/pr-preview/pr-1944/src/editor/defaultInteractions.js\":\"bbc6cd68c3935980\",\"/knowledge-medium/pr-preview/pr-1944/src/editor/editSettleSignal.js\":\"32827c7ba47a8b7e\",\"/knowledge-medium/pr-preview/pr-1944/src/editor/insertImage.js\":\"b7fb63994141b35f\",\"/knowledge-medium/pr-preview/pr-1944/src/editor/referenceCompletionRange.js\":\"c7d55433007eace9\",\"/knowledge-medium/pr-preview/pr-1944/src/editor/referenceTargetTypes.js\":\"9c6ba2e19afc32f3\",\"/knowledge-medium/pr-preview/pr-1944/src/editor/syntaxContext.js\":\"a67004fc1142df05\",\"/knowledge-medium/pr-preview/pr-1944/src/editor/triggerMatch.js\":\"797adda2e19fb7ff\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/AppRuntimeProvider.js\":\"aacab777a3c035eb\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/BlockFocusShellDecorator.js\":\"104392c089d9a4fb\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/ExtensionRenderBoundary.js\":\"3f6facd38092b209\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/PanelContentRecovery.js\":\"50f40a094eab975d\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/apiCatalog.js\":\"c5131746be5eb483\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/appRuntimeController.js\":\"9e4572730e5c41ca\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/approveExtensionHere.js\":\"478980610a1cb9ac\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/armedCutAppMount.js\":\"ce3cb9b2d913a65b\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/batchableKeyedStore.js\":\"8224daae6471dee7\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/blockInteraction.js\":\"8d8920a245f334a8\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/blockSelectionAction.js\":\"9b3c6335d5e63314\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/buildApprovalRecord.js\":\"bef190b7cb5837fe\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/compileExtensionModule.js\":\"bb8eb05ddec413ba\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/compiledModuleCache.js\":\"8832592a4cabbcf5\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/continuousGestures.js\":\"41f7d3281b202b1d\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/core.js\":\"929803fd4c11c349\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/defaultRenderers.js\":\"643466ba7ad4b667\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/definitionFanoutAppMount.js\":\"ac1b54bfb5cc5a2b\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/dialogAppMount.js\":\"44a7f718d890fe6f\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/dynamicExtensionSeeds.js\":\"0203240d4dfd6085\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/dynamicExtensions.js\":\"49be1bf797a307ab\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/exampleExtensions.js\":\"0aebfc7f8c25ea0d\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/extensionApprovalStatus.js\":\"8bd50bfd0b02be68\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/extensionImportPolicy.js\":\"b23bd26f57fcde63\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/extensionLoadErrorToast.js\":\"fa807f35f6a82005\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/extensionLoadErrors.js\":\"6fb8d7fa23ff8050\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/extensionLookup.js\":\"2c1822ca999f3616\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/extensionToggles.js\":\"9bcc2500e04dee80\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/extensionUtilitiesCss.js\":\"f8dcc73fe6c0c079\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/kernelPageDeletionGuard.js\":\"9e52e176da73316d\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/liveRuntime.js\":\"2855481c84fae43b\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/normalizeExtensionSource.js\":\"3cb43af76ecc48ff\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/openExtensionsSettings.js\":\"2e887232e19d3e2b\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/overridesCache.js\":\"a3dad3de318a46d5\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/pluginIds.js\":\"47def633575ad2ef\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/processorRejectionToast.js\":\"687306a964974535\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/runtimeActions.js\":\"5a63813c556197f1\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/runtimeContext.js\":\"9769ebdf52b788e4\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/staticAppExtensions.js\":\"ce20548051a5843c\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/staticDataExtensions.js\":\"ad5bdc18294e130f\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/toastAppMount.js\":\"cd502f1a366ae92f\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/transpileExtension.js\":\"f0162843674d1912\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/useOverrides.js\":\"c88726dd98c0a292\",\"/knowledge-medium/pr-preview/pr-1944/src/extensions/useShortcutSurfaceActivations.js\":\"3c7cb06d46aa9b7a\",\"/knowledge-medium/pr-preview/pr-1944/src/facets/discoverToggleTree.js\":\"f5bc47fc91017f7e\",\"/knowledge-medium/pr-preview/pr-1944/src/facets/facet.js\":\"46d303f842826e4f\",\"/knowledge-medium/pr-preview/pr-1944/src/facets/resolveAppRuntime.js\":\"aafd47c2662e8665\",\"/knowledge-medium/pr-preview/pr-1944/src/facets/runtimeEvents.js\":\"0f7dc1893decb527\",\"/knowledge-medium/pr-preview/pr-1944/src/facets/togglable.js\":\"9f4de3468e382087\",\"/knowledge-medium/pr-preview/pr-1944/src/facets/variantFacet.js\":\"6dbdb70374e8d2fc\",\"/knowledge-medium/pr-preview/pr-1944/src/facets/verbFacet.js\":\"bffceb620287fed8\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/block.js\":\"dba2e286c489113f\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/focusedChild.js\":\"6d0af1aaaabe6ec4\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/propertySchemas.js\":\"81a9ae149c27c74c\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/typeRegistry.js\":\"977bea7ac334be89\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/useAncestorCrumbs.js\":\"ee84f0fdb2528193\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/useAutocompleteListbox.js\":\"0025fdc10f368791\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/useDebouncedSearch.js\":\"007632aab0dd8b7e\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/useDebouncedValue.js\":\"b8ee06ada13cf07c\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/useFacetValue.js\":\"4995df9810663a53\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/useIsFocalRender.js\":\"0a5ddf78eb815b80\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/useIsReadOnly.js\":\"d2ddec012691b8b9\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/useMaterializeBacklog.js\":\"8b7ac26fae91ad31\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/useMinuteClock.js\":\"23405a4cf9e50b36\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/usePanelLayoutProjection.js\":\"48ba23acf8d9ab77\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/usePendingInvitations.js\":\"1b0aa598b070ed49\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/useRendererRegistry.js\":\"9bd28361b11ace7d\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/useRetainedFieldRows.js\":\"9e0119b881a6fd05\",\"/knowledge-medium/pr-preview/pr-1944/src/hooks/useWorkspaces.js\":\"764279da3443ea02\",\"/knowledge-medium/pr-preview/pr-1944/src/lib/utils.js\":\"e6ad2e9a9d5d80d3\",\"/knowledge-medium/pr-preview/pr-1944/src/main.js\":\"86a0b2d494f544e4\",\"/knowledge-medium/pr-preview/pr-1944/src/markdown/MarkdownImage.js\":\"4d7c1aeff2560bcc\",\"/knowledge-medium/pr-preview/pr-1944/src/markdown/blockSeparators.js\":\"e940c2633478f6f1\",\"/knowledge-medium/pr-preview/pr-1944/src/markdown/context.js\":\"a6632543be27c2b0\",\"/knowledge-medium/pr-preview/pr-1944/src/markdown/defaultMarkdownExtension.js\":\"34aba3cddd39b231\",\"/knowledge-medium/pr-preview/pr-1944/src/markdown/extensions.js\":\"ff2e0843722a2bf1\",\"/knowledge-medium/pr-preview/pr-1944/src/markdown/renderMarkdownHtml.js\":\"373fa1104474f43c\",\"/knowledge-medium/pr-preview/pr-1944/src/minimal-editor.js\":\"86d53f8c95d43646\",\"/knowledge-medium/pr-preview/pr-1944/src/paste/armedCut.js\":\"5ae672c300065358\",\"/knowledge-medium/pr-preview/pr-1944/src/paste/captureMediaVerb.js\":\"08f8666eda1e84e1\",\"/knowledge-medium/pr-preview/pr-1944/src/paste/clipboard.js\":\"eee743198fb1a484\",\"/knowledge-medium/pr-preview/pr-1944/src/paste/decision.js\":\"d699927bf228d92a\",\"/knowledge-medium/pr-preview/pr-1944/src/paste/operations.js\":\"0dd8a452e25acbec\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/account-header/AccountHeaderItem.js\":\"7f9c4471dbd060cd\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/account-header/index.js\":\"feb1f7762e6582a8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"98222166fdb41920\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-dispatch-companion/askAgent.js\":\"09ad45b5c5b47398\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-dispatch-companion/askedStore.js\":\"d4340ff27d39dd87\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"ed24f6452bca8ec9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-dispatch-companion/chipState.js\":\"7d52e39f477d0bb6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-dispatch-companion/dataExtension.js\":\"6212fe24f991f1d9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-dispatch-companion/index.js\":\"97f0fdb11f14286a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"7f811eb038d143af\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-dispatch-companion/retryAgent.js\":\"a62ee83d4f639cff\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-dispatch-companion/schema.js\":\"cfa36ffc28e7f5fc\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/AgentTokensDialog.js\":\"d0527072f019cfb9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/BridgePairingDialog.js\":\"623078473cbbd00b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/addMedia.js\":\"2f9c097a1450ca46\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/agentViews/backlinks.js\":\"bde94d1ef587380c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/agentViews/block.js\":\"b26ca7f34a885d7f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/agentViews/context.js\":\"3d884bfb909fc494\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/agentViews/displayIds.js\":\"67578d436c530149\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/agentViews/index.js\":\"56db17aa61673156\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/agentViews/outline.js\":\"f079590c55da0032\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/agentViews/properties.js\":\"323981c25039f47e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/agentViews/refs.js\":\"47d500090319071d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"157c9ec23e8e24e4\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/agentViews/search.js\":\"35a340bca63f16b1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/agentViews/shared.js\":\"a73a744eb11cd57c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"3ab083b711823134\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/agentViews/text.js\":\"162499ce486a3d07\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/agentWrites.js\":\"7815bb803d63df1d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/authoringCatalog.js\":\"f6c267b4f0fbfcf9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/blockRefTargets.js\":\"9dbcd1e9004920fe\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/bridge.js\":\"ba49e2fa356f45cc\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/bridgeLoop.js\":\"74a59cdb3e6b5023\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/changeHistory.js\":\"279848de8b5cbb41\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/commands.js\":\"dc11086e4daeef9e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/commentsCommands.js\":\"b88344b8e346ca16\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/dataExtension.js\":\"5c8297a5835d99c5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/dataModelGuide.js\":\"48ec3acfa3b3a989\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/dayPropertyInputs.js\":\"b448c2914d68a43a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/describeRuntime.js\":\"ed713252254a4afe\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/extensionLint.js\":\"2c90a7b2050fdb46\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/grainAudit.js\":\"0057cb3a383921a0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/healthCommand.js\":\"27884602797addc3\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/index.js\":\"1da75c3ddeb8122e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/presetIdentity.js\":\"4887fddfc3563d6c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"dc19bed4604f109f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/readMedia.js\":\"855578bc00b7ace4\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/schema.js\":\"1f27158b11177b37\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/serialization.js\":\"f77327cc0fff78a2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/targets.js\":\"98fab42dbea7f5c1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/tokens.js\":\"32acef30bbaf8bef\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/watchEvents.js\":\"8d50c19e562869bb\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/workspaceGuard.js\":\"8a73024393a8c70d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/agent-runtime/writeCommands.js\":\"65e1b489117be4c7\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/alias/AliasCollisionToast.js\":\"8b8199a8d3b6eaba\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/alias/DuplicateNameBanner.js\":\"8b7d9bc951c07f2f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/alias/collisionMerge.js\":\"08ca909699e192ee\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/alias/dataExtension.js\":\"ae2625752f28776d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/alias/index.js\":\"25c29bc7a3d50c57\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/alias/mergeCollisionAction.js\":\"9df483c15ceaffd4\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/alias/pageStyling.js\":\"c4078070ef601b78\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/alias/rejectionToast.js\":\"271ad0853c14d0e8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/alias/syncProcessor.js\":\"c5279753c10303a4\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/actions.js\":\"f5b683647e5e51b5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/addComment.js\":\"92da451132f12c78\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/anchor.js\":\"f56cc0873feb887e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/anchorState.js\":\"408101cab93a3de9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/commentCard.js\":\"968c130739ea839f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/commentLinks.js\":\"8b76bdcabad11790\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/commentMoveActions.js\":\"a4caf3392fed12c0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/commentTargetPicker.js\":\"cd722fd6b1ff4cba\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/confirmThreadDeletion.js\":\"7c8446045e70fd17\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/container.js\":\"c693e90088515f2e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/dataExtension.js\":\"97f3597c8571cb61\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/deleteComment.js\":\"9c574ee3ba2c3ffa\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/highlights.js\":\"8ffa04817d3afa74\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/index.js\":\"8f647b8a33f2e0c8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/linkedCommentsPill.js\":\"4081f75438ed6b7a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/margin.js\":\"9287fa63595a5303\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/marginAnchorLinks.js\":\"c36e79c8ad89be13\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/marginSchema.js\":\"97c2c52032811134\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/newComment.js\":\"9a497ee6e7c5acf8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/placement.js\":\"13ac4fabf42b22eb\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/queries.js\":\"b76469c6031140e2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/quotePosition.js\":\"f00100ca3d6d3471\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/quotedIn.js\":\"5ea1ec666b29b91b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/quotedRange.js\":\"2867b1e847939bf6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/rangeRefs.js\":\"8f54088ae18e8236\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/readHighlights.js\":\"0d52699f8178ad1e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/readSelection.js\":\"f447b620235e72ab\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/readSelectionUi.js\":\"882882489425df66\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/reanchor.js\":\"9c5e3b3b01d2d42e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/schema.js\":\"42f863d6724fc071\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/scope.js\":\"31a37fa1762ca238\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/scopeThreads.js\":\"ea9b9a57a9825554\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/splitRetarget.js\":\"6fee5558427a7615\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/suggestionCard.js\":\"a9e168a7229f4fe8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/suggestions.js\":\"540a9d96b264edb9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/summaries.js\":\"fd1a5cbbfd7937a5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/summaryBatch.js\":\"9b739be7e2fee58e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/surface.js\":\"762bb33de07cca45\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/threadNavigation.js\":\"3237b26f95855126\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/threads.js\":\"56eae8045332f662\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/ui.js\":\"89a434466126ab4a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/annotations/uiStore.js\":\"8df78cdc3edfc5ec\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/app-intents/appIntents.js\":\"05bb7b0130a79b68\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/app-intents/index.js\":\"0c210a52de1f4c92\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/app-update-prompt/index.js\":\"33bb54c5e47b4986\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/app-update-prompt/status.js\":\"da4fd1b72e297b6c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"d0d4323e69743f28\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/MediaBlockRenderer.js\":\"e0704e01b886b921\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/MediaDownLaneReplicator.js\":\"e08ee306badbb3bf\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/MediaUploadReconciler.js\":\"6f93fda1435aea45\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/assetDownLane.js\":\"dfab0ac7f491bc9e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/assetResolver.js\":\"813b2e589e52f622\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/assetUpload.js\":\"9331a8d6d73e0a98\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/attachmentCleanerIO.js\":\"176a2242278b1e31\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/audit/supabaseAuditIO.js\":\"0ee0f6cb44631f12\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/blobStore.js\":\"ba61a493f00a9c29\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/browserMedia.js\":\"a6acf2d2a8d544dd\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/byteStore.js\":\"db883cc18cb11dec\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/cleanerIO.js\":\"b09b5f893af96404\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/cleanupAttachments.js\":\"431ce8c08970a59f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/dataExtension.js\":\"9707cb05b5244fb1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/downLane.js\":\"cc0e999e926c1e59\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/index.js\":\"3049b4580d3f58cf\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/insertImageContribution.js\":\"37f53f912df66abb\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/laneArming.js\":\"77e9631b3f5ee582\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/laneLock.js\":\"3724d5de4b3fac5f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/mediaBlock.js\":\"48c22e07a8917571\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/mediaCapture.js\":\"077f5b94e2f1774c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/mediaLanes.js\":\"866eba4b4c4510a0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/mediaViewers.js\":\"c05c39dcbf838b12\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/mediaViewersFacet.js\":\"9c22afa98a824b0b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/pasteCapture.js\":\"99ebda264caf6734\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/resolver.js\":\"883bdca0a1f15926\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/retryUploadsAction.js\":\"6e2e3dff3a6f1c8c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/storagePaths.js\":\"b715d24a8aa96177\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/uploadDrain.js\":\"730b53e2727e1f84\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/uploadLaneStatus.js\":\"eec026d79a743041\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/uploadReconcile.js\":\"b2d8060e0fd9c30a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/uploadRecovery.js\":\"b56206f5c7113140\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/uploadStore.js\":\"8047e60d6158a709\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/attachments/useAssetObjectUrl.js\":\"e8c858a894bef522\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"84a690c9db49e402\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks-view/BacklinksViewSection.js\":\"7fac5d8d8cfb8e14\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks-view/facet.js\":\"f5c94f1ede183a4a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks-view/index.js\":\"579c493e8bf88709\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks-view/prop.js\":\"a79bfa6e3d6853a8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/BacklinkFilters.js\":\"f80fe41dfb929d10\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"456752672d7addfd\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/BlockEntry.js\":\"679e2ae87fc437cb\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/LinkedReferences.js\":\"fe13b0373baf6f0f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"52146e306478ba75\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/dailyNoteDefaults.js\":\"556be7640008a1b2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/dataExtension.js\":\"cbca90912310d5e6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/edgeExclusions.js\":\"6722cf92ccb000af\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/filterProperty.js\":\"1641882ddc18f556\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/index.js\":\"77e3ed8df398f287\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"c3f251506ad8aa96\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/inline-counts/applies.js\":\"abb3c79bd5ac166d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/inline-counts/countQuery.js\":\"40fa9502c6b992a9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/inline-counts/expansionStore.js\":\"772d840ceb764bea\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/inline-counts/index.js\":\"f293006b17af9561\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"08d91c3b820edde8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/presentationInvalidation.js\":\"13739b0b54662472\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/propertyEditorOverride.js\":\"69bda48c0596fa0e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/propertyFilter.js\":\"7e23bcccd7ca89d5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/query.js\":\"6bbc5426c3532b70\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/resolveFilter.js\":\"d47e6a1a7f7b1043\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/sourceBatch.js\":\"b66117d8d278b4fe\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/sources.js\":\"75a2727aaadee2d7\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/useBacklinks.js\":\"6f550f02cf1307b1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"76e2ab8ac8d4d915\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/birthday/BirthdayCelebration.js\":\"427d8c065730e987\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/birthday/BirthdayOverlay.js\":\"ca05cd0c6c687708\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/birthday/gate.js\":\"a6db3203ff066731\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/birthday/index.js\":\"7d4cc110f04aacd5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/birthday/wolfTheme.js\":\"00b63a8ccbb683be\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-drag/BlockDragLayer.js\":\"eadb84c7da2aa83c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-drag/dragController.js\":\"c297906c1b796b2a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-drag/dropTarget.js\":\"dfb91ba443ab9455\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-drag/index.js\":\"260c58d41861c745\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-drag/projection.js\":\"82ad095899949bba\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-info/BlockMetaCard.js\":\"667427c9e224378d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-info/index.js\":\"dca5051d4968376e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-tagging/AddTagDialog.js\":\"86a9bc630ed3dac5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"e865013f2befcdfa\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-tagging/TagNameIssueHint.js\":\"d8d39b8972ea1c2a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-tagging/addTagAction.js\":\"6be60d59abad9e42\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-tagging/appendTag.js\":\"a786bcec48fbf09b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-tagging/config.js\":\"d61d1ce00aa2c0c3\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-tagging/dataExtension.js\":\"587e6df3fd97ae6d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-tagging/index.js\":\"835eb0f166dac301\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/block-tagging/propertyEditorOverride.js\":\"80ad289994b2720a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/breadcrumbs/BreadcrumbList.js\":\"1be9aed6265f27e4\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"043531340b9fd89f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/breadcrumbs/Breadcrumbs.js\":\"654f7253f09b0156\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"fe365c16b949ac91\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"e1a6679f76095380\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/breadcrumbs/index.js\":\"40208dadc60568dd\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"ddbc272b68118c67\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/character-counter/CharacterCountItem.js\":\"5caafe0e3bcbffa1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/character-counter/ProfilePropertyEditor.js\":\"89c1e1b54740fa84\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/character-counter/actions.js\":\"99cb2a1d31e85f3f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/character-counter/blockType.js\":\"8cd45cebea08303f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/character-counter/charCount.js\":\"23e925d21c8bd283\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/character-counter/dataExtension.js\":\"e8564faa2cf6f3a0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/character-counter/index.js\":\"d719605b4960fe88\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/character-counter/profiles.js\":\"8608af5874226135\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/character-counter/properties.js\":\"a7f8d12f9d4d5e6e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/character-counter/subtree.js\":\"3245644bc600673f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/character-counter/textCounts.js\":\"2e23d6031a93cc2d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/colemak-keybindings/index.js\":\"37de2d688d3da645\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/command-palette/CommandPalette.js\":\"8704598eb232b735\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/command-palette/HeaderItem.js\":\"7a83f030c57cd757\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/command-palette/context.js\":\"31188aeda2b60852\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/command-palette/index.js\":\"6abc2894e4974f7b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/command-palette/selection.js\":\"afd219920c21efae\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/command-palette/toggleStore.js\":\"7d79c96cd42e6c5d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/command-palette/useCommandPaletteActions.js\":\"2da14ae2229af58b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/contributors/ContributorBadges.js\":\"b16d7a6d3a5ccd43\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/contributors/ProfilePicture.js\":\"372d873cea88a937\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/contributors/author.js\":\"7557acc602c12253\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/contributors/codeMirrorExtensions.js\":\"ad9730b1381cbd88\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/contributors/dataExtension.js\":\"e47997393b0187e1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/contributors/index.js\":\"f6c96c8c4727a891\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/contributors/mentionAutocomplete.js\":\"a9fda97853900238\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/contributors/processor.js\":\"434318cfc4a99c85\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/contributors/profiles.js\":\"1beee9b06100b859\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/contributors/queries.js\":\"0b24a89d4da0974f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/contributors/schema.js\":\"005d27f7a5801bb8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/contributors/useCommentAuthor.js\":\"54175d0e17d9c925\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"3b380d9f9729b3b1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/cursor-follows-scroll/followOrigin.js\":\"d71e0cad3a17964e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/cursor-follows-scroll/index.js\":\"7a2242cc9e92150a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"6651cbfe79bdee9f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"955cd698558757a4\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/CalendarGrid.js\":\"9becf1973c9748a3\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/DailyNotePicker.js\":\"645a2890eba4629d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"e2e8f05b51f9ec97\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/DateNavDecorator.js\":\"d8d3b95c5a3fb3d1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/DateScrubOverlay.js\":\"e545d08424229b12\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/DayPropertyControl.js\":\"152d6c59862d8599\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/DayValueReferenceControl.js\":\"4faf6768be0ad7c0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/HeaderItem.js\":\"ae92e277cfe150f2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/ReschedulePicker.js\":\"8c910739f9f4f4ec\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/SpreadDatesDialog.js\":\"a444632d36c19432\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/actions.js\":\"96c9c7c94e7c0f05\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/blockDateAdapter.js\":\"84ddb00e55f605e6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/calendar.js\":\"523dada8090e4aba\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/dailyNotes.js\":\"899c0823e55731d9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/dataExtension.js\":\"e114ee693b63cf6b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/dateScrubActions.js\":\"0caf8c241f24c876\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/dateScrubGesture.js\":\"e7501cfd15ab2f62\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/dateScrubGestureActions.js\":\"776c6c1b6cde97c8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/dateScrubRecognizer.js\":\"2c37241249ba8f50\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/dayProperty.js\":\"fce60d04a727e86b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"94aa2621521f34b2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/deletionGuard.js\":\"8b23055d22d0ab83\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/dueQuery.js\":\"40e02eef6f4eb9cb\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/index.js\":\"8179cd1f209093f6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/landing.js\":\"57c4884e13183e83\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/localSchema.js\":\"6e1a58f776409012\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/referenceDateAdapter.js\":\"2757978b19453c26\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/rescheduleAction.js\":\"c5c492bc9e5806a1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/schema.js\":\"3e670d158f4c8a31\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/spreadBlockDates.js\":\"4fc544efefdc0170\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/spreadDatesAction.js\":\"29672b5f0e9ab2d1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/today.js\":\"15b810f06444d319\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"dc52c828858667f8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"f40427375dd27cb0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/data-integrity/audit.js\":\"20e3a0ba756847dc\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/data-integrity/auditAction.js\":\"72be91ad2af6f007\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/data-integrity/auditRanges.js\":\"6e1bf800c3251ef0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/data-integrity/diagnosticsSource.js\":\"b11a6a01067c0cd8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/data-integrity/divergenceScan.js\":\"a920659d5a7658eb\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/data-integrity/index.js\":\"1a11fac69ae6c60c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/data-integrity/propertyChildrenChecks.js\":\"92d3ff4e3f37f262\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/data-integrity/referencesMirror.js\":\"cbfb4ce11dd685a6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/data-integrity/rowJson.js\":\"de68661b5e49de95\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/data-integrity/schedule.js\":\"17716b5090dc165d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/data-integrity/store.js\":\"095e7dca8ffb5e9b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-maintenance/action.js\":\"82850a2264ae39cc\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-maintenance/index.js\":\"e19c802e607af34e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-maintenance/plugin.js\":\"5b892b02af91eeba\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"ddcb04de07a6d881\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-mirror/actions.js\":\"1d5802e12e2ab854\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-mirror/changeMarker.js\":\"7ae2fe082fda4753\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-mirror/diagnostics.js\":\"bf71114e71ee9066\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-mirror/fileSystemAccess.js\":\"af72d76d50e606fe\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-mirror/filenames.js\":\"531a4a0ed60fceb4\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-mirror/index.js\":\"4303706dde111c2d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-mirror/mirror.js\":\"b60bb005c1eb2976\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-mirror/runLock.js\":\"68304d77a9d977e6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-mirror/runtimeHealth.js\":\"949c698d800c4028\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-mirror/schedule.js\":\"7a5fc2102a695c7e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/db-mirror/store.js\":\"03ca470a69b3c276\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/default-themes/index.js\":\"c6663668114f1fe9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/default-themes/themes.js\":\"a10a93638dfc06f1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/diagnostics/facet.js\":\"c291a460f2b321f0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/diagnostics/useDiagnostics.js\":\"708bf23ed36314d4\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extension-prompts/dismissals.js\":\"d7142b9e9bb63c73\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extension-prompts/index.js\":\"898fb2d53fee175a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extension-prompts/status.js\":\"48f7d4addc176437\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extension-prompts/store.js\":\"9c98af2f95f9d496\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"3168ed2761e00549\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extensions-settings/ExtensionsSettings.js\":\"fcb60e90b85b5eaa\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extensions-settings/actions.js\":\"0962b781118d62d5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extensions-settings/config.js\":\"c5ae21b82470cbd1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extensions-settings/dataExtension.js\":\"f39d2395501de214\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extensions-settings/effect.js\":\"3f35c250cef1a725\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extensions-settings/index.js\":\"4fa28366717a02d2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extensions-settings/propertyEditorOverride.js\":\"fc00787ebd559956\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extensions-settings/useToggleTree.js\":\"3f16276057175a01\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extract-type/ExtractTypeDialog.js\":\"359ee27edcf7acae\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"c18ec6fa3985f278\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extract-type/PropertyShapePicker.js\":\"cf413fe480b8a021\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extract-type/action.js\":\"360d53359537ad0c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/extract-type/index.js\":\"f3fa16de66c2109c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/find-replace/FindReplaceDialog.js\":\"ebe3fd624a364be9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/find-replace/HeaderItem.js\":\"9562b2bd945e6358\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/find-replace/dataExtension.js\":\"55c3f9a7cbac3f2c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/find-replace/index.js\":\"da758fa42d3883ae\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/find-replace/search.js\":\"7fb028d6fc22edf7\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/find-replace/toggleStore.js\":\"50a6dab6e1dd9105\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/LocationPropertyEditor.js\":\"074b6a2cebf8cff0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/MapView.js\":\"2d475beb5c3b6c44\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/blockTypes.js\":\"b99e8dbb96a728df\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/codeMirrorExtensions.js\":\"d6709a8f04309adb\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/createOrFindPlace.js\":\"ca0787305f8bcd8c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/currentLocation.js\":\"cd10f2a2ef200465\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/dataExtension.js\":\"b0abd2b4fa0f3d77\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/geoContentDecorator.js\":\"b41cb538c982528e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/googlePlacesClient.js\":\"cd6a012a9864240a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/index.js\":\"d5d334fae2e5765c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/locationsPage.js\":\"72a18e124022ee0a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/mapViewport.js\":\"cfed45dab58b36d3\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/pickCurrentLocation.js\":\"861f45d23b041907\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/placeAutocomplete.js\":\"ea04a3ec4203f992\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/placeNameCollision.js\":\"9bfefd81f2dc669b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/properties.js\":\"a899913f0148a454\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/propertyEditorOverrides.js\":\"35c202a48f9b77a6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/query.js\":\"854b874270774c25\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/geo/usePlaceSearch.js\":\"95a3e97f05e7b6bc\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"1c85dedb303e225d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"6db88370146834b9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"c07341e1ee27e336\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/grouped-backlinks/config.js\":\"6825ab667b1d1848\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/grouped-backlinks/dataExtension.js\":\"551ef9301cd46d18\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/grouped-backlinks/facet.js\":\"e89c47e985f628d7\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/grouped-backlinks/grouping.js\":\"5516ff9caa042312\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/grouped-backlinks/index.js\":\"675b004dadecc0e9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"d8228033fe864b63\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/grouped-backlinks/query.js\":\"9cef298da73d9c37\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/grouped-backlinks/resolveConfig.js\":\"09530d9301998f45\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"30d3892f07232104\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"ca03d7eb3193f661\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/html-document/HtmlDocumentContent.js\":\"8684198f828e6b58\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/html-document/HtmlFrame.js\":\"4a889143fa6d2d2c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/html-document/actions.js\":\"5ab302060b7d3022\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/html-document/blockType.js\":\"610e197566d0de81\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/html-document/confirmRunScripts.js\":\"3dac3367f34c2d69\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/html-document/dataExtension.js\":\"1ae0e7742b3ce53a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/html-document/frameAnnotations.js\":\"119c535f3bcaae19\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/html-document/frameDocument.js\":\"da45104698ec2552\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/html-document/frameTheme.js\":\"8e7f9b76ce337ab9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/html-document/index.js\":\"e43ecf7ad8ba4a4e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/html-document/scriptConsent.js\":\"5dd021496caa9ce8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/html-document/sourceMap.js\":\"1f31d34f3904e719\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/html-document/useDocumentScripts.js\":\"17e3accf38e8d3a3\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/interaction-metrics/index.js\":\"3a4bc05070544426\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/interaction-metrics/record.js\":\"2a044fed0c818674\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/interaction-metrics/recordStore.js\":\"286c0e6cbc5bce2f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/interaction-metrics/responsiveness.js\":\"8e6b7c2b0cc1e351\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/interaction-metrics/schedule.js\":\"94855472e3c98545\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/interaction-metrics/sessionContext.js\":\"59f565a3c24586ac\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"4678f3dce8fdd3a6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"48cc7d0d30531303\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/keybindings-settings/actions.js\":\"64ddcbc999888f05\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/keybindings-settings/config.js\":\"8d8d7568b20ecc2e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/keybindings-settings/dataExtension.js\":\"ea6d7539cdd03a7b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/keybindings-settings/effect.js\":\"340d309d19ae0e1c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/keybindings-settings/index.js\":\"3055bc66b10c69b1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/keybindings-settings/keyCapture.js\":\"7c12e0b70201d91c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/keybindings-settings/overrideStore.js\":\"20c5b87bb323db4a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"e3216686990ce7e8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/left-sidebar/HeaderItem.js\":\"d2c49f1dc5a0f292\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/left-sidebar/LeftSidebar.js\":\"601cda8ba65cbc57\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/left-sidebar/actions.js\":\"33a57b6a89f0a382\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/left-sidebar/facet.js\":\"418ee82cb440095e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/left-sidebar/index.js\":\"72a290ed5aafafcc\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/left-sidebar/shortcuts.js\":\"e25fc22d4c5a4e4a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/left-sidebar/toggleStore.js\":\"e1e9d353ae8f7f39\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/merge-blocks/MergePicker.js\":\"cdbab36894d0cb29\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/merge-blocks/index.js\":\"adae759eabc4d116\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/merge-blocks/mergeAction.js\":\"a2c6d8ff47637ad3\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/merge-blocks/strategy.js\":\"160b4e7175ce3fd5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/mobile-bottom-nav/Button.js\":\"6ccf8187e84bece1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"42210c5d4a7e22a5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/mobile-bottom-nav/defaultItems.js\":\"c629c4ff566ab192\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/mobile-bottom-nav/facet.js\":\"b9a7dbee15cb854f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/mobile-bottom-nav/index.js\":\"bd75c11a6d8068db\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"41dc5a630d80ba4f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/mobile-keyboard-toolbar/actions.js\":\"78e2b83706312a26\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"34ba9cf5ed1a7f0d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/mobile-keyboard-toolbar/facet.js\":\"bf88547ac898d5a4\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/mobile-keyboard-toolbar/index.js\":\"8ea38bb98ae54b94\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/move-blocks/MoveDestinationPicker.js\":\"ad1ace74ef31448b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/move-blocks/blockSubtreeMembership.js\":\"02a53695aeb42e76\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/move-blocks/contextMenuItem.js\":\"3db2b5f7db6ef77a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/move-blocks/index.js\":\"499cafe36a36eb8d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/move-blocks/moveAction.js\":\"f61abe6276e10b1e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/move-blocks/moveBlocks.js\":\"8e62441e6da068a1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/move-blocks/selectionAfterMove.js\":\"4b2898c2526be098\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/onboarding/TutorialBanner.js\":\"cbe2abc337c59d7d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/onboarding/action.js\":\"11c89fb967a4b269\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/onboarding/bannerDismissal.js\":\"32a782eba2e2ddac\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/onboarding/documents/cheatSheet.js\":\"56d36f35c03b8e92\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/onboarding/index.js\":\"c22f9634762c1fae\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/onboarding/keys.js\":\"d27a2dc76c4062ed\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/onboarding/landing.js\":\"37414d5fb9ce916e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/onboarding/outline.js\":\"3b2187abbc80523d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/onboarding/seed.js\":\"7db1d1b57ee4ff7c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/perf-monitor/PerfTrendDialog.js\":\"c5a6db8ef1fbcf03\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/perf-monitor/analyze.js\":\"6a7c9c780ea2dc4b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/perf-monitor/diagnosticsSource.js\":\"80705280e63c0d25\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/perf-monitor/index.js\":\"6ebbaa56b455a639\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/perf-monitor/load.js\":\"07bcd9b17929718e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/perf-monitor/monitorRun.js\":\"22e6a641cd24b65b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/perf-monitor/schedule.js\":\"3bb0a580ba9dc1d9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/perf-monitor/series.js\":\"6add025a2b6307b0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/perf-monitor/store.js\":\"3829a04387f17fe2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/perf-monitor/trendAction.js\":\"cff223db15b5f55e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/perf-monitor/verdict.js\":\"a32c7b9c897b42a0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/plain-outliner/clickToEditAction.js\":\"d8b860f8f0c7b0a0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/plain-outliner/index.js\":\"e68971a647d53b14\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/plain-outliner/interactions.js\":\"9fdb26a04d66a3e5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"ccbb631d54892b72\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/properties-migration/MigrationGate.js\":\"9b168f1e073dfc3a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/properties-migration/MigrationGateDialog.js\":\"9df0276ed5a857d5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/properties-migration/action.js\":\"6c12f69f3d7fab54\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/properties-migration/index.js\":\"4fca795f051510f2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/properties-migration/localRunMessage.js\":\"e5a5a575ed32537f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/properties-migration/plugin.js\":\"7402611bb802ba81\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/properties-migration/progressReport.js\":\"2e02683afa9ff4b7\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/properties-migration/sweepProgress.js\":\"df14130ed6008b20\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/property-rows/FieldRowRenderer.js\":\"80698a1b892f7538\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/property-rows/ValueRowRenderer.js\":\"b5bf546669976b61\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/property-rows/actions.js\":\"89f3939167956534\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/property-rows/autocomplete.js\":\"0341d0f676b085c2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/property-rows/fieldRow.js\":\"17c17ac1787f5ab9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/property-rows/index.js\":\"ac4793529105259f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/property-rows/referenceWarning.js\":\"e087311a2a1174e2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/property-rows/valueAutocomplete.js\":\"76d06827a3f290dd\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/property-rows/valueSchema.js\":\"f1463ddeebb0e853\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/quick-find/HeaderItem.js\":\"7ef168acc61a85ad\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/quick-find/QuickFind.js\":\"090bc21204d02287\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/quick-find/index.js\":\"baaf5a61326e32dd\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/quick-find/recents.js\":\"d96c01907790c46e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/quick-find/resultItems.js\":\"0f59e9a03dd453b2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/quick-find/selection.js\":\"839ccd5a3d6962e7\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/quick-find/toggleStore.js\":\"46e4495bc28523ae\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/recents/HeaderItem.js\":\"f82a742d08f505d0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/recents/RecentsPageBlockRenderer.js\":\"cca285a89bc34056\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/recents/grouping.js\":\"5053b93b24176296\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/recents/index.js\":\"6cbf6fa560df76cb\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/recents/target.js\":\"13e7c4d0e0b2e6dd\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/codeMirrorExtensions.js\":\"55b71dbcd65a2c99\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/contentPrefill.js\":\"9e2cdba00b02f7e5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/dataExtension.js\":\"3e1ce20b834f7ba2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/index.js\":\"54cbc67c87dfedb8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"7ce9f3d656c54ec6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/invalidation.js\":\"7a03d6a1209ca563\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/localSchema.js\":\"fa717c9d2630e087\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/markdown/blockrefs/index.js\":\"21180f130e8e55be\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"6b3b198a8bb98b12\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/markdown/index.js\":\"2fcc3fde3d4a4310\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/markdown/referenceNode.js\":\"878c4a4219e69fc8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/markdown/remark-reference-occurrences.js\":\"cbb26a55680d1787\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"25cab73d89cbb4ae\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/markdown/wikilinks/index.js\":\"a0fdb575d0174d28\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"e6abd807981316e0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"ec7ccca50ff6354e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/mergeRetargetProcessor.js\":\"48f798d28c67b1c0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/parseFence.js\":\"9fc377cb2f694ff7\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/referenceParser.js\":\"d2677d4c959c8c8e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/referenceProjection.js\":\"76ac74230b5bd4b9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/referencesProcessor.js\":\"13f88b009247bc7d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/renameProcessor.js\":\"1cec7685068e8bcc\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/references/spanReplacement.js\":\"c98591f6e3eca1c8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/rich-paste/htmlToOutline.js\":\"a9f940cab189a9b9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/rich-paste/index.js\":\"9e9537fb91a6fd1e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/rich-paste/normalizeClipboardDom.js\":\"38782f291461e485\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/rich-paste/pasteDecision.js\":\"7cf53fd4b311fe7c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/action.js\":\"9f619bdae79e3205\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/blockIds.js\":\"7abdaa597a682d0c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/content.js\":\"6ad9f67e7d812350\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/effect.js\":\"f7cbd6c1aa9f8fab\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/ids.js\":\"8c3ac19f029d55d7\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/import.js\":\"01abcc1557af96d2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/index.js\":\"6c2be4a2589b9841\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/plan.js\":\"e2fded43fcc9c4c6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/plugin.js\":\"9a7b01cb7c327644\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/promotion.js\":\"5eaf5131e6605940\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/properties.js\":\"1765d5337cf0f5fb\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/references.js\":\"792a9301d3792ae3\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/report.js\":\"2e241842f0a857ea\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/roamMemo.js\":\"605e4a6505ae0ded\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/runtime.js\":\"489bb6d3de37231f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/schemaReconciliation.js\":\"68afd6a80d58c705\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/srsMarkers.js\":\"06c6b67615e255e7\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/todo.js\":\"2955d6e333e95ddd\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/typeCandidates.js\":\"4a43c9ae27d46d5e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/roam-import/types.js\":\"d1c7a5cf3e2843cc\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/search-health/index.js\":\"be88baafe1cd14ba\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/search-health/store.js\":\"2e01640c912ff383\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/shortcut-help/HeaderItem.js\":\"bb2952d7a64bd7f3\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"4802c16a51fdc989\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/shortcut-help/index.js\":\"6eaa593b62d32135\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/shortcut-help/model.js\":\"eec638426c8ca6ed\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/shortcut-help/toggleStore.js\":\"73aacba1e369d16d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/shortcut-help/useKeyInspector.js\":\"a14120825e325280\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"7fe82ea8d49c209f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/spatial-navigation/ShellDecorator.js\":\"6b7af14bcf8deadf\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/spatial-navigation/actions.js\":\"0b31b8fc7ab4dfcc\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/spatial-navigation/exclusionsFacet.js\":\"29c7c5679b94438d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/spatial-navigation/index.js\":\"7c1592d7619f5530\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/spatial-navigation/shell.js\":\"86e4a2a0b96599f4\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/spatial-navigation/surface.js\":\"586c2bf531c0750e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/spatial-navigation/walker.js\":\"96f4bd04a115e61d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-rescheduling/RescheduleToast.js\":\"9416c920d9e32c55\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-rescheduling/dataExtension.js\":\"4877f68e87f740f6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-rescheduling/index.js\":\"3bc9e08b7702997d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-rescheduling/indicator.js\":\"e87b29f4a123ae95\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-rescheduling/moveSrsState.js\":\"e26971bd6d7f66a6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"be3b68d19a667837\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-rescheduling/scheduler.js\":\"26629d14e6553586\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-rescheduling/schema.js\":\"b36cd5303ff39558\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"03fa430b316c5ed9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-rescheduling/srsClipboard.js\":\"a531cc51c8a58c9a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"09f51593027921ac\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/DailyNoteReviewHint.js\":\"a0a6b885613925dd\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/DeckPicker.js\":\"0fad0d9fa9696b83\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/ReviewControls.js\":\"3800d64675abb0c0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/ReviewDeckRenderer.js\":\"4b880dbf37e71f2c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/ReviewSession.js\":\"09afdb6d878910bd\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/actions.js\":\"5e9c85509cb2661e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/archive.js\":\"61d246e701cf2d09\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/dataExtension.js\":\"5a31588442164aac\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/deck.js\":\"6a0d65370a29e7c0\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/dueQuery.js\":\"4e7f1830cee74b56\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/gradeDecision.js\":\"cf3b386d622ffa9b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/index.js\":\"4d2406e3234b9096\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/keyHints.js\":\"8bcb5b2f9402f139\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/reviewCardLayout.js\":\"5f78ea69777ab41a\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/reviewProgress.js\":\"7647f4dbb13bf560\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/schema.js\":\"7b3b34825f567a55\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/srs-review/useDueCards.js\":\"2d985e2b2a62c1f2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/startup-metrics/index.js\":\"cff1385abd1c6302\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/startup-metrics/record.js\":\"9aeb9d9a4f06628c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/storage-persistence/index.js\":\"9188279d12195695\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/storage-persistence/persistenceStatus.js\":\"d478723b542ba159\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/storage-persistence/requestAction.js\":\"f05f3db1b76a31ce\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/supertags/TypeChipsDecorator.js\":\"262262a40686bbc5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/supertags/codeMirrorExtensions.js\":\"b189c198459198b6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/supertags/index.js\":\"8f7bff053e0008ea\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/supertags/typeAutocomplete.js\":\"72ede3fdfa775721\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"b11b2f378caa6f36\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/swipe-quick-actions/actions.js\":\"257d4328eb318a66\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/swipe-quick-actions/anchor.js\":\"4879c4c627746957\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/swipe-quick-actions/events.js\":\"eea1215c4503e74e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/swipe-quick-actions/gestureActions.js\":\"a9243a53549dc569\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/swipe-quick-actions/index.js\":\"504f34e32cae13ee\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"67419c4e2e128242\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/sync-metrics/collect.js\":\"fb75f50d309f127b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/sync-metrics/index.js\":\"497cd71fd869534e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/sync-metrics/record.js\":\"b7f60498f87a73aa\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/system-status/RejectionDialog.js\":\"a15b4dc3466e86ea\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/system-status/SystemStatusHeaderItem.js\":\"e4df869e68f091ee\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/system-status/index.js\":\"7444e051c35dc369\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/system-status/model.js\":\"4cd6a844b4eb9fed\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/system-status/queueCounts.js\":\"f3794a3f508685d8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/system-status/rejectedHelpers.js\":\"838f9802cb48d17c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/system-status/rematerializeAction.js\":\"a0d7546954c44c4e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/system-status/useHysteresis.js\":\"4f3b76b05de763ea\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/ColumnHeaders.js\":\"114ef04a9635ac69\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/QueryUi.js\":\"dc06740049f86b20\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/TableLayout.js\":\"79d0fd96d60b1b76\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/actions.js\":\"141d29bf86751cf3\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/cellEdits.js\":\"4f5e651b643701d4\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/childrenViews.js\":\"390526cc685cb754\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/columns.js\":\"961547bf862d9151\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/controller.js\":\"605ee2b899950227\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/convert.js\":\"1a144a51ffb11819\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/dataExtension.js\":\"0b4a4ef603dae2b6\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/index.js\":\"ac8ed9626ed92ac1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/keys.js\":\"2743082fe5a18d4d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/model.js\":\"08f0ffdf86815c40\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/query/QueryText.js\":\"25c8c8172ffa7017\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/query/backfill.js\":\"bf60ebc14dbf5bf4\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/query/completion.js\":\"1a41d0e0370838b1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/query/format.js\":\"1a4a02ce979bed60\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/query/parse.js\":\"6fb4d8717ee7d10f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/query/queryValue.js\":\"1d59a1a53ffbc312\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/query/registrations.js\":\"6c260d4fb6275f6c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/query/source.js\":\"89beeffabb9b2449\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/registry.js\":\"56636a92e3a4a9c7\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/rowGutter.js\":\"33e39cbbd71081c2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/rowVerbs.js\":\"86b6a9e2c6d717f2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/schema.js\":\"794d583ee0ef1d4e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/tables/sort.js\":\"94b9ace0c1659a14\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/theme-toggle/effect.js\":\"3d1cace180a68ddc\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/theme-toggle/index.js\":\"31ef5081e31cf939\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/theme-toggle/theme.js\":\"a10273dc88fb827c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/todo/actions.js\":\"541de875f140e503\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/todo/dataExtension.js\":\"250dd707a4444e1d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/todo/index.js\":\"ffc39673dab41b2f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/todo/schema.js\":\"18e67677178b443b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/touch-selection/TouchSelectionLayer.js\":\"a78f6f253d6d962b\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/touch-selection/actions.js\":\"09bbf71d88838954\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/touch-selection/defaultItems.js\":\"a323f8cdd2b4d2b9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/touch-selection/facet.js\":\"e0e5f385ba7c3a7d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/touch-selection/holdRecognizer.js\":\"df9ebc5727d6f517\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/touch-selection/index.js\":\"f922326d25970fec\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/update-indicator/UpdateIndicator.js\":\"3c658990e44b4b89\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/update-indicator/index.js\":\"d374315a64e7c0e9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/update-indicator/loadTimes.js\":\"87c59a0d9e3548ca\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/video-player/VideoNotesRenderer.js\":\"bee1c43df0b4ffb1\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/video-player/VideoPlayerRenderer.js\":\"3337c67d0d5745cf\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/video-player/VideoTimeStamp.js\":\"d5057ec1b733b5fd\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/video-player/actions.js\":\"4753c7b55ee3c71e\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/video-player/index.js\":\"8f08ac8984f77514\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/video-player/markdown.js\":\"9a5289d661a372e8\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/video-player/notes.js\":\"a9fd5ea5bc62adc2\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/video-player/registry.js\":\"36db50b08ce99c48\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/video-player/remark-timestamps.js\":\"8af243d15e141a2c\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/video-player/view.js\":\"4fd8d7a06ce3f0c9\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/vim-link-hints/LinkHints.js\":\"ddda804fa8412c8d\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/vim-link-hints/index.js\":\"946148d277796ea5\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/vim-link-hints/model.js\":\"4c849d0bdee39460\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/vim-link-hints/settings.js\":\"572d0a55ddcf3d06\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/vim-normal-mode/actions.js\":\"6daa3c6e510c884f\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/vim-normal-mode/index.js\":\"5de007d5d88201ba\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/vim-normal-mode/interactions.js\":\"855948f34175d425\",\"/knowledge-medium/pr-preview/pr-1944/src/plugins/workspace-header/index.js\":\"363b77600f3c891e\",\"/knowledge-medium/pr-preview/pr-1944/src/registerServiceWorker.js\":\"f3392000b00132f6\",\"/knowledge-medium/pr-preview/pr-1944/src/requestPersistentStorage.js\":\"a7e8f66bebb9386e\",\"/knowledge-medium/pr-preview/pr-1944/src/services/authRequestDeadline.js\":\"167eeb8588530c8b\",\"/knowledge-medium/pr-preview/pr-1944/src/services/authStorage.js\":\"1d292036d2d7fbfb\",\"/knowledge-medium/pr-preview/pr-1944/src/services/powersync.js\":\"c2594e05be00bc32\",\"/knowledge-medium/pr-preview/pr-1944/src/services/supabase.js\":\"1b07ef5ab38042fd\",\"/knowledge-medium/pr-preview/pr-1944/src/services/uploadErrorClassifier.js\":\"3207f1a6c341b4a7\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/ActiveContexts.js\":\"33e9d011bb1e1f1b\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/HotkeyReconciler.js\":\"7df808cb5df2de46\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/WipeLocalDataDialog.js\":\"70737fc1752da4f2\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/actionDispatch.js\":\"b012a5343fdff86a\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/actionKeyHints.js\":\"9bbb717849b4f708\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/actionRefItems.js\":\"bc61851abd3c6626\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/applyKeybindingOverrides.js\":\"4953e39958ecafb4\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/blockActions.js\":\"ea0fb4ebcddfa703\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/blockMergeGesture.js\":\"2a04a9f171f46419\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/canonicalizeChord.js\":\"08eedf55325f29b8\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/defaultContexts.js\":\"71956c30e7db5aa6\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/defaultShortcuts.js\":\"62d757ff876b8ad4\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/effectiveActions.js\":\"577b38daba9947c2\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/formatChord.js\":\"fc5b6b67935cff0d\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/gestureAction.js\":\"d88524ed99ebcf3b\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/gestureBinding.js\":\"17a793b457dfd360\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/holdRegistry.js\":\"047289d0bd09cc4e\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/keybindingConflicts.js\":\"f75b880995dcea7b\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/keybindingOverrides.js\":\"9d4ebfa102fad315\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/pointerAction.js\":\"09425db7678d670d\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/resolve.js\":\"75b1e7ee5a5d6cd8\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/runAction.js\":\"936332080b4a363b\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/sequenceMatcher.js\":\"e0524ffb014a7b6d\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/types.js\":\"b79a508a2ba568d6\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/useActionContext.js\":\"51c6c8c4cb2a2f4b\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/useActionDiscovery.js\":\"16341ce3c1640324\",\"/knowledge-medium/pr-preview/pr-1944/src/shortcuts/utils.js\":\"c3fc2fc69400c958\",\"/knowledge-medium/pr-preview/pr-1944/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1944/src/sw/bootStore.js\":\"41b2f9c8c638dbb7\",\"/knowledge-medium/pr-preview/pr-1944/src/sw/previewDatabases.js\":\"91c97e2cae0171f5\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/byteTransform.js\":\"5768525f75b6187b\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/attachmentCleaner.js\":\"07a02a87753735f9\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/bundle/attachmentParts.js\":\"324705210f071493\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/bundle/bundleParts.js\":\"0b6ebb94fb725ba9\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/bundle/bundleRecord.js\":\"eb3ddc84ee9ccf98\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/bundle/manifest.js\":\"66662fc279c3174e\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/bundle/takeBundle.js\":\"86679098c0294878\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/bundle/verifyBundle.js\":\"2b68543c47af6603\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/cleaningStage.js\":\"b4f1ec5710926983\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/conversionKey.js\":\"83f3d0c87bf4d035\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/conversionServer.js\":\"91a34a8a8e005cec\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/flip.js\":\"cd4049baa1dbfa13\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/flipAttempts.js\":\"75c627afa6e0ad27\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/pages.js\":\"7bf82127a63ca3e0\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/preflight.js\":\"59d810b7aaea373c\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/reseal.js\":\"74b6e869c0fb5535\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/runConversion.js\":\"dd312ab754a1bd47\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/runLock.js\":\"50a76023d1c92310\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/sealing.js\":\"8c760941d1788778\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/sealingStage.js\":\"10a16fef215fa349\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/stage.js\":\"802f0ae3a3a9ab5f\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/conversion/verifyReseal.js\":\"6ba697a7e022fad1\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/crypto/aad.js\":\"1243986a0387e68e\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/crypto/aead.js\":\"e5056cfc7d6c5d6d\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/crypto/base32.js\":\"7541f5e1adc522a8\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/crypto/base64url.js\":\"37a4f6ee2e077039\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/crypto/binaryEnvelope.js\":\"3313926632eb9e80\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/crypto/byteAead.js\":\"7bd71e657088bddf\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/crypto/canary.js\":\"f927d379964f3fb1\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/crypto/contentHash.js\":\"215ac261d4d8a9b0\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/crypto/contentKey.js\":\"b82e7a16f04ca125\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/crypto/derivedIdNamespace.js\":\"89c7a2fca457fe7b\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/crypto/envelope.js\":\"0f18ca5f742afdf1\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/crypto/hex.js\":\"800ad1c41faca41e\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/crypto/sha256Hex.js\":\"f05642d7fa39955b\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/crypto/workspaceKey.js\":\"1d7aeee98ee770fa\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/keys/conversionState.js\":\"acb0e9869774d2ce\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/keys/flows/createEncryptedWorkspace.js\":\"49a35f1bc9c6d566\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/keys/flows/pastedKey.js\":\"717623c35481c779\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"efe3d0aa6acc0528\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/keys/flows/upgradeWorkspacePin.js\":\"3df58928ed47bd90\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/keys/keyStore.js\":\"d29eef72b8da66a7\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/keys/mintWorkspaceKey.js\":\"03eca32f639c16ea\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/keys/modePin.js\":\"8942a55350e96438\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/keys/openWorkspaceKeys.js\":\"727c68c10836429b\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/keys/resolveWorkspaceEntry.js\":\"a0d696104ef8e783\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/keys/resolver.js\":\"bf362484f2890767\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/keys/workspaceAccess.js\":\"b418d87972db4fb9\",\"/knowledge-medium/pr-preview/pr-1944/src/sync/transform.js\":\"5ceb7f4986a0f4aa\",\"/knowledge-medium/pr-preview/pr-1944/src/themeBootDefaults.js\":\"fb89a1d7335ec81e\",\"/knowledge-medium/pr-preview/pr-1944/src/types.js\":\"d1985b57c7d3bfd5\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/ClientLocalSettings.js\":\"67f88ee902ced094\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/abortableSleep.js\":\"c5528385e980f55b\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/array.js\":\"4fd154790991f1aa\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/backlinkAutocomplete.js\":\"1c13ed230ec41fa9\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/blockCrumbs.js\":\"e36b773627f3506c\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/blockrefAutocomplete.js\":\"87d752fcdbc73062\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/cadencedIdleJob.js\":\"a365c10d89f7f442\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/callbackSet.js\":\"bad6c2886c29a208\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/clientId.js\":\"0f2cace56a030a06\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/codemirror.js\":\"25c81ab9bd1f45b0\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/codemirrorCompletion.js\":\"d07a996349da7a2c\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/copy.js\":\"26bb29b32b2fb8d2\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/dailyPage.js\":\"b5911e6551c7a2ba\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/dbForensics.js\":\"f6e6d78d72ef5add\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/dbForensicsHooks.js\":\"93b9f361d8f43f2e\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/deleteBlockThroughUi.js\":\"09663b96b6b27d52\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/dialogs.js\":\"ef0c5969598d0c21\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/dom.js\":\"8360ec92fa98be3f\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/downloadBlob.js\":\"23ebcd4c9b124505\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/drawnWalk.js\":\"46d469e7cdc0eabc\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/exportSqliteDb.js\":\"1a61aa3b1e980e1a\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/fileSystemAccess.js\":\"1ac09e9b7c711adb\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/flipSlide.js\":\"c5056434206a9246\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/fnv1a.js\":\"7a0eed99cc2ebc06\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/formatBytes.js\":\"db097a22bd92c833\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/fuzzyRank.js\":\"fa4d7c0b367bb5a4\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/idbKeyedStore.js\":\"67925877fe368ea4\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/idleCallbackPolyfill.js\":\"97ea5540e2b07f8d\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/keyboardAwareScroll.js\":\"c74c0f8f7c6d3bc2\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/keyboardViewport.js\":\"163770043f86cf59\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/lastWorkspace.js\":\"dca0ef6dd3f98f2a\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/layoutColumns.js\":\"c69ecfd05cd91159\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/layoutSessionDom.js\":\"01b68353a46878e8\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/layoutSessionId.js\":\"2eb0af4b31e4cbde\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/linkClickGestures.js\":\"154668e84ad60af1\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/linkTargetAutocomplete.js\":\"4d297d4866dd331f\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/localDbCorruption.js\":\"bb356b9fe433ee41\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/localDbRecovery.js\":\"6955130baa455519\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/markdownParser.js\":\"7b3e52e34f723b74\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/memoize.js\":\"c34e4c7895e0cccd\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/nameFieldCommit.js\":\"ff63a2ab6746c93f\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/nameList.js\":\"892543ccba02f42a\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/navigation.js\":\"12e5260238bc491a\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/omnilinerNamespace.js\":\"14514c2f46615e8c\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/opfsPageScan.js\":\"97884ecd9517226e\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/panelClearance.js\":\"06c30ed3ba983025\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/panelHistory.js\":\"a32062f7c0c6e441\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/panelLanes.js\":\"a5ea1d24579cab7c\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/panelLayoutProjection.js\":\"5b557d9f310a0cf7\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/panelScrollAnchor.js\":\"45b9fcf737ce26ab\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/panelUrlFlags.js\":\"d35e29507afaa629\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/platform.js\":\"6cb3f115318f7987\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/pluralize.js\":\"2e6fdbf934b4188e\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/propertyCreation.js\":\"845c7fb3064db43a\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/propertyNavigation.js\":\"4ac4561ba8f2b998\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/propertyValueContext.js\":\"06b43f15652efbd2\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/react.js\":\"e698bcda50feacc6\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/relativeDate.js\":\"6d6d7a151eddeca3\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/relativeTime.js\":\"fa1253d558e0f55c\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/renderScope.js\":\"01636030425a429b\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/resolvedThenable.js\":\"8843df9da5995b55\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/routing.js\":\"1a59ccf134b7b913\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/safeMode.js\":\"18d457138767ab99\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/scheduleIdle.js\":\"41cd3da649bef025\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/screenWakeLock.js\":\"d8425d7ecf061954\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/selection.js\":\"0688005ba0da05bb\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/softKeyboardGrab.js\":\"8b3f51d8673a69ea\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/startupTimeline.js\":\"b28df18891c6d765\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/state.js\":\"c8fd9783bed79149\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/string.js\":\"90f96a7ad5d2a0ac\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/surfaceZoom.js\":\"733cbe76ef1d8f11\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/time.js\":\"20c4e66730b24c61\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/toast.js\":\"d9bf7afc313648a0\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/toggleStore.js\":\"bcb5b0ec6b1a98b3\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/untilStopped.js\":\"7a422c0ff8e83384\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/userActivity.js\":\"09a08c62299ea154\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/viewTransition.js\":\"85e888854ddc63c7\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/viewport.js\":\"fb36c36edb50ee41\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/webLock.js\":\"c833f22aa6fea34c\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/workspaceRecovery.js\":\"46675e817417ebe5\",\"/knowledge-medium/pr-preview/pr-1944/src/utils/workspaceSnapshotStore.js\":\"075046e11c6ae88c\",\"/knowledge-medium/pr-preview/pr-1944/src/vendor/react-compiler-runtime.js\":\"24ece454fbe6203c\",\"/knowledge-medium/pr-preview/pr-1944/src/vendor/react-dom-client.js\":\"32eb346be3973f21\",\"/knowledge-medium/pr-preview/pr-1944/src/vendor/react-dom-server-edge.js\":\"f937ada6dfe96828\",\"/knowledge-medium/pr-preview/pr-1944/src/vendor/react-dom-server.js\":\"c13cdcf36737f71f\",\"/knowledge-medium/pr-preview/pr-1944/src/vendor/react-dom-static-edge.js\":\"6d4b7d59c9f083e1\",\"/knowledge-medium/pr-preview/pr-1944/src/vendor/react-dom-static.js\":\"ee4182fe6e6a6ffd\",\"/knowledge-medium/pr-preview/pr-1944/src/vendor/react-dom-test-utils.js\":\"c26c115573d9c976\",\"/knowledge-medium/pr-preview/pr-1944/src/vendor/react-dom.js\":\"233453cda54d8c88\",\"/knowledge-medium/pr-preview/pr-1944/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1944/src/vendor/react-jsx-runtime.js\":\"c694eaf75ce14601\",\"/knowledge-medium/pr-preview/pr-1944/src/vendor/react.js\":\"c42a4979f7ad011d\",\"/knowledge-medium/pr-preview/pr-1944/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1944/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1944/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

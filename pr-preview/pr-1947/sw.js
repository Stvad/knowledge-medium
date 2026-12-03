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
		buildId: "1188de403532-2e87f2ba",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1947/\":\"fcd3f916b0170ab2\",\"/knowledge-medium/pr-preview/pr-1947/index.html\":\"fcd3f916b0170ab2\",\"/knowledge-medium/pr-preview/pr-1947/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1947/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1947/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1947/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1947/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1947/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1947/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1947/assets/FacadeVFS-DEnesXoP.js\":\"3d73e21da8524d83\",\"/knowledge-medium/pr-preview/pr-1947/assets/OPFSCoopSyncVFS-BIOTbKbP.js\":\"1d5b5e712cfcc270\",\"/knowledge-medium/pr-preview/pr-1947/assets/OPFSWriteAheadVFS-CPT_x5x9.js\":\"150924164fabddcc\",\"/knowledge-medium/pr-preview/pr-1947/assets/wa-sqlite-BvkNYYYA.js\":\"106a3385ecda12a4\",\"/knowledge-medium/pr-preview/pr-1947/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1947/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1947/assets/wa-sqlite-async-BAYtFUXA.js\":\"bb840565f0e285f2\",\"/knowledge-medium/pr-preview/pr-1947/assets/worker-9ScK9gwB.js\":\"e0ff608616211afa\",\"/knowledge-medium/pr-preview/pr-1947/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1947/chunks/app-DrRpM80i.js\":\"d08c6802a3a5801d\",\"/knowledge-medium/pr-preview/pr-1947/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1947/index.js\":\"8838f391183850a3\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1947/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1947/assets/AccessHandlePoolVFS-BHZvbaaF.js\":\"0cdb4bab6642be03\",\"/knowledge-medium/pr-preview/pr-1947/assets/IDBBatchAtomicVFS--Vt_wDzI.js\":\"eb38eb47d44b47d3\",\"/knowledge-medium/pr-preview/pr-1947/assets/MemoryVFS-NlE0EqTW.js\":\"a7befdbca55e934b\",\"/knowledge-medium/pr-preview/pr-1947/assets/SimpleOpfsFileSystem-DiFRlp5Q.js\":\"d7354736f027c62d\",\"/knowledge-medium/pr-preview/pr-1947/assets/mc-wa-sqlite-BvVtSBrR.js\":\"88e3ab19a4e911e8\",\"/knowledge-medium/pr-preview/pr-1947/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1947/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1947/assets/mc-wa-sqlite-async-ebZtsKpA.js\":\"531108b373c9cab9\",\"/knowledge-medium/pr-preview/pr-1947/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1947/chunks/AccessHandlePoolVFS-e16C7wDJ.js\":\"72b73481d66e2cf6\",\"/knowledge-medium/pr-preview/pr-1947/chunks/FacadeVFS-DC3lA8OG.js\":\"4a3059d40408a004\",\"/knowledge-medium/pr-preview/pr-1947/chunks/IDBBatchAtomicVFS-CTyBBom5.js\":\"a14b0858f3be4fbd\",\"/knowledge-medium/pr-preview/pr-1947/chunks/MemoryVFS-OUo7dNNk.js\":\"ea10975dd71f26e4\",\"/knowledge-medium/pr-preview/pr-1947/chunks/OPFSCoopSyncVFS-L7Qmf3LC.js\":\"f4107d0370b7c44d\",\"/knowledge-medium/pr-preview/pr-1947/chunks/OPFSWriteAheadVFS-DgMsPH_N.js\":\"1663756b09e40602\",\"/knowledge-medium/pr-preview/pr-1947/chunks/Preview-BRV_ip9O.js\":\"6442d9166c967386\",\"/knowledge-medium/pr-preview/pr-1947/chunks/SimpleOpfsFileSystem-9tA0AdEU.js\":\"7d3ba6f5b052afc8\",\"/knowledge-medium/pr-preview/pr-1947/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1947/chunks/card-DpUJx52p.js\":\"ec769f21bb51e9f5\",\"/knowledge-medium/pr-preview/pr-1947/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1947/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1947/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1947/chunks/dist-Cc66MkfL.js\":\"efc9b0961b17093f\",\"/knowledge-medium/pr-preview/pr-1947/chunks/freezeExtensionImports-BZf61rUS.js\":\"a96ca46e13a77d9f\",\"/knowledge-medium/pr-preview/pr-1947/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1947/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1947/chunks/mc-wa-sqlite-U590AnR3.js\":\"a770742f909c0cd5\",\"/knowledge-medium/pr-preview/pr-1947/chunks/mc-wa-sqlite-async-Av3kd-3_.js\":\"2bfac1f16a70c534\",\"/knowledge-medium/pr-preview/pr-1947/chunks/react-3ySmnLT-.js\":\"b8074655343d6b72\",\"/knowledge-medium/pr-preview/pr-1947/chunks/react-4TfgDqo_.js\":\"65d45b61c32da969\",\"/knowledge-medium/pr-preview/pr-1947/chunks/react-B4rPoDzD.js\":\"bc60f944afaa4d53\",\"/knowledge-medium/pr-preview/pr-1947/chunks/react-B7VnXJVH.js\":\"e2beb33f71d98ecf\",\"/knowledge-medium/pr-preview/pr-1947/chunks/react-BQLWlQwq.js\":\"294a822d6b9ee44f\",\"/knowledge-medium/pr-preview/pr-1947/chunks/react-C2LfnXqw.js\":\"5d1cd42945bcb0ad\",\"/knowledge-medium/pr-preview/pr-1947/chunks/react-D3hkORrW.js\":\"4b26958585998141\",\"/knowledge-medium/pr-preview/pr-1947/chunks/react-DWEvDIjR.js\":\"9d576021e9a68624\",\"/knowledge-medium/pr-preview/pr-1947/chunks/react-dom-server-legacy.browser.production-Bb2WvgJh.js\":\"ac597733b280b81c\",\"/knowledge-medium/pr-preview/pr-1947/chunks/react-dom-server.browser.production-DGUKlzs1.js\":\"4529c52587dbcbb9\",\"/knowledge-medium/pr-preview/pr-1947/chunks/react-dom-server.edge.production-D5kTj--Z.js\":\"7f4b5449d67bfa88\",\"/knowledge-medium/pr-preview/pr-1947/chunks/server.browser-BLWOvG9y.js\":\"686c215c4f7fb664\",\"/knowledge-medium/pr-preview/pr-1947/chunks/textarea-BN7fApeH.js\":\"a8c0ac0932ff8488\",\"/knowledge-medium/pr-preview/pr-1947/chunks/ui-C01nKTiI.js\":\"626efd4e9627360c\",\"/knowledge-medium/pr-preview/pr-1947/chunks/wa-sqlite-CZGL1t0g.js\":\"c8f97accd8c809d0\",\"/knowledge-medium/pr-preview/pr-1947/chunks/wa-sqlite-async-hyy8gdzp.js\":\"e9ea0676ee1e343b\",\"/knowledge-medium/pr-preview/pr-1947/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1947/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1947/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1947/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1947/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1947/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1947/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1947/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1947/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1947/src/App.js\":\"8db78afeb586fd99\",\"/knowledge-medium/pr-preview/pr-1947/src/appUpdate.js\":\"4c460584dee640fd\",\"/knowledge-medium/pr-preview/pr-1947/src/appVersion.js\":\"ee12f0a2402aaf0f\",\"/knowledge-medium/pr-preview/pr-1947/src/bootstrap/initialLayout.js\":\"b66a0fd262dbbab4\",\"/knowledge-medium/pr-preview/pr-1947/src/bootstrap/openWorkspaceData.js\":\"f01b38a7d4c25178\",\"/knowledge-medium/pr-preview/pr-1947/src/bootstrap/resolveWorkspace.js\":\"aae909350041201d\",\"/knowledge-medium/pr-preview/pr-1947/src/bootstrap/workspaceBootstrap.js\":\"6f14b9eb7489ad5a\",\"/knowledge-medium/pr-preview/pr-1947/src/components/BlockComponent.js\":\"2a229101a6e8ee7a\",\"/knowledge-medium/pr-preview/pr-1947/src/components/BlockCrumbs.js\":\"0edf540e3a57109b\",\"/knowledge-medium/pr-preview/pr-1947/src/components/BlockEditor.js\":\"4854b7521df79eba\",\"/knowledge-medium/pr-preview/pr-1947/src/components/BlockLoadingPlaceholder.js\":\"5374f45f51e99ea3\",\"/knowledge-medium/pr-preview/pr-1947/src/components/BlockProperties.js\":\"50e6360b9e3e5eea\",\"/knowledge-medium/pr-preview/pr-1947/src/components/BlockSearchPicker.js\":\"4919df0c0ee1b3d8\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ConfirmBulkDeleteDialog.js\":\"24a575afcd7a7e8f\",\"/knowledge-medium/pr-preview/pr-1947/src/components/DividerHandle.js\":\"4d9cdaedc23e7d52\",\"/knowledge-medium/pr-preview/pr-1947/src/components/DraftEditor.js\":\"0307180074d12331\",\"/knowledge-medium/pr-preview/pr-1947/src/components/GutterPill.js\":\"3deface5f921a03e\",\"/knowledge-medium/pr-preview/pr-1947/src/components/Header.js\":\"0b1507656dc877fa\",\"/knowledge-medium/pr-preview/pr-1947/src/components/LazyBlockComponent.js\":\"3c62536de5510e5b\",\"/knowledge-medium/pr-preview/pr-1947/src/components/Login.js\":\"901d8748645308f6\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ZoomableSurface.js\":\"decbf5a7c0f355ad\",\"/knowledge-medium/pr-preview/pr-1947/src/components/editModeKeepalive.js\":\"6ae405c15a6a1960\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyDisplay/PropertyDisplayScope.js\":\"d2f73481d8c6b71c\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"8e2695e40f7b7c9d\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyEditors/RefPropertyEditor.js\":\"211b5ead32ad86e9\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyEditors/RefTargetTypePicker.js\":\"fe37e83ae93bf877\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyEditors/SelectPropertyEditor.js\":\"23f19cc05405cfb6\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyEditors/TypesPropertyEditor.js\":\"e963fdc0a451be1a\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyEditors/defaults.js\":\"13d59276bb4799a9\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyEditors/kernelValuePresets.js\":\"cf35ce23744f4bfe\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyEditors/selectablePresets.js\":\"7672c7f3111af7a9\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyEditors/typesPropertyUi.js\":\"097640aa072ff94e\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyPanel/AddPropertyForm.js\":\"05c7ed85e6d838a7\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyPanel/PropertyPicker.js\":\"e2104773f3ebf75a\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyPanel/PropertyRow.js\":\"052997b0ea0e1968\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyPanel/Rows.js\":\"feb1c61668eebfd6\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyPanel/actions.js\":\"5f2bc5a43a33367c\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyPanel/declarationOnly.js\":\"cb7a81e112fee188\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyPanel/layout.js\":\"d57cc0c623f8c0a5\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyPanel/model.js\":\"6dae4e2ed656f2c7\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyPanel/shapeUi.js\":\"97ea5260b5e289f1\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyPanel/shapes.js\":\"758ca49c451281e4\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyPanel/usePropertyEditingActivation.js\":\"811250cf16e710a4\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyPanel/visibility.js\":\"6581db8af60ba0b6\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyPanelSections.js\":\"6fe5ce8e99ff24e9\",\"/knowledge-medium/pr-preview/pr-1947/src/components/references/BlockEmbed.js\":\"7875b2ff50e700ab\",\"/knowledge-medium/pr-preview/pr-1947/src/components/references/BlockLink.js\":\"b241087d11a160d4\",\"/knowledge-medium/pr-preview/pr-1947/src/components/references/BlockRef.js\":\"1c876b9df5d4c4e5\",\"/knowledge-medium/pr-preview/pr-1947/src/components/references/CompactReferenceLink.js\":\"ff7c1ac4a522d227\",\"/knowledge-medium/pr-preview/pr-1947/src/components/references/ReferenceLink.js\":\"85f8b82a28aa16bb\",\"/knowledge-medium/pr-preview/pr-1947/src/components/references/cycleGuard.js\":\"29125b73fc7d48bf\",\"/knowledge-medium/pr-preview/pr-1947/src/components/references/cycleGuardContext.js\":\"a4b14c8c0a44189a\",\"/knowledge-medium/pr-preview/pr-1947/src/components/references/linkInteraction.js\":\"62444c6991df5c50\",\"/knowledge-medium/pr-preview/pr-1947/src/components/references/referenceLayout.js\":\"43790a33ce4ef76a\",\"/knowledge-medium/pr-preview/pr-1947/src/components/references/useBlockRefAncestors.js\":\"899ae511fbaf9737\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/BlockGutter.js\":\"6fb0fe9bcd55ae3d\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/BlockInfoDialog.js\":\"53ac088650520a0b\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/BlockReadText.js\":\"5e1f48e277b6af67\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/BlockTypeBlockRenderer.js\":\"06ca68478c6ed364\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/BulletHoverCard.js\":\"4caaa888b47fbb50\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/CodeMirrorContentRenderer.js\":\"d92f037a1f08fe08\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"bf6d9443e5a99d8a\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/ColumnResizeHandles.js\":\"efc95391ecaa52ba\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"f1b92a4609555e07\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/DefaultBlockRenderer.js\":\"106b9a71e9a76ee5\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/LayoutRenderer.js\":\"97eba9cccbd39785\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/MarkdownContentRenderer.js\":\"407f7bde20eb87d3\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/MissingDataRenderer.js\":\"ccaeb496ce801e26\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/PanelRenderer.js\":\"c6644d147ed04022\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/PropertySchemaBlockRenderer.js\":\"92d19331929438a3\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/TopLevelRenderer.js\":\"cbf6ca70a6406c3e\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/blockGutterMode.js\":\"3b88e27fa7a55b59\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/blockTitleText.js\":\"8c8819e88592399d\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/fieldCreationKeydown.js\":\"91804097d4582c66\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/layoutRootContext.js\":\"6fc45c6101e586fe\",\"/knowledge-medium/pr-preview/pr-1947/src/components/typeChip/TypeChip.js\":\"2e791200a7043c1d\",\"/knowledge-medium/pr-preview/pr-1947/src/components/typeChip/chipStyle.js\":\"d7b8558624ae63f9\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/anchored-floating.js\":\"f79c8224249d9342\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/button.js\":\"3f330735c569313b\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/card.js\":\"e532f24f9d394e3e\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/checkbox.js\":\"de2f0c37bdbb85c2\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/collapsible.js\":\"35a72a26794db541\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/command.js\":\"086cf0653391a603\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/context-menu.js\":\"3baab8f134411d06\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/dialog.js\":\"e0563dac669fd027\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/dropdown-menu.js\":\"6c1d7c4cb92ad60b\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/floating-listbox.js\":\"8d8dfaaf349a9e15\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/index.js\":\"bda558809e789bbc\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/input.js\":\"8ce6316575764fc2\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/kbd.js\":\"705536f039b6369c\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/label.js\":\"ace5af600818244d\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/textarea.js\":\"232d971715b8b2c8\",\"/knowledge-medium/pr-preview/pr-1947/src/components/useEditModeYieldKeepalive.js\":\"dc89cd1682e674ae\",\"/knowledge-medium/pr-preview/pr-1947/src/components/util/BootFallback.js\":\"32eb22100a025a58\",\"/knowledge-medium/pr-preview/pr-1947/src/components/util/FocusedRowLazyMount.js\":\"c2e102242399ed59\",\"/knowledge-medium/pr-preview/pr-1947/src/components/util/LazyViewportMount.js\":\"94d9c03ea8411ef4\",\"/knowledge-medium/pr-preview/pr-1947/src/components/util/LocalDbCorruptionFallback.js\":\"866793c72ac70c8b\",\"/knowledge-medium/pr-preview/pr-1947/src/components/util/error.js\":\"763740717863b7a5\",\"/knowledge-medium/pr-preview/pr-1947/src/components/util/lazyMountRegistry.js\":\"81caa9724c2ce394\",\"/knowledge-medium/pr-preview/pr-1947/src/components/util/suspense.js\":\"b958cacc6d46edcc\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/CreateWorkspaceDialog.js\":\"a703ee83a96f56c0\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/PendingInvitations.js\":\"f9b5f8a6cbcad1e6\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/SyncProgress.js\":\"7b53bd2b78496c57\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/UnlockProgress.js\":\"78e10a8018d4bd7a\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/WorkspaceKeyGate.js\":\"7601bb0e334b2013\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/WorkspaceSettingsDialog.js\":\"ac8ddf5c4c6ef3ae\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/WorkspaceSwitcher.js\":\"92d65a8f55062c2e\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/WorkspaceSyncGate.js\":\"d20503b115e0747f\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/conversion/ConversionFlow.js\":\"e38cbe829ce21b4d\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/conversion/ConversionFlowHost.js\":\"52bb9f231581874e\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/conversion/EncryptionSection.js\":\"6b749af465149675\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/conversion/attachmentPrompts.js\":\"b479885dc11a9f13\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/conversion/bundleFolderPrompts.js\":\"e8dde65646e7090c\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/conversion/conversionFlowDeps.js\":\"93f5e37999871960\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/conversion/conversionFlowStore.js\":\"1f787a860dac3de3\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/conversion/flowUi.js\":\"e5142ad17fc4beb7\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/conversion/useConversionRun.js\":\"ae1476a3ac4667d5\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/keyUi.js\":\"274c650d8e1b4de1\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/useCloseOnKeyLoss.js\":\"52a03a9927cfb3ea\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/useCloseOnServerE2ee.js\":\"61dce8a4535be43f\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/workspaceUnlocked.js\":\"c70a8ed0f0a20319\",\"/knowledge-medium/pr-preview/pr-1947/src/context/backgroundSubtree.js\":\"4e613a4c2ce08e58\",\"/knowledge-medium/pr-preview/pr-1947/src/context/block.js\":\"e9cb21fb763b93aa\",\"/knowledge-medium/pr-preview/pr-1947/src/context/layoutWsContext.js\":\"1f4fd36cceb3790c\",\"/knowledge-medium/pr-preview/pr-1947/src/context/propertyDisplay.js\":\"58a3b1626f22fd1e\",\"/knowledge-medium/pr-preview/pr-1947/src/context/repo.js\":\"0129bd2148622803\",\"/knowledge-medium/pr-preview/pr-1947/src/data/aliasClaim.js\":\"b578cb152d9e60ea\",\"/knowledge-medium/pr-preview/pr-1947/src/data/aliasSeatNamespace.js\":\"b04d67116b9fe95a\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/blockData.js\":\"6ec851e705797074\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/blockType.js\":\"c3278ea2cb59af53\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/changeScope.js\":\"cb5e54d008371dcb\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/codecs.js\":\"fc3540eceeea373a\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/derivedData.js\":\"4b3b1b8aa5958770\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/errors.js\":\"64557a4dc97315b8\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/events.js\":\"44750285995be4c6\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/handle.js\":\"b5fe6018ca63d9b2\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/index.js\":\"fbe40da6c7bdf084\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/mutator.js\":\"030932e30fc840ba\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/processor.js\":\"b4e9138e31c870d1\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/propertySchema.js\":\"fdbd9364543cfa31\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/query.js\":\"0467d72c05c82690\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/sameTxProcessor.js\":\"52c18babda1e96cf\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/schema.js\":\"b5fe6018ca63d9b2\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/tx.js\":\"b5fe6018ca63d9b2\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/typedBlockQuery.js\":\"f495203580ea1d38\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/user.js\":\"d10bfd374c151c18\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/valuePresetCore.js\":\"b11e96e9e823da99\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/valuePresets.js\":\"b459d336de55cd55\",\"/knowledge-medium/pr-preview/pr-1947/src/data/attachmentCleanerIOVerb.js\":\"1bc57b0f03f6f1d9\",\"/knowledge-medium/pr-preview/pr-1947/src/data/block.js\":\"9d40191313fc6802\",\"/knowledge-medium/pr-preview/pr-1947/src/data/blockCache.js\":\"95c46548472c82a2\",\"/knowledge-medium/pr-preview/pr-1947/src/data/blockId.js\":\"f537f20491347982\",\"/knowledge-medium/pr-preview/pr-1947/src/data/blockLiveness.js\":\"f6cc814db9a7af97\",\"/knowledge-medium/pr-preview/pr-1947/src/data/blockMerge.js\":\"76de526b91b87d05\",\"/knowledge-medium/pr-preview/pr-1947/src/data/blockSchema.js\":\"f1d4eb8e6a52eee4\",\"/knowledge-medium/pr-preview/pr-1947/src/data/blockTypeLookup.js\":\"eb6c907312a0791f\",\"/knowledge-medium/pr-preview/pr-1947/src/data/blockTypes.js\":\"820dbae94e328f9b\",\"/knowledge-medium/pr-preview/pr-1947/src/data/childrenView.js\":\"a7c9f497ecbee84b\",\"/knowledge-medium/pr-preview/pr-1947/src/data/clientContext.js\":\"05f34527d11f0146\",\"/knowledge-medium/pr-preview/pr-1947/src/data/dbFileSiblings.js\":\"0136e14b97590d55\",\"/knowledge-medium/pr-preview/pr-1947/src/data/definitionSeeds.js\":\"d703a0820d77b673\",\"/knowledge-medium/pr-preview/pr-1947/src/data/derivedIds.js\":\"cdcc734a07478deb\",\"/knowledge-medium/pr-preview/pr-1947/src/data/drawnSubtree.js\":\"c6343face0c80b92\",\"/knowledge-medium/pr-preview/pr-1947/src/data/facetBridge.js\":\"d1fbeefedd63df0e\",\"/knowledge-medium/pr-preview/pr-1947/src/data/facets.js\":\"82664370a1ed4b9f\",\"/knowledge-medium/pr-preview/pr-1947/src/data/globalState.js\":\"81f2fb1930a1cf0d\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/aliasClaimRederiveProcessor.js\":\"2fc30dabaabc4b5d\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/ancestorBatch.js\":\"215e8e39a2fe4e06\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/blockTypeTypeifyProcessor.js\":\"c31b8571dad7bead\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/clientSchema.js\":\"ca34b87a3930492b\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/commitPipeline.js\":\"6cdf18413d761f36\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/devAssertions.js\":\"639788ebd52c6d09\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/firstSync.js\":\"89f1d4a7cd52d976\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/freshInitialLoad.js\":\"bcd8768763cb151c\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/graphBackfillClaim.js\":\"8b65ca1a3378bedf\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/handleStore.js\":\"8a76fb0abbda945f\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/idleMarkerJobs.js\":\"27d1a3b1df924845\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/initialDownload.js\":\"0163ee6be911f3c3\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/initializeClientDatabase.js\":\"368f2691739900b5\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/jsonCanonical.js\":\"18f4a991d9fb6fdb\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/kernelInvalidation.js\":\"beea5116b3deefa6\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/kernelProcessors.js\":\"d7d32c08d26ade38\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/kernelQueries.js\":\"d84ccdf537543177\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/mergeTypeMembershipProcessor.js\":\"7a1093656c303a3d\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/normalizeReferencesProcessor.js\":\"71781a3a5cd37211\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/poolInstrumentation.js\":\"b4e11e8ec57ed445\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/processorRunner.js\":\"90c3b4dc7a0783c1\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/propertyCellBackfill.js\":\"3bc4dfcd7b78637b\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/propertyChildMint.js\":\"24902e8f77ec56ec\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/propertyChildrenProcessor.js\":\"d9bbae8efb789c31\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/propertyDefinitionChangeProcessor.js\":\"f24a5494e5bf294d\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/propertyDefinitionSynthesis.js\":\"264d02d01fece7d8\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/propertyKeyScan.js\":\"a02efcc404077c12\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/propertySchemaResolution.js\":\"c92150936756ef5f\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/propertyValueEdits.js\":\"8485b03c86aecfc3\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/raiseProtocol.js\":\"3573186780754237\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/readBatch.js\":\"9219326aff8062b0\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/refProjection.js\":\"59664b724fa37265\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/referenceTargetLookups.js\":\"feefa35de5c943ec\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/referenceTargetProcessor.js\":\"db00275e0c5970e2\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/replayMerge.js\":\"6beb36114e15e3e1\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/sqlBinds.js\":\"17afe840d44d5373\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"1ce1506eedb53d56\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/syncObserver/arrivalProcessors.js\":\"e5f957e1877746fc\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/syncObserver/invalidate.js\":\"3025a0813e28039f\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/syncObserver/materialize.js\":\"173196ec22a1f50c\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/syncObserver/observer.js\":\"88d8cf220af37998\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/syncObserver/reconcile.js\":\"fe9824477b0d149c\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/timingMetrics.js\":\"4a613cb965ec4ffc\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/treeQueries.js\":\"3c626b88f6d5b34f\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/txEngine.js\":\"3dda8f022fa89b50\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/txSnapshots.js\":\"eb62b8358b2d5f2d\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/typedBlockQuery.js\":\"dc5dfd5738daa7cb\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/undoManager.js\":\"9c12908cd1be0128\",\"/knowledge-medium/pr-preview/pr-1947/src/data/invalidation.js\":\"fd8d617e3193c3be\",\"/knowledge-medium/pr-preview/pr-1947/src/data/kernelDataExtension.js\":\"edc60a556b2c4ad0\",\"/knowledge-medium/pr-preview/pr-1947/src/data/kernelPage.js\":\"f0460badc0d4ed85\",\"/knowledge-medium/pr-preview/pr-1947/src/data/kernelValuePresetCores.js\":\"a18a787244d26bb1\",\"/knowledge-medium/pr-preview/pr-1947/src/data/localDbCorruptionSignal.js\":\"ab32af28e0ce2daa\",\"/knowledge-medium/pr-preview/pr-1947/src/data/localDbStorage.js\":\"ff9c431921c110cc\",\"/knowledge-medium/pr-preview/pr-1947/src/data/localDbVfs.js\":\"920ef0f895270cc2\",\"/knowledge-medium/pr-preview/pr-1947/src/data/localSchema.js\":\"db514d7f046a8b53\",\"/knowledge-medium/pr-preview/pr-1947/src/data/maintenance.js\":\"af290e4eda652599\",\"/knowledge-medium/pr-preview/pr-1947/src/data/mergeProperties.js\":\"af509fee2e4fe6f7\",\"/knowledge-medium/pr-preview/pr-1947/src/data/metricsConsoleHook.js\":\"6007b8e07fd925ea\",\"/knowledge-medium/pr-preview/pr-1947/src/data/migrationsPage.js\":\"b031490bdab7cbe9\",\"/knowledge-medium/pr-preview/pr-1947/src/data/mutators.js\":\"db654da32cdf7573\",\"/knowledge-medium/pr-preview/pr-1947/src/data/orderKey.js\":\"111bfda1c59c7fa0\",\"/knowledge-medium/pr-preview/pr-1947/src/data/orderKeyPlacement.js\":\"c93717babac49fee\",\"/knowledge-medium/pr-preview/pr-1947/src/data/outlineSurface.js\":\"8584b87109352435\",\"/knowledge-medium/pr-preview/pr-1947/src/data/pendingEditorContent.js\":\"6e304775265f88f3\",\"/knowledge-medium/pr-preview/pr-1947/src/data/pendingUploadsSql.js\":\"851b7eddfeaffe06\",\"/knowledge-medium/pr-preview/pr-1947/src/data/pluginStateExtensions.js\":\"73c8a7694d9ccd00\",\"/knowledge-medium/pr-preview/pr-1947/src/data/powerSyncLogger.js\":\"adf8ce9a85329cbf\",\"/knowledge-medium/pr-preview/pr-1947/src/data/projectorRuntime.js\":\"2a40e8816613c52c\",\"/knowledge-medium/pr-preview/pr-1947/src/data/properties.js\":\"55d7bc3c198010c7\",\"/knowledge-medium/pr-preview/pr-1947/src/data/propertiesPage.js\":\"b84c72466af5889f\",\"/knowledge-medium/pr-preview/pr-1947/src/data/propertyChildren.js\":\"dc5b2f2df8c60fed\",\"/knowledge-medium/pr-preview/pr-1947/src/data/propertyDefinitionFanout.js\":\"e0d2b4148525c799\",\"/knowledge-medium/pr-preview/pr-1947/src/data/propertyDefinitionMetadata.js\":\"af7d7445506cfe14\",\"/knowledge-medium/pr-preview/pr-1947/src/data/propertyDefinitionRegistry.js\":\"cd97a974721bb98f\",\"/knowledge-medium/pr-preview/pr-1947/src/data/propertyDisplayMode.js\":\"b63b13cdf2d8f4a7\",\"/knowledge-medium/pr-preview/pr-1947/src/data/propertyRowCreation.js\":\"7bad7b9f0032f559\",\"/knowledge-medium/pr-preview/pr-1947/src/data/propertySchemaCreation.js\":\"67eacc05986343d3\",\"/knowledge-medium/pr-preview/pr-1947/src/data/propertySeeds.js\":\"a8c118fa5905f571\",\"/knowledge-medium/pr-preview/pr-1947/src/data/recentsPage.js\":\"dcfa074424cda1d9\",\"/knowledge-medium/pr-preview/pr-1947/src/data/refTargetComparableProperty.js\":\"015515eff43db7c9\",\"/knowledge-medium/pr-preview/pr-1947/src/data/referenceBlock.js\":\"3a3f5fd4af26a373\",\"/knowledge-medium/pr-preview/pr-1947/src/data/rejectedUploads.js\":\"1f200f6e619188d8\",\"/knowledge-medium/pr-preview/pr-1947/src/data/releasePowerSyncConnection.js\":\"d9f1d70460b57075\",\"/knowledge-medium/pr-preview/pr-1947/src/data/repo.js\":\"47b16f578fc37e67\",\"/knowledge-medium/pr-preview/pr-1947/src/data/repoProvider.js\":\"40bec16c315cdf6e\",\"/knowledge-medium/pr-preview/pr-1947/src/data/rowProperty.js\":\"99fd3f75566365f3\",\"/knowledge-medium/pr-preview/pr-1947/src/data/searchFilter.js\":\"ce785199e1735b69\",\"/knowledge-medium/pr-preview/pr-1947/src/data/seedIdentityLedger.js\":\"415764453f75216c\",\"/knowledge-medium/pr-preview/pr-1947/src/data/stateBlocks.js\":\"4f872cde71bde9f4\",\"/knowledge-medium/pr-preview/pr-1947/src/data/structuralEditPolicy.js\":\"483ff6bdf16d5cab\",\"/knowledge-medium/pr-preview/pr-1947/src/data/structuralInsert.js\":\"b4b903e2c8fea027\",\"/knowledge-medium/pr-preview/pr-1947/src/data/subtreeDelete.js\":\"47a32fb488ce2ec2\",\"/knowledge-medium/pr-preview/pr-1947/src/data/syncStreamLock.js\":\"d640dacc5cde5710\",\"/knowledge-medium/pr-preview/pr-1947/src/data/syncedTableSqlRecognizer.js\":\"23404eb8cf34d13c\",\"/knowledge-medium/pr-preview/pr-1947/src/data/syncedTableWriteGuard.js\":\"7f6ecbae42aaa207\",\"/knowledge-medium/pr-preview/pr-1947/src/data/targets.js\":\"2762c6c21ec61663\",\"/knowledge-medium/pr-preview/pr-1947/src/data/typeColors.js\":\"2f724dc34979d7a5\",\"/knowledge-medium/pr-preview/pr-1947/src/data/typeDefinitionMetadata.js\":\"7f5244e91a4e670e\",\"/knowledge-medium/pr-preview/pr-1947/src/data/typeDefinitionRegistry.js\":\"abd4936087d94f49\",\"/knowledge-medium/pr-preview/pr-1947/src/data/typeExtraction.js\":\"81b1c270edc4702f\",\"/knowledge-medium/pr-preview/pr-1947/src/data/typeInitialValues.js\":\"6d63ba5aac631993\",\"/knowledge-medium/pr-preview/pr-1947/src/data/typePropertyGroups.js\":\"f40a69a09c69f30b\",\"/knowledge-medium/pr-preview/pr-1947/src/data/typeSeeds.js\":\"fd54aea66a9caa0c\",\"/knowledge-medium/pr-preview/pr-1947/src/data/typeTagger.js\":\"bc3369ea9c2309c1\",\"/knowledge-medium/pr-preview/pr-1947/src/data/typedRecords.js\":\"9ac7779dc357e7e7\",\"/knowledge-medium/pr-preview/pr-1947/src/data/typesPage.js\":\"716e74fc6d4472c3\",\"/knowledge-medium/pr-preview/pr-1947/src/data/userPrefs.js\":\"aa173d96860a93c1\",\"/knowledge-medium/pr-preview/pr-1947/src/data/userSchemasService.js\":\"5147cf2fa4b3c0fc\",\"/knowledge-medium/pr-preview/pr-1947/src/data/userTypesService.js\":\"0900f19e41a4c09b\",\"/knowledge-medium/pr-preview/pr-1947/src/data/valuePresetRegistry.js\":\"52eb038eff03741f\",\"/knowledge-medium/pr-preview/pr-1947/src/data/visibleChildren.js\":\"5d65c2e6e453a498\",\"/knowledge-medium/pr-preview/pr-1947/src/data/workspaceConversion.js\":\"a6f1cd785cf574aa\",\"/knowledge-medium/pr-preview/pr-1947/src/data/workspaceFirstSync.js\":\"d87ff49534798f9c\",\"/knowledge-medium/pr-preview/pr-1947/src/data/workspaceIdNamespace.js\":\"e742125719b03075\",\"/knowledge-medium/pr-preview/pr-1947/src/data/workspaceSchema.js\":\"0ddbf5012ded4d70\",\"/knowledge-medium/pr-preview/pr-1947/src/data/workspaces.js\":\"14d01d7adce28e05\",\"/knowledge-medium/pr-preview/pr-1947/src/data/writeAheadLog.js\":\"63d3641c46dab0bf\",\"/knowledge-medium/pr-preview/pr-1947/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1947/src/editor/BlockPasteShellDecorator.js\":\"ed0ee2e9b4bcd1cd\",\"/knowledge-medium/pr-preview/pr-1947/src/editor/atTrigger.js\":\"dc3573861f034ba2\",\"/knowledge-medium/pr-preview/pr-1947/src/editor/autocomplete.js\":\"5975112c11f5109e\",\"/knowledge-medium/pr-preview/pr-1947/src/editor/codeMirrorExtensions.js\":\"93f0c378b517a2fe\",\"/knowledge-medium/pr-preview/pr-1947/src/editor/contentFlush.js\":\"57929f1444ffbd33\",\"/knowledge-medium/pr-preview/pr-1947/src/editor/defaultInteractions.js\":\"3113d9a6d9500fae\",\"/knowledge-medium/pr-preview/pr-1947/src/editor/editSettleSignal.js\":\"9cd138093744201a\",\"/knowledge-medium/pr-preview/pr-1947/src/editor/insertImage.js\":\"bbd654d7fea27bdb\",\"/knowledge-medium/pr-preview/pr-1947/src/editor/referenceCompletionRange.js\":\"24a2b65856760f31\",\"/knowledge-medium/pr-preview/pr-1947/src/editor/referenceTargetTypes.js\":\"50918dde52cb91c8\",\"/knowledge-medium/pr-preview/pr-1947/src/editor/syntaxContext.js\":\"6ca2521ceeb3a121\",\"/knowledge-medium/pr-preview/pr-1947/src/editor/triggerMatch.js\":\"05ee0ac691a7da53\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/AppRuntimeProvider.js\":\"178c2b91c36e2b5d\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/BlockFocusShellDecorator.js\":\"88a350ca371c6e1a\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/ExtensionRenderBoundary.js\":\"41eb4c31a258574f\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/PanelContentRecovery.js\":\"f9bebff61e5ab7b5\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/apiCatalog.js\":\"a70198a35d7d32ed\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/appRuntimeController.js\":\"84bd0e87d8e39b8e\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/approveExtensionHere.js\":\"e2cfa31266db9f57\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/armedCutAppMount.js\":\"c22d5bdcb6b76892\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/batchableKeyedStore.js\":\"39f1902be81c5164\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/blockInteraction.js\":\"b16d16c24b59f90c\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/blockSelectionAction.js\":\"9afb5a261152ecf0\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/buildApprovalRecord.js\":\"3fba9c7a6acf2be4\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/compileExtensionModule.js\":\"983093f11f4c7f9b\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/compiledModuleCache.js\":\"cf96d9ce5bef4b89\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/continuousGestures.js\":\"95dfe3f400b043e2\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/core.js\":\"5840557acf13d90a\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/defaultRenderers.js\":\"3d472d2c75c7dbbe\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/definitionFanoutAppMount.js\":\"80be849387dd8c45\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/dialogAppMount.js\":\"dba771c410747cba\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/dynamicExtensionSeeds.js\":\"10fd9e98683995b6\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/dynamicExtensions.js\":\"a4432cef61fb8281\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/exampleExtensions.js\":\"c01e563c8732c5e9\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/extensionApprovalStatus.js\":\"3623f0d9572e9f8a\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/extensionImportPolicy.js\":\"f849fb730e2c50f3\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/extensionLoadErrorToast.js\":\"0fc4957126d1955a\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/extensionLoadErrors.js\":\"2ea8dc43c8bd4cfa\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/extensionLookup.js\":\"ca964de0e08db623\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/extensionToggles.js\":\"0ce299c7478335da\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/extensionUtilitiesCss.js\":\"a462cecbd673a27c\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/kernelPageDeletionGuard.js\":\"d4f0029b19994c05\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/liveRuntime.js\":\"d20f706894edaaf8\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/normalizeExtensionSource.js\":\"83363532247349fb\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/openExtensionsSettings.js\":\"95a2206b16680891\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/overridesCache.js\":\"71ecefd49c17e47f\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/pluginIds.js\":\"16e81d57d4b134b6\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/processorRejectionToast.js\":\"e7cde5bec50d14d9\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/runtimeActions.js\":\"118973d2889a703e\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/runtimeContext.js\":\"10593df2a6746e80\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/staticAppExtensions.js\":\"a0883cbd526a031b\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/staticDataExtensions.js\":\"11a9ec2d40ccfeaf\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/toastAppMount.js\":\"2b9a9efef53eaed8\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/transpileExtension.js\":\"0a2f8d3e1e206e78\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/useOverrides.js\":\"21603735fdca9cf4\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/useShortcutSurfaceActivations.js\":\"7814eeff8347249d\",\"/knowledge-medium/pr-preview/pr-1947/src/facets/discoverToggleTree.js\":\"a94f675ac4805025\",\"/knowledge-medium/pr-preview/pr-1947/src/facets/facet.js\":\"ce81cfb97c64eb90\",\"/knowledge-medium/pr-preview/pr-1947/src/facets/resolveAppRuntime.js\":\"1060176567c240f4\",\"/knowledge-medium/pr-preview/pr-1947/src/facets/runtimeEvents.js\":\"a8322be435e73cf8\",\"/knowledge-medium/pr-preview/pr-1947/src/facets/togglable.js\":\"9d05b56991126468\",\"/knowledge-medium/pr-preview/pr-1947/src/facets/variantFacet.js\":\"44e2141edd195592\",\"/knowledge-medium/pr-preview/pr-1947/src/facets/verbFacet.js\":\"ca632f70c3d216c2\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/block.js\":\"2094da1c36f51a26\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/focusedChild.js\":\"e5dd6a5a5c59e739\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/propertySchemas.js\":\"819b8f80e63ae059\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/typeRegistry.js\":\"d16bb46767e42af3\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/useAncestorCrumbs.js\":\"bfcc58e45d18e108\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/useAutocompleteListbox.js\":\"0fd4a986c7e2ef3b\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/useDebouncedSearch.js\":\"9e7afcee7d50c16a\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/useDebouncedValue.js\":\"cca7f184de536140\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/useFacetValue.js\":\"4c75c119b41b1908\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/useIsFocalRender.js\":\"da67b59ada1a882d\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/useIsReadOnly.js\":\"f7883fd5440d4997\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/useMaterializeBacklog.js\":\"816aa28395ce5812\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/useMinuteClock.js\":\"cf97965a1f7793a1\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/usePanelLayoutProjection.js\":\"0d0b80d14430feb3\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/usePendingInvitations.js\":\"f4e0cedfe5999aa7\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/useRendererRegistry.js\":\"3cb2a3d35906bc1e\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/useRetainedFieldRows.js\":\"ec960b76a03a13b6\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/useWorkspaces.js\":\"1045afadc4b18a1c\",\"/knowledge-medium/pr-preview/pr-1947/src/lib/utils.js\":\"dd4770c84efd0b98\",\"/knowledge-medium/pr-preview/pr-1947/src/main.js\":\"5a998a235104acbc\",\"/knowledge-medium/pr-preview/pr-1947/src/markdown/MarkdownImage.js\":\"f34a38297357fab0\",\"/knowledge-medium/pr-preview/pr-1947/src/markdown/blockSeparators.js\":\"c37f4f1c04037cf1\",\"/knowledge-medium/pr-preview/pr-1947/src/markdown/context.js\":\"c1bb4cb9a7330445\",\"/knowledge-medium/pr-preview/pr-1947/src/markdown/defaultMarkdownExtension.js\":\"dc02b6d76f59b2a8\",\"/knowledge-medium/pr-preview/pr-1947/src/markdown/extensions.js\":\"13915fb710fc3a11\",\"/knowledge-medium/pr-preview/pr-1947/src/markdown/renderMarkdownHtml.js\":\"4f3723fe26dc8a35\",\"/knowledge-medium/pr-preview/pr-1947/src/minimal-editor.js\":\"c99c7201e7584bd8\",\"/knowledge-medium/pr-preview/pr-1947/src/paste/armedCut.js\":\"dde97a8b02908c1e\",\"/knowledge-medium/pr-preview/pr-1947/src/paste/captureMediaVerb.js\":\"659d07c8aa9a2ff9\",\"/knowledge-medium/pr-preview/pr-1947/src/paste/clipboard.js\":\"1ca9731634ee0af6\",\"/knowledge-medium/pr-preview/pr-1947/src/paste/decision.js\":\"5aff5013041aa189\",\"/knowledge-medium/pr-preview/pr-1947/src/paste/operations.js\":\"c953a34eea73240d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/account-header/AccountHeaderItem.js\":\"1463defbc4b59c0f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/account-header/index.js\":\"6945f85647eb601b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"6e0e83fbe40dc8f5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-dispatch-companion/askAgent.js\":\"b0103c7a4c765065\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-dispatch-companion/askedStore.js\":\"0db672dba5d43549\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"95353b44211955db\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-dispatch-companion/chipState.js\":\"489145c1ff3a62d4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-dispatch-companion/dataExtension.js\":\"b4dd24092c9fe613\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-dispatch-companion/index.js\":\"40610603d2757cc6\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"5a17add62d73e54b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-dispatch-companion/retryAgent.js\":\"a2f4b79a277a3307\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-dispatch-companion/schema.js\":\"50e77c79e07fb41f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/AgentTokensDialog.js\":\"374353c93579d6ba\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/BridgePairingDialog.js\":\"dc406bf112327acf\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/addMedia.js\":\"b2d9639a8767dba7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/agentViews/backlinks.js\":\"70a029433e11a6bc\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/agentViews/block.js\":\"3cc1d6545ca5a20f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/agentViews/context.js\":\"28bc9e943551b2aa\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/agentViews/displayIds.js\":\"10903f6be6fb6c13\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/agentViews/index.js\":\"5e6d06027133d944\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/agentViews/outline.js\":\"d13d6d18b3b6cd11\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/agentViews/properties.js\":\"17a845458f43067e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/agentViews/refs.js\":\"d3295e43ddd1ba64\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"93a77c5e2b1b6ba2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/agentViews/search.js\":\"bae730bb447a82e2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/agentViews/shared.js\":\"8f3f3e9bc9a52eb5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"1aa42f30486f30ae\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/agentViews/text.js\":\"130d9ef14d218324\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/agentWrites.js\":\"59bcadaece488b62\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/authoringCatalog.js\":\"d083520959a8ac61\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/blockRefTargets.js\":\"466a736f62987c26\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/bridge.js\":\"c3037163fe504a87\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/bridgeLoop.js\":\"97c90a8fb16ee460\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/changeHistory.js\":\"2009587e93d9c6d3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/commands.js\":\"35668612134c7114\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/commentsCommands.js\":\"e6c973363816ab9b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/dataExtension.js\":\"5f1262e7829423c4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/dataModelGuide.js\":\"8b75320ee8935d7e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/dayPropertyInputs.js\":\"fc8fcadf1702d92a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/describeRuntime.js\":\"f51d5113f3cbddb9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/extensionLint.js\":\"2d90a0971c8a2138\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/grainAudit.js\":\"f4071f08cd8b447f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/healthCommand.js\":\"df6236177ce0a128\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/index.js\":\"b757c5edd3270fa8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/presetIdentity.js\":\"d3b5adaf126cefd7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"ca52d8e1033467ce\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/readMedia.js\":\"0a4fc39217e7ace1\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/schema.js\":\"5efd41874b2d7ae3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/serialization.js\":\"cbdb1151dfe4f174\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/targets.js\":\"54606eadbda6ace3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/tokens.js\":\"80ee064853fe829f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/watchEvents.js\":\"48a12ecf0e833502\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/workspaceGuard.js\":\"9c3f48f33326cbf9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/writeCommands.js\":\"6336baf378a93eca\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/alias/AliasCollisionToast.js\":\"f789887f54a6e7c1\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/alias/DuplicateNameBanner.js\":\"a1cc9dde0572fdb8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/alias/collisionMerge.js\":\"68d634c1b70af44f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/alias/dataExtension.js\":\"2b4ebdaa78345a26\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/alias/index.js\":\"4732d0095dd24eaa\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/alias/mergeCollisionAction.js\":\"f9cb93e243f83314\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/alias/pageStyling.js\":\"675771250127c07d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/alias/rejectionToast.js\":\"5133796de2f3ecb7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/alias/syncProcessor.js\":\"b4fb9baa613a27a5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/actions.js\":\"1efb96e2bd137b88\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/addComment.js\":\"5785d2a50fe656c5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/anchor.js\":\"c05ad9841fb7f1a4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/anchorState.js\":\"7b9a0b4da11debdb\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/commentCard.js\":\"51f68016b228b168\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/commentLinks.js\":\"1e7d38ade4515dea\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/commentMoveActions.js\":\"9c4d4599a9fbf841\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/commentTargetPicker.js\":\"84f7aeb0654aab37\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/confirmThreadDeletion.js\":\"436419d25c8fc404\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/container.js\":\"862d61f632887300\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/dataExtension.js\":\"5d7da0145d6e34c5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/deleteComment.js\":\"721c175957911b68\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/highlights.js\":\"e200af6c4709f782\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/index.js\":\"87cb4f74ac16a90f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/linkedCommentsPill.js\":\"6eee532b5a22a9be\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/margin.js\":\"c4a8f01970e95fd4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/marginAnchorLinks.js\":\"b769c35533aa7842\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/marginSchema.js\":\"2912709cd5241181\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/newComment.js\":\"fe4ff366101799c2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/placement.js\":\"bdaee0fc5ac85dc3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/queries.js\":\"1c66c4fec803f598\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/quotePosition.js\":\"0d65ce463318231f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/quotedIn.js\":\"fbd7defdc1a6588f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/quotedRange.js\":\"cdb8e60ad216e842\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/rangeRefs.js\":\"622ca4bad72d2ac5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/readHighlights.js\":\"6b34811e17071369\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/readSelection.js\":\"18d566bcdd901cd9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/readSelectionUi.js\":\"b8193964a1d44640\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/reanchor.js\":\"3d50b16e2a634e58\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/schema.js\":\"a16e0dc81fa00c9c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/scope.js\":\"58395aa219b61eb0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/scopeThreads.js\":\"c18fc69c1aa3927c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/splitRetarget.js\":\"29e762228e49312f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/suggestionCard.js\":\"8529deb7c702bf3b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/suggestions.js\":\"29244e8b114308f1\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/summaries.js\":\"ca8591eb7a79d476\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/summaryBatch.js\":\"cfb603bbe2263815\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/surface.js\":\"dce5088888d14f68\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/threadNavigation.js\":\"1fb1db15caed40f0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/threads.js\":\"84953c852063802b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/ui.js\":\"1f414d1aa269f320\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/uiStore.js\":\"c894bebdb8da12eb\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/app-intents/appIntents.js\":\"65fd601db7723eda\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/app-intents/index.js\":\"f90baefa0f24b251\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/app-update-prompt/index.js\":\"2c2ea9fd1b729bb3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/app-update-prompt/status.js\":\"60b68486c2da10f8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"9b040cca6186ead8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/MediaBlockRenderer.js\":\"6ea822b38a576fc1\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/MediaDownLaneReplicator.js\":\"88310c190ed7a00e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/MediaUploadReconciler.js\":\"723d85fa179500ce\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/assetDownLane.js\":\"136aa14f2a89a920\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/assetResolver.js\":\"7c088f80c2ad67a8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/assetUpload.js\":\"40641ac6a1707b7e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/attachmentCleanerIO.js\":\"5da7e28ba3747dd7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/audit/supabaseAuditIO.js\":\"992d320b8a29457c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/blobStore.js\":\"8f7ca2ddc2df2d7d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/browserMedia.js\":\"2d790fab0816bed8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/byteStore.js\":\"8350c1983a04ec2f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/cleanerIO.js\":\"ec7deced6d2add60\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/cleanupAttachments.js\":\"b186610bd9d02b06\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/dataExtension.js\":\"eb57a2702ac92c96\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/downLane.js\":\"70e914e5c848060c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/index.js\":\"65c3eb312378b0e9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/insertImageContribution.js\":\"4b5ccde4f5e1ac7e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/laneArming.js\":\"17f784367bc07dbc\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/laneLock.js\":\"fdf5ccc41bc2af29\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/mediaBlock.js\":\"f879a29d048202e2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/mediaCapture.js\":\"407865df6a766098\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/mediaLanes.js\":\"d8dd3b31578f9e27\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/mediaViewers.js\":\"f5bd04363f5d85e7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/mediaViewersFacet.js\":\"f105f0d767eac9ca\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/pasteCapture.js\":\"8be456d8cc6e68db\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/resolver.js\":\"21afea420ddba8f3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/retryUploadsAction.js\":\"211deacf6ac23f56\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/storagePaths.js\":\"d0dfcafdabd6d616\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/uploadDrain.js\":\"7322183c2d886833\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/uploadLaneStatus.js\":\"66bc18f09bf04b6a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/uploadReconcile.js\":\"246389e93f8ba500\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/uploadRecovery.js\":\"cd56af72eb7eadcf\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/uploadStore.js\":\"6c54ef78ff085d66\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/useAssetObjectUrl.js\":\"05c76aa33b014cc5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"c59c03bf64587320\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks-view/BacklinksViewSection.js\":\"00f54d8c7980f361\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks-view/facet.js\":\"2501a7921c9d4722\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks-view/index.js\":\"4f1f26f1302f187c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks-view/prop.js\":\"8a4c0076f37dca15\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/BacklinkFilters.js\":\"691cb24f0c8baf9a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"48c194c74c968bb1\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/BlockEntry.js\":\"25f4a4844862cd96\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/LinkedReferences.js\":\"befe5ebd31333760\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"1dca87b613bd25be\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/dailyNoteDefaults.js\":\"4573675e4fbcd87a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/dataExtension.js\":\"df5103c7603e0433\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/edgeExclusions.js\":\"8fec14baffc35fd5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/filterProperty.js\":\"a1c9c1cedeb50f12\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/index.js\":\"c799898901b3c09f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"9af4f3478c8f07e6\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/inline-counts/applies.js\":\"9f0fde82c3d873af\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/inline-counts/countQuery.js\":\"a7e1a793238d5d5b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/inline-counts/expansionStore.js\":\"014895ad856c7c93\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/inline-counts/index.js\":\"44dde86f49bbcb86\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"d98cb099ac3bb0a7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/presentationInvalidation.js\":\"c19cb88ea31b3bcf\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/propertyEditorOverride.js\":\"a02ef6ec7033347f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/propertyFilter.js\":\"bfcffcfa933f79b9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/query.js\":\"a748d495e92e28f6\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/resolveFilter.js\":\"f978a4663e718a2a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/sourceBatch.js\":\"5d88a97f4efa7a17\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/sources.js\":\"ad0512d9f346c46a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/useBacklinks.js\":\"cf7123dc85058c46\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"8265f9b2b8800c4a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/birthday/BirthdayCelebration.js\":\"d5674bab8e42c9c6\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/birthday/BirthdayOverlay.js\":\"bbaf61255df2899a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/birthday/gate.js\":\"d1c1bb1454d09476\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/birthday/index.js\":\"252449db3ada56ed\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/birthday/wolfTheme.js\":\"0e630fe15668b305\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-drag/BlockDragLayer.js\":\"692ea0d3028959fa\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-drag/dragController.js\":\"2e776c4871ebea03\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-drag/dropTarget.js\":\"31bdd755caf03a77\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-drag/index.js\":\"588757f6a0124490\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-drag/projection.js\":\"3a0a952b1ecd7f54\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-info/BlockMetaCard.js\":\"427d4a77b5808375\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-info/index.js\":\"95c363f12e25bbab\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-tagging/AddTagDialog.js\":\"5c657daf2238b191\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"d7de943ddc7659f3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-tagging/TagNameIssueHint.js\":\"53423f74e73b0ddc\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-tagging/addTagAction.js\":\"b1bd115c4051e171\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-tagging/appendTag.js\":\"9b3045e2818b0d4e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-tagging/config.js\":\"4fa9da1dc905f423\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-tagging/dataExtension.js\":\"349e9b49815057a2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-tagging/index.js\":\"b30315b824453ce0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-tagging/propertyEditorOverride.js\":\"652485d0d4d80e49\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/breadcrumbs/BreadcrumbList.js\":\"8d6afd5c593bde74\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"fb26ff08fd4bf14b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/breadcrumbs/Breadcrumbs.js\":\"be49abd4cb3c60f0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"f413103cfeb99464\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"38f74013840a0b83\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/breadcrumbs/index.js\":\"73ebd570906e9088\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"f754a257c9575ab7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/character-counter/CharacterCountItem.js\":\"4cb9702317349799\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/character-counter/ProfilePropertyEditor.js\":\"bee6d3831038b436\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/character-counter/actions.js\":\"4ef614d88020255a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/character-counter/blockType.js\":\"8601f655953e4f0d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/character-counter/charCount.js\":\"8acbdaf467475758\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/character-counter/dataExtension.js\":\"33d3208d340d09e9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/character-counter/index.js\":\"50542a981bb0676f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/character-counter/profiles.js\":\"8e066ac7d77408a5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/character-counter/properties.js\":\"63c0a9677f13a3c6\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/character-counter/subtree.js\":\"58d8282f3e33379a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/character-counter/textCounts.js\":\"b99536985eb33e66\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/colemak-keybindings/index.js\":\"acf768031cbdd436\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/command-palette/CommandPalette.js\":\"3171e3947b0f63ba\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/command-palette/HeaderItem.js\":\"f0e341a3538b66bd\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/command-palette/context.js\":\"82b2835374ca1ad9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/command-palette/index.js\":\"b387734732b0379e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/command-palette/selection.js\":\"b6efa09c9b2a742a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/command-palette/toggleStore.js\":\"b25bac36a4119109\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/command-palette/useCommandPaletteActions.js\":\"f1cb7404f265103e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/contributors/ContributorBadges.js\":\"6a5882b90ea83d68\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/contributors/ProfilePicture.js\":\"f624ccebbdd04559\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/contributors/author.js\":\"99654f7e9a18e5c1\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/contributors/codeMirrorExtensions.js\":\"873c13553dbbee0e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/contributors/dataExtension.js\":\"996156e72f97d86e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/contributors/index.js\":\"5979d8b3b410bed7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/contributors/mentionAutocomplete.js\":\"e3e677bda00ad3d8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/contributors/processor.js\":\"cbea77269c9ecb36\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/contributors/profiles.js\":\"bb84c6eca45b1b39\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/contributors/queries.js\":\"59da7139809f99eb\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/contributors/schema.js\":\"140a1fe2ba2669a1\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/contributors/useCommentAuthor.js\":\"3d113509d0d856e9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"32b187b0d82a28e0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/cursor-follows-scroll/followOrigin.js\":\"34f1cd36db8e80c1\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/cursor-follows-scroll/index.js\":\"4b9b8d225eca90f7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"97ec1d502922cce0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"a03a434b3729c87b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/CalendarGrid.js\":\"cb7d50c6372b167f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/DailyNotePicker.js\":\"3102148d2fec0209\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"e42a3f05c991f219\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/DateNavDecorator.js\":\"f639a5c7d7577700\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/DateScrubOverlay.js\":\"5bfc44f8b5bc5d95\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/DayPropertyControl.js\":\"0a282047d81c080f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/DayValueReferenceControl.js\":\"214296da9c0a53e6\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/HeaderItem.js\":\"815f77191e0a88dd\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/ReschedulePicker.js\":\"b13ce56ef5cf83b6\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/SpreadDatesDialog.js\":\"bda85c25f63e3842\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/actions.js\":\"22bd81e4b47d9d24\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/blockDateAdapter.js\":\"273ca15ff6f8e5b2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/calendar.js\":\"539cf92b2591a4ec\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/dailyNotes.js\":\"face5bfc5aed0f03\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/dataExtension.js\":\"08049fbc3eaa10c3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/dateScrubActions.js\":\"e4e53dac67a25ced\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/dateScrubGesture.js\":\"9b584bc05dbe392a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/dateScrubGestureActions.js\":\"7e394c25484deac4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/dateScrubRecognizer.js\":\"a429efdfca1ab5b8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/dayProperty.js\":\"e1547d0fee6b0de4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"d877472b4c39c7a2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/deletionGuard.js\":\"94b98d0554bcd4ba\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/dueQuery.js\":\"02c841aaa1a15e69\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/index.js\":\"35890fdeecd94d53\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/landing.js\":\"1100bbd24d48c95c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/localSchema.js\":\"10005c7a27097529\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/referenceDateAdapter.js\":\"6cd770200fc4d3f8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/rescheduleAction.js\":\"a6704b4a16e85e09\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/schema.js\":\"f31fc5a0c5c99b1a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/spreadBlockDates.js\":\"784291211afc6e22\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/spreadDatesAction.js\":\"08f4a7601586ad4c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/today.js\":\"420718c619d223ca\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"bb11717c8c7d7224\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"7dd0229af359384b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/data-integrity/audit.js\":\"2b056af53e0b0ec6\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/data-integrity/auditAction.js\":\"ecca1f954f04e41d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/data-integrity/auditRanges.js\":\"2a8655af9b1df56f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/data-integrity/diagnosticsSource.js\":\"9f0d80f429e972d8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/data-integrity/divergenceScan.js\":\"682dc36911568956\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/data-integrity/index.js\":\"3a4ec1755e0d3e77\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/data-integrity/propertyChildrenChecks.js\":\"156616cc2a6fd669\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/data-integrity/referencesMirror.js\":\"73aa24d263da0163\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/data-integrity/rowJson.js\":\"1718504e67b54f23\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/data-integrity/schedule.js\":\"db56a82d5fd083f1\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/data-integrity/store.js\":\"ad6095554a940bcd\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-maintenance/action.js\":\"15b284180acf0f93\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-maintenance/index.js\":\"9fac4d6da03de2e4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-maintenance/plugin.js\":\"7fdaf4526f47b5af\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"c3e97faf8a710c95\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-mirror/actions.js\":\"c106890c788f4d1f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-mirror/changeMarker.js\":\"fdf91e848397e402\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-mirror/diagnostics.js\":\"df2750d51c5a7368\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-mirror/fileSystemAccess.js\":\"b111a05c808acea4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-mirror/filenames.js\":\"d307ce4464842456\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-mirror/index.js\":\"af0d3be3318523a2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-mirror/mirror.js\":\"41034b1a602a3ec5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-mirror/runLock.js\":\"b60bc53cea241b6b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-mirror/runtimeHealth.js\":\"ea84ffb1e550afb2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-mirror/schedule.js\":\"a4045404ebaff866\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-mirror/store.js\":\"a5ccba6e9861ab1f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/default-themes/index.js\":\"b1e75998a4de5a1b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/default-themes/themes.js\":\"8372025d1a8ac546\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/diagnostics/facet.js\":\"fd0bc42d40741aa7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/diagnostics/useDiagnostics.js\":\"58b7456cf1aad912\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extension-prompts/dismissals.js\":\"6c1de11e4f192dc2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extension-prompts/index.js\":\"de1047e2e1dbcff5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extension-prompts/status.js\":\"7e3ee8db8f47882f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extension-prompts/store.js\":\"74680bafdae4464b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"bf07fb11e4479845\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extensions-settings/ExtensionsSettings.js\":\"da95d1f1938473ee\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extensions-settings/actions.js\":\"479e3e958b58137f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extensions-settings/config.js\":\"2e1364484f807df6\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extensions-settings/dataExtension.js\":\"6fc44a6ae6c1aaf9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extensions-settings/effect.js\":\"d2a253a2d9df4664\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extensions-settings/index.js\":\"e8aacc0df82e0a2a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extensions-settings/propertyEditorOverride.js\":\"ef9723956f44f194\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extensions-settings/useToggleTree.js\":\"f911e89ee8b571bc\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extract-type/ExtractTypeDialog.js\":\"8bacacf469d87a2c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"ce53f7b20c075e0d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extract-type/PropertyShapePicker.js\":\"5ca83c1f27b0579e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extract-type/action.js\":\"0169d86d18d605f9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extract-type/index.js\":\"5cc688a46bfa6538\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/find-replace/FindReplaceDialog.js\":\"a5d3efddb8867b2e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/find-replace/HeaderItem.js\":\"8195cf54347abec6\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/find-replace/dataExtension.js\":\"b8041e2c091f7171\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/find-replace/index.js\":\"f5acab651764eb50\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/find-replace/search.js\":\"47ec31faac890f70\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/find-replace/toggleStore.js\":\"c5c016d1f87ea587\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/LocationPropertyEditor.js\":\"afc1eb0f72659364\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/MapView.js\":\"03d7fae916574dca\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/blockTypes.js\":\"0f6f32ad5033d4cf\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/codeMirrorExtensions.js\":\"a90db730ac485a5a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/createOrFindPlace.js\":\"aa0aa403d4c146b1\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/currentLocation.js\":\"cdedc2c02e2a28e6\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/dataExtension.js\":\"2096312c891e937d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/geoContentDecorator.js\":\"0c8db5dca50aee5f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/googlePlacesClient.js\":\"dadee7872b9a41af\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/index.js\":\"b8bea2bff2605b96\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/locationsPage.js\":\"6b6c9bb0ab1c9eed\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/mapViewport.js\":\"70bdde0ed154be85\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/pickCurrentLocation.js\":\"3ef050c0b0262d77\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/placeAutocomplete.js\":\"20747d41fe474e0d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/placeNameCollision.js\":\"d0b92f14ae8d56cd\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/properties.js\":\"75f07ca97b4a22e9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/propertyEditorOverrides.js\":\"30668fc0f6d47871\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/query.js\":\"8b73ad22695e0818\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/usePlaceSearch.js\":\"1ca0dfd01cd18caf\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"2b035ae8385b3758\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"ef6f70d2b49c34fb\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"372bb4bf327597c0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/grouped-backlinks/config.js\":\"6bc95cfaf6c1b2a5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/grouped-backlinks/dataExtension.js\":\"454a147999ed1f4a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/grouped-backlinks/facet.js\":\"f072192ca599a623\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/grouped-backlinks/grouping.js\":\"ef558d6b7c125bf7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/grouped-backlinks/index.js\":\"5b96fb9b6d940258\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"a257a720d781f412\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/grouped-backlinks/query.js\":\"7c02f3ac0c547078\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/grouped-backlinks/resolveConfig.js\":\"759e14ebf063a1fa\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"8db611a59284c515\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"4f2e9d25e949000f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/html-document/HtmlDocumentContent.js\":\"c45e90ddad200d50\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/html-document/HtmlFrame.js\":\"b892b6ddf528abb9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/html-document/actions.js\":\"ad758d3543b98822\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/html-document/blockType.js\":\"42f19fd147175033\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/html-document/confirmRunScripts.js\":\"b188fa80623f74d1\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/html-document/dataExtension.js\":\"7a463f59e2ed4923\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/html-document/frameAnnotations.js\":\"090e9033eb3ba575\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/html-document/frameDocument.js\":\"1e45d206f587ba88\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/html-document/frameTheme.js\":\"fb03eb5bb18027e8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/html-document/index.js\":\"f257092b7a955d80\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/html-document/scriptConsent.js\":\"2b58aa4c755f8ce3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/html-document/sourceMap.js\":\"6d1dc69e97dddd53\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/html-document/useDocumentScripts.js\":\"168b101abbdb4930\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/interaction-metrics/index.js\":\"8257dbe9905e89b6\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/interaction-metrics/record.js\":\"b4aa8b37452f44c5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/interaction-metrics/recordStore.js\":\"2b4b64d9c4fe169a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/interaction-metrics/responsiveness.js\":\"fe02664ed97cd79f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/interaction-metrics/schedule.js\":\"6cc0e36a89b0f473\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/interaction-metrics/sessionContext.js\":\"2e97e3852a8f1ebc\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"dd355dde1e32f2df\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"2c1c61ba0ac17194\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/keybindings-settings/actions.js\":\"456c82a354daa125\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/keybindings-settings/config.js\":\"416605415dca9104\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/keybindings-settings/dataExtension.js\":\"f3f62ce67e770d9c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/keybindings-settings/effect.js\":\"bd81ed77d4bfff79\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/keybindings-settings/index.js\":\"5619dbe5bb2052e0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/keybindings-settings/keyCapture.js\":\"e6c5373cccbde7b3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/keybindings-settings/overrideStore.js\":\"9be4559485cdf14a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"6134e33b897dc461\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/left-sidebar/HeaderItem.js\":\"331a7adc8429db84\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/left-sidebar/LeftSidebar.js\":\"89f57e2791117a56\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/left-sidebar/actions.js\":\"f13398072fcc893d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/left-sidebar/facet.js\":\"7b19c56f5fd96a94\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/left-sidebar/index.js\":\"bb6be7bcc19c9f93\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/left-sidebar/shortcuts.js\":\"23d89b93e3d798f6\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/left-sidebar/toggleStore.js\":\"dbb1a73d7eee7d96\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/merge-blocks/MergePicker.js\":\"8f94ae5ba41bf7ef\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/merge-blocks/index.js\":\"47cbe5120cd0341b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/merge-blocks/mergeAction.js\":\"0990940c0beb1fa5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/merge-blocks/strategy.js\":\"c458d83f45ffc901\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/mobile-bottom-nav/Button.js\":\"156a2c154ccf9e8c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"fe074d1f6a5da5ee\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/mobile-bottom-nav/defaultItems.js\":\"a1b23e44a19a46bd\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/mobile-bottom-nav/facet.js\":\"b81fe28bf155cdd5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/mobile-bottom-nav/index.js\":\"322d537c8fd9e05a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"7dce23f480dad389\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/mobile-keyboard-toolbar/actions.js\":\"172b36d604eac459\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"f478432a2429e7af\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/mobile-keyboard-toolbar/facet.js\":\"45078fc82d95e5a7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/mobile-keyboard-toolbar/index.js\":\"37ab3d8910f3d6a6\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/move-blocks/MoveDestinationPicker.js\":\"36f8485b3f80f409\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/move-blocks/blockSubtreeMembership.js\":\"fbc725fe2cee5130\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/move-blocks/contextMenuItem.js\":\"c99f76257a3f9de2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/move-blocks/index.js\":\"061a4b0cffaba08c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/move-blocks/moveAction.js\":\"4ecfa5bf2fe8dfa4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/move-blocks/moveBlocks.js\":\"0cdde3cddb06b4bb\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/move-blocks/selectionAfterMove.js\":\"8e4c890ee63332fe\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/onboarding/TutorialBanner.js\":\"77b6a7eb7dd24bf8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/onboarding/action.js\":\"2e06d69751ba18c7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/onboarding/bannerDismissal.js\":\"6411a20982898286\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/onboarding/documents/cheatSheet.js\":\"e5c6b012efb958ca\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/onboarding/index.js\":\"c3f92193b9f62dcc\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/onboarding/keys.js\":\"bd79359c5d3f761c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/onboarding/landing.js\":\"e773ae6a0927f48f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/onboarding/outline.js\":\"578672b889719485\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/onboarding/seed.js\":\"a79a50dbdec80cd9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/perf-monitor/PerfTrendDialog.js\":\"1cb111adb4995286\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/perf-monitor/analyze.js\":\"8a14e18277ad76b7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/perf-monitor/diagnosticsSource.js\":\"077e4dcea0abe7c3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/perf-monitor/index.js\":\"650b5304bdb786a3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/perf-monitor/load.js\":\"482ad696a48ca4a4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/perf-monitor/monitorRun.js\":\"f05ac1d824779918\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/perf-monitor/schedule.js\":\"b3694ace7258da05\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/perf-monitor/series.js\":\"f45744f91b325d2a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/perf-monitor/store.js\":\"6ac1a365368e8217\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/perf-monitor/trendAction.js\":\"8d11bf40e3a37d6c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/perf-monitor/verdict.js\":\"5537ebe78d0091b9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/plain-outliner/clickToEditAction.js\":\"e50eab8218dbb5d7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/plain-outliner/index.js\":\"b1fd9c6da4338412\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/plain-outliner/interactions.js\":\"752183ef84f690af\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"fdf4f5914b882139\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/properties-migration/MigrationGate.js\":\"1c220a79d2107694\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/properties-migration/MigrationGateDialog.js\":\"d702116199f0daf2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/properties-migration/action.js\":\"54f689fee346e9f5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/properties-migration/index.js\":\"e70b2a32e50b9d67\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/properties-migration/localRunMessage.js\":\"acc79fdf15a78229\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/properties-migration/plugin.js\":\"0b0feb12ce1b4002\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/properties-migration/progressReport.js\":\"f71092133a8705fb\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/properties-migration/sweepProgress.js\":\"84a54db0850a57e1\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/property-rows/FieldRowRenderer.js\":\"b6717a4efb546f41\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/property-rows/ValueRowRenderer.js\":\"2b3633db96f208cd\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/property-rows/actions.js\":\"9ec0aacfd05107a1\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/property-rows/autocomplete.js\":\"6a1084ccee158f60\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/property-rows/fieldRow.js\":\"94cc2bf4ee20b2d0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/property-rows/index.js\":\"817cfeaf4d2efe99\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/property-rows/referenceWarning.js\":\"62aac19f6bc13653\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/property-rows/valueAutocomplete.js\":\"a90fed0332fe6e6a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/property-rows/valueSchema.js\":\"9d735597567b9d6b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/quick-find/HeaderItem.js\":\"0cb2c294c1de0ecc\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/quick-find/QuickFind.js\":\"00c957c0ffd7e03b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/quick-find/index.js\":\"f23b16f19f443358\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/quick-find/recents.js\":\"d3adebcb04f4e1f1\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/quick-find/resultItems.js\":\"5b1277df01b513c5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/quick-find/selection.js\":\"02e204573fe7895c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/quick-find/toggleStore.js\":\"e61b841bd66a1bf0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/recents/HeaderItem.js\":\"21ea1ad394a37306\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/recents/RecentsPageBlockRenderer.js\":\"4fe2332e031e2edd\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/recents/grouping.js\":\"8832073d161072f4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/recents/index.js\":\"61456f8efd5e00ea\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/recents/target.js\":\"961ef3a1fa505fb4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/codeMirrorExtensions.js\":\"202103d02bb4c194\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/contentPrefill.js\":\"499de486a80dd702\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/dataExtension.js\":\"a846f515f552b25d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/index.js\":\"55780f6d7e31adac\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"0abd3cb28b68b3ce\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/invalidation.js\":\"97b0d07162fdf612\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/localSchema.js\":\"3b35dfb8ad87a2cd\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/markdown/blockrefs/index.js\":\"b77c5e44f5b0bcff\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"28a7a807e32c6596\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/markdown/index.js\":\"7c8bda0ab15825e3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/markdown/referenceNode.js\":\"6966efc505fea738\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/markdown/remark-reference-occurrences.js\":\"5bd66f835b7be169\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"efe2c7a4f7dc6717\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/markdown/wikilinks/index.js\":\"ac468e9fbaae7227\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"9e8117525f78b96e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"e0dd2aa43a134b9b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/mergeRetargetProcessor.js\":\"2472cd82e41fe05c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/parseFence.js\":\"7d5ae00966b1b34f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/referenceParser.js\":\"74fd6c5eb42b22e0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/referenceProjection.js\":\"560a86c9ac0db80d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/referencesProcessor.js\":\"9f5cbf979be1dd43\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/renameProcessor.js\":\"d98715eb6175e81e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/spanReplacement.js\":\"9ebc157ee9b7012b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/rich-paste/htmlToOutline.js\":\"7a69ac1911ea6187\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/rich-paste/index.js\":\"ae06964d7d785904\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/rich-paste/normalizeClipboardDom.js\":\"ff95e64beb9f612c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/rich-paste/pasteDecision.js\":\"44ffad1e508bca5d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/action.js\":\"8d2d9a765203d4a4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/blockIds.js\":\"9bf0c4f683938f48\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/content.js\":\"8e04d71e1c7b99f3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/effect.js\":\"8af8c9e802d616d9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/ids.js\":\"e541bf8dcd748de2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/import.js\":\"01da9a0a265886f0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/index.js\":\"b99cb237f6c23032\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/plan.js\":\"0c654f8fcabd0f75\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/plugin.js\":\"6c69909f424a513d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/promotion.js\":\"bb11d419ffb90c65\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/properties.js\":\"95576d46bbfbe315\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/references.js\":\"2fdf1355ebd36b84\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/report.js\":\"823c57c4627e9fde\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/roamMemo.js\":\"bff51aabec503808\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/runtime.js\":\"49658fd2d61a399f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/schemaReconciliation.js\":\"7d19ab090415e762\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/srsMarkers.js\":\"767d4628b9acddb2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/todo.js\":\"8c692ffdd6b8b998\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/typeCandidates.js\":\"7ec8a8b64d1bafe7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/types.js\":\"67ef785732c4dfbf\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/search-health/index.js\":\"284ca1c1ada81a71\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/search-health/store.js\":\"566e7152ea1d9ca1\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/shortcut-help/HeaderItem.js\":\"20468225010a22ca\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"11462be66c73a141\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/shortcut-help/index.js\":\"4740b26fd0c86a08\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/shortcut-help/model.js\":\"2068f79c0fd793b7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/shortcut-help/toggleStore.js\":\"1d31496efc0290a5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/shortcut-help/useKeyInspector.js\":\"f44038c09a3712ef\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"c820f0810570fb08\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/spatial-navigation/ShellDecorator.js\":\"51ac26d6c5c68542\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/spatial-navigation/actions.js\":\"7fa64ed2c3449ae4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/spatial-navigation/exclusionsFacet.js\":\"c47f1aae0983b24e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/spatial-navigation/index.js\":\"ea998c12b91a2d7b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/spatial-navigation/shell.js\":\"1f5e44e9ea8d3af1\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/spatial-navigation/surface.js\":\"7bdad03988cc8344\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/spatial-navigation/walker.js\":\"77acc6b363055263\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-rescheduling/RescheduleToast.js\":\"d7f789f35a3f339e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-rescheduling/dataExtension.js\":\"a60ee10b82eb8e59\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-rescheduling/index.js\":\"18b265aacc8b8ab0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-rescheduling/indicator.js\":\"59e848ce8266b39c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-rescheduling/moveSrsState.js\":\"83296027ceb09700\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"726f506c1d37e599\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-rescheduling/scheduler.js\":\"018b3c06ae1264e0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-rescheduling/schema.js\":\"4e7da23f238c7490\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"5dd67137329cd047\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-rescheduling/srsClipboard.js\":\"03ee5cc9fce0ec27\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"b459659b7dbdb986\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/DailyNoteReviewHint.js\":\"294bb6896422c6e2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/DeckPicker.js\":\"117bd256057b004c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/ReviewControls.js\":\"51c212701b185c1d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/ReviewDeckRenderer.js\":\"59e7a164a5b940b4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/ReviewSession.js\":\"760cbef04e57d1d7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/actions.js\":\"43f9d5502dbb2748\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/archive.js\":\"a7a314015080a4cd\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/dataExtension.js\":\"87ebed87dce3a12a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/deck.js\":\"370bea26baf4462f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/dueQuery.js\":\"464278fdff4cfaf3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/gradeDecision.js\":\"f011d40fcc466b0b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/index.js\":\"b8a7e420b8ff9f86\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/keyHints.js\":\"bbf9ee6bc1792660\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/reviewCardLayout.js\":\"cf8a6d8fa0de1597\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/reviewProgress.js\":\"b847ed166a08993a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/schema.js\":\"4c15ed39ca5855fd\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/useDueCards.js\":\"f4e956fd8134b790\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/startup-metrics/index.js\":\"514eabb6e5e60f8e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/startup-metrics/record.js\":\"a07b66a487ca5b7d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/storage-persistence/index.js\":\"f84590e0beb8e6b4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/storage-persistence/persistenceStatus.js\":\"be77054b46f8b9e7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/storage-persistence/requestAction.js\":\"ce503587a577a3bd\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/supertags/TypeChipsDecorator.js\":\"8e2b42d735130241\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/supertags/codeMirrorExtensions.js\":\"2e475ee1bcd66b52\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/supertags/index.js\":\"3be77deeae39e2ad\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/supertags/typeAutocomplete.js\":\"6f706920f9a2f5d8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"03394e3820e1347d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/swipe-quick-actions/actions.js\":\"3f4992abd7295add\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/swipe-quick-actions/anchor.js\":\"38f58396c787443e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/swipe-quick-actions/events.js\":\"3bb4228c282d17a3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/swipe-quick-actions/gestureActions.js\":\"4255c646c962a8af\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/swipe-quick-actions/index.js\":\"2649f3c61af92174\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"89f81bd79122af48\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/sync-metrics/collect.js\":\"26047ec08ea43fde\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/sync-metrics/index.js\":\"ea2aed34436ded8a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/sync-metrics/record.js\":\"f3028881246d0a50\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/system-status/RejectionDialog.js\":\"f0f349e793a23911\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/system-status/SystemStatusHeaderItem.js\":\"0127df8b60b48c80\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/system-status/index.js\":\"7ce50b4258160290\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/system-status/model.js\":\"8157a5f98eb66cd3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/system-status/queueCounts.js\":\"5f86271b0b2b7047\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/system-status/rejectedHelpers.js\":\"4df1e74211f85837\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/system-status/rematerializeAction.js\":\"0eeeddca416d94c5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/system-status/useHysteresis.js\":\"464c6b6279857e4a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/ColumnHeaders.js\":\"4046c34c8fa6c59d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/QueryUi.js\":\"6bd5486d946db548\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/TableLayout.js\":\"3805337980205113\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/actions.js\":\"a6418547cb4a8bb3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/cellEdits.js\":\"0f03fd7a762f34bb\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/childrenViews.js\":\"06dc596ea87b75e8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/columns.js\":\"dd3806639ebae0f0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/controller.js\":\"5d7be705a37d0426\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/convert.js\":\"7d1af0afa843f127\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/dataExtension.js\":\"e0cdb3050300486d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/index.js\":\"6dc16debd4039981\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/keys.js\":\"302a5e018dd25315\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/model.js\":\"926e00de4e23c7a6\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/query/QueryText.js\":\"d019d8feee7623a9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/query/backfill.js\":\"83ee296352d66a2b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/query/completion.js\":\"c9a95a67bb00731f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/query/format.js\":\"fc74fb4f7c3cc4b7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/query/parse.js\":\"2e2ad6d5b264227d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/query/queryValue.js\":\"17f8dfc3244d6b56\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/query/registrations.js\":\"ebf1f3bc0ea2d88b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/query/source.js\":\"2b881a49ce67446a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/registry.js\":\"754f47b730009c7f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/rowGutter.js\":\"d462015e5390b1c4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/rowVerbs.js\":\"f90b359c02629cf2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/schema.js\":\"3891e4a746a66b9a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/sort.js\":\"848bf32bf8c6a6ce\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/theme-toggle/effect.js\":\"32b5ec1af76bb2c8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/theme-toggle/index.js\":\"122827350bfa1bc2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/theme-toggle/theme.js\":\"43a998347b427d36\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/todo/actions.js\":\"9e2aed3267ccfad9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/todo/dataExtension.js\":\"3ad5b02cefb9ab5a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/todo/index.js\":\"18d1816386f5cbff\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/todo/schema.js\":\"3ec062abe652def1\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/touch-selection/TouchSelectionLayer.js\":\"24b0ec17a01a5435\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/touch-selection/actions.js\":\"7cc7224d0a8a5f95\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/touch-selection/defaultItems.js\":\"fbcdd5bb10ce9f84\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/touch-selection/facet.js\":\"97f5d7f9159df65d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/touch-selection/holdRecognizer.js\":\"ec9a82d2f5761da4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/touch-selection/index.js\":\"697fcf8fcbb211af\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/update-indicator/UpdateIndicator.js\":\"3aab50da6ae4dab8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/update-indicator/index.js\":\"220d13a77303b426\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/update-indicator/loadTimes.js\":\"d820a49bd2cf1fd3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/video-player/VideoNotesRenderer.js\":\"eeadc070aac04f9f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/video-player/VideoPlayerRenderer.js\":\"ab8c5096f5c92c4d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/video-player/VideoTimeStamp.js\":\"5bf25f349b2f6d38\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/video-player/actions.js\":\"25900a12d4c07d0a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/video-player/index.js\":\"657ea44bd3df999f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/video-player/markdown.js\":\"d02b6acab0317896\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/video-player/notes.js\":\"8e45ed6ce3a5c337\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/video-player/registry.js\":\"a4b772e6a193e99f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/video-player/remark-timestamps.js\":\"b569da3613793b40\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/video-player/view.js\":\"fc75827f2549781e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/vim-link-hints/LinkHints.js\":\"c7222a72da173895\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/vim-link-hints/index.js\":\"015a979993aa9719\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/vim-link-hints/model.js\":\"56771aec0ab06d68\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/vim-link-hints/settings.js\":\"469ffe2d24b07a3c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/vim-normal-mode/actions.js\":\"70cb72412ff73366\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/vim-normal-mode/index.js\":\"0e70c076ceaeb83e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/vim-normal-mode/interactions.js\":\"b47125810f34ccc6\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/workspace-header/index.js\":\"1caba86e2f2a0147\",\"/knowledge-medium/pr-preview/pr-1947/src/registerServiceWorker.js\":\"81cef8a46cf04da8\",\"/knowledge-medium/pr-preview/pr-1947/src/requestPersistentStorage.js\":\"2a4617d3203c09ed\",\"/knowledge-medium/pr-preview/pr-1947/src/services/authRequestDeadline.js\":\"a5fd707faadffb57\",\"/knowledge-medium/pr-preview/pr-1947/src/services/authStorage.js\":\"90530395cd955ba5\",\"/knowledge-medium/pr-preview/pr-1947/src/services/powersync.js\":\"f6e35fa71de18f28\",\"/knowledge-medium/pr-preview/pr-1947/src/services/supabase.js\":\"7d1a62b7f4145ccb\",\"/knowledge-medium/pr-preview/pr-1947/src/services/uploadErrorClassifier.js\":\"fb7075f25ff5f7da\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/ActiveContexts.js\":\"831d3175161fdab6\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/HotkeyReconciler.js\":\"e804a78fc044fb1f\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/WipeLocalDataDialog.js\":\"1dd5e2eb971fcd5f\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/actionDispatch.js\":\"95cc48e1984da6aa\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/actionKeyHints.js\":\"23b46f82573c3156\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/actionRefItems.js\":\"75810517a19e9a6f\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/applyKeybindingOverrides.js\":\"eeec8ad9012914fb\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/blockActions.js\":\"2e4643e5e05bdeec\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/blockMergeGesture.js\":\"211b2d1005ed5ca7\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/canonicalizeChord.js\":\"673a5cc656286f21\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/defaultContexts.js\":\"042045d20f5b2768\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/defaultShortcuts.js\":\"792bef4a2b3947a2\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/effectiveActions.js\":\"7b667ddd7cc068f9\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/formatChord.js\":\"a3652f8f3cc85867\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/gestureAction.js\":\"94e13b5777cfd3ab\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/gestureBinding.js\":\"7408c228db886360\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/holdRegistry.js\":\"970f3341b089f065\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/keybindingConflicts.js\":\"282e1cffc3bacfe1\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/keybindingOverrides.js\":\"1c9b5d12b4acd1e6\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/pointerAction.js\":\"f055066d0eb5c150\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/resolve.js\":\"0baa6eff887b0461\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/runAction.js\":\"fbc0ec183d49cfb2\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/sequenceMatcher.js\":\"c02fc63ee62c695f\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/types.js\":\"e9f0bbd6122d32b4\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/useActionContext.js\":\"03284f074385a96f\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/useActionDiscovery.js\":\"1824f6299c2df8f6\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/utils.js\":\"75b0be5da3094477\",\"/knowledge-medium/pr-preview/pr-1947/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1947/src/sw/bootStore.js\":\"e0e54174d3ead9aa\",\"/knowledge-medium/pr-preview/pr-1947/src/sw/previewDatabases.js\":\"b5728ba089df095b\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/byteTransform.js\":\"17f23ce8c35e6872\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/attachmentCleaner.js\":\"d3ed73f1106563dd\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/bundle/attachmentParts.js\":\"b7fcfc20d3724b1b\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/bundle/bundleParts.js\":\"499986dc80fc26a5\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/bundle/bundleRecord.js\":\"20b22720d00457f9\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/bundle/manifest.js\":\"4f0b22d6174b0c0e\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/bundle/takeBundle.js\":\"13b277a646a2f14c\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/bundle/verifyBundle.js\":\"32e2d98c4098889f\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/cleaningStage.js\":\"0e0d082558d5683c\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/conversionKey.js\":\"860c148f883acef6\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/conversionServer.js\":\"b1ffba490bb924d2\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/flip.js\":\"96836a528496eada\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/flipAttempts.js\":\"4376ad5b1f4936bc\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/pages.js\":\"2c8f39110515e896\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/preflight.js\":\"3a7bed9de1342bcc\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/reseal.js\":\"d1051d8e42c9cb1e\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/runConversion.js\":\"ea0c8b48eaf0f41d\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/runLock.js\":\"765712115b450b3a\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/sealing.js\":\"e4b2e38674420aca\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/sealingStage.js\":\"f7e4224746448ded\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/stage.js\":\"f2e1e942b497b796\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/verifyReseal.js\":\"a969d5a9805b878b\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/crypto/aad.js\":\"e1c946191fafaa57\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/crypto/aead.js\":\"da4dbeb5a6e691a9\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/crypto/base32.js\":\"0b268f35d14eb66d\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/crypto/base64url.js\":\"12a3828c5219d71c\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/crypto/binaryEnvelope.js\":\"fc3e60df16341a8a\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/crypto/byteAead.js\":\"f485af8f4fe3e5c5\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/crypto/canary.js\":\"c5257599bf0a2d5c\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/crypto/contentHash.js\":\"c228427a908441ba\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/crypto/contentKey.js\":\"c2cf229426480032\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/crypto/derivedIdNamespace.js\":\"72ded19dd7500cc4\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/crypto/envelope.js\":\"5ebdb5f4c2955aac\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/crypto/hex.js\":\"16e31ecfbd4a17ea\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/crypto/sha256Hex.js\":\"7565f285159dd71a\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/crypto/workspaceKey.js\":\"c44dda0229c5e5a1\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/keys/conversionState.js\":\"27ae392ab2f0e2c0\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/keys/flows/createEncryptedWorkspace.js\":\"94186d1e274ed042\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/keys/flows/pastedKey.js\":\"1e6ab9411f981e57\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"47749ba59f239d22\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/keys/flows/upgradeWorkspacePin.js\":\"b9920aa36ec28ed7\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/keys/keyStore.js\":\"fa4fa99cdb21ad4d\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/keys/mintWorkspaceKey.js\":\"a55ed21e116e43ca\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/keys/modePin.js\":\"0dfee0c98a0d74fd\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/keys/openWorkspaceKeys.js\":\"984f97f88f538ca5\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/keys/resolveWorkspaceEntry.js\":\"381bece1f5e01329\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/keys/resolver.js\":\"4cde2bc130ad7de4\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/keys/workspaceAccess.js\":\"d9483ad2d9d0d44b\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/transform.js\":\"d3bc00761862c6c9\",\"/knowledge-medium/pr-preview/pr-1947/src/themeBootDefaults.js\":\"169f9a77fba39b3f\",\"/knowledge-medium/pr-preview/pr-1947/src/types.js\":\"e628dc4cfb05d071\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/ClientLocalSettings.js\":\"a1bbe53428ced879\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/abortableSleep.js\":\"49c2d562851f52c9\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/array.js\":\"0ae0d99c75427e79\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/backlinkAutocomplete.js\":\"43d71fb424286d31\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/blockCrumbs.js\":\"7b282be5fdf64bbf\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/blockrefAutocomplete.js\":\"49e9e0f7cc6a315d\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/cadencedIdleJob.js\":\"b3543f4952aade75\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/callbackSet.js\":\"76c637abd34fd054\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/clientId.js\":\"9272060996a9397c\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/codemirror.js\":\"14152190f0095388\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/codemirrorCompletion.js\":\"b03de901462b3e33\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/copy.js\":\"b1974709d0858882\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/dailyPage.js\":\"9fc5f93b2ad7a515\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/dbForensics.js\":\"0a023ebc885719b9\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/dbForensicsHooks.js\":\"325c898756582364\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/deleteBlockThroughUi.js\":\"23cbb14db9763866\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/dialogs.js\":\"92b409cb3924bf27\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/dom.js\":\"e2fad44900f3eebf\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/downloadBlob.js\":\"566b2c435111b510\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/drawnWalk.js\":\"2eacf96c4d26649e\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/exportSqliteDb.js\":\"0eae82d3e9048323\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/fileSystemAccess.js\":\"f2729fb2f27fa6d8\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/flipSlide.js\":\"920f034621a24508\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/fnv1a.js\":\"424195ba5384c29c\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/formatBytes.js\":\"265c1972318522bc\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/fuzzyRank.js\":\"81f8a18105a3eda7\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/idbKeyedStore.js\":\"baa622992956c763\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/idleCallbackPolyfill.js\":\"613f548a37eaf011\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/keyboardAwareScroll.js\":\"4812d84b826c6407\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/keyboardViewport.js\":\"589a4349cc30d9b4\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/lastWorkspace.js\":\"c9ed35371bb5ea5d\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/layoutColumns.js\":\"58fe361b545abc05\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/layoutSessionDom.js\":\"ec26f65a901f3804\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/layoutSessionId.js\":\"29c3f514181f308a\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/linkClickGestures.js\":\"6be554caa30d3dd5\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/linkTargetAutocomplete.js\":\"db27e521ebc040be\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/localDbCorruption.js\":\"3be038f2d3334aa4\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/localDbRecovery.js\":\"656688bc48960d3c\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/markdownParser.js\":\"5732587574c8e72b\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/memoize.js\":\"bfa6013c3971c069\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/nameFieldCommit.js\":\"6e555fd484811612\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/nameList.js\":\"26e5fe617d049181\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/navigation.js\":\"c22cd7d7359db52d\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/omnilinerNamespace.js\":\"2a4033bb6e025168\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/opfsPageScan.js\":\"1f0a00d8d93a706a\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/panelClearance.js\":\"4aa3f80b953b6e44\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/panelHistory.js\":\"b66fd91d3c94d5da\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/panelLanes.js\":\"e8cec7c3f123d79f\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/panelLayoutProjection.js\":\"f0134c944fdeecf3\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/panelScrollAnchor.js\":\"a582521c6f6c4ec5\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/panelUrlFlags.js\":\"fc555d02175ba0f6\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/platform.js\":\"e21fbc7efb9cccf7\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/pluralize.js\":\"420500e476205163\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/propertyCreation.js\":\"5cb2bd4d415213c1\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/propertyNavigation.js\":\"8779a3cfd8bf9744\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/propertyValueContext.js\":\"6b21650c8b8f2cd4\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/react.js\":\"aad8473b9dd554f0\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/relativeDate.js\":\"7280c88d5536a559\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/relativeTime.js\":\"17e98e3f66c5302b\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/renderScope.js\":\"72b67c11989e6a8f\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/resolvedThenable.js\":\"d558761514afa723\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/routing.js\":\"c381c5d0bcd2b912\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/safeMode.js\":\"c29667345b5f6517\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/scheduleIdle.js\":\"9eba5e7395aed209\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/screenWakeLock.js\":\"23fa892c3bd1832f\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/selection.js\":\"39d826289e562893\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/softKeyboardGrab.js\":\"a85adf6b70180fdc\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/startupTimeline.js\":\"ba908474d788745c\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/state.js\":\"081baad7e4de5f43\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/string.js\":\"c3d6db3f6ea001d0\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/surfaceZoom.js\":\"5f9be254ed9871f0\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/time.js\":\"c39e777c4321e946\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/toast.js\":\"c05b5c32e5bb1b23\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/toggleStore.js\":\"4d23bd2cd2c5f6cd\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/untilStopped.js\":\"bae27bdfdf4bdaea\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/userActivity.js\":\"98c8dd60f17765ce\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/viewTransition.js\":\"aab76698802d8ee3\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/viewport.js\":\"26ebffbe8f6a3b57\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/webLock.js\":\"8c067d0039b1b7c3\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/workspaceRecovery.js\":\"3f72e25f3b02df8d\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/workspaceSnapshotStore.js\":\"27b87c163da3ff6b\",\"/knowledge-medium/pr-preview/pr-1947/src/vendor/react-compiler-runtime.js\":\"5ccbd2b869d19c78\",\"/knowledge-medium/pr-preview/pr-1947/src/vendor/react-dom-client.js\":\"7a5c8950a9b2437d\",\"/knowledge-medium/pr-preview/pr-1947/src/vendor/react-dom-server-edge.js\":\"fc47f7a8c27b9c89\",\"/knowledge-medium/pr-preview/pr-1947/src/vendor/react-dom-server.js\":\"0e90a63554dcee92\",\"/knowledge-medium/pr-preview/pr-1947/src/vendor/react-dom-static-edge.js\":\"74e2c03219e50cbc\",\"/knowledge-medium/pr-preview/pr-1947/src/vendor/react-dom-static.js\":\"eb1db0f7ea33e3ca\",\"/knowledge-medium/pr-preview/pr-1947/src/vendor/react-dom-test-utils.js\":\"d4b77df7f5b7be72\",\"/knowledge-medium/pr-preview/pr-1947/src/vendor/react-dom.js\":\"88247a45f7a2bc81\",\"/knowledge-medium/pr-preview/pr-1947/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1947/src/vendor/react-jsx-runtime.js\":\"d868ad0ccedcc3d5\",\"/knowledge-medium/pr-preview/pr-1947/src/vendor/react.js\":\"43275a382927b8e1\",\"/knowledge-medium/pr-preview/pr-1947/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1947/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1947/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

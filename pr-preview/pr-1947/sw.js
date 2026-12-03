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
		buildId: "fb02f0c10d24-0b4cc6c9",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1947/\":\"e33367422ac6a822\",\"/knowledge-medium/pr-preview/pr-1947/index.html\":\"e33367422ac6a822\",\"/knowledge-medium/pr-preview/pr-1947/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1947/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1947/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1947/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1947/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1947/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1947/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1947/assets/FacadeVFS-DEnesXoP.js\":\"3d73e21da8524d83\",\"/knowledge-medium/pr-preview/pr-1947/assets/OPFSCoopSyncVFS-BIOTbKbP.js\":\"1d5b5e712cfcc270\",\"/knowledge-medium/pr-preview/pr-1947/assets/OPFSWriteAheadVFS-CPT_x5x9.js\":\"150924164fabddcc\",\"/knowledge-medium/pr-preview/pr-1947/assets/wa-sqlite-BvkNYYYA.js\":\"106a3385ecda12a4\",\"/knowledge-medium/pr-preview/pr-1947/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1947/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1947/assets/wa-sqlite-async-BAYtFUXA.js\":\"bb840565f0e285f2\",\"/knowledge-medium/pr-preview/pr-1947/assets/worker-9ScK9gwB.js\":\"e0ff608616211afa\",\"/knowledge-medium/pr-preview/pr-1947/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1947/chunks/app-CN0jFgJ9.js\":\"cd26aac41399aff0\",\"/knowledge-medium/pr-preview/pr-1947/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1947/index.js\":\"17e2ab4164a9ccb6\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1947/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1947/assets/AccessHandlePoolVFS-BHZvbaaF.js\":\"0cdb4bab6642be03\",\"/knowledge-medium/pr-preview/pr-1947/assets/IDBBatchAtomicVFS--Vt_wDzI.js\":\"eb38eb47d44b47d3\",\"/knowledge-medium/pr-preview/pr-1947/assets/MemoryVFS-NlE0EqTW.js\":\"a7befdbca55e934b\",\"/knowledge-medium/pr-preview/pr-1947/assets/SimpleOpfsFileSystem-DiFRlp5Q.js\":\"d7354736f027c62d\",\"/knowledge-medium/pr-preview/pr-1947/assets/mc-wa-sqlite-BvVtSBrR.js\":\"88e3ab19a4e911e8\",\"/knowledge-medium/pr-preview/pr-1947/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1947/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1947/assets/mc-wa-sqlite-async-ebZtsKpA.js\":\"531108b373c9cab9\",\"/knowledge-medium/pr-preview/pr-1947/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1947/chunks/AccessHandlePoolVFS-CDXgoecb.js\":\"72213a79cbfabae0\",\"/knowledge-medium/pr-preview/pr-1947/chunks/FacadeVFS-Bz-L9VxX.js\":\"cb7fa93c2fbbae11\",\"/knowledge-medium/pr-preview/pr-1947/chunks/IDBBatchAtomicVFS-l_50EKCw.js\":\"966d680e79e1d8d2\",\"/knowledge-medium/pr-preview/pr-1947/chunks/MemoryVFS-B7mFnM-a.js\":\"cb010a232e0d07cd\",\"/knowledge-medium/pr-preview/pr-1947/chunks/OPFSCoopSyncVFS-CDlCMgXd.js\":\"13cdc4ab3f29c930\",\"/knowledge-medium/pr-preview/pr-1947/chunks/OPFSWriteAheadVFS-DqNqVghi.js\":\"82ce13d3252ef118\",\"/knowledge-medium/pr-preview/pr-1947/chunks/Preview-1VUazNln.js\":\"1afd123d7b275dce\",\"/knowledge-medium/pr-preview/pr-1947/chunks/SimpleOpfsFileSystem-w8bza3Rl.js\":\"4c39bffe668b8d91\",\"/knowledge-medium/pr-preview/pr-1947/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1947/chunks/card-B0elGVxx.js\":\"40ad746da05a1305\",\"/knowledge-medium/pr-preview/pr-1947/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1947/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1947/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1947/chunks/dist-C3lIVYxQ.js\":\"d29b5c06c6fcc7cf\",\"/knowledge-medium/pr-preview/pr-1947/chunks/freezeExtensionImports-DzU75ub5.js\":\"40260c6c026f55fe\",\"/knowledge-medium/pr-preview/pr-1947/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1947/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1947/chunks/mc-wa-sqlite-U590AnR3.js\":\"a770742f909c0cd5\",\"/knowledge-medium/pr-preview/pr-1947/chunks/mc-wa-sqlite-async-Av3kd-3_.js\":\"2bfac1f16a70c534\",\"/knowledge-medium/pr-preview/pr-1947/chunks/react-B7aWtyhi.js\":\"d29975703a97862f\",\"/knowledge-medium/pr-preview/pr-1947/chunks/react-BM9MohCg.js\":\"76b762afb6b9c50b\",\"/knowledge-medium/pr-preview/pr-1947/chunks/react-BmoYE_xp.js\":\"19fdecebe0b48f50\",\"/knowledge-medium/pr-preview/pr-1947/chunks/react-Cl0u38kJ.js\":\"55d3321046d09676\",\"/knowledge-medium/pr-preview/pr-1947/chunks/react-CyB8C2yx.js\":\"a3da02237ab47e6b\",\"/knowledge-medium/pr-preview/pr-1947/chunks/react-DmCiXzUi.js\":\"fbe64d59cd9218d5\",\"/knowledge-medium/pr-preview/pr-1947/chunks/react-dom-server-legacy.browser.production-B9wRqxLH.js\":\"bb9b6988a296e622\",\"/knowledge-medium/pr-preview/pr-1947/chunks/react-dom-server.browser.production-BqFnPIVD.js\":\"426153f2909855b9\",\"/knowledge-medium/pr-preview/pr-1947/chunks/react-dom-server.edge.production-sfPZds2w.js\":\"1ae1131d6a0f14b2\",\"/knowledge-medium/pr-preview/pr-1947/chunks/react-lW9cOcJj.js\":\"06e8b05a6376d4d0\",\"/knowledge-medium/pr-preview/pr-1947/chunks/react-p-aYAcrt.js\":\"4c8316447110fe7e\",\"/knowledge-medium/pr-preview/pr-1947/chunks/server.browser-CzO5eL2V.js\":\"fffbf8aa70766e5a\",\"/knowledge-medium/pr-preview/pr-1947/chunks/textarea-CoJFwcTK.js\":\"dee2d67b4bd6d6da\",\"/knowledge-medium/pr-preview/pr-1947/chunks/ui-R7YZu7Kz.js\":\"43f1fc0a6ef09bdd\",\"/knowledge-medium/pr-preview/pr-1947/chunks/wa-sqlite-CZGL1t0g.js\":\"c8f97accd8c809d0\",\"/knowledge-medium/pr-preview/pr-1947/chunks/wa-sqlite-async-hyy8gdzp.js\":\"e9ea0676ee1e343b\",\"/knowledge-medium/pr-preview/pr-1947/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1947/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1947/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1947/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1947/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1947/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1947/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1947/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1947/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1947/src/App.js\":\"3fcadfdcca4059d9\",\"/knowledge-medium/pr-preview/pr-1947/src/appUpdate.js\":\"b26ec2c0f6c7a93f\",\"/knowledge-medium/pr-preview/pr-1947/src/appVersion.js\":\"1b7f4013aae58fe3\",\"/knowledge-medium/pr-preview/pr-1947/src/bootstrap/initialLayout.js\":\"31bbe6d6aafe8676\",\"/knowledge-medium/pr-preview/pr-1947/src/bootstrap/openWorkspaceData.js\":\"ca389a94bf02fb0c\",\"/knowledge-medium/pr-preview/pr-1947/src/bootstrap/resolveWorkspace.js\":\"1022f5b117a42ea2\",\"/knowledge-medium/pr-preview/pr-1947/src/bootstrap/workspaceBootstrap.js\":\"7bf9d45c9d099e0e\",\"/knowledge-medium/pr-preview/pr-1947/src/components/BlockComponent.js\":\"c8633e4fdea7f3b9\",\"/knowledge-medium/pr-preview/pr-1947/src/components/BlockCrumbs.js\":\"927586b0d13d6937\",\"/knowledge-medium/pr-preview/pr-1947/src/components/BlockEditor.js\":\"a635840e236ad86f\",\"/knowledge-medium/pr-preview/pr-1947/src/components/BlockLoadingPlaceholder.js\":\"6de87e791af2a986\",\"/knowledge-medium/pr-preview/pr-1947/src/components/BlockProperties.js\":\"b5ce39b75f225b39\",\"/knowledge-medium/pr-preview/pr-1947/src/components/BlockSearchPicker.js\":\"bbad9675d6cf54b2\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ConfirmBulkDeleteDialog.js\":\"427cfa5d89fdf9b8\",\"/knowledge-medium/pr-preview/pr-1947/src/components/DividerHandle.js\":\"4022060f8bcf4633\",\"/knowledge-medium/pr-preview/pr-1947/src/components/DraftEditor.js\":\"4fd88b8f6ebe79c2\",\"/knowledge-medium/pr-preview/pr-1947/src/components/GutterPill.js\":\"649919690b10fe13\",\"/knowledge-medium/pr-preview/pr-1947/src/components/Header.js\":\"60ff47eb6a122df0\",\"/knowledge-medium/pr-preview/pr-1947/src/components/LazyBlockComponent.js\":\"c4d1245c4fd4fe0f\",\"/knowledge-medium/pr-preview/pr-1947/src/components/Login.js\":\"c3d708d9ebd076a4\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ZoomableSurface.js\":\"8f7f98cb5e4f8484\",\"/knowledge-medium/pr-preview/pr-1947/src/components/editModeKeepalive.js\":\"6463c5a2163d0c1b\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyDisplay/PropertyDisplayScope.js\":\"9f7299373256c481\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"a0a225e97760ce9d\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyEditors/RefPropertyEditor.js\":\"e2816a3fec70ee9f\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyEditors/RefTargetTypePicker.js\":\"f1da4e70603e8eb4\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyEditors/SelectPropertyEditor.js\":\"e45d3dfe0a4d86e5\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyEditors/TypesPropertyEditor.js\":\"665f660500a4f6ca\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyEditors/defaults.js\":\"e0961693c11f9de1\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyEditors/kernelValuePresets.js\":\"a91e894ce91448ff\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyEditors/selectablePresets.js\":\"574bb1a7c145c500\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyEditors/typesPropertyUi.js\":\"88921304df10b8a1\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyPanel/AddPropertyForm.js\":\"fe3881984f05f028\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyPanel/PropertyPicker.js\":\"01dca21ab63d1077\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyPanel/PropertyRow.js\":\"dda03bdc5ee34abe\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyPanel/Rows.js\":\"300c6494d82d915e\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyPanel/actions.js\":\"aff508f7b2493427\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyPanel/declarationOnly.js\":\"6d41c3b18af95276\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyPanel/layout.js\":\"16f98e04cf0c2e93\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyPanel/model.js\":\"4b0d1267f11f783b\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyPanel/shapeUi.js\":\"fd71dbf83aa296d7\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyPanel/shapes.js\":\"811aff262e9b2d14\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyPanel/usePropertyEditingActivation.js\":\"56d09e5e888f627e\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyPanel/visibility.js\":\"598baffb5b708375\",\"/knowledge-medium/pr-preview/pr-1947/src/components/propertyPanelSections.js\":\"6ed2c057a4fb08eb\",\"/knowledge-medium/pr-preview/pr-1947/src/components/references/BlockEmbed.js\":\"4dd00c6df8adbc7e\",\"/knowledge-medium/pr-preview/pr-1947/src/components/references/BlockLink.js\":\"45565c9320badbfe\",\"/knowledge-medium/pr-preview/pr-1947/src/components/references/BlockRef.js\":\"5ab1283e66e08239\",\"/knowledge-medium/pr-preview/pr-1947/src/components/references/CompactReferenceLink.js\":\"73c606ad07771819\",\"/knowledge-medium/pr-preview/pr-1947/src/components/references/ReferenceLink.js\":\"7f14b7ff7df9dad8\",\"/knowledge-medium/pr-preview/pr-1947/src/components/references/cycleGuard.js\":\"f4f741cfa6a5b3b6\",\"/knowledge-medium/pr-preview/pr-1947/src/components/references/cycleGuardContext.js\":\"52998dcffe92553e\",\"/knowledge-medium/pr-preview/pr-1947/src/components/references/linkInteraction.js\":\"eb27e6620af08999\",\"/knowledge-medium/pr-preview/pr-1947/src/components/references/referenceLayout.js\":\"f57b9a40d69dcc7f\",\"/knowledge-medium/pr-preview/pr-1947/src/components/references/useBlockRefAncestors.js\":\"7b95f405e2b96d09\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/BlockGutter.js\":\"66dda9667641ee89\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/BlockInfoDialog.js\":\"bd67b2e95c7219ea\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/BlockReadText.js\":\"aac5de10c46be99a\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/BlockTypeBlockRenderer.js\":\"78a2dfc59b811b55\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/BulletHoverCard.js\":\"9a829d45523f4209\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/CodeMirrorContentRenderer.js\":\"5e0eb2d0d84af77b\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"b3580a5ac2ed7479\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/ColumnResizeHandles.js\":\"fede64c6b1375ac5\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"ac40a63b6cf8118e\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/DefaultBlockRenderer.js\":\"e89e16d3474a46d6\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/LayoutRenderer.js\":\"0dfddb89147741b8\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/MarkdownContentRenderer.js\":\"ebacd6f7ad6d5742\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/MissingDataRenderer.js\":\"2cf25e58a2d8163f\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/PanelRenderer.js\":\"fba167d6b5bef7f2\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/PropertySchemaBlockRenderer.js\":\"e37eb37237015779\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/TopLevelRenderer.js\":\"afe8922aeffc69ff\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/blockGutterMode.js\":\"e85140940b78192d\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/blockTitleText.js\":\"1a44d352975bb6ad\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/fieldCreationKeydown.js\":\"d3d682506d14be4e\",\"/knowledge-medium/pr-preview/pr-1947/src/components/renderer/layoutRootContext.js\":\"842a26e67525bc52\",\"/knowledge-medium/pr-preview/pr-1947/src/components/typeChip/TypeChip.js\":\"fde5026577a26334\",\"/knowledge-medium/pr-preview/pr-1947/src/components/typeChip/chipStyle.js\":\"51366f18d2070081\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/anchored-floating.js\":\"5e7a86287c5161b1\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/button.js\":\"86408f70206f34ad\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/card.js\":\"0a1e23061f108ff7\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/checkbox.js\":\"906be736dd476a2e\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/collapsible.js\":\"5036839cb5cae727\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/command.js\":\"ce9550981a6bd767\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/context-menu.js\":\"aec3ed07a099bdb9\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/dialog.js\":\"057611ce83e18e57\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/dropdown-menu.js\":\"114c4e2f705b9ce0\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/floating-listbox.js\":\"661232295c054f91\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/index.js\":\"f99bcfd64c14f0bd\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/input.js\":\"e9258b5ae7d45143\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/kbd.js\":\"aae15ff008b42e22\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/label.js\":\"d2866160437dfff4\",\"/knowledge-medium/pr-preview/pr-1947/src/components/ui/textarea.js\":\"68345fe5de917689\",\"/knowledge-medium/pr-preview/pr-1947/src/components/useEditModeYieldKeepalive.js\":\"433e94cd299b22b2\",\"/knowledge-medium/pr-preview/pr-1947/src/components/util/BootFallback.js\":\"2b567e0c444200d7\",\"/knowledge-medium/pr-preview/pr-1947/src/components/util/FocusedRowLazyMount.js\":\"4087535cdfb6ecbc\",\"/knowledge-medium/pr-preview/pr-1947/src/components/util/LazyViewportMount.js\":\"f57e75986c81f120\",\"/knowledge-medium/pr-preview/pr-1947/src/components/util/LocalDbCorruptionFallback.js\":\"d205034df6937f10\",\"/knowledge-medium/pr-preview/pr-1947/src/components/util/error.js\":\"df6d0feee1113f81\",\"/knowledge-medium/pr-preview/pr-1947/src/components/util/lazyMountRegistry.js\":\"f04bdbf3bfb445e7\",\"/knowledge-medium/pr-preview/pr-1947/src/components/util/suspense.js\":\"eaef12e8257260dd\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/CreateWorkspaceDialog.js\":\"22a8a49cb09607b7\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/PendingInvitations.js\":\"8942618fb64a5727\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/SyncProgress.js\":\"9befa75330b8aa0f\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/UnlockProgress.js\":\"9bb57352cf9fc698\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/WorkspaceKeyGate.js\":\"78bf024c8aebc049\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/WorkspaceSettingsDialog.js\":\"680fd16596fc3887\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/WorkspaceSwitcher.js\":\"03af7259e255ff8e\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/WorkspaceSyncGate.js\":\"44f83402e9e5e7dd\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/conversion/ConversionFlow.js\":\"a72218879b9e3e44\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/conversion/ConversionFlowHost.js\":\"5d046b04096711f7\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/conversion/EncryptionSection.js\":\"c2d4d78df798e52a\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/conversion/attachmentPrompts.js\":\"06daa0142e48f97e\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/conversion/bundleFolderPrompts.js\":\"c4970dfba68e5854\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/conversion/conversionFlowDeps.js\":\"d85853b878afaf4e\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/conversion/conversionFlowStore.js\":\"62d608f429d13218\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/conversion/flowUi.js\":\"9ecc3d2e00362be5\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/conversion/useConversionRun.js\":\"6d8d39f2766296a5\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/keyUi.js\":\"a3b7955f9ed2980c\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/useCloseOnKeyLoss.js\":\"ac26532381b11905\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/useCloseOnServerE2ee.js\":\"0573dbfd6034c5d6\",\"/knowledge-medium/pr-preview/pr-1947/src/components/workspace/workspaceUnlocked.js\":\"44a4a286af6a84f2\",\"/knowledge-medium/pr-preview/pr-1947/src/context/backgroundSubtree.js\":\"1cb9e41e8b41e80d\",\"/knowledge-medium/pr-preview/pr-1947/src/context/block.js\":\"fce3f080775614ee\",\"/knowledge-medium/pr-preview/pr-1947/src/context/layoutWsContext.js\":\"09fd0b974bd9ba6e\",\"/knowledge-medium/pr-preview/pr-1947/src/context/propertyDisplay.js\":\"39fed42b1aa26e21\",\"/knowledge-medium/pr-preview/pr-1947/src/context/repo.js\":\"1ac31ecce44756e2\",\"/knowledge-medium/pr-preview/pr-1947/src/data/aliasClaim.js\":\"d974a5d1a2e2d747\",\"/knowledge-medium/pr-preview/pr-1947/src/data/aliasSeatNamespace.js\":\"fe5d50206edc4ecc\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/blockData.js\":\"191abfc8a16f1ab5\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/blockType.js\":\"f3a5e20a37f1db8b\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/changeScope.js\":\"73a88f96f4613afc\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/codecs.js\":\"8292d29cf1f03f77\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/derivedData.js\":\"1e7b939b4d2992f1\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/errors.js\":\"0c5ed059c5c3b1e6\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/events.js\":\"11da655db3443ede\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/handle.js\":\"3a98a8751c59d558\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/index.js\":\"18b8a02348bc133d\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/mutator.js\":\"2ed18d7aadee222a\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/processor.js\":\"a6469e27c41c7c1e\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/propertySchema.js\":\"a38871bdabcf8588\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/query.js\":\"4d0a96c9f421dfe1\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/sameTxProcessor.js\":\"dea145e09f2e7ab0\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/schema.js\":\"3a98a8751c59d558\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/tx.js\":\"3a98a8751c59d558\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/typedBlockQuery.js\":\"33709bc31d6ea950\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/user.js\":\"7444cff9f3de9eef\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/valuePresetCore.js\":\"44010e5c59c9f864\",\"/knowledge-medium/pr-preview/pr-1947/src/data/api/valuePresets.js\":\"3b60a4f6c64a1750\",\"/knowledge-medium/pr-preview/pr-1947/src/data/attachmentCleanerIOVerb.js\":\"5b3d40621c23e322\",\"/knowledge-medium/pr-preview/pr-1947/src/data/block.js\":\"ded50fac4efe5d33\",\"/knowledge-medium/pr-preview/pr-1947/src/data/blockCache.js\":\"2c629b0c8017b6c4\",\"/knowledge-medium/pr-preview/pr-1947/src/data/blockId.js\":\"699369ccfecd6e73\",\"/knowledge-medium/pr-preview/pr-1947/src/data/blockLiveness.js\":\"1b8ad0136e7d1bd6\",\"/knowledge-medium/pr-preview/pr-1947/src/data/blockMerge.js\":\"896c2c0d69b39dbc\",\"/knowledge-medium/pr-preview/pr-1947/src/data/blockSchema.js\":\"c8db082349055d78\",\"/knowledge-medium/pr-preview/pr-1947/src/data/blockTypeLookup.js\":\"a93b81a0f90292e0\",\"/knowledge-medium/pr-preview/pr-1947/src/data/blockTypes.js\":\"3e496983020c0b78\",\"/knowledge-medium/pr-preview/pr-1947/src/data/childrenView.js\":\"456fc53b76ea1af2\",\"/knowledge-medium/pr-preview/pr-1947/src/data/clientContext.js\":\"01b4e7e48837f9f5\",\"/knowledge-medium/pr-preview/pr-1947/src/data/dbFileSiblings.js\":\"7aa913352893cd16\",\"/knowledge-medium/pr-preview/pr-1947/src/data/definitionSeeds.js\":\"a551b68bf9c5c283\",\"/knowledge-medium/pr-preview/pr-1947/src/data/derivedIds.js\":\"e2971ecd1b222e37\",\"/knowledge-medium/pr-preview/pr-1947/src/data/drawnSubtree.js\":\"5e2db0ad93f8ce56\",\"/knowledge-medium/pr-preview/pr-1947/src/data/facetBridge.js\":\"575b4de046b494e2\",\"/knowledge-medium/pr-preview/pr-1947/src/data/facets.js\":\"061a8dfb7f2d7e77\",\"/knowledge-medium/pr-preview/pr-1947/src/data/globalState.js\":\"966b966075445bca\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/aliasClaimRederiveProcessor.js\":\"ce3a4f063771d27f\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/ancestorBatch.js\":\"91c2493080b75c4a\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/blockTypeTypeifyProcessor.js\":\"612563a93837d397\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/clientSchema.js\":\"480fd34706f8e9d9\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/commitPipeline.js\":\"3a833365458dab8f\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/devAssertions.js\":\"92d5204d1224eb1d\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/firstSync.js\":\"e1dab5bccab3b650\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/freshInitialLoad.js\":\"eefb8c27121048ec\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/graphBackfillClaim.js\":\"a714db5d49d5f808\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/handleStore.js\":\"72c3c5ecf0a1930a\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/idleMarkerJobs.js\":\"c013d2f0ee596d9b\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/initialDownload.js\":\"671578f68974ba00\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/initializeClientDatabase.js\":\"605a6575e66c8f8d\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/jsonCanonical.js\":\"0778745859f6ccb1\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/kernelInvalidation.js\":\"47b0d30ddcd54169\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/kernelProcessors.js\":\"014cb8e9688ebcc1\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/kernelQueries.js\":\"667d1e90868163be\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/mergeTypeMembershipProcessor.js\":\"6acaa6be06d9447b\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/normalizeReferencesProcessor.js\":\"31338d7fab01b692\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/poolInstrumentation.js\":\"2773da09cb9aee1e\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/processorRunner.js\":\"e6d16bab72c4816c\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/propertyCellBackfill.js\":\"3425dea1c6a4a271\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/propertyChildMint.js\":\"5061251045f8aa36\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/propertyChildrenProcessor.js\":\"7e02cc6ce83c0eb0\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/propertyDefinitionChangeProcessor.js\":\"0bf50e4e30e98acc\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/propertyDefinitionSynthesis.js\":\"973a800c2cb8a44e\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/propertyKeyScan.js\":\"a655b22a98acba44\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/propertySchemaResolution.js\":\"708fc947de67f370\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/propertyValueEdits.js\":\"def8321e2577d28c\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/raiseProtocol.js\":\"7fcb43a6da1c96e8\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/readBatch.js\":\"ac03e1c85964011b\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/refProjection.js\":\"5fcd59045ea54379\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/referenceTargetLookups.js\":\"0d8c2daf0cb70305\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/referenceTargetProcessor.js\":\"0fc78e7049abb0c8\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/replayMerge.js\":\"e6e7750704de55ec\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/sqlBinds.js\":\"1d228d23ceddc1a9\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"6bbf40e94290ebf1\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/syncObserver/arrivalProcessors.js\":\"2aee19ccaec924b7\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/syncObserver/invalidate.js\":\"83d3a8da235dec0b\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/syncObserver/materialize.js\":\"45fcb03a56c82dc0\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/syncObserver/observer.js\":\"2c9d09360d2f5b1f\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/syncObserver/reconcile.js\":\"dbe090c40bcf3210\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/timingMetrics.js\":\"2d0940278bc05162\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/treeQueries.js\":\"2e5aface0abd6c68\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/txEngine.js\":\"ab9a57699477d40b\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/txSnapshots.js\":\"170bb4e6c267b5de\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/typedBlockQuery.js\":\"707a0a0e78327b4c\",\"/knowledge-medium/pr-preview/pr-1947/src/data/internals/undoManager.js\":\"91004639b83d4703\",\"/knowledge-medium/pr-preview/pr-1947/src/data/invalidation.js\":\"75b60ac90e677d64\",\"/knowledge-medium/pr-preview/pr-1947/src/data/kernelDataExtension.js\":\"12f290504936fbf3\",\"/knowledge-medium/pr-preview/pr-1947/src/data/kernelPage.js\":\"d0d742c51c87d82a\",\"/knowledge-medium/pr-preview/pr-1947/src/data/kernelValuePresetCores.js\":\"757487b89a5d4ae5\",\"/knowledge-medium/pr-preview/pr-1947/src/data/localDbCorruptionSignal.js\":\"5b789d018f14ae57\",\"/knowledge-medium/pr-preview/pr-1947/src/data/localDbStorage.js\":\"d495fcd24f073066\",\"/knowledge-medium/pr-preview/pr-1947/src/data/localDbVfs.js\":\"3c034facc12f9ab9\",\"/knowledge-medium/pr-preview/pr-1947/src/data/localSchema.js\":\"9295321b2b8d8aa0\",\"/knowledge-medium/pr-preview/pr-1947/src/data/maintenance.js\":\"0d67de088af38b62\",\"/knowledge-medium/pr-preview/pr-1947/src/data/mergeProperties.js\":\"eb0cd58ed32df07f\",\"/knowledge-medium/pr-preview/pr-1947/src/data/metricsConsoleHook.js\":\"b208fb4b7d1b68de\",\"/knowledge-medium/pr-preview/pr-1947/src/data/migrationsPage.js\":\"38b7197230379196\",\"/knowledge-medium/pr-preview/pr-1947/src/data/mutators.js\":\"f258b481ee23026b\",\"/knowledge-medium/pr-preview/pr-1947/src/data/orderKey.js\":\"8594bb9d42ab816a\",\"/knowledge-medium/pr-preview/pr-1947/src/data/orderKeyPlacement.js\":\"f47a8d800dd5f9fc\",\"/knowledge-medium/pr-preview/pr-1947/src/data/outlineSurface.js\":\"ffa384d9fd7f2c3d\",\"/knowledge-medium/pr-preview/pr-1947/src/data/pendingEditorContent.js\":\"824f3eff5925be3f\",\"/knowledge-medium/pr-preview/pr-1947/src/data/pendingUploadsSql.js\":\"ce931b86d7bf0f43\",\"/knowledge-medium/pr-preview/pr-1947/src/data/pluginStateExtensions.js\":\"ad27c0077fcc361b\",\"/knowledge-medium/pr-preview/pr-1947/src/data/powerSyncLogger.js\":\"5b8aaefab5e08824\",\"/knowledge-medium/pr-preview/pr-1947/src/data/projectorRuntime.js\":\"aad933d08c02773e\",\"/knowledge-medium/pr-preview/pr-1947/src/data/properties.js\":\"9ed2f73a4f85f29e\",\"/knowledge-medium/pr-preview/pr-1947/src/data/propertiesPage.js\":\"872a472a95938fdd\",\"/knowledge-medium/pr-preview/pr-1947/src/data/propertyChildren.js\":\"a6f4175ae82104e5\",\"/knowledge-medium/pr-preview/pr-1947/src/data/propertyDefinitionFanout.js\":\"a4a9676cb99bbc7f\",\"/knowledge-medium/pr-preview/pr-1947/src/data/propertyDefinitionMetadata.js\":\"be013e9f3cd906c3\",\"/knowledge-medium/pr-preview/pr-1947/src/data/propertyDefinitionRegistry.js\":\"e9db2ac0bc6472fd\",\"/knowledge-medium/pr-preview/pr-1947/src/data/propertyDisplayMode.js\":\"6c88b179ce0e7edc\",\"/knowledge-medium/pr-preview/pr-1947/src/data/propertyRowCreation.js\":\"4b9267d264c4f4e6\",\"/knowledge-medium/pr-preview/pr-1947/src/data/propertySchemaCreation.js\":\"74a7ed61c65ce0a4\",\"/knowledge-medium/pr-preview/pr-1947/src/data/propertySeeds.js\":\"ae1c5901682f01df\",\"/knowledge-medium/pr-preview/pr-1947/src/data/recentsPage.js\":\"a10321f153038b17\",\"/knowledge-medium/pr-preview/pr-1947/src/data/refTargetComparableProperty.js\":\"362ece8d1401fc74\",\"/knowledge-medium/pr-preview/pr-1947/src/data/referenceBlock.js\":\"9b8cf845a81c0fd7\",\"/knowledge-medium/pr-preview/pr-1947/src/data/rejectedUploads.js\":\"44d7f7caf186a370\",\"/knowledge-medium/pr-preview/pr-1947/src/data/releasePowerSyncConnection.js\":\"d556e236659878ee\",\"/knowledge-medium/pr-preview/pr-1947/src/data/repo.js\":\"3ac38ecbe5def3b8\",\"/knowledge-medium/pr-preview/pr-1947/src/data/repoProvider.js\":\"abc2f8dbebec81f9\",\"/knowledge-medium/pr-preview/pr-1947/src/data/rowProperty.js\":\"6208f440fdcfd063\",\"/knowledge-medium/pr-preview/pr-1947/src/data/searchFilter.js\":\"6aa0c0ab5d8cf98d\",\"/knowledge-medium/pr-preview/pr-1947/src/data/seedIdentityLedger.js\":\"de186b88977ad383\",\"/knowledge-medium/pr-preview/pr-1947/src/data/stateBlocks.js\":\"7174eda4f3f9bf32\",\"/knowledge-medium/pr-preview/pr-1947/src/data/structuralEditPolicy.js\":\"94355175a548355d\",\"/knowledge-medium/pr-preview/pr-1947/src/data/structuralInsert.js\":\"b303de9998301b6a\",\"/knowledge-medium/pr-preview/pr-1947/src/data/subtreeDelete.js\":\"b630349e72e19a54\",\"/knowledge-medium/pr-preview/pr-1947/src/data/syncStreamLock.js\":\"ce99c17797fdc0cb\",\"/knowledge-medium/pr-preview/pr-1947/src/data/syncedTableSqlRecognizer.js\":\"d3f95ea7bb21857a\",\"/knowledge-medium/pr-preview/pr-1947/src/data/syncedTableWriteGuard.js\":\"c9c52efa2e0910d6\",\"/knowledge-medium/pr-preview/pr-1947/src/data/targets.js\":\"834dd13e07b86bde\",\"/knowledge-medium/pr-preview/pr-1947/src/data/typeColors.js\":\"23581c3b3c9c5c20\",\"/knowledge-medium/pr-preview/pr-1947/src/data/typeDefinitionMetadata.js\":\"f57f1418bc3769b2\",\"/knowledge-medium/pr-preview/pr-1947/src/data/typeDefinitionRegistry.js\":\"1a9f6768e03e2fff\",\"/knowledge-medium/pr-preview/pr-1947/src/data/typeExtraction.js\":\"3117987f4f685a42\",\"/knowledge-medium/pr-preview/pr-1947/src/data/typeInitialValues.js\":\"6791e3b998daa537\",\"/knowledge-medium/pr-preview/pr-1947/src/data/typePropertyGroups.js\":\"2dc6f7296232b46c\",\"/knowledge-medium/pr-preview/pr-1947/src/data/typeSeeds.js\":\"2de462585423a9e5\",\"/knowledge-medium/pr-preview/pr-1947/src/data/typeTagger.js\":\"4421dda921a119bd\",\"/knowledge-medium/pr-preview/pr-1947/src/data/typedRecords.js\":\"4027c6f523dd7f10\",\"/knowledge-medium/pr-preview/pr-1947/src/data/typesPage.js\":\"b9a81a6fffb9f074\",\"/knowledge-medium/pr-preview/pr-1947/src/data/userPrefs.js\":\"6660150a3cec60b3\",\"/knowledge-medium/pr-preview/pr-1947/src/data/userSchemasService.js\":\"ba2ccb2cd65d00be\",\"/knowledge-medium/pr-preview/pr-1947/src/data/userTypesService.js\":\"4d73efcd3d2d5f33\",\"/knowledge-medium/pr-preview/pr-1947/src/data/valuePresetRegistry.js\":\"fe9a212da7b27afe\",\"/knowledge-medium/pr-preview/pr-1947/src/data/visibleChildren.js\":\"071457360045086e\",\"/knowledge-medium/pr-preview/pr-1947/src/data/workspaceConversion.js\":\"a756d58a73ff8b7e\",\"/knowledge-medium/pr-preview/pr-1947/src/data/workspaceFirstSync.js\":\"b8d847b8bb2d6063\",\"/knowledge-medium/pr-preview/pr-1947/src/data/workspaceIdNamespace.js\":\"68982769362fb9b5\",\"/knowledge-medium/pr-preview/pr-1947/src/data/workspaceSchema.js\":\"b96f885c65bd0777\",\"/knowledge-medium/pr-preview/pr-1947/src/data/workspaces.js\":\"359f0bbb2c154b17\",\"/knowledge-medium/pr-preview/pr-1947/src/data/writeAheadLog.js\":\"d4f091a57c4149b7\",\"/knowledge-medium/pr-preview/pr-1947/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1947/src/editor/BlockPasteShellDecorator.js\":\"58fe0c70812fb0c0\",\"/knowledge-medium/pr-preview/pr-1947/src/editor/atTrigger.js\":\"a83333a48ae810d7\",\"/knowledge-medium/pr-preview/pr-1947/src/editor/autocomplete.js\":\"ac52b28f8a52f41d\",\"/knowledge-medium/pr-preview/pr-1947/src/editor/codeMirrorExtensions.js\":\"2f42ab1daf039899\",\"/knowledge-medium/pr-preview/pr-1947/src/editor/contentFlush.js\":\"2f96f56fa78c72a8\",\"/knowledge-medium/pr-preview/pr-1947/src/editor/defaultInteractions.js\":\"dd196352a5ae04a3\",\"/knowledge-medium/pr-preview/pr-1947/src/editor/editSettleSignal.js\":\"6f9c40db42a5729e\",\"/knowledge-medium/pr-preview/pr-1947/src/editor/insertImage.js\":\"a5bf4e20019f3b2f\",\"/knowledge-medium/pr-preview/pr-1947/src/editor/referenceCompletionRange.js\":\"071cd936b3a7248c\",\"/knowledge-medium/pr-preview/pr-1947/src/editor/referenceTargetTypes.js\":\"7585a21dcfd42779\",\"/knowledge-medium/pr-preview/pr-1947/src/editor/syntaxContext.js\":\"888c665d45a4cd25\",\"/knowledge-medium/pr-preview/pr-1947/src/editor/triggerMatch.js\":\"eed4cabcd5c37bf9\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/AppRuntimeProvider.js\":\"cfc6211046462744\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/BlockFocusShellDecorator.js\":\"1beaff48e7f1896e\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/ExtensionRenderBoundary.js\":\"6af8f745ddb8feb9\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/PanelContentRecovery.js\":\"e1bdd63cfce06501\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/apiCatalog.js\":\"b0ec2c48d8e04f7c\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/appRuntimeController.js\":\"8e5dc9ffaf7b231a\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/approveExtensionHere.js\":\"aeb22bee3c5ef0fb\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/armedCutAppMount.js\":\"5cc1c48d39b953ab\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/batchableKeyedStore.js\":\"b4813bd5ba0bcda8\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/blockInteraction.js\":\"f769a9045ba6c4ec\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/blockSelectionAction.js\":\"6a72621b05b964f8\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/buildApprovalRecord.js\":\"cf3bdbd24e837da5\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/compileExtensionModule.js\":\"d6561f998b711138\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/compiledModuleCache.js\":\"c876e31bb4de2926\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/continuousGestures.js\":\"089dcc1cf67fa4e6\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/core.js\":\"49534acfcc7cdcc6\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/defaultRenderers.js\":\"d209fe8881d94292\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/definitionFanoutAppMount.js\":\"91b410960e686db7\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/dialogAppMount.js\":\"c1d66d8a79207b99\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/dynamicExtensionSeeds.js\":\"96a6cbee45b824ad\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/dynamicExtensions.js\":\"5ee79438550f6908\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/exampleExtensions.js\":\"1b0cfa7157d856d7\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/extensionApprovalStatus.js\":\"b75fd7dc3935c4cb\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/extensionImportPolicy.js\":\"ef08b3400205450c\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/extensionLoadErrorToast.js\":\"dcdc8cc5c0e32812\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/extensionLoadErrors.js\":\"b2a1e22be6ad738c\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/extensionLookup.js\":\"768368c14b136d00\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/extensionToggles.js\":\"968ecb88383ebc81\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/extensionUtilitiesCss.js\":\"b4941da87443f5c0\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/kernelPageDeletionGuard.js\":\"9f7a2715fc8a778d\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/liveRuntime.js\":\"349a1ee753cbf498\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/normalizeExtensionSource.js\":\"6317ed0e6f26027f\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/openExtensionsSettings.js\":\"4b8679ca49f2604c\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/overridesCache.js\":\"101aad250b144d27\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/pluginIds.js\":\"70608c1339be174a\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/processorRejectionToast.js\":\"77d84058511572c0\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/runtimeActions.js\":\"43e1f5cea9807bc4\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/runtimeContext.js\":\"af507fb77f40189c\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/staticAppExtensions.js\":\"f86fe895d22a25ae\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/staticDataExtensions.js\":\"73cd0f9b1f1f9313\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/toastAppMount.js\":\"e31f8c6f6bf372f9\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/transpileExtension.js\":\"77051de2e05b1260\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/useOverrides.js\":\"585b6788cb29606b\",\"/knowledge-medium/pr-preview/pr-1947/src/extensions/useShortcutSurfaceActivations.js\":\"533470bca11e2b33\",\"/knowledge-medium/pr-preview/pr-1947/src/facets/discoverToggleTree.js\":\"76e85a6f580796ba\",\"/knowledge-medium/pr-preview/pr-1947/src/facets/facet.js\":\"5bdb7484d187c28d\",\"/knowledge-medium/pr-preview/pr-1947/src/facets/resolveAppRuntime.js\":\"5edad3b6b9ca119f\",\"/knowledge-medium/pr-preview/pr-1947/src/facets/runtimeEvents.js\":\"8824663f4c11084f\",\"/knowledge-medium/pr-preview/pr-1947/src/facets/togglable.js\":\"a08e40c7d7c85327\",\"/knowledge-medium/pr-preview/pr-1947/src/facets/variantFacet.js\":\"848aab246616a9ea\",\"/knowledge-medium/pr-preview/pr-1947/src/facets/verbFacet.js\":\"48bac193969b0419\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/block.js\":\"7c2bb04553be9123\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/focusedChild.js\":\"abd33e53cc4486d4\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/propertySchemas.js\":\"07e5d26363330ac0\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/typeRegistry.js\":\"81090d312c5318d0\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/useAncestorCrumbs.js\":\"14baf59567bdd427\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/useAutocompleteListbox.js\":\"6d67f729c3098991\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/useDebouncedSearch.js\":\"3e72d69dc2430759\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/useDebouncedValue.js\":\"ed2f6a814f15e002\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/useFacetValue.js\":\"b1732f7be0bdb187\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/useIsFocalRender.js\":\"10c522bee96a30b4\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/useIsReadOnly.js\":\"d8e143ee93792aa5\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/useMaterializeBacklog.js\":\"28003bf604c7d546\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/useMinuteClock.js\":\"4c2868b8d3241a1f\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/usePanelLayoutProjection.js\":\"cb28dbabeab9e522\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/usePendingInvitations.js\":\"725c821aae3517db\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/useRendererRegistry.js\":\"3b67ca75089db2bf\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/useRetainedFieldRows.js\":\"cafaf42ae5156ed3\",\"/knowledge-medium/pr-preview/pr-1947/src/hooks/useWorkspaces.js\":\"b6a8e2bb84fffbe6\",\"/knowledge-medium/pr-preview/pr-1947/src/lib/utils.js\":\"1c1f883410bd9868\",\"/knowledge-medium/pr-preview/pr-1947/src/main.js\":\"79264aeee5a156a0\",\"/knowledge-medium/pr-preview/pr-1947/src/markdown/MarkdownImage.js\":\"085603207b9e7adf\",\"/knowledge-medium/pr-preview/pr-1947/src/markdown/blockSeparators.js\":\"1f4f1945e03a7364\",\"/knowledge-medium/pr-preview/pr-1947/src/markdown/context.js\":\"ec1fbf7508afd80c\",\"/knowledge-medium/pr-preview/pr-1947/src/markdown/defaultMarkdownExtension.js\":\"3fad9fbd350e4dcb\",\"/knowledge-medium/pr-preview/pr-1947/src/markdown/extensions.js\":\"b256f69794c91468\",\"/knowledge-medium/pr-preview/pr-1947/src/markdown/renderMarkdownHtml.js\":\"f62b845086036a85\",\"/knowledge-medium/pr-preview/pr-1947/src/minimal-editor.js\":\"c2753b15acc47197\",\"/knowledge-medium/pr-preview/pr-1947/src/paste/armedCut.js\":\"4d3001a32dc1af87\",\"/knowledge-medium/pr-preview/pr-1947/src/paste/captureMediaVerb.js\":\"1545cb14f0a77a57\",\"/knowledge-medium/pr-preview/pr-1947/src/paste/clipboard.js\":\"bf6c7b7e28961e22\",\"/knowledge-medium/pr-preview/pr-1947/src/paste/decision.js\":\"94a6e70541ea2ff4\",\"/knowledge-medium/pr-preview/pr-1947/src/paste/operations.js\":\"398727d9ed6ced59\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/account-header/AccountHeaderItem.js\":\"20837d88a44e3119\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/account-header/index.js\":\"36407df76c2aba81\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"c0614cc3e0949ecb\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-dispatch-companion/askAgent.js\":\"ab6bd712bdca15e1\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-dispatch-companion/askedStore.js\":\"c656e72a0188fc38\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"b09aa125d04af000\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-dispatch-companion/chipState.js\":\"c7ff6b41e576805c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-dispatch-companion/dataExtension.js\":\"eca068fc954a9f96\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-dispatch-companion/index.js\":\"5725cbefefa7b005\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"3d51670ab5560785\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-dispatch-companion/retryAgent.js\":\"1ebfd2f2057e6536\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-dispatch-companion/schema.js\":\"ea0cf9d1517ca6ef\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/AgentTokensDialog.js\":\"a2250ee2b30dbd59\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/BridgePairingDialog.js\":\"b76da79d6e4045d8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/addMedia.js\":\"45dad942aa89ed1e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/agentViews/backlinks.js\":\"7a99763b95534b64\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/agentViews/block.js\":\"52d222ed7b697e75\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/agentViews/context.js\":\"e2c92b0aa36af1c3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/agentViews/displayIds.js\":\"8ef2fb0ce9b9685f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/agentViews/index.js\":\"14eba2e3c20910da\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/agentViews/outline.js\":\"b7b4a35d4d3e4c01\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/agentViews/properties.js\":\"229f70584b2f8395\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/agentViews/refs.js\":\"56185d05278f1a7f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"b0d1cff144bc3f57\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/agentViews/search.js\":\"336c5a05a3d9922a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/agentViews/shared.js\":\"5b70940dfdf77659\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"4771b01b736aa242\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/agentViews/text.js\":\"4bc395af543e76cb\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/agentWrites.js\":\"02987d8749d01343\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/authoringCatalog.js\":\"ed480cfe8f1429c3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/blockRefTargets.js\":\"77b04ea924022234\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/bridge.js\":\"b007b92d1b58eeeb\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/bridgeLoop.js\":\"9d1e733590adddab\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/changeHistory.js\":\"f83d557a62b79048\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/commands.js\":\"e9231f068ce6efa4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/commentsCommands.js\":\"3541d5f4f40c339c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/dataExtension.js\":\"b3ac41fbda9b7dd7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/dataModelGuide.js\":\"9e12a897f5f87fe5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/dayPropertyInputs.js\":\"d824399390af06c8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/describeRuntime.js\":\"3f2c9c96471f2d69\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/extensionLint.js\":\"7469d15aa9244e65\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/grainAudit.js\":\"0ba24315856c31c2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/healthCommand.js\":\"562caa55c500d8f0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/index.js\":\"afecee53872f29c3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/presetIdentity.js\":\"dd4dfc74f4f9852b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"c778c9a43e25acc7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/readMedia.js\":\"89b89178d0b8264a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/schema.js\":\"6528435930ca7e9d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/serialization.js\":\"1867b70eca7877a3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/targets.js\":\"37da11428330997b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/tokens.js\":\"6847fa509327d2e6\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/watchEvents.js\":\"4d48a260f7a8984b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/workspaceGuard.js\":\"bee8f2d0cb3b4ae5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/agent-runtime/writeCommands.js\":\"faf6b57974a3171c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/alias/AliasCollisionToast.js\":\"9deb11a10ec1a33d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/alias/DuplicateNameBanner.js\":\"c844fe9ad7a5d82b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/alias/collisionMerge.js\":\"9573dee0702e6ab9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/alias/dataExtension.js\":\"a62dddf49e482e76\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/alias/index.js\":\"8c4e3dd122c132ca\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/alias/mergeCollisionAction.js\":\"a74b8f04693e3f9a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/alias/pageStyling.js\":\"b098e30fd33f233c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/alias/rejectionToast.js\":\"fff1bff663044e24\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/alias/syncProcessor.js\":\"432faadcd01a2e38\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/actions.js\":\"f01bd7b68063d0ae\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/addComment.js\":\"459b3d315f223c5c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/anchor.js\":\"452d3b11125e26b9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/anchorState.js\":\"1af5b04b7f44c3b7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/commentCard.js\":\"2132c5257a5dc589\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/commentLinks.js\":\"9eb71b348086d85e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/commentMoveActions.js\":\"82104c627c966901\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/commentTargetPicker.js\":\"b296de6cecdd0fed\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/confirmThreadDeletion.js\":\"f18e5cd199e80a5e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/container.js\":\"a4488e3e0f9f879f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/dataExtension.js\":\"a9ed92aac4ceeaf0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/deleteComment.js\":\"2ab8a94cc244ed6c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/highlights.js\":\"650e0f14fd59511f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/index.js\":\"218eb6022fd0e9bb\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/linkedCommentsPill.js\":\"898271fef0b834a8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/margin.js\":\"8c1dae2ef9d8b2b0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/marginAnchorLinks.js\":\"ca3c45237a67b8ad\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/marginSchema.js\":\"9db85630832c3340\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/newComment.js\":\"38c813616192e45a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/placement.js\":\"a3336fc55f454c8e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/queries.js\":\"29546e0a03da32e2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/quotePosition.js\":\"b92704964781ab47\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/quotedIn.js\":\"a412feeff095ff01\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/quotedRange.js\":\"64b3bfbbed362ee8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/rangeRefs.js\":\"c7591577af98e753\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/readHighlights.js\":\"16a227cb89169842\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/readSelection.js\":\"6ea4f109fb079061\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/readSelectionUi.js\":\"6f37349d8d89b187\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/reanchor.js\":\"e71594e4b0005aac\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/schema.js\":\"f7303b1307ebd2c4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/scope.js\":\"ce8c7c605e1ec93f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/scopeThreads.js\":\"56a683a737d8ab99\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/splitRetarget.js\":\"ac7e33173e8d4d37\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/suggestionCard.js\":\"5c5e1aeeab7f7db9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/suggestions.js\":\"701c7c440381af3e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/summaries.js\":\"9e5fa31f10ec5fe7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/summaryBatch.js\":\"f17d4d96dc0b2dff\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/surface.js\":\"11249b5fb321740d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/threadNavigation.js\":\"c58dd7d436265950\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/threads.js\":\"41af7a17456e070e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/ui.js\":\"e192403312392930\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/annotations/uiStore.js\":\"4e2fb30b9532248b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/app-intents/appIntents.js\":\"4e52d7f92e038d4d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/app-intents/index.js\":\"1a80a7f4354cf692\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/app-update-prompt/index.js\":\"3d7a3a03167f22eb\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/app-update-prompt/status.js\":\"e0b37f1c4eb99250\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"30180c2dc6626730\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/MediaBlockRenderer.js\":\"2b0b81d4f23b1570\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/MediaDownLaneReplicator.js\":\"41c64620f50867f0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/MediaUploadReconciler.js\":\"b45fdad46bd996bb\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/assetDownLane.js\":\"3e3ff39a963e79e7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/assetResolver.js\":\"30ea0f34a2395973\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/assetUpload.js\":\"bd2f3e2130f562ba\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/attachmentCleanerIO.js\":\"87577455347ad6b8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/audit/supabaseAuditIO.js\":\"ef2e9f1c9d078fc1\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/blobStore.js\":\"3b424232b41ec0c7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/browserMedia.js\":\"9e61e0061d5f96b7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/byteStore.js\":\"da04d7b43ec923a1\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/cleanerIO.js\":\"f7d6d067e419e7c6\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/cleanupAttachments.js\":\"b8134961fdf6be40\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/dataExtension.js\":\"34a4505362ba578d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/downLane.js\":\"93d0bfe47c5d3050\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/index.js\":\"92d7fe1acbda744b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/insertImageContribution.js\":\"7feba4879cd49cd7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/laneArming.js\":\"725ba284cdba6e38\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/laneLock.js\":\"0c42760372ee67ac\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/mediaBlock.js\":\"1b9b686288cbb8b0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/mediaCapture.js\":\"a0066a1fa92f38a6\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/mediaLanes.js\":\"f0e2e7d6d1d561f4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/mediaViewers.js\":\"8b5cd31a0593b713\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/mediaViewersFacet.js\":\"1b4e7e122e0aee94\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/pasteCapture.js\":\"84c8faf25bf72809\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/resolver.js\":\"2afcd33aee60a0f9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/retryUploadsAction.js\":\"9a8ddb858e53a59f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/storagePaths.js\":\"342ea1dc7bf1a467\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/uploadDrain.js\":\"ed2fb9c8a04ee996\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/uploadLaneStatus.js\":\"4b68a242c0592702\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/uploadReconcile.js\":\"7939ac7025982d3b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/uploadRecovery.js\":\"d9aa46fe080528a4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/uploadStore.js\":\"71e71fb45db9b48c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/attachments/useAssetObjectUrl.js\":\"df56889a1c24e1d2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"92e42aa97edbbc77\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks-view/BacklinksViewSection.js\":\"d811f2ed80c2ca3c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks-view/facet.js\":\"a5b390daceaff7af\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks-view/index.js\":\"9d86df5671aef2c1\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks-view/prop.js\":\"31ee92b5520a3bc8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/BacklinkFilters.js\":\"41cc7b51424771e4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"b9f51c509609e23b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/BlockEntry.js\":\"048ad0ba528e6bc6\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/LinkedReferences.js\":\"e187018be1607230\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"88f947076af948ad\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/dailyNoteDefaults.js\":\"b151aca7211b3022\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/dataExtension.js\":\"8a31e93f27e98dce\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/edgeExclusions.js\":\"9e9f43958db60afe\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/filterProperty.js\":\"6f17a132c8eef08b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/index.js\":\"014704fce7337bcc\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"58cc2db1fd8d00d1\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/inline-counts/applies.js\":\"5dc5c1650d17b100\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/inline-counts/countQuery.js\":\"93bd1095e5215b02\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/inline-counts/expansionStore.js\":\"1d2c62a843051e5c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/inline-counts/index.js\":\"a3acddd301f2883b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"80cb550e986edc76\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/presentationInvalidation.js\":\"354e8694cee7fedc\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/propertyEditorOverride.js\":\"bdc2cad32d89c621\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/propertyFilter.js\":\"417ebcbb14d56c22\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/query.js\":\"fb39bd0560d23da0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/resolveFilter.js\":\"a41dd8f924e94794\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/sourceBatch.js\":\"63ad61ca01a227cb\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/sources.js\":\"666fb0dbc4a5f1de\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/useBacklinks.js\":\"efabcc8fbb3b1acb\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"c09659b41195809b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/birthday/BirthdayCelebration.js\":\"106fddcfb7ba688c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/birthday/BirthdayOverlay.js\":\"9a174a7fd0ea16ec\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/birthday/gate.js\":\"87489ec159885b44\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/birthday/index.js\":\"6fa3a9f919112663\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/birthday/wolfTheme.js\":\"fda31364e606122c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-drag/BlockDragLayer.js\":\"a998e63e315530b2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-drag/dragController.js\":\"2b0453bb6bcbdfed\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-drag/dropTarget.js\":\"43e090bfd3ee70db\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-drag/index.js\":\"60176d36c9c7a509\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-drag/projection.js\":\"a5247860780350d1\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-info/BlockMetaCard.js\":\"a3a1c79be4190504\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-info/index.js\":\"d8df529ad3612ed0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-tagging/AddTagDialog.js\":\"72cb48c271483727\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"2f93792db80f67b4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-tagging/TagNameIssueHint.js\":\"ec595dabab0f7ea7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-tagging/addTagAction.js\":\"4036044bb9460ec9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-tagging/appendTag.js\":\"b52bd29b54514473\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-tagging/config.js\":\"21c47341a2312b4d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-tagging/dataExtension.js\":\"8430d5751588beda\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-tagging/index.js\":\"5819f862cc702fc8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/block-tagging/propertyEditorOverride.js\":\"39a48dfa201a0345\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/breadcrumbs/BreadcrumbList.js\":\"a8382e49499e9e5e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"e19ffb69c1e3df16\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/breadcrumbs/Breadcrumbs.js\":\"21001ff652381944\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"45334f34549cd613\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"dad9721941e896d6\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/breadcrumbs/index.js\":\"c6ade34921dafe06\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"be1891615b7b1233\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/character-counter/CharacterCountItem.js\":\"a21351f706ea00db\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/character-counter/ProfilePropertyEditor.js\":\"74da3d48b3c5a631\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/character-counter/actions.js\":\"2e11c80aa1126e6e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/character-counter/blockType.js\":\"aadbb836099aaa7f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/character-counter/charCount.js\":\"5284cf4eb9cad42a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/character-counter/dataExtension.js\":\"82a06cae3c11cf4a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/character-counter/index.js\":\"33f9dcc2a7fcb28c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/character-counter/profiles.js\":\"8b4500803ec20f52\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/character-counter/properties.js\":\"f357fbda5248830f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/character-counter/subtree.js\":\"c9fe8964005f9bae\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/character-counter/textCounts.js\":\"660c8d139db4a138\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/colemak-keybindings/index.js\":\"c0ba26da947c31c8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/command-palette/CommandPalette.js\":\"7ef2ca8e14e96a8a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/command-palette/HeaderItem.js\":\"f93e83b0de62e006\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/command-palette/context.js\":\"470f528c606f4d21\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/command-palette/index.js\":\"681fe72dd0327494\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/command-palette/selection.js\":\"460594bc6697a5fa\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/command-palette/toggleStore.js\":\"0d338e925fe7854f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/command-palette/useCommandPaletteActions.js\":\"d83734f704b37da8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/contributors/ContributorBadges.js\":\"593421b6c0323a13\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/contributors/ProfilePicture.js\":\"55b365fc7b4ab902\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/contributors/author.js\":\"64f0f067079787c9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/contributors/codeMirrorExtensions.js\":\"8f7916510a36c182\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/contributors/dataExtension.js\":\"872a39cdc174ab3f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/contributors/index.js\":\"08b94bb3055767d2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/contributors/mentionAutocomplete.js\":\"397e8f6c513bb4f8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/contributors/processor.js\":\"3ae1e07a06fccba4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/contributors/profiles.js\":\"07f8bf5a0682f276\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/contributors/queries.js\":\"dea9d2a6414598ec\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/contributors/schema.js\":\"41de54f3d4622b37\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/contributors/useCommentAuthor.js\":\"527016a702b23738\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"22c032516b38b055\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/cursor-follows-scroll/followOrigin.js\":\"12ac61ede2ddeaba\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/cursor-follows-scroll/index.js\":\"0df52870ae6398ad\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"b01c7592fa3509d4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"1d4fc7317dd364f5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/CalendarGrid.js\":\"fae1a6ad4ccc2ccb\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/DailyNotePicker.js\":\"26f80ff506e41df6\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"6166fe259c032791\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/DateNavDecorator.js\":\"c6520d3b381062b2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/DateScrubOverlay.js\":\"7e2f2ddc717b8a71\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/DayPropertyControl.js\":\"360ee48aacf84067\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/DayValueReferenceControl.js\":\"1df4a0d02bc65910\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/HeaderItem.js\":\"c2f4f75bed4430b9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/ReschedulePicker.js\":\"7c2daf69f5bfa523\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/SpreadDatesDialog.js\":\"51dca6f1cef2e521\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/actions.js\":\"0bdb51c19d0361c4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/blockDateAdapter.js\":\"ac8ab6a580d3e1eb\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/calendar.js\":\"2fbe5dc353bd2d29\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/dailyNotes.js\":\"7c0ec61a94b17f49\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/dataExtension.js\":\"30df19944f2cbbbe\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/dateScrubActions.js\":\"603b3ab3f287f0be\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/dateScrubGesture.js\":\"51fc82d7bea5a0b2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/dateScrubGestureActions.js\":\"8ee66b6577c67b29\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/dateScrubRecognizer.js\":\"763f105ee30b9c3c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/dayProperty.js\":\"2e22cc0a25bb2d4e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"640b0c8125cdce65\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/deletionGuard.js\":\"c2268f7e3c0dcbb5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/dueQuery.js\":\"195e504d697f63a9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/index.js\":\"a607eac74b31651a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/landing.js\":\"5106c6f11c94a3de\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/localSchema.js\":\"a33be504a9de7ce7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/referenceDateAdapter.js\":\"31eea2f1ab79ec3c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/rescheduleAction.js\":\"dabc326d040a34de\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/schema.js\":\"e00023d38aa41d01\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/spreadBlockDates.js\":\"a0b9af5ca0c52dd8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/spreadDatesAction.js\":\"2fb939c85d7a4ea5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/today.js\":\"b5947d6696709d82\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"87747104b14f319a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"d3101dbed953fd54\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/data-integrity/audit.js\":\"96fd4ef6663476aa\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/data-integrity/auditAction.js\":\"56cb9135bd888bdd\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/data-integrity/auditRanges.js\":\"cacd67e6d2c40b9b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/data-integrity/diagnosticsSource.js\":\"959fc7fad4ac4223\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/data-integrity/divergenceScan.js\":\"143cdedb1ee10cec\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/data-integrity/index.js\":\"37815dc8a2905eb7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/data-integrity/propertyChildrenChecks.js\":\"de0257f3f7e47ca4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/data-integrity/referencesMirror.js\":\"b436332af82ccdae\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/data-integrity/rowJson.js\":\"9818cf3deb69d649\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/data-integrity/schedule.js\":\"dcfbe129e939b506\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/data-integrity/store.js\":\"e1346804a5d3bde3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-maintenance/action.js\":\"e054586f44474a4c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-maintenance/index.js\":\"99c064a2399f3f6c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-maintenance/plugin.js\":\"da73de044942f3fc\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"82be1a4c5f089c9f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-mirror/actions.js\":\"53d51c149a7c1e12\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-mirror/changeMarker.js\":\"188e5abdf8f6d821\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-mirror/diagnostics.js\":\"091e128dc973840c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-mirror/fileSystemAccess.js\":\"fa51cf057778d1b5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-mirror/filenames.js\":\"c3bd0b326db6e4c8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-mirror/index.js\":\"e91d84d7e89d7157\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-mirror/mirror.js\":\"19b6d5df96854cb0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-mirror/runLock.js\":\"bbc50a06d674e79d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-mirror/runtimeHealth.js\":\"bbac02e72d1f794f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-mirror/schedule.js\":\"a097ae01400c0e64\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/db-mirror/store.js\":\"d563569710cfebbc\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/default-themes/index.js\":\"497158b9c7c0d843\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/default-themes/themes.js\":\"e4f1402b98548e87\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/diagnostics/facet.js\":\"2f548966304cb40b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/diagnostics/useDiagnostics.js\":\"2ecb0e741529cdea\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extension-prompts/dismissals.js\":\"876c5f389cefe4c7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extension-prompts/index.js\":\"7ac78aeecfb1f6d2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extension-prompts/status.js\":\"db1740a10197dac3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extension-prompts/store.js\":\"dfe40a12b0683566\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"0fb23443c784d5dc\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extensions-settings/ExtensionsSettings.js\":\"b328243d10867216\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extensions-settings/actions.js\":\"0f8543254cbd862d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extensions-settings/config.js\":\"6a92468178cbd25e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extensions-settings/dataExtension.js\":\"73f85cf6246d2b30\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extensions-settings/effect.js\":\"0b96ff258c13deed\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extensions-settings/index.js\":\"64b6c67ab7a4cfe8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extensions-settings/propertyEditorOverride.js\":\"377769b872a184c1\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extensions-settings/useToggleTree.js\":\"8f924a1c72c3846e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extract-type/ExtractTypeDialog.js\":\"7b46bef408730399\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"5b453d501a2e18b4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extract-type/PropertyShapePicker.js\":\"5ffb0a9728bab3c5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extract-type/action.js\":\"0bbcab2bd024e71f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/extract-type/index.js\":\"106f5177a2b0b81a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/find-replace/FindReplaceDialog.js\":\"7047e2dafa4ffd56\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/find-replace/HeaderItem.js\":\"e875667c434e0c3d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/find-replace/dataExtension.js\":\"d3d102001888e607\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/find-replace/index.js\":\"4e1e04eedcc91dbb\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/find-replace/search.js\":\"2eead85decbbeed0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/find-replace/toggleStore.js\":\"9ae39f2b9a0334be\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/LocationPropertyEditor.js\":\"7cd0c2660d1b02e0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/MapView.js\":\"a1790c7fbecb9cf2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/blockTypes.js\":\"ded651f190bdf004\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/codeMirrorExtensions.js\":\"d5d556b8bcede32e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/createOrFindPlace.js\":\"66daf1b787bd6d3d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/currentLocation.js\":\"aca884b2f6140df0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/dataExtension.js\":\"b6b955e780f8ed55\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/geoContentDecorator.js\":\"f8e19fd01e76cc83\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/googlePlacesClient.js\":\"d7edb191ae6a56b1\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/index.js\":\"86bb875873d6a763\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/locationsPage.js\":\"86d28abe9cdd05b8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/mapViewport.js\":\"db9d13040fa3e71f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/pickCurrentLocation.js\":\"3356a42da13582ba\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/placeAutocomplete.js\":\"032540e6f575c20f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/placeNameCollision.js\":\"58c4bde6626f554d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/properties.js\":\"eaa3daaec6514393\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/propertyEditorOverrides.js\":\"7c86b25d428282f3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/query.js\":\"d8d3005fad04d4ea\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/geo/usePlaceSearch.js\":\"869b94b7583f9f7b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"11a6cb4d1919617d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"3c2088f4be6f17f8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"4336550dbbd3a082\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/grouped-backlinks/config.js\":\"9eb09ef0f172a83e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/grouped-backlinks/dataExtension.js\":\"7227c9da6ee12d70\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/grouped-backlinks/facet.js\":\"961417fa4e97af69\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/grouped-backlinks/grouping.js\":\"4d2f8b3fc0c93eb1\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/grouped-backlinks/index.js\":\"810cbf4211f91e5e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"64f133c50d518e3b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/grouped-backlinks/query.js\":\"5614fd6c77c0b877\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/grouped-backlinks/resolveConfig.js\":\"c15e75b54e36d8c8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"c2c4ba50efb31129\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"528562259697fd61\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/html-document/HtmlDocumentContent.js\":\"1faa6690cfd3575c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/html-document/HtmlFrame.js\":\"a361353ef1acdc21\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/html-document/actions.js\":\"d76e766ca892eee5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/html-document/blockType.js\":\"343358fd3c5dcc4e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/html-document/confirmRunScripts.js\":\"23e75d424cf09346\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/html-document/dataExtension.js\":\"ef7ed3f3b05d67ce\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/html-document/frameAnnotations.js\":\"6347b221b0f25617\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/html-document/frameDocument.js\":\"b0d5f6d5e3212bad\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/html-document/frameTheme.js\":\"124e05a963cd12ff\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/html-document/index.js\":\"a85630c1a83dbf78\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/html-document/scriptConsent.js\":\"a9b29d30667109f3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/html-document/sourceMap.js\":\"79e18e5f3ba61d3f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/html-document/useDocumentScripts.js\":\"18084d7c10ddcdec\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/interaction-metrics/index.js\":\"c73e34ec59b8f0ef\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/interaction-metrics/record.js\":\"879e38d6609635c4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/interaction-metrics/recordStore.js\":\"aac98c9b12b8b718\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/interaction-metrics/responsiveness.js\":\"8c4ab763bf1303fd\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/interaction-metrics/schedule.js\":\"011c99ab3ebdd275\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/interaction-metrics/sessionContext.js\":\"bfd5086f0c2a2e95\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"c6c16d48ec14dbf8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"576ab3f91cbdaf17\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/keybindings-settings/actions.js\":\"622241ea8aedbd48\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/keybindings-settings/config.js\":\"cb8bbaeed1b425a4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/keybindings-settings/dataExtension.js\":\"25ec74744c7d7b91\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/keybindings-settings/effect.js\":\"be076551c156e127\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/keybindings-settings/index.js\":\"9656bc38ae122bcb\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/keybindings-settings/keyCapture.js\":\"47ff70e6b970c0a3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/keybindings-settings/overrideStore.js\":\"c337470916160d30\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"d99b77a1664cd705\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/left-sidebar/HeaderItem.js\":\"74d72aeeba9d0f0a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/left-sidebar/LeftSidebar.js\":\"0a5520a47d01664a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/left-sidebar/actions.js\":\"f6eb51fb43abf4c8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/left-sidebar/facet.js\":\"cc19a3a588e62321\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/left-sidebar/index.js\":\"f8638c3c4ac6e101\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/left-sidebar/shortcuts.js\":\"f8f82a123a271a91\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/left-sidebar/toggleStore.js\":\"510a4bb26da73908\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/merge-blocks/MergePicker.js\":\"139e440bdaad3152\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/merge-blocks/index.js\":\"3281476eb1d1f86d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/merge-blocks/mergeAction.js\":\"b6d10dfa890d2ca2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/merge-blocks/strategy.js\":\"9f76e38a4bb7a887\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/mobile-bottom-nav/Button.js\":\"be0c4cea8586e7c5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"4e79c2e28cd685d2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/mobile-bottom-nav/defaultItems.js\":\"240fd9599e29988a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/mobile-bottom-nav/facet.js\":\"278e8bfc0ddd6132\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/mobile-bottom-nav/index.js\":\"b767529f38e7c13b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"8483d33cf19c52a2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/mobile-keyboard-toolbar/actions.js\":\"5d37291f6fa51a72\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"618e3f7033fb4d4d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/mobile-keyboard-toolbar/facet.js\":\"7a6d38f974fcb233\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/mobile-keyboard-toolbar/index.js\":\"ed5d9fc831a443b0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/move-blocks/MoveDestinationPicker.js\":\"f4e29466e9427526\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/move-blocks/blockSubtreeMembership.js\":\"aa6b50debb462938\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/move-blocks/contextMenuItem.js\":\"2311efe1cbe92a37\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/move-blocks/index.js\":\"d3907fa83487ad77\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/move-blocks/moveAction.js\":\"b7247a7b48e53bc0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/move-blocks/moveBlocks.js\":\"d58c7a928f4fe40b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/move-blocks/selectionAfterMove.js\":\"d16170778eaa136d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/onboarding/TutorialBanner.js\":\"76ac93c4685b11ef\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/onboarding/action.js\":\"b0729e2efcb0e361\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/onboarding/bannerDismissal.js\":\"e4478f58bb99a6e8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/onboarding/documents/cheatSheet.js\":\"393e0782f36030e0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/onboarding/index.js\":\"eae2b840b284a0d9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/onboarding/keys.js\":\"35b045912f7292bb\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/onboarding/landing.js\":\"cc166bbaa129da7c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/onboarding/outline.js\":\"6153807e84497a58\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/onboarding/seed.js\":\"de5f6b347fee8241\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/perf-monitor/PerfTrendDialog.js\":\"3a5d2a5d1979d876\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/perf-monitor/analyze.js\":\"25c340911230f17a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/perf-monitor/diagnosticsSource.js\":\"eda2089432c88c04\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/perf-monitor/index.js\":\"28d0d25a8f674dc2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/perf-monitor/load.js\":\"5eecc78a4e14ea58\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/perf-monitor/monitorRun.js\":\"98efa2eabc3460af\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/perf-monitor/schedule.js\":\"ed246c66dd6c2e9a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/perf-monitor/series.js\":\"dd386a9815e068e7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/perf-monitor/store.js\":\"8aba2562eecafec7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/perf-monitor/trendAction.js\":\"f6854e1c1c3f77f2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/perf-monitor/verdict.js\":\"d9a0197fb6e96006\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/plain-outliner/clickToEditAction.js\":\"71deee4de0d812dd\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/plain-outliner/index.js\":\"4992340bf2cdd1d3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/plain-outliner/interactions.js\":\"ec44dd04be7e7bcb\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"3838e2ce94aaa654\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/properties-migration/MigrationGate.js\":\"a245b961066c8ace\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/properties-migration/MigrationGateDialog.js\":\"f3675d9e2cc43c70\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/properties-migration/action.js\":\"eb8ed4ad38e179d5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/properties-migration/index.js\":\"887568858ebfa2e2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/properties-migration/localRunMessage.js\":\"b2e7332bad14375f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/properties-migration/plugin.js\":\"6fbacab449ba30a5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/properties-migration/progressReport.js\":\"4d263ba439e3c58c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/properties-migration/sweepProgress.js\":\"fedce65f49f5899d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/property-rows/FieldRowRenderer.js\":\"7301d1e2def8dfcb\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/property-rows/ValueRowRenderer.js\":\"25fea875f84bfde3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/property-rows/actions.js\":\"fe970673e2256079\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/property-rows/autocomplete.js\":\"83a13a7d0cc21b57\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/property-rows/fieldRow.js\":\"4413d5bc69b715ea\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/property-rows/index.js\":\"6773427296b344df\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/property-rows/referenceWarning.js\":\"e582575f21b9269c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/property-rows/valueAutocomplete.js\":\"e3c3090d63c16555\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/property-rows/valueSchema.js\":\"718ea76830fe9f28\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/quick-find/HeaderItem.js\":\"c8d0bf3615bf658b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/quick-find/QuickFind.js\":\"e18b8667b7b2867a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/quick-find/index.js\":\"b7c499ca16688f12\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/quick-find/recents.js\":\"8e1965d083b6694e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/quick-find/resultItems.js\":\"87503cf93714ad40\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/quick-find/selection.js\":\"0fb275f2cf4f0cb5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/quick-find/toggleStore.js\":\"bb9a195127852430\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/recents/HeaderItem.js\":\"851df77f4efb0345\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/recents/RecentsPageBlockRenderer.js\":\"a1cc47e8b09572dd\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/recents/grouping.js\":\"76a7edb2fc4629e0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/recents/index.js\":\"d4f60418dc724798\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/recents/target.js\":\"8e39907b98d689dd\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/codeMirrorExtensions.js\":\"2035bd71f5aaee43\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/contentPrefill.js\":\"0fa415af354b481c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/dataExtension.js\":\"3324971150d945bf\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/index.js\":\"41f8086d329253a2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"1a1248c91db3d844\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/invalidation.js\":\"a49deedc53f9d7e0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/localSchema.js\":\"b05125e234e1dec5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/markdown/blockrefs/index.js\":\"d37c15cdd31de4f9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"faa56b22e92cda60\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/markdown/index.js\":\"6323ee796786b981\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/markdown/referenceNode.js\":\"fe9defc481b16b6b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/markdown/remark-reference-occurrences.js\":\"d885c3040e334450\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"d4cf748822d26686\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/markdown/wikilinks/index.js\":\"0bcab1182379ff6c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"f6a09c1f58d6df49\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"76d1d616f459cd69\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/mergeRetargetProcessor.js\":\"232559f57586def4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/parseFence.js\":\"dad843b1b1e8c440\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/referenceParser.js\":\"828869add25fe88c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/referenceProjection.js\":\"111bb06c55bca1ed\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/referencesProcessor.js\":\"ca7c8582b8d30993\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/renameProcessor.js\":\"476f36075f56f488\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/references/spanReplacement.js\":\"bfd3b6a813ad0a81\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/rich-paste/htmlToOutline.js\":\"990e42f28a002807\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/rich-paste/index.js\":\"695a71aeafb99f44\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/rich-paste/normalizeClipboardDom.js\":\"37c4964432dfa1d9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/rich-paste/pasteDecision.js\":\"03346b2df66ccde9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/action.js\":\"9fbc1a4c0c05d8ee\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/blockIds.js\":\"69e01ba3f4168167\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/content.js\":\"fe8a8fe4f1e221fd\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/effect.js\":\"a1b4fae30a4f1a4b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/ids.js\":\"ad173bceede4fa83\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/import.js\":\"9a9554b41b333d75\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/index.js\":\"74559aa9315148ad\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/plan.js\":\"da341df7b200ef3c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/plugin.js\":\"2c6bb6aed4c8e0f2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/promotion.js\":\"0cdc497397cd543d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/properties.js\":\"a605ba770cab7c4d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/references.js\":\"6d9ed2ce5cff0446\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/report.js\":\"3d4c3cc803dfc303\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/roamMemo.js\":\"0153064d1ec51f89\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/runtime.js\":\"f206c852be3282f3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/schemaReconciliation.js\":\"ac45488a246abe7f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/srsMarkers.js\":\"f2095b6a0e37d610\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/todo.js\":\"97341c029ff959c6\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/typeCandidates.js\":\"f1c3029e3cf632ba\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/roam-import/types.js\":\"3f56f56e2c5d98c3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/search-health/index.js\":\"cfcef57e66a530be\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/search-health/store.js\":\"998132d6edf0311b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/shortcut-help/HeaderItem.js\":\"12b947b76795e6e6\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"f712abd02eddd1bf\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/shortcut-help/index.js\":\"f3e37619279a274d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/shortcut-help/model.js\":\"fde388a22180fa2c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/shortcut-help/toggleStore.js\":\"93344518da9ea7d7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/shortcut-help/useKeyInspector.js\":\"f206746b07630112\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"c0c4b299d4bb4280\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/spatial-navigation/ShellDecorator.js\":\"caf4db82fed718fd\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/spatial-navigation/actions.js\":\"d0380787ea171679\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/spatial-navigation/exclusionsFacet.js\":\"8818dc3191d67421\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/spatial-navigation/index.js\":\"c882e154810e74ad\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/spatial-navigation/shell.js\":\"32613022520e98ec\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/spatial-navigation/surface.js\":\"769ee7400b1a54c8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/spatial-navigation/walker.js\":\"6cf37dfd0af7e40e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-rescheduling/RescheduleToast.js\":\"6ad5013de7af69ca\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-rescheduling/dataExtension.js\":\"a409fbaf70d0a22a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-rescheduling/index.js\":\"2bc6b9c707c35151\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-rescheduling/indicator.js\":\"36b19b61edfbef73\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-rescheduling/moveSrsState.js\":\"e2a5ac41ceebe16d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"e47123f0c68df3d4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-rescheduling/scheduler.js\":\"a694237bef483e61\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-rescheduling/schema.js\":\"26387cf2347afe68\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"71ce55f4b13f9069\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-rescheduling/srsClipboard.js\":\"6377b79a2d6d393e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"47463d9593836d60\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/DailyNoteReviewHint.js\":\"53f12a50d6bdd35a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/DeckPicker.js\":\"c9045c713df98075\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/ReviewControls.js\":\"801c6d1cea0cf383\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/ReviewDeckRenderer.js\":\"812a146fbe1d4ccf\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/ReviewSession.js\":\"d33042ef67fbc137\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/actions.js\":\"0ac466237b35b9a6\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/archive.js\":\"d3d10e5e549a9e00\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/dataExtension.js\":\"d55cc8500c4d82b4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/deck.js\":\"ec15d04c5f332726\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/dueQuery.js\":\"0789719691594975\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/gradeDecision.js\":\"dd98458dd5c8a870\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/index.js\":\"710b8cd44f4dc7f8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/keyHints.js\":\"d2eec289ac8b8b76\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/reviewCardLayout.js\":\"aa2ba25c39293103\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/reviewProgress.js\":\"e9d36e8661933e58\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/schema.js\":\"0e3416557e2d91ec\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/srs-review/useDueCards.js\":\"2ea97f4fc1afb68f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/startup-metrics/index.js\":\"63c4eb6c48cadaa8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/startup-metrics/record.js\":\"78aaaf083ae3774b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/storage-persistence/index.js\":\"5d41a48c03322644\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/storage-persistence/persistenceStatus.js\":\"558cd7373e2c73de\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/storage-persistence/requestAction.js\":\"81a38b23017e7c03\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/supertags/TypeChipsDecorator.js\":\"c2a50894b403bfc5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/supertags/codeMirrorExtensions.js\":\"96bc0c0d68d1cfcd\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/supertags/index.js\":\"55cbeb0ba64a7fd5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/supertags/typeAutocomplete.js\":\"b8a036150c4dd0c0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"d41c1499c8c2ec4a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/swipe-quick-actions/actions.js\":\"2df9b6e0bfa43e5a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/swipe-quick-actions/anchor.js\":\"aa1992bccdacd487\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/swipe-quick-actions/events.js\":\"8201919725cfff53\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/swipe-quick-actions/gestureActions.js\":\"c57520f18b6b91db\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/swipe-quick-actions/index.js\":\"3749e8474b47a6b5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"abeec8ca153ff5da\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/sync-metrics/collect.js\":\"b6fb385ac3e7c7a9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/sync-metrics/index.js\":\"55c53e44ede9a045\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/sync-metrics/record.js\":\"d921bc8e08f5db18\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/system-status/RejectionDialog.js\":\"2f9bd5011f5fc68a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/system-status/SystemStatusHeaderItem.js\":\"91ae05a40ee46cc3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/system-status/index.js\":\"7db97e369f19cb50\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/system-status/model.js\":\"38521797e6a75b5b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/system-status/queueCounts.js\":\"335688199e35dae7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/system-status/rejectedHelpers.js\":\"80fe7d0e390aad0d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/system-status/rematerializeAction.js\":\"c4f80db14e18bbd2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/system-status/useHysteresis.js\":\"020942d5a370f60f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/ColumnHeaders.js\":\"8676a170d022d930\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/QueryUi.js\":\"98f6f79880d7e3c7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/TableLayout.js\":\"6e76104d064f409f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/actions.js\":\"fe096fe43b845ca3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/cellEdits.js\":\"4104bd299c2d5fbf\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/childrenViews.js\":\"55a4d65e3e94288c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/columns.js\":\"0ef90d0dfd13eb0d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/controller.js\":\"fcbddd4fd849860b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/convert.js\":\"e74345811459b017\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/dataExtension.js\":\"e40936861d5fb5e5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/index.js\":\"b148f61ca7a4ef9e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/keys.js\":\"d274be379e5e920d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/model.js\":\"71a34518b93d04a0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/query/QueryText.js\":\"d699b0cd636d0fa5\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/query/backfill.js\":\"8c68fa99b626c1a4\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/query/completion.js\":\"76b9db9af8cc9510\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/query/format.js\":\"6c7f66ba0ce9e235\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/query/parse.js\":\"a68f4ef2e505f3d8\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/query/queryValue.js\":\"526ecdf98b1bdee0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/query/registrations.js\":\"6f661d9d10ccafb7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/query/source.js\":\"f746546bc9f9b75c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/registry.js\":\"916428648916d66d\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/rowGutter.js\":\"fac7aa3505b19a0f\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/rowVerbs.js\":\"cee87d7b28e7323b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/schema.js\":\"d375cb8546e9b2c6\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/tables/sort.js\":\"e61d2e0bc3cae647\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/theme-toggle/effect.js\":\"2ea9a0ab614e3a9b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/theme-toggle/index.js\":\"e8a1d2877f467fff\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/theme-toggle/theme.js\":\"cd997dcab4d4fa8a\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/todo/actions.js\":\"a9238e626af377bd\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/todo/dataExtension.js\":\"22ad982f342e4201\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/todo/index.js\":\"9eb10f8d550a6430\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/todo/schema.js\":\"0b96d7c9061325d6\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/touch-selection/TouchSelectionLayer.js\":\"c27a303bfbcb2d6e\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/touch-selection/actions.js\":\"b481caee288773a2\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/touch-selection/defaultItems.js\":\"175fe6a655240b59\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/touch-selection/facet.js\":\"bd80962a5ed42c07\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/touch-selection/holdRecognizer.js\":\"6e2478c110266701\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/touch-selection/index.js\":\"64168dda2d262a30\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/update-indicator/UpdateIndicator.js\":\"663eee7c43c5e9e0\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/update-indicator/index.js\":\"2baa3b32c73869c1\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/update-indicator/loadTimes.js\":\"a99c69fd5ef535a3\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/video-player/VideoNotesRenderer.js\":\"da5974fd2e71565c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/video-player/VideoPlayerRenderer.js\":\"f90d3eda29dfd051\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/video-player/VideoTimeStamp.js\":\"3f4b5750830fc4b9\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/video-player/actions.js\":\"66e50235d9cfbc3b\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/video-player/index.js\":\"64b3d976a8666caa\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/video-player/markdown.js\":\"3c5efb035360dbcf\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/video-player/notes.js\":\"c9c49daab79dc992\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/video-player/registry.js\":\"70a8833645c13885\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/video-player/remark-timestamps.js\":\"b3554477f44ab551\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/video-player/view.js\":\"c1231bd62ffc5fea\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/vim-link-hints/LinkHints.js\":\"bb0c67bab9202eaf\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/vim-link-hints/index.js\":\"3512b03ce598dd71\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/vim-link-hints/model.js\":\"d8c07bd9c1ab0d55\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/vim-link-hints/settings.js\":\"ff89a12e6c1ca3dd\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/vim-normal-mode/actions.js\":\"451f6c6ed6e86c2c\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/vim-normal-mode/index.js\":\"5c10fe91ae9a9ef7\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/vim-normal-mode/interactions.js\":\"1c4e6e6fc4064078\",\"/knowledge-medium/pr-preview/pr-1947/src/plugins/workspace-header/index.js\":\"0c1cade5e5e02ce8\",\"/knowledge-medium/pr-preview/pr-1947/src/registerServiceWorker.js\":\"1c43287eb52ab82a\",\"/knowledge-medium/pr-preview/pr-1947/src/requestPersistentStorage.js\":\"0103ccb83a4cfa22\",\"/knowledge-medium/pr-preview/pr-1947/src/services/authRequestDeadline.js\":\"5b99d58cc95c6748\",\"/knowledge-medium/pr-preview/pr-1947/src/services/authStorage.js\":\"ac8a922533f9e1a4\",\"/knowledge-medium/pr-preview/pr-1947/src/services/powersync.js\":\"ab7d696386519a65\",\"/knowledge-medium/pr-preview/pr-1947/src/services/supabase.js\":\"32e6d135fe5a8eaf\",\"/knowledge-medium/pr-preview/pr-1947/src/services/uploadErrorClassifier.js\":\"b994e6c933d4ee54\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/ActiveContexts.js\":\"3b01fc38313b9ee8\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/HotkeyReconciler.js\":\"389c5e6ac7d0a424\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/WipeLocalDataDialog.js\":\"fa5d0e97153f351c\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/actionDispatch.js\":\"47701306fe7a455b\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/actionKeyHints.js\":\"307466c5c95e5f1e\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/actionRefItems.js\":\"5dcc7d0953c5f0bd\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/applyKeybindingOverrides.js\":\"0cb42e357fac4efc\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/blockActions.js\":\"2a0afa201ed3a1b9\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/blockMergeGesture.js\":\"0ba8646859d86300\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/canonicalizeChord.js\":\"ce1aae8028b1c9a5\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/defaultContexts.js\":\"5be6871051d7253d\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/defaultShortcuts.js\":\"3c41e5f9bb82646b\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/effectiveActions.js\":\"fb733e23be999e17\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/formatChord.js\":\"f97cc229a63faeb1\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/gestureAction.js\":\"cd74268b2e1ce4e0\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/gestureBinding.js\":\"630267e9b23fee4b\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/holdRegistry.js\":\"296fe3a5165bbca2\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/keybindingConflicts.js\":\"fe6ddc014332d920\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/keybindingOverrides.js\":\"547c2e9d13686bed\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/pointerAction.js\":\"321a2e9f401c3d84\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/resolve.js\":\"f5289c590cade07b\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/runAction.js\":\"388ba37fde52f7a0\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/sequenceMatcher.js\":\"c6da28e9783bdb72\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/types.js\":\"deb35699bf2881cc\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/useActionContext.js\":\"c05075e982188c98\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/useActionDiscovery.js\":\"9f69e8e7f94d6bce\",\"/knowledge-medium/pr-preview/pr-1947/src/shortcuts/utils.js\":\"6198a82b18e7aaf1\",\"/knowledge-medium/pr-preview/pr-1947/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1947/src/sw/bootStore.js\":\"5ea5e2a8da5ba16f\",\"/knowledge-medium/pr-preview/pr-1947/src/sw/previewDatabases.js\":\"5985334b943c7d77\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/byteTransform.js\":\"bfdb778f1ddd0a08\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/attachmentCleaner.js\":\"2dc80712c2464590\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/bundle/attachmentParts.js\":\"22c48f8adfbbcf2b\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/bundle/bundleParts.js\":\"d831100886cd07cd\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/bundle/bundleRecord.js\":\"a54ee97eb8b547f0\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/bundle/manifest.js\":\"1a4a8ace55be4314\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/bundle/takeBundle.js\":\"9807edbfc74bc205\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/bundle/verifyBundle.js\":\"c62a44cd9105eca6\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/cleaningStage.js\":\"99732d06c3bce85f\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/conversionKey.js\":\"2404cfc7cc57ce56\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/conversionServer.js\":\"81a35db470209f7d\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/flip.js\":\"d7231c21cf19994c\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/flipAttempts.js\":\"e8b73501e6b2ef81\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/pages.js\":\"567302f4b6208cce\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/preflight.js\":\"523683627f89962e\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/reseal.js\":\"cdd8e967eb90fd31\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/runConversion.js\":\"d46a43fd4f9c51bd\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/runLock.js\":\"dd8eae98685b60a2\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/sealing.js\":\"e8c7858defbbfda4\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/sealingStage.js\":\"97114773b18c4aac\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/stage.js\":\"770d9bbb76586293\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/conversion/verifyReseal.js\":\"02f2189803b1a438\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/crypto/aad.js\":\"836bf67dbd861353\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/crypto/aead.js\":\"39d79203fb195788\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/crypto/base32.js\":\"da316ba84ebf0085\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/crypto/base64url.js\":\"1e53e4eb229e78d5\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/crypto/binaryEnvelope.js\":\"edc32e1b39cb9ae1\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/crypto/byteAead.js\":\"53c38a93423d7aa4\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/crypto/canary.js\":\"0a35732d5c9eba6c\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/crypto/contentHash.js\":\"4e5b2e186b8bb339\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/crypto/contentKey.js\":\"7f40c729f8dc5dab\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/crypto/derivedIdNamespace.js\":\"87665edb8f12d623\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/crypto/envelope.js\":\"378c3d49350b9f36\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/crypto/hex.js\":\"ca481ae7babe54b3\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/crypto/sha256Hex.js\":\"68a65d9ee78baab6\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/crypto/workspaceKey.js\":\"0787c54cfa070c7f\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/keys/conversionState.js\":\"c06d43f9357979fd\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/keys/flows/createEncryptedWorkspace.js\":\"469fa3a4590b55da\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/keys/flows/pastedKey.js\":\"4e0a70a43805aa60\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"132dd252241cd064\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/keys/flows/upgradeWorkspacePin.js\":\"c430a10434e9267a\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/keys/keyStore.js\":\"4a059f90657008dc\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/keys/mintWorkspaceKey.js\":\"14c36821112b9bf1\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/keys/modePin.js\":\"118ea0561e28f702\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/keys/openWorkspaceKeys.js\":\"771acf17404df013\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/keys/resolveWorkspaceEntry.js\":\"1d7bf3e5ba1c7cff\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/keys/resolver.js\":\"bdfeb5d198bddc4e\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/keys/workspaceAccess.js\":\"74aba772fbf9f923\",\"/knowledge-medium/pr-preview/pr-1947/src/sync/transform.js\":\"0ac103612b3a180a\",\"/knowledge-medium/pr-preview/pr-1947/src/themeBootDefaults.js\":\"eac122a37bb51050\",\"/knowledge-medium/pr-preview/pr-1947/src/types.js\":\"7888a6413c513b72\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/ClientLocalSettings.js\":\"209a77fdd9b1a143\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/abortableSleep.js\":\"3524f53c52cab945\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/array.js\":\"c611c6a946894355\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/backlinkAutocomplete.js\":\"17de028da1751aff\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/blockCrumbs.js\":\"0b2e9884d46ce8af\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/blockrefAutocomplete.js\":\"da020ceef8faf46d\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/cadencedIdleJob.js\":\"b6f8bb7d4024bf49\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/callbackSet.js\":\"c2eb11de18745dd1\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/clientId.js\":\"35190fba68de4ad8\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/codemirror.js\":\"60b9e81e162e1bbe\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/codemirrorCompletion.js\":\"130e57ca4da38fec\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/copy.js\":\"fb1074cc3572ea31\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/dailyPage.js\":\"a923ba15eaa2a21b\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/dbForensics.js\":\"55b9340a21baeb74\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/dbForensicsHooks.js\":\"1b3f5b46406032a7\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/deleteBlockThroughUi.js\":\"9f60a1d584c7d50e\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/dialogs.js\":\"9ce610fe4ff4099f\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/dom.js\":\"b0a645c208f61388\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/downloadBlob.js\":\"e2a8179e234f4904\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/drawnWalk.js\":\"e7a5cdd4488a8e0b\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/exportSqliteDb.js\":\"73d5fa43e63a8afb\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/fileSystemAccess.js\":\"7bc45af1f191cbae\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/flipSlide.js\":\"72b29c520d56b462\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/fnv1a.js\":\"baaa9fdb154f22fb\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/formatBytes.js\":\"0c3f8ef678f3c992\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/fuzzyRank.js\":\"289dcd4d8148af70\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/idbKeyedStore.js\":\"666da126a6973ee9\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/idleCallbackPolyfill.js\":\"363dc0291439c5ee\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/keyboardAwareScroll.js\":\"c112926ec04abd13\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/keyboardViewport.js\":\"778f35e5af8b169f\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/lastWorkspace.js\":\"a8cb517290c52563\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/layoutColumns.js\":\"4d31cba817fe8762\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/layoutSessionDom.js\":\"de2191b071ebe8f5\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/layoutSessionId.js\":\"d0daafd14cf940a3\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/linkClickGestures.js\":\"d259139763072b07\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/linkTargetAutocomplete.js\":\"8ae8249ecf7d21dc\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/localDbCorruption.js\":\"dd396e2e7b42b4bf\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/localDbRecovery.js\":\"fca8acc4b8a6aaf6\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/markdownParser.js\":\"358290bb0956bddc\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/memoize.js\":\"b21f0c51db2b6720\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/nameFieldCommit.js\":\"0d8f533ca8136896\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/nameList.js\":\"417dbc8a0bc4c47b\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/navigation.js\":\"32126524291bcffb\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/omnilinerNamespace.js\":\"b213ee8635c07eb1\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/opfsPageScan.js\":\"7668e5b8416a65a6\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/panelClearance.js\":\"fb5724bb8edc187a\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/panelHistory.js\":\"8f0f09b95cc20fec\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/panelLanes.js\":\"11be6e4131771f6b\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/panelLayoutProjection.js\":\"96143edef2ef5219\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/panelScrollAnchor.js\":\"1e026cd4439ccda5\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/panelUrlFlags.js\":\"059e4ab97efa4d93\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/platform.js\":\"feef65882febdd10\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/pluralize.js\":\"02e06d4c71f7cfdd\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/propertyCreation.js\":\"da2439282af19397\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/propertyNavigation.js\":\"4888e20b411dd3e1\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/propertyValueContext.js\":\"34036435cb0e5e98\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/react.js\":\"af3e54ba89f0d5a0\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/relativeDate.js\":\"cf90fe21d2547707\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/relativeTime.js\":\"3cdcc22b037edc95\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/renderScope.js\":\"242093219ae27221\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/resolvedThenable.js\":\"f62cb02fe96aa9a1\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/routing.js\":\"2a8757794c440a9c\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/safeMode.js\":\"e42e37e98878f63e\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/scheduleIdle.js\":\"7bc7d40c4a051bfa\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/screenWakeLock.js\":\"2bb33e50ef523002\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/selection.js\":\"054272317e7d6f47\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/softKeyboardGrab.js\":\"bae3bb794f83228a\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/startupTimeline.js\":\"4ee19514b9857170\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/state.js\":\"f0d9341403a021bc\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/string.js\":\"6b4f3e1ed6de0cb7\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/surfaceZoom.js\":\"525f4c978ffcd0df\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/time.js\":\"b17d80bfe35861e3\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/toast.js\":\"3b3681b80652f42a\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/toggleStore.js\":\"066e008478a969cb\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/untilStopped.js\":\"5e8fcc80a1a563d1\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/userActivity.js\":\"e88bb964c328e43c\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/viewTransition.js\":\"6c925594c0264c5f\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/viewport.js\":\"4c4549a67a5db1ef\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/webLock.js\":\"fd6ba8c3b8039097\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/workspaceRecovery.js\":\"8761d5842794edcd\",\"/knowledge-medium/pr-preview/pr-1947/src/utils/workspaceSnapshotStore.js\":\"1d0865588942f3e9\",\"/knowledge-medium/pr-preview/pr-1947/src/vendor/react-compiler-runtime.js\":\"204c3c4377b50f94\",\"/knowledge-medium/pr-preview/pr-1947/src/vendor/react-dom-client.js\":\"98d32ce79236844e\",\"/knowledge-medium/pr-preview/pr-1947/src/vendor/react-dom-server-edge.js\":\"1dbbe8d100ddba92\",\"/knowledge-medium/pr-preview/pr-1947/src/vendor/react-dom-server.js\":\"45b1c37c68330ce8\",\"/knowledge-medium/pr-preview/pr-1947/src/vendor/react-dom-static-edge.js\":\"578eac313ed1c376\",\"/knowledge-medium/pr-preview/pr-1947/src/vendor/react-dom-static.js\":\"d7d4f6779ae7bca7\",\"/knowledge-medium/pr-preview/pr-1947/src/vendor/react-dom-test-utils.js\":\"23f79b286a14d088\",\"/knowledge-medium/pr-preview/pr-1947/src/vendor/react-dom.js\":\"1985ef2c3296f5c0\",\"/knowledge-medium/pr-preview/pr-1947/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1947/src/vendor/react-jsx-runtime.js\":\"c969d1d0e13aa268\",\"/knowledge-medium/pr-preview/pr-1947/src/vendor/react.js\":\"81262827dd92ae14\",\"/knowledge-medium/pr-preview/pr-1947/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1947/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1947/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

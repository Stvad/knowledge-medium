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
		buildId: "6be0916207a7-b7818fb3",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1948/\":\"3b7f4d723342a302\",\"/knowledge-medium/pr-preview/pr-1948/index.html\":\"3b7f4d723342a302\",\"/knowledge-medium/pr-preview/pr-1948/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1948/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1948/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1948/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1948/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1948/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1948/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1948/assets/FacadeVFS-VCA1OTY_.js\":\"9aa50ff9b1c89ceb\",\"/knowledge-medium/pr-preview/pr-1948/assets/OPFSCoopSyncVFS-wXfRfJiR.js\":\"ebf2b4b9fc229483\",\"/knowledge-medium/pr-preview/pr-1948/assets/OPFSWriteAheadVFS-daz4XkKU.js\":\"2a964b602bde6f3a\",\"/knowledge-medium/pr-preview/pr-1948/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1948/assets/wa-sqlite-DME37KNx.js\":\"11d5c5fb85f067b9\",\"/knowledge-medium/pr-preview/pr-1948/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1948/assets/wa-sqlite-async-BGnWS61d.js\":\"abbd9a4980c63921\",\"/knowledge-medium/pr-preview/pr-1948/assets/worker-Dcbb5Nc9.js\":\"18bb9f59b5c800bd\",\"/knowledge-medium/pr-preview/pr-1948/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1948/chunks/app-D5s-aUQ5.js\":\"e3e819c7f3f9ea1c\",\"/knowledge-medium/pr-preview/pr-1948/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1948/index.js\":\"ada3b5814f5eeb4e\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1948/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1948/assets/AccessHandlePoolVFS-AteUvixD.js\":\"fb74b07cb234677f\",\"/knowledge-medium/pr-preview/pr-1948/assets/IDBBatchAtomicVFS-DfokIPi9.js\":\"14aab5ff5f81a311\",\"/knowledge-medium/pr-preview/pr-1948/assets/MemoryVFS-CHa1wC0P.js\":\"dfe541e3b6f1c050\",\"/knowledge-medium/pr-preview/pr-1948/assets/SimpleOpfsFileSystem-C9cnXuQ4.js\":\"965c08c812004997\",\"/knowledge-medium/pr-preview/pr-1948/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1948/assets/mc-wa-sqlite-D-NsLoIs.js\":\"5a21e1c879e29288\",\"/knowledge-medium/pr-preview/pr-1948/assets/mc-wa-sqlite-async-Drb7CtT1.js\":\"05bdc42f9d876abe\",\"/knowledge-medium/pr-preview/pr-1948/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1948/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1948/chunks/AccessHandlePoolVFS-4vE4wrP5.js\":\"b220a8153f517767\",\"/knowledge-medium/pr-preview/pr-1948/chunks/FacadeVFS-BqrKR9mR.js\":\"5e6e10bca3791410\",\"/knowledge-medium/pr-preview/pr-1948/chunks/IDBBatchAtomicVFS-Dako4j62.js\":\"d3d44058c7f6e28f\",\"/knowledge-medium/pr-preview/pr-1948/chunks/MemoryVFS-BLNQu0i2.js\":\"2f17fa6194639cfb\",\"/knowledge-medium/pr-preview/pr-1948/chunks/OPFSCoopSyncVFS-BRFegD4c.js\":\"58cc1f8851b24414\",\"/knowledge-medium/pr-preview/pr-1948/chunks/OPFSWriteAheadVFS-pXj3ivCe.js\":\"0c56ba011831c9bd\",\"/knowledge-medium/pr-preview/pr-1948/chunks/Preview-CMFFBk-6.js\":\"11021c7f26a4cf6d\",\"/knowledge-medium/pr-preview/pr-1948/chunks/SimpleOpfsFileSystem-C0wRlKFG.js\":\"c494e4a600844ce2\",\"/knowledge-medium/pr-preview/pr-1948/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1948/chunks/card-5OUHbcSE.js\":\"a5bcb50057b865a7\",\"/knowledge-medium/pr-preview/pr-1948/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1948/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1948/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1948/chunks/dist-Sx5crX9Y.js\":\"9f70ed0188c1fea8\",\"/knowledge-medium/pr-preview/pr-1948/chunks/freezeExtensionImports-DM2iFFQz.js\":\"62b62671988f5694\",\"/knowledge-medium/pr-preview/pr-1948/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1948/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1948/chunks/mc-wa-sqlite-DkOOp3yd.js\":\"bc406d02cbff7332\",\"/knowledge-medium/pr-preview/pr-1948/chunks/mc-wa-sqlite-async-Bo8rEKvf.js\":\"5b2ef1cd817055ae\",\"/knowledge-medium/pr-preview/pr-1948/chunks/react-0faEfbQ8.js\":\"8945f334295b5f75\",\"/knowledge-medium/pr-preview/pr-1948/chunks/react-5n9UiXPt.js\":\"3df8e305c23a2206\",\"/knowledge-medium/pr-preview/pr-1948/chunks/react-BEHkTJ2W.js\":\"f952dafd1c9e2f25\",\"/knowledge-medium/pr-preview/pr-1948/chunks/react-BpdfpCL8.js\":\"02954dea29039b20\",\"/knowledge-medium/pr-preview/pr-1948/chunks/react-Bpip5kUV.js\":\"1dddd9bd7ea4695d\",\"/knowledge-medium/pr-preview/pr-1948/chunks/react-D-GsbM-S.js\":\"64658fcd43695475\",\"/knowledge-medium/pr-preview/pr-1948/chunks/react-_XcbJrQE.js\":\"72561af8becab8e0\",\"/knowledge-medium/pr-preview/pr-1948/chunks/react-dom-server-legacy.browser.production-Dv4ZNx15.js\":\"3d1a50d1a5ec3359\",\"/knowledge-medium/pr-preview/pr-1948/chunks/react-dom-server.browser.production-rCNaDbib.js\":\"895f8287f177e031\",\"/knowledge-medium/pr-preview/pr-1948/chunks/react-dom-server.edge.production-D8J1TDDA.js\":\"8513fa34efe29d39\",\"/knowledge-medium/pr-preview/pr-1948/chunks/react-oQ0UTlhw.js\":\"876f6c87e0625bd6\",\"/knowledge-medium/pr-preview/pr-1948/chunks/server.browser-CREKHqzI.js\":\"0b4094d30f4ca624\",\"/knowledge-medium/pr-preview/pr-1948/chunks/textarea-p7qSOs-Y.js\":\"8c2d3f47306ad628\",\"/knowledge-medium/pr-preview/pr-1948/chunks/ui-CFAOpd1w.js\":\"b13e9ef97446cd42\",\"/knowledge-medium/pr-preview/pr-1948/chunks/wa-sqlite-CAnYp9Rw.js\":\"1a1ad6a5da195c80\",\"/knowledge-medium/pr-preview/pr-1948/chunks/wa-sqlite-async-BDbrTaj_.js\":\"05e9ca79c67683ba\",\"/knowledge-medium/pr-preview/pr-1948/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1948/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1948/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1948/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1948/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1948/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1948/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1948/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1948/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1948/src/App.js\":\"95b9565e4b84e91e\",\"/knowledge-medium/pr-preview/pr-1948/src/appUpdate.js\":\"dacb846c91363afe\",\"/knowledge-medium/pr-preview/pr-1948/src/appVersion.js\":\"9ebbc6f8ac5b51ec\",\"/knowledge-medium/pr-preview/pr-1948/src/bootstrap/initialLayout.js\":\"cb72cc57af223ba0\",\"/knowledge-medium/pr-preview/pr-1948/src/bootstrap/openWorkspaceData.js\":\"8806cd63498ed798\",\"/knowledge-medium/pr-preview/pr-1948/src/bootstrap/resolveWorkspace.js\":\"32179cc099ffc6a1\",\"/knowledge-medium/pr-preview/pr-1948/src/bootstrap/workspaceBootstrap.js\":\"14c841c87e90bdf8\",\"/knowledge-medium/pr-preview/pr-1948/src/components/BlockComponent.js\":\"cedff0a0df45170e\",\"/knowledge-medium/pr-preview/pr-1948/src/components/BlockCrumbs.js\":\"41a9dea8407ba9de\",\"/knowledge-medium/pr-preview/pr-1948/src/components/BlockEditor.js\":\"df5b23572eba7989\",\"/knowledge-medium/pr-preview/pr-1948/src/components/BlockLoadingPlaceholder.js\":\"b69a2c6ea743f9a6\",\"/knowledge-medium/pr-preview/pr-1948/src/components/BlockProperties.js\":\"2be9d8c88477eb8a\",\"/knowledge-medium/pr-preview/pr-1948/src/components/BlockSearchPicker.js\":\"a9020dbefbc13370\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ConfirmBulkDeleteDialog.js\":\"da508d30ec6a33b4\",\"/knowledge-medium/pr-preview/pr-1948/src/components/DividerHandle.js\":\"5f7db7a7d152de01\",\"/knowledge-medium/pr-preview/pr-1948/src/components/DraftEditor.js\":\"9fcee2fdbc6ca760\",\"/knowledge-medium/pr-preview/pr-1948/src/components/GutterPill.js\":\"bd5aad75868fef1c\",\"/knowledge-medium/pr-preview/pr-1948/src/components/Header.js\":\"4c81e40859e8116c\",\"/knowledge-medium/pr-preview/pr-1948/src/components/LazyBlockComponent.js\":\"7cc00c5d78514915\",\"/knowledge-medium/pr-preview/pr-1948/src/components/Login.js\":\"e38fd0bb9f0e23e6\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ZoomableSurface.js\":\"2f5704cf2078b8f8\",\"/knowledge-medium/pr-preview/pr-1948/src/components/editModeKeepalive.js\":\"ebb447261fdaf64f\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyDisplay/PropertyDisplayScope.js\":\"84cee5b416dfcf57\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"1d9d7a1b363026cb\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyEditors/RefPropertyEditor.js\":\"2a7d832ac84007c0\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyEditors/RefTargetTypePicker.js\":\"f2a151876c597a83\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyEditors/SelectPropertyEditor.js\":\"cb3811879c14ce15\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyEditors/TypesPropertyEditor.js\":\"53034622faeffcaa\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyEditors/defaults.js\":\"70d098b53cfcf7f6\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyEditors/kernelValuePresets.js\":\"b5a4de3c2a163443\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyEditors/selectablePresets.js\":\"ded671f440695267\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyEditors/typesPropertyUi.js\":\"6346dc15058abafd\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyPanel/AddPropertyForm.js\":\"1c677ad192bc48e1\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyPanel/PropertyPicker.js\":\"a2b2ca1b4ea5523e\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyPanel/PropertyRow.js\":\"0c480ff09768124a\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyPanel/Rows.js\":\"1e3cf6cda6c9928f\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyPanel/actions.js\":\"829f2f96495c4cea\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyPanel/declarationOnly.js\":\"f0473649dd3ac696\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyPanel/layout.js\":\"8af0917a3cf9339a\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyPanel/model.js\":\"fc0047ed3346d3f2\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyPanel/shapeUi.js\":\"c0c51a5c061d1077\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyPanel/shapes.js\":\"72c7fa91756d07e4\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyPanel/usePropertyEditingActivation.js\":\"7fbbeb38b8a7d26e\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyPanel/visibility.js\":\"5051116961fadb0d\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyPanelSections.js\":\"f32cfd1c62803017\",\"/knowledge-medium/pr-preview/pr-1948/src/components/references/BlockEmbed.js\":\"5a1d88ce670b90db\",\"/knowledge-medium/pr-preview/pr-1948/src/components/references/BlockLink.js\":\"9b371738370f3df5\",\"/knowledge-medium/pr-preview/pr-1948/src/components/references/BlockRef.js\":\"4347da6e81f1f96e\",\"/knowledge-medium/pr-preview/pr-1948/src/components/references/CompactReferenceLink.js\":\"e52e15e71674596d\",\"/knowledge-medium/pr-preview/pr-1948/src/components/references/ReferenceLink.js\":\"93d5c29947d2d224\",\"/knowledge-medium/pr-preview/pr-1948/src/components/references/cycleGuard.js\":\"2c4432158bacab8a\",\"/knowledge-medium/pr-preview/pr-1948/src/components/references/cycleGuardContext.js\":\"e25c35f1cf91e807\",\"/knowledge-medium/pr-preview/pr-1948/src/components/references/linkInteraction.js\":\"292914f428d21658\",\"/knowledge-medium/pr-preview/pr-1948/src/components/references/referenceLayout.js\":\"b429791b675ff874\",\"/knowledge-medium/pr-preview/pr-1948/src/components/references/useBlockRefAncestors.js\":\"931b404cfe34f91b\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/BlockGutter.js\":\"8457d53d3d9f4a70\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/BlockInfoDialog.js\":\"6ff968ef6da89e79\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/BlockReadText.js\":\"9d5598c3eb778036\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/BlockTypeBlockRenderer.js\":\"9e5c33977091b46a\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/BulletHoverCard.js\":\"945dff7776169ea5\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/CodeMirrorContentRenderer.js\":\"e0e7ee9bf0dcb626\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"493ce50ca004fcc2\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/ColumnResizeHandles.js\":\"5ebea25664028804\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"bcbe898a1eb0395d\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/DefaultBlockRenderer.js\":\"5b785693ebb95aa3\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/LayoutRenderer.js\":\"a077225dfba24d17\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/MarkdownContentRenderer.js\":\"ec9eecf2bf60ec18\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/MissingDataRenderer.js\":\"3dbd0c74cf990997\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/PanelRenderer.js\":\"4ac4859b7978a02c\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/PropertySchemaBlockRenderer.js\":\"6ffcb0ef47ddd324\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/TopLevelRenderer.js\":\"0e1d934f8e22f066\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/blockGutterMode.js\":\"59a89b02077062a1\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/blockTitleText.js\":\"d74c025a31c72bc9\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/fieldCreationKeydown.js\":\"dd4a76819009ea71\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/layoutRootContext.js\":\"c0a0cafbff85b67b\",\"/knowledge-medium/pr-preview/pr-1948/src/components/typeChip/TypeChip.js\":\"de9a019d1af5578c\",\"/knowledge-medium/pr-preview/pr-1948/src/components/typeChip/chipStyle.js\":\"f2350e8ce4c46646\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/anchored-floating.js\":\"e3e33c9b2b0cb596\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/button.js\":\"cc3840d5d35e52c2\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/card.js\":\"f43925a69cd2d064\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/checkbox.js\":\"8650596b63390b9e\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/collapsible.js\":\"7837f49b424acc37\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/command.js\":\"2cefa13703d9c485\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/context-menu.js\":\"99b5c90e3ee072e0\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/dialog.js\":\"7b4552d2c00db784\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/dropdown-menu.js\":\"348da52d16bf5783\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/floating-listbox.js\":\"7ee66b4e04f4de1a\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/index.js\":\"f3bb32c179c5bcc1\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/input.js\":\"8209e97ceb7e9a4f\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/kbd.js\":\"fdb876c5b8b50215\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/label.js\":\"9531b8c740de97e7\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/textarea.js\":\"e0b388aea597c431\",\"/knowledge-medium/pr-preview/pr-1948/src/components/useEditModeYieldKeepalive.js\":\"ba06eeab558ae158\",\"/knowledge-medium/pr-preview/pr-1948/src/components/util/BootFallback.js\":\"fc87c0f7bf1b4e49\",\"/knowledge-medium/pr-preview/pr-1948/src/components/util/FocusedRowLazyMount.js\":\"e64058b235a00878\",\"/knowledge-medium/pr-preview/pr-1948/src/components/util/LazyViewportMount.js\":\"82fc86bce2879c4b\",\"/knowledge-medium/pr-preview/pr-1948/src/components/util/LocalDbCorruptionFallback.js\":\"0d733ac4b0cc63fc\",\"/knowledge-medium/pr-preview/pr-1948/src/components/util/error.js\":\"c60325f9c6c6dbdd\",\"/knowledge-medium/pr-preview/pr-1948/src/components/util/lazyMountRegistry.js\":\"cf561c915c74e276\",\"/knowledge-medium/pr-preview/pr-1948/src/components/util/suspense.js\":\"ac5b14d3945cef93\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/CreateWorkspaceDialog.js\":\"31e092f6cd1dfafe\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/PendingInvitations.js\":\"d3358645514ec713\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/SyncProgress.js\":\"c58b8afdc682c38f\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/UnlockProgress.js\":\"1372817a4751c4f9\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/WorkspaceKeyGate.js\":\"b35c44c9f124bcbd\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/WorkspaceSettingsDialog.js\":\"1429991915553690\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/WorkspaceSwitcher.js\":\"ab32292ddb21a904\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/WorkspaceSyncGate.js\":\"f58145477c80347b\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/conversion/ConversionFlow.js\":\"e392bcb0a5fde351\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/conversion/ConversionFlowHost.js\":\"defb5f8b7455772b\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/conversion/EncryptionSection.js\":\"0ad1f2fccc5ac25b\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/conversion/attachmentPrompts.js\":\"6e1799a7485583d0\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/conversion/bundleFolderPrompts.js\":\"b43ec61075885274\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/conversion/conversionFlowDeps.js\":\"955eb4ecdc5f7740\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/conversion/conversionFlowStore.js\":\"b4e32429b70a7688\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/conversion/flowUi.js\":\"b479cc05d561e1ce\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/conversion/useConversionRun.js\":\"f390160726af3fe0\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/keyUi.js\":\"f3dd21df2a326b1d\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/useCloseOnKeyLoss.js\":\"ad6217c8d0c91626\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/useCloseOnServerE2ee.js\":\"a4462494d12927e9\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/workspaceUnlocked.js\":\"dd3ed8478e4cdf0e\",\"/knowledge-medium/pr-preview/pr-1948/src/context/backgroundSubtree.js\":\"75900ea9881104de\",\"/knowledge-medium/pr-preview/pr-1948/src/context/block.js\":\"4a92a5b22165d213\",\"/knowledge-medium/pr-preview/pr-1948/src/context/layoutWsContext.js\":\"73f557def39ea6e8\",\"/knowledge-medium/pr-preview/pr-1948/src/context/propertyDisplay.js\":\"4250134df9a8b36a\",\"/knowledge-medium/pr-preview/pr-1948/src/context/repo.js\":\"94e05b533ffd087a\",\"/knowledge-medium/pr-preview/pr-1948/src/data/aliasClaim.js\":\"8e231c889f251328\",\"/knowledge-medium/pr-preview/pr-1948/src/data/aliasSeatNamespace.js\":\"5d53fa0d88110397\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/blockData.js\":\"51a0e37092315955\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/blockType.js\":\"02ed161e79960c87\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/changeScope.js\":\"3264e9882d692175\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/codecs.js\":\"b23f31c619f72bf6\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/derivedData.js\":\"fcc8fe07aba2c7ee\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/errors.js\":\"de5f8a507da35ad6\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/events.js\":\"bfc5e489ea37dbbf\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/handle.js\":\"3e528de8c772d6c8\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/index.js\":\"51f66c5db94356f2\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/mutator.js\":\"5f3fff05a16d933e\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/processor.js\":\"b9f0873cd18b4989\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/propertySchema.js\":\"7c2679f46bc2f34e\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/query.js\":\"a10e32e3d4990df5\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/sameTxProcessor.js\":\"2eeb581f5748863b\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/schema.js\":\"3e528de8c772d6c8\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/tx.js\":\"3e528de8c772d6c8\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/typedBlockQuery.js\":\"6f8d7c6b122f735b\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/user.js\":\"dd26e3b54645bf6d\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/valuePresetCore.js\":\"d9e16d9684307599\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/valuePresets.js\":\"26462abf55d38203\",\"/knowledge-medium/pr-preview/pr-1948/src/data/attachmentCleanerIOVerb.js\":\"eab152abf431859e\",\"/knowledge-medium/pr-preview/pr-1948/src/data/block.js\":\"449bd41c45fe8002\",\"/knowledge-medium/pr-preview/pr-1948/src/data/blockCache.js\":\"1134aed49acb6f2d\",\"/knowledge-medium/pr-preview/pr-1948/src/data/blockId.js\":\"6d889a95602323e6\",\"/knowledge-medium/pr-preview/pr-1948/src/data/blockLiveness.js\":\"7632e4d0e8b6315d\",\"/knowledge-medium/pr-preview/pr-1948/src/data/blockMerge.js\":\"54d31ab2f621d5ce\",\"/knowledge-medium/pr-preview/pr-1948/src/data/blockSchema.js\":\"d77405c930b0d1c7\",\"/knowledge-medium/pr-preview/pr-1948/src/data/blockTypeLookup.js\":\"292d3b409cba02f0\",\"/knowledge-medium/pr-preview/pr-1948/src/data/blockTypes.js\":\"b8936ed1706ce8db\",\"/knowledge-medium/pr-preview/pr-1948/src/data/childrenView.js\":\"3340a208ea6ce4e2\",\"/knowledge-medium/pr-preview/pr-1948/src/data/clientContext.js\":\"ba0ce80c25bd31f3\",\"/knowledge-medium/pr-preview/pr-1948/src/data/dbFileSiblings.js\":\"c36379fc0a8bd23f\",\"/knowledge-medium/pr-preview/pr-1948/src/data/definitionSeeds.js\":\"515ab063260e6277\",\"/knowledge-medium/pr-preview/pr-1948/src/data/derivedIds.js\":\"92386dff5ef1bd65\",\"/knowledge-medium/pr-preview/pr-1948/src/data/drawnSubtree.js\":\"cc1872ec08acf5d8\",\"/knowledge-medium/pr-preview/pr-1948/src/data/facetBridge.js\":\"47507f6bcc1a0590\",\"/knowledge-medium/pr-preview/pr-1948/src/data/facets.js\":\"bddcf44a4ba423b5\",\"/knowledge-medium/pr-preview/pr-1948/src/data/globalState.js\":\"d69ed11a0d70b2d0\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/aliasClaimRederiveProcessor.js\":\"22e0e9500ded8bf1\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/ancestorBatch.js\":\"20b0750544db2b14\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/blockTypeTypeifyProcessor.js\":\"5b51b23f42ab51a8\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/clientSchema.js\":\"ddfdf95c05a4ae02\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/commitPipeline.js\":\"8fe08e07d2993d6b\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/devAssertions.js\":\"003832edc37c3802\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/firstSync.js\":\"7ec5d16a4451cd69\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/freshInitialLoad.js\":\"bdb16cedae4ac2dc\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/graphBackfillClaim.js\":\"e41af88b6b72ae51\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/handleStore.js\":\"ae266dd1443c4739\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/idleMarkerJobs.js\":\"cb0e485c89fa9212\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/initialDownload.js\":\"5490f55ac689232c\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/initializeClientDatabase.js\":\"2b31781282a90816\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/jsonCanonical.js\":\"f4dce3b587a9a286\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/kernelInvalidation.js\":\"28f416f4ffc9acdf\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/kernelProcessors.js\":\"e6b997a456a59c03\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/kernelQueries.js\":\"49692a1c6dd57c55\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/mergeTypeMembershipProcessor.js\":\"45892b6a519ae199\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/normalizeReferencesProcessor.js\":\"44f07713761a6638\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/poolInstrumentation.js\":\"5871015fdc27a6ae\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/processorRunner.js\":\"9d5a86d3618d8ee8\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/propertyCellBackfill.js\":\"d7d8bb3542634469\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/propertyChildMint.js\":\"b4010ed0da932423\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/propertyChildrenProcessor.js\":\"9f2b9f602b8529bf\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/propertyDefinitionChangeProcessor.js\":\"05ffd11717ccbecb\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/propertyDefinitionSynthesis.js\":\"74b2c7a8bb41e8fa\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/propertyKeyScan.js\":\"8638c5f28576f336\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/propertySchemaResolution.js\":\"469266fd3b105ab3\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/propertyValueEdits.js\":\"1f210441e8428a23\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/raiseProtocol.js\":\"1b74317e8bf3827f\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/readBatch.js\":\"cc9fa47bead3143c\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/refProjection.js\":\"64fc3886bac6ec28\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/referenceTargetLookups.js\":\"aede435e32b70249\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/referenceTargetProcessor.js\":\"5250fa528ba5bb75\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/replayMerge.js\":\"1eb6d049d2b8d277\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/sqlBinds.js\":\"752f5fae6b54ecbc\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"e5056fb713c86212\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/syncObserver/arrivalProcessors.js\":\"fb5444b7d9ebb74c\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/syncObserver/invalidate.js\":\"092f42e89d8d05f5\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/syncObserver/materialize.js\":\"1c1a8533f38ab5f3\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/syncObserver/observer.js\":\"76bf7f98525a20e4\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/syncObserver/reconcile.js\":\"72223e629009a970\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/timingMetrics.js\":\"439252c18ed2fffb\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/treeQueries.js\":\"db40d3532a14a48b\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/txEngine.js\":\"a5d5be3692c8b817\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/txSnapshots.js\":\"430de3cc1cfa8e6e\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/typedBlockQuery.js\":\"3355a28318a07ee2\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/undoManager.js\":\"1729aede96463f74\",\"/knowledge-medium/pr-preview/pr-1948/src/data/invalidation.js\":\"349fd0f8f23ec75b\",\"/knowledge-medium/pr-preview/pr-1948/src/data/kernelDataExtension.js\":\"f6cb4220215028c6\",\"/knowledge-medium/pr-preview/pr-1948/src/data/kernelPage.js\":\"7f493d339c675e46\",\"/knowledge-medium/pr-preview/pr-1948/src/data/kernelValuePresetCores.js\":\"07862bd93bc9e983\",\"/knowledge-medium/pr-preview/pr-1948/src/data/localDbCorruptionSignal.js\":\"307b7b194a61a3ef\",\"/knowledge-medium/pr-preview/pr-1948/src/data/localDbStorage.js\":\"22c3902ed5a60128\",\"/knowledge-medium/pr-preview/pr-1948/src/data/localDbVfs.js\":\"f2328123901de6b2\",\"/knowledge-medium/pr-preview/pr-1948/src/data/localSchema.js\":\"24bee595030e5ad7\",\"/knowledge-medium/pr-preview/pr-1948/src/data/maintenance.js\":\"e76bb40e38bcebbd\",\"/knowledge-medium/pr-preview/pr-1948/src/data/mergeProperties.js\":\"ad90695b78b0847b\",\"/knowledge-medium/pr-preview/pr-1948/src/data/metricsConsoleHook.js\":\"edf6fb18b4b5cd41\",\"/knowledge-medium/pr-preview/pr-1948/src/data/migrationsPage.js\":\"df1a14b941c70ecd\",\"/knowledge-medium/pr-preview/pr-1948/src/data/mutators.js\":\"d78fd701e77bcce4\",\"/knowledge-medium/pr-preview/pr-1948/src/data/orderKey.js\":\"b9fa896f62f25c4f\",\"/knowledge-medium/pr-preview/pr-1948/src/data/orderKeyPlacement.js\":\"dda8afa4a8925125\",\"/knowledge-medium/pr-preview/pr-1948/src/data/outlineSurface.js\":\"b39e0216f79a9d8a\",\"/knowledge-medium/pr-preview/pr-1948/src/data/pendingEditorContent.js\":\"7b65e49c819b9e6e\",\"/knowledge-medium/pr-preview/pr-1948/src/data/pendingUploadsSql.js\":\"aa123358d969f4ba\",\"/knowledge-medium/pr-preview/pr-1948/src/data/pluginStateExtensions.js\":\"d84f98146cbb6de0\",\"/knowledge-medium/pr-preview/pr-1948/src/data/powerSyncLogger.js\":\"c6c35bdbc90dc8ad\",\"/knowledge-medium/pr-preview/pr-1948/src/data/projectorRuntime.js\":\"2b83990a8530ec59\",\"/knowledge-medium/pr-preview/pr-1948/src/data/properties.js\":\"5f7e6301f25d203a\",\"/knowledge-medium/pr-preview/pr-1948/src/data/propertiesPage.js\":\"0385907625033dfc\",\"/knowledge-medium/pr-preview/pr-1948/src/data/propertyChildren.js\":\"e233dec2809a4a1d\",\"/knowledge-medium/pr-preview/pr-1948/src/data/propertyDefinitionFanout.js\":\"8f54e3eeb88431a4\",\"/knowledge-medium/pr-preview/pr-1948/src/data/propertyDefinitionMetadata.js\":\"d012e115cd00f48a\",\"/knowledge-medium/pr-preview/pr-1948/src/data/propertyDefinitionRegistry.js\":\"0711e7f4f9211a39\",\"/knowledge-medium/pr-preview/pr-1948/src/data/propertyDisplayMode.js\":\"062f17539e92d045\",\"/knowledge-medium/pr-preview/pr-1948/src/data/propertyRowCreation.js\":\"3c8399c02a6b2274\",\"/knowledge-medium/pr-preview/pr-1948/src/data/propertySchemaCreation.js\":\"aad3ad714f0ad476\",\"/knowledge-medium/pr-preview/pr-1948/src/data/propertySeeds.js\":\"c11685a6de81665f\",\"/knowledge-medium/pr-preview/pr-1948/src/data/recentsPage.js\":\"4567c5af8146b76c\",\"/knowledge-medium/pr-preview/pr-1948/src/data/refTargetComparableProperty.js\":\"96e9216502598bd2\",\"/knowledge-medium/pr-preview/pr-1948/src/data/referenceBlock.js\":\"af04b799d2bd3607\",\"/knowledge-medium/pr-preview/pr-1948/src/data/rejectedUploads.js\":\"b8deb5c36e396ec4\",\"/knowledge-medium/pr-preview/pr-1948/src/data/releasePowerSyncConnection.js\":\"bbfb0e91dc27b5f8\",\"/knowledge-medium/pr-preview/pr-1948/src/data/repo.js\":\"43ad1dfa303a6978\",\"/knowledge-medium/pr-preview/pr-1948/src/data/repoProvider.js\":\"7ac6ddc778a5d6f5\",\"/knowledge-medium/pr-preview/pr-1948/src/data/rowProperty.js\":\"afcb857fb13c2792\",\"/knowledge-medium/pr-preview/pr-1948/src/data/searchFilter.js\":\"9a18b1c214979221\",\"/knowledge-medium/pr-preview/pr-1948/src/data/seedIdentityLedger.js\":\"5906947641da16f1\",\"/knowledge-medium/pr-preview/pr-1948/src/data/stateBlocks.js\":\"5b64cdeb9c5116b2\",\"/knowledge-medium/pr-preview/pr-1948/src/data/structuralEditPolicy.js\":\"a60f6ffc431e64ac\",\"/knowledge-medium/pr-preview/pr-1948/src/data/structuralInsert.js\":\"3bc31557a4c11db6\",\"/knowledge-medium/pr-preview/pr-1948/src/data/subtreeDelete.js\":\"4542410683bfbebe\",\"/knowledge-medium/pr-preview/pr-1948/src/data/syncStreamLock.js\":\"c73628189ff6c44a\",\"/knowledge-medium/pr-preview/pr-1948/src/data/syncedTableSqlRecognizer.js\":\"0a7a37bad5441870\",\"/knowledge-medium/pr-preview/pr-1948/src/data/syncedTableWriteGuard.js\":\"665d5c8b104f0771\",\"/knowledge-medium/pr-preview/pr-1948/src/data/targets.js\":\"7b4f1cdc70491e60\",\"/knowledge-medium/pr-preview/pr-1948/src/data/typeColors.js\":\"2d0b2c3518613832\",\"/knowledge-medium/pr-preview/pr-1948/src/data/typeDefinitionMetadata.js\":\"6b980fad75938418\",\"/knowledge-medium/pr-preview/pr-1948/src/data/typeDefinitionRegistry.js\":\"ce5648bee7d121e6\",\"/knowledge-medium/pr-preview/pr-1948/src/data/typeExtraction.js\":\"acee14055df9a22d\",\"/knowledge-medium/pr-preview/pr-1948/src/data/typeInitialValues.js\":\"8c5420d78b7db7b9\",\"/knowledge-medium/pr-preview/pr-1948/src/data/typePropertyGroups.js\":\"ff666fb3bf65ace6\",\"/knowledge-medium/pr-preview/pr-1948/src/data/typeSeeds.js\":\"fcfbba60d3fd2c4e\",\"/knowledge-medium/pr-preview/pr-1948/src/data/typeTagger.js\":\"4657e0cfe7901505\",\"/knowledge-medium/pr-preview/pr-1948/src/data/typedRecords.js\":\"51d76184bac4e1ee\",\"/knowledge-medium/pr-preview/pr-1948/src/data/typesPage.js\":\"b666bbd5b1acf133\",\"/knowledge-medium/pr-preview/pr-1948/src/data/userPrefs.js\":\"882a03a4130372ab\",\"/knowledge-medium/pr-preview/pr-1948/src/data/userSchemasService.js\":\"8a647d486965045f\",\"/knowledge-medium/pr-preview/pr-1948/src/data/userTypesService.js\":\"c14964aa91ea7099\",\"/knowledge-medium/pr-preview/pr-1948/src/data/valuePresetRegistry.js\":\"5e52aa5a9db27fdc\",\"/knowledge-medium/pr-preview/pr-1948/src/data/visibleChildren.js\":\"1935ea92ec8a1844\",\"/knowledge-medium/pr-preview/pr-1948/src/data/workspaceConversion.js\":\"8c5daa7deaffbefa\",\"/knowledge-medium/pr-preview/pr-1948/src/data/workspaceFirstSync.js\":\"f78db2f77cdb2d5d\",\"/knowledge-medium/pr-preview/pr-1948/src/data/workspaceIdNamespace.js\":\"52c5051c0fe8630e\",\"/knowledge-medium/pr-preview/pr-1948/src/data/workspaceSchema.js\":\"db64dd92f7524191\",\"/knowledge-medium/pr-preview/pr-1948/src/data/workspaces.js\":\"6c884ba886813d49\",\"/knowledge-medium/pr-preview/pr-1948/src/data/writeAheadLog.js\":\"04bcc70beb22665a\",\"/knowledge-medium/pr-preview/pr-1948/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1948/src/editor/BlockPasteShellDecorator.js\":\"b3c0406f702e23b2\",\"/knowledge-medium/pr-preview/pr-1948/src/editor/atTrigger.js\":\"5258627a4bd6067f\",\"/knowledge-medium/pr-preview/pr-1948/src/editor/autocomplete.js\":\"cdbaa34ebefca08f\",\"/knowledge-medium/pr-preview/pr-1948/src/editor/codeMirrorExtensions.js\":\"6e5bb302904c3f52\",\"/knowledge-medium/pr-preview/pr-1948/src/editor/contentFlush.js\":\"93444749e9395a39\",\"/knowledge-medium/pr-preview/pr-1948/src/editor/defaultInteractions.js\":\"03ba04c0918d8693\",\"/knowledge-medium/pr-preview/pr-1948/src/editor/editSettleSignal.js\":\"de68923006c59406\",\"/knowledge-medium/pr-preview/pr-1948/src/editor/insertImage.js\":\"22292cab4c0a2985\",\"/knowledge-medium/pr-preview/pr-1948/src/editor/referenceCompletionRange.js\":\"95f9ecedaa39b6a3\",\"/knowledge-medium/pr-preview/pr-1948/src/editor/referenceTargetTypes.js\":\"9c844b5d1d56cf08\",\"/knowledge-medium/pr-preview/pr-1948/src/editor/syntaxContext.js\":\"9cdd908cbb9e0365\",\"/knowledge-medium/pr-preview/pr-1948/src/editor/triggerMatch.js\":\"e82379b5c2178eea\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/AppRuntimeProvider.js\":\"7774f8430cc3ba71\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/BlockFocusShellDecorator.js\":\"fee97e3b1fbcb00f\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/ExtensionRenderBoundary.js\":\"2cf3f59724e7310f\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/PanelContentRecovery.js\":\"deb97a7ac1e6e06f\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/apiCatalog.js\":\"d5548f4a2fdb4a94\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/appRuntimeController.js\":\"bfa2bc3d37603a00\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/approveExtensionHere.js\":\"5fe3b1d66d0ae42a\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/armedCutAppMount.js\":\"c8f4769d8fff5330\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/batchableKeyedStore.js\":\"2832d77704cefa7d\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/blockInteraction.js\":\"7de8dc825972f73e\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/blockSelectionAction.js\":\"2cdd870e222f9158\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/buildApprovalRecord.js\":\"57a1cc5880be1162\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/compileExtensionModule.js\":\"0ef8fdb9ef97e77d\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/compiledModuleCache.js\":\"ad53e3789fa6edeb\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/continuousGestures.js\":\"461191c390700da7\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/core.js\":\"c0eefd418553080e\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/defaultRenderers.js\":\"a38888bed9ba36ea\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/definitionFanoutAppMount.js\":\"97fcb7bceb2ecca9\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/dialogAppMount.js\":\"ffa645c7a3b1f6be\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/dynamicExtensionSeeds.js\":\"5737240638fcb235\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/dynamicExtensions.js\":\"bd98668c3ae1bdaf\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/exampleExtensions.js\":\"b123bc3f9d16aa2f\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/extensionApprovalStatus.js\":\"9ed61d8523f8016c\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/extensionImportPolicy.js\":\"32f87e3118445b31\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/extensionLoadErrorToast.js\":\"cf6809d8d69b1e9f\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/extensionLoadErrors.js\":\"92da906750724179\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/extensionLookup.js\":\"34e6cc583e9fbf5f\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/extensionToggles.js\":\"829c58f20361196a\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/extensionUtilitiesCss.js\":\"7daf46a225a7213c\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/kernelPageDeletionGuard.js\":\"5efc9ac1d077e357\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/liveRuntime.js\":\"4a5509976f8172ad\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/normalizeExtensionSource.js\":\"ab8d6a01eef65ffc\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/openExtensionsSettings.js\":\"ecf6c5ba9c837f0a\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/overridesCache.js\":\"6be604cf3d283a08\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/pluginIds.js\":\"b50aadadfc0537cd\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/processorRejectionToast.js\":\"ad2a8ddb19776492\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/runtimeActions.js\":\"48abb1aa1e36c2d1\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/runtimeContext.js\":\"6a77a9004590afb0\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/staticAppExtensions.js\":\"f0fc5a46d9c07feb\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/staticDataExtensions.js\":\"1d23eff5cf8405c6\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/toastAppMount.js\":\"40d08c1cedee6aa5\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/transpileExtension.js\":\"c18e2c266be28b38\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/useOverrides.js\":\"79ef1d1fae71ffb2\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/useShortcutSurfaceActivations.js\":\"d4899571158ffc2c\",\"/knowledge-medium/pr-preview/pr-1948/src/facets/discoverToggleTree.js\":\"641ed5c2b4d52886\",\"/knowledge-medium/pr-preview/pr-1948/src/facets/facet.js\":\"f84c0ea1504a9899\",\"/knowledge-medium/pr-preview/pr-1948/src/facets/resolveAppRuntime.js\":\"275bf48f25e01b58\",\"/knowledge-medium/pr-preview/pr-1948/src/facets/runtimeEvents.js\":\"c33e41d5a08b8461\",\"/knowledge-medium/pr-preview/pr-1948/src/facets/togglable.js\":\"bb2f4623c5707266\",\"/knowledge-medium/pr-preview/pr-1948/src/facets/variantFacet.js\":\"1e84ade190ffdad7\",\"/knowledge-medium/pr-preview/pr-1948/src/facets/verbFacet.js\":\"5a9b624b818c0414\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/block.js\":\"c18cae088ebb69aa\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/focusedChild.js\":\"5ccf93debcb5f548\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/propertySchemas.js\":\"bdc8017134b4192a\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/typeRegistry.js\":\"adf727fc69c950f0\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/useAncestorCrumbs.js\":\"d9f72e7ade14f305\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/useAutocompleteListbox.js\":\"1cfea704535ca5a3\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/useDebouncedSearch.js\":\"cf203d5407acaea5\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/useDebouncedValue.js\":\"fc4e556a2d5acb3f\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/useFacetValue.js\":\"74ef76c45f8de655\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/useIsFocalRender.js\":\"cf051d3ea8133abd\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/useIsReadOnly.js\":\"236178ad64eb414c\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/useMaterializeBacklog.js\":\"22f71f958725eb4e\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/useMinuteClock.js\":\"0dd9a88678347401\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/usePanelLayoutProjection.js\":\"3aef33609dfa5be5\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/usePendingInvitations.js\":\"ad5f93ef37a161e0\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/useRendererRegistry.js\":\"dccb4e1b9f0a8732\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/useRetainedFieldRows.js\":\"4525d74b1fb493a3\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/useWorkspaces.js\":\"8cfbe39737c235d9\",\"/knowledge-medium/pr-preview/pr-1948/src/lib/utils.js\":\"adbef8bac8b5ada7\",\"/knowledge-medium/pr-preview/pr-1948/src/main.js\":\"b0e98ef482340531\",\"/knowledge-medium/pr-preview/pr-1948/src/markdown/MarkdownImage.js\":\"bafcd293590c4558\",\"/knowledge-medium/pr-preview/pr-1948/src/markdown/blockSeparators.js\":\"0f59b2e60dd5a63d\",\"/knowledge-medium/pr-preview/pr-1948/src/markdown/context.js\":\"4a7202ac41d174a1\",\"/knowledge-medium/pr-preview/pr-1948/src/markdown/defaultMarkdownExtension.js\":\"b8d736eb24c0c941\",\"/knowledge-medium/pr-preview/pr-1948/src/markdown/extensions.js\":\"584d46b1d3c20efb\",\"/knowledge-medium/pr-preview/pr-1948/src/markdown/renderMarkdownHtml.js\":\"99283e127b5a6aaf\",\"/knowledge-medium/pr-preview/pr-1948/src/minimal-editor.js\":\"bd90f0abfed344e9\",\"/knowledge-medium/pr-preview/pr-1948/src/paste/armedCut.js\":\"1e7fcda685a446b5\",\"/knowledge-medium/pr-preview/pr-1948/src/paste/captureMediaVerb.js\":\"45317d7e9e0a3465\",\"/knowledge-medium/pr-preview/pr-1948/src/paste/clipboard.js\":\"bb436517595ee8cf\",\"/knowledge-medium/pr-preview/pr-1948/src/paste/decision.js\":\"05801b73442f7188\",\"/knowledge-medium/pr-preview/pr-1948/src/paste/operations.js\":\"80cbb7a6d0deb28a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/account-header/AccountHeaderItem.js\":\"c6db4b2430b26179\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/account-header/index.js\":\"d688296079ca894f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"552f677790b6c978\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-dispatch-companion/askAgent.js\":\"c31a5deaf4975436\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-dispatch-companion/askedStore.js\":\"48b17dfff72d71d2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"18cecd2ff94b551c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-dispatch-companion/chipState.js\":\"752348b2eb4fb7a5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-dispatch-companion/dataExtension.js\":\"d8d96a9ef0ca15f3\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-dispatch-companion/index.js\":\"ea98e378c4bb6eb7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"2488baceb324ee9e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-dispatch-companion/retryAgent.js\":\"2decb9f39bbcf1a8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-dispatch-companion/schema.js\":\"5d2eb6b08f97be8d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/AgentTokensDialog.js\":\"4011901d131e5076\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/BridgePairingDialog.js\":\"f71f6819ec8145f2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/addMedia.js\":\"e7e74ec5645fd224\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/agentViews/backlinks.js\":\"6621af5a07d3d009\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/agentViews/block.js\":\"55ed60252a48847a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/agentViews/context.js\":\"5e91e28c23f9f574\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/agentViews/displayIds.js\":\"11c73b166a3a2066\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/agentViews/index.js\":\"25e8d9edffba89e6\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/agentViews/outline.js\":\"8c34845b73313f93\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/agentViews/properties.js\":\"f3312599f3877c7c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/agentViews/refs.js\":\"79e176d204afa0b3\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"1064a0f3cf783292\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/agentViews/search.js\":\"8d163c3bb7180124\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/agentViews/shared.js\":\"4542ba73860d85b7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"39e9ae37bfca38af\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/agentViews/text.js\":\"c1b4ef760e59895c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/agentWrites.js\":\"c6f04c88a2d3e08c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/authoringCatalog.js\":\"6bb98d658b2c0b9c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/blockRefTargets.js\":\"3c5360a066d1d0b7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/bridge.js\":\"d6af1eabccd4bf4a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/bridgeLoop.js\":\"9c5cf05f1d321c55\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/changeHistory.js\":\"4d109a6bf84f1b1a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/commands.js\":\"27bc849c5ef943ab\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/commentsCommands.js\":\"63f9782cf2ffa7cd\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/dataExtension.js\":\"36181d7f634f57e8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/dataModelGuide.js\":\"dc70a67162f44323\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/dayPropertyInputs.js\":\"f2b765efd89e07e8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/describeRuntime.js\":\"f02162e1e753fd3e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/extensionLint.js\":\"fa800dcbcd3e2db6\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/grainAudit.js\":\"934778d27bd441de\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/healthCommand.js\":\"a8a4725763a0720c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/index.js\":\"abdff98dd3560ee0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/presetIdentity.js\":\"4f41fdb7eed49c43\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"0546e22903d3587e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/readMedia.js\":\"e1f99e0e385881e4\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/schema.js\":\"1ae1d77b04362dc5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/serialization.js\":\"f4c0124d8a380b31\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/targets.js\":\"946008934a6c5d81\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/tokens.js\":\"9f5cd7a6025c5bf9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/watchEvents.js\":\"1af6da438fe6d544\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/workspaceGuard.js\":\"165ebc9184ee70f8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/writeCommands.js\":\"f675bc6468f21aa3\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/alias/AliasCollisionToast.js\":\"ba7f4a510b6c81a5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/alias/DuplicateNameBanner.js\":\"d30c9c956146cee5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/alias/collisionMerge.js\":\"22cabb5c4416f95e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/alias/dataExtension.js\":\"ade0dc337509a050\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/alias/index.js\":\"dcda15b9c634737a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/alias/mergeCollisionAction.js\":\"1bbb2d74b6089385\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/alias/pageStyling.js\":\"d108f6070c11e151\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/alias/rejectionToast.js\":\"4c02c10b7f53ab2a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/alias/syncProcessor.js\":\"4878f9139440ebe3\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/actions.js\":\"ab3717addf7efd3f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/addComment.js\":\"27f369ca75d50113\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/anchor.js\":\"01a9ae0eaa65f70f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/anchorState.js\":\"895a1d36a73ff966\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/commentCard.js\":\"c790bbc4c82d3bfa\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/commentLinks.js\":\"bb7323be92f5c936\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/commentMoveActions.js\":\"de579edca1b74e61\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/commentTargetPicker.js\":\"66404910b1f2e908\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/confirmThreadDeletion.js\":\"6ba228dfdc8dd446\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/container.js\":\"3be8ac9898757389\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/dataExtension.js\":\"240bc84727d6deb0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/deleteComment.js\":\"a4f591384b4063ee\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/highlights.js\":\"fc67378312c78514\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/index.js\":\"ad9b617246505491\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/linkedCommentsPill.js\":\"429bf0ed1aedfc45\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/margin.js\":\"bef4688fe74301a5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/marginAnchorLinks.js\":\"c2c72305da8f571e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/marginSchema.js\":\"718e677516aa8955\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/newComment.js\":\"4a3767caa51f0744\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/placement.js\":\"d5459c7309bfe452\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/queries.js\":\"d0d6888d8735056d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/quotePosition.js\":\"0ac315f313a4f906\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/quotedIn.js\":\"847eb96b3389abf4\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/quotedRange.js\":\"f2edb5911dbdaded\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/rangeRefs.js\":\"14a85c7e71608212\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/readHighlights.js\":\"afccffa3805381bb\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/readSelection.js\":\"866036bd39ddc4c4\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/readSelectionUi.js\":\"343409e5dbe7c0cd\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/reanchor.js\":\"a4daeee64dd35e8a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/schema.js\":\"3ac7f051e43f2243\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/scope.js\":\"50fa0783ef15c6f0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/scopeThreads.js\":\"34c9728231f2ed78\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/splitRetarget.js\":\"a69ee904ae6f90b9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/suggestionCard.js\":\"5f7a139877da673d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/suggestions.js\":\"77789b206b424ef0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/summaries.js\":\"b19ec848e2942abf\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/summaryBatch.js\":\"dc2677f2e11df8a6\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/surface.js\":\"b368817c2035da53\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/threadNavigation.js\":\"99bc32e38177ce7a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/threads.js\":\"0268ce2ea6b4d018\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/ui.js\":\"2572e2eb9fac7ccc\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/uiStore.js\":\"9b1238556f65d53e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/app-intents/appIntents.js\":\"68e3173de3c9b684\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/app-intents/index.js\":\"12ed04acb4717eab\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/app-update-prompt/index.js\":\"513b6d507260200c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/app-update-prompt/status.js\":\"4aa5a9938c529465\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"b6544f444d4cce1e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/MediaBlockRenderer.js\":\"dcc4e704679b44df\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/MediaDownLaneReplicator.js\":\"5f22a6d0c9c09ba5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/MediaUploadReconciler.js\":\"d30783d0473caf50\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/assetDownLane.js\":\"5417edde74cb3c27\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/assetResolver.js\":\"ddd450f337b28422\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/assetUpload.js\":\"8b0e664eff9c1f55\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/attachmentCleanerIO.js\":\"e5cf3d27ee094573\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/audit/supabaseAuditIO.js\":\"cc8b47125ac0e52a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/blobStore.js\":\"af7c97ddc97c32d8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/browserMedia.js\":\"24995320fbc9566e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/byteStore.js\":\"e5c391e60c68300f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/cleanerIO.js\":\"1286bcafdbdf4c7b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/cleanupAttachments.js\":\"010a5f44dca77da3\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/dataExtension.js\":\"1d772dcb5527a258\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/downLane.js\":\"b775b77fb03030a5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/index.js\":\"f9508596acab1fcc\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/insertImageContribution.js\":\"842400ba4ab0fe68\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/laneArming.js\":\"0cfec2aacf2cdca4\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/laneLock.js\":\"350053995dec9743\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/mediaBlock.js\":\"28380c81b624cd6d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/mediaCapture.js\":\"5ac4dd3ac32950dc\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/mediaLanes.js\":\"cf93230cae712f1d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/mediaViewers.js\":\"14892ede2c76f1cf\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/mediaViewersFacet.js\":\"8399de61091a0da0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/pasteCapture.js\":\"e9f97cf02c99f30c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/resolver.js\":\"e2bb3ea4995e7633\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/retryUploadsAction.js\":\"9d520adbad879722\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/storagePaths.js\":\"3f5c35eb4ba1a78f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/uploadDrain.js\":\"792cfedfa0eb408b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/uploadLaneStatus.js\":\"7abebaf80b88f923\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/uploadReconcile.js\":\"6658c830789067a5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/uploadRecovery.js\":\"d433a27c51956176\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/uploadStore.js\":\"0c4eea38daf5fef3\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/useAssetObjectUrl.js\":\"974a894bf7494ba1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"4aef3ca0d3c5fdc7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks-view/BacklinksViewSection.js\":\"b4c6c4f67825444c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks-view/facet.js\":\"bb0a02989944d6ee\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks-view/index.js\":\"974f941c22202d40\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks-view/prop.js\":\"b72e62ac9506ec3a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/BacklinkFilters.js\":\"827bb2678eeb8363\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"8111b28e10d5e7a4\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/BlockEntry.js\":\"ca84a6fbb5982e34\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/LinkedReferences.js\":\"6add4ed4a1517187\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"b5bb7cf9a86c84ab\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/dailyNoteDefaults.js\":\"18d13a760399862d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/dataExtension.js\":\"0ef9fd5496c2adf1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/edgeExclusions.js\":\"f495cc69d4cefe6b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/filterProperty.js\":\"7754ea4a26e7df76\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/index.js\":\"ac51845e7babdda4\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"448e23cb2a6271f2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/inline-counts/applies.js\":\"1265ea43d817d586\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/inline-counts/countQuery.js\":\"52cf7fa86eca378b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/inline-counts/expansionStore.js\":\"66fb605fb51f3c5d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/inline-counts/index.js\":\"c6f3b8dce3793bfb\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"0e7cf3eb50339053\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/presentationInvalidation.js\":\"9b275e6ac34b51e8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/propertyEditorOverride.js\":\"aed82a7d82fbe900\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/propertyFilter.js\":\"36fe965b044505a5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/query.js\":\"940469bf105f6f8b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/resolveFilter.js\":\"614273a44664cdb1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/sourceBatch.js\":\"8d4c6055f469e85d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/sources.js\":\"d0a1ec16b1fafdb9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/useBacklinks.js\":\"3cc25e31bf84c34c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"87494081f62e6db2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/birthday/BirthdayCelebration.js\":\"11273e4174985783\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/birthday/BirthdayOverlay.js\":\"a44316c3b640796e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/birthday/gate.js\":\"43534f9360811b20\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/birthday/index.js\":\"9cfd74f11e9aaa38\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/birthday/wolfTheme.js\":\"b972f99e6eccd98c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-drag/BlockDragLayer.js\":\"897e0d5783a4456a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-drag/dragController.js\":\"7b00c53e1d883b8c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-drag/dropTarget.js\":\"b8d6644a379c914e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-drag/index.js\":\"76bcb53ba22affee\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-drag/projection.js\":\"c7416b07a86d2a50\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-info/BlockMetaCard.js\":\"2c567e4ebb2875da\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-info/index.js\":\"361f524bcd6971a9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-tagging/AddTagDialog.js\":\"c2a6c22e69e26335\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"08723602927f97a3\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-tagging/TagNameIssueHint.js\":\"5416fab80f46aae4\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-tagging/addTagAction.js\":\"62d467c147ebcc51\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-tagging/appendTag.js\":\"29deb8480a9c0cd9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-tagging/config.js\":\"6b7191ae9c199d95\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-tagging/dataExtension.js\":\"ccbc1235e20d8e7e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-tagging/index.js\":\"00393973dd1ba4b0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-tagging/propertyEditorOverride.js\":\"500f8dc7c18aabc6\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/breadcrumbs/BreadcrumbList.js\":\"87d4cef62349b949\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"c803c7002c17c338\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/breadcrumbs/Breadcrumbs.js\":\"0f21eaf5ef6b8af0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"144c7a22be6b9e79\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"40c80aadf333e636\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/breadcrumbs/index.js\":\"14742d9d03434e36\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"32ff7956051d562e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/character-counter/CharacterCountItem.js\":\"0f84c3b548e97c3b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/character-counter/ProfilePropertyEditor.js\":\"c06902179b667dc8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/character-counter/actions.js\":\"3825e205965234d7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/character-counter/blockType.js\":\"3c6b470a278c3064\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/character-counter/charCount.js\":\"14d9325b8ace6fd3\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/character-counter/dataExtension.js\":\"e58f4c5d45b629bd\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/character-counter/index.js\":\"17f66c7ec44ec80e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/character-counter/profiles.js\":\"ac2daa7f0b39107c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/character-counter/properties.js\":\"0501e5fcfb00a276\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/character-counter/subtree.js\":\"33310cd199065fec\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/character-counter/textCounts.js\":\"95be819c1fa4db27\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/colemak-keybindings/index.js\":\"d7c17d1d7d1bce64\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/command-palette/CommandPalette.js\":\"9f54cadac050a150\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/command-palette/HeaderItem.js\":\"218ff818237c1083\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/command-palette/context.js\":\"e5f239df05b48ae0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/command-palette/index.js\":\"cb205725d7d84b22\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/command-palette/selection.js\":\"9dfab88dabb265b4\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/command-palette/toggleStore.js\":\"41629c99f078e4ae\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/command-palette/useCommandPaletteActions.js\":\"b4eb8c9a18dfb4b6\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/contributors/ContributorBadges.js\":\"6dd9dd3b6cc75c2d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/contributors/ProfilePicture.js\":\"a144fee8a8e8bd47\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/contributors/author.js\":\"935b33eed762d0a8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/contributors/codeMirrorExtensions.js\":\"bbe54fe88a297774\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/contributors/dataExtension.js\":\"bc1b175d91d4256f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/contributors/index.js\":\"d1793720a9b3e97f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/contributors/mentionAutocomplete.js\":\"6cd4dabc1f85302b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/contributors/processor.js\":\"9c534f097af87eb7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/contributors/profiles.js\":\"06e995f088b8eadd\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/contributors/queries.js\":\"180753f70d97929b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/contributors/schema.js\":\"a219c75a1190af01\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/contributors/useCommentAuthor.js\":\"700a16442ac80485\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"d7666388dec85964\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/cursor-follows-scroll/followOrigin.js\":\"b9ff22776f81419c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/cursor-follows-scroll/index.js\":\"6e4a56df35a1b1a8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"1e6999f0c45d6232\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"e621e9ab6b09f202\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/CalendarGrid.js\":\"aaec06a0eb551e38\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/DailyNotePicker.js\":\"09ea309dbe0076da\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"c7c8d5d0911e67f1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/DateNavDecorator.js\":\"2dec0abb098fe281\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/DateScrubOverlay.js\":\"36483ea7c11a7555\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/DayPropertyControl.js\":\"ca89adc4db4638b1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/DayValueReferenceControl.js\":\"f9153cb89b168ad7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/HeaderItem.js\":\"df56e84b30b76105\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/ReschedulePicker.js\":\"7ca4db1825963c18\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/SpreadDatesDialog.js\":\"d89a68c9e6bf57f4\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/actions.js\":\"93084b5348f2a18c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/blockDateAdapter.js\":\"0e253377242efae9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/calendar.js\":\"0e993ae3604bc5b0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/dailyNotes.js\":\"2bdb3075b87709aa\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/dataExtension.js\":\"d8b2dfa154025c82\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/dateScrubActions.js\":\"06cd4851bf8ce5f5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/dateScrubGesture.js\":\"83f28fa2806419c8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/dateScrubGestureActions.js\":\"5678bb120a88ea0a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/dateScrubRecognizer.js\":\"d9be424b738b5c3f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/dayProperty.js\":\"f262d92637736ddd\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"df13e99d9dcf496e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/deletionGuard.js\":\"97d61f81b22bc227\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/dueQuery.js\":\"77610e79c4b00259\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/index.js\":\"079a27c6a55713c9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/landing.js\":\"dd3205a69c2a10ef\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/localSchema.js\":\"ae63594c4c6f9876\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/referenceDateAdapter.js\":\"f95ad4550ed53469\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/rescheduleAction.js\":\"514a0b9142d6c1f2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/schema.js\":\"54d8db22801b4da7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/spreadBlockDates.js\":\"4afc9aab81469725\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/spreadDatesAction.js\":\"c036bb9da9143e11\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/today.js\":\"773961e6de1b5472\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"2a9d199ebbfca7d4\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"dc37cf0e823ea28c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/data-integrity/audit.js\":\"7f78ac9995e2e8b8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/data-integrity/auditAction.js\":\"83a587d9f6b1a1dd\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/data-integrity/auditRanges.js\":\"cb745b360150b1f7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/data-integrity/diagnosticsSource.js\":\"ea7049918399d123\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/data-integrity/divergenceScan.js\":\"cf515d9ef39ec97a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/data-integrity/index.js\":\"291cd87d39dc8dff\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/data-integrity/propertyChildrenChecks.js\":\"cc905ce7d56ea10d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/data-integrity/referencesMirror.js\":\"44641b76c9281c3a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/data-integrity/rowJson.js\":\"e4167d12e9ca0abe\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/data-integrity/schedule.js\":\"a5b41f2bbf10ae41\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/data-integrity/store.js\":\"7135ecc509e44597\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-maintenance/action.js\":\"48161b837614672d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-maintenance/index.js\":\"f5cfeb48b86a0319\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-maintenance/plugin.js\":\"04e5862d83c9eb04\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"fd5a820ba4da0932\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-mirror/actions.js\":\"fb9f48a70d2bbd61\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-mirror/changeMarker.js\":\"36fcf4c55760c974\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-mirror/diagnostics.js\":\"ce2cde06fde974d7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-mirror/fileSystemAccess.js\":\"49cb377eefe378d9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-mirror/filenames.js\":\"8bf9873c7e1d1b06\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-mirror/index.js\":\"4445ec4d5bd0d7a2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-mirror/mirror.js\":\"8e6d9f2d5903a8b8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-mirror/runLock.js\":\"f3819a9190ef3ae6\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-mirror/runtimeHealth.js\":\"0539fa4516988ddb\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-mirror/schedule.js\":\"deb489a238d42759\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-mirror/store.js\":\"421b0bd200c039ee\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/default-themes/index.js\":\"1548a81baa0e99b7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/default-themes/themes.js\":\"b9f1131693c273b5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/diagnostics/facet.js\":\"76004c59b6aac47d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/diagnostics/useDiagnostics.js\":\"d2769c88eb412204\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extension-prompts/dismissals.js\":\"6730d3e54f635ee8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extension-prompts/index.js\":\"c8a95592bd707fa0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extension-prompts/status.js\":\"64c0831940c5a835\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extension-prompts/store.js\":\"e424fa71719372d5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"0110e424a30d4e52\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extensions-settings/ExtensionsSettings.js\":\"f16d82335bdae9b8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extensions-settings/actions.js\":\"438778eb4cb12ab7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extensions-settings/config.js\":\"0083e21530ee4214\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extensions-settings/dataExtension.js\":\"cebd0adea2a36b8f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extensions-settings/effect.js\":\"a44e9c4df54920f7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extensions-settings/index.js\":\"136544bbc05fbf25\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extensions-settings/propertyEditorOverride.js\":\"d0589074eac2634b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extensions-settings/useToggleTree.js\":\"419ff86fafbc1ab6\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extract-type/ExtractTypeDialog.js\":\"66abdab8ef3efd50\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"8184e534c65a0e89\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extract-type/PropertyShapePicker.js\":\"c21cc6b7b4d66d76\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extract-type/action.js\":\"318b44d884cfa621\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extract-type/index.js\":\"11cd7859b7d59d62\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/find-replace/FindReplaceDialog.js\":\"a82ace551c76fc9a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/find-replace/HeaderItem.js\":\"85d19f72f9961168\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/find-replace/dataExtension.js\":\"68362e3179104afe\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/find-replace/index.js\":\"765da3fc1ce4e260\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/find-replace/search.js\":\"151d287723730e00\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/find-replace/toggleStore.js\":\"7067ed642ccf9b5a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/LocationPropertyEditor.js\":\"c91a139e8b7a8cd1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/MapView.js\":\"fcd53cb6025cf35a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/blockTypes.js\":\"145c1b14f9b3b377\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/codeMirrorExtensions.js\":\"7ee2f0d2ca395dca\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/createOrFindPlace.js\":\"44685db81b1124a8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/currentLocation.js\":\"aadd4890d932a0b7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/dataExtension.js\":\"727fa8a4aad6b90a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/geoContentDecorator.js\":\"aee9d4cb25dc3a1d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/googlePlacesClient.js\":\"bc260f81d8f8e2ad\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/index.js\":\"e5a5b7682546e7c2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/locationsPage.js\":\"f5d342d08fb1fd01\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/mapViewport.js\":\"9ce46a8d6af170be\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/pickCurrentLocation.js\":\"a05fcfb5dc80746b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/placeAutocomplete.js\":\"047636f530131199\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/placeNameCollision.js\":\"2e7594bdb0b5f789\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/properties.js\":\"204f329234cb29a3\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/propertyEditorOverrides.js\":\"f429f9d1c55358cc\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/query.js\":\"bea22eb9dc5c365a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/usePlaceSearch.js\":\"85f04d0bf0cce1e7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"383f54c9cea5bd1a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"4ebd25256bef9172\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"1b3d0037c98a8dcb\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/grouped-backlinks/config.js\":\"43d260e063e4723d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/grouped-backlinks/dataExtension.js\":\"dd0fa078dcb9a84e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/grouped-backlinks/facet.js\":\"f2caf2cafe4f86b9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/grouped-backlinks/grouping.js\":\"4e75fa9b6f3baf45\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/grouped-backlinks/index.js\":\"ad2437220c24212a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"232b69bb91b2142d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/grouped-backlinks/query.js\":\"4f2dab04e219c73d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/grouped-backlinks/resolveConfig.js\":\"736ce1aa33312061\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"02c8bb0b7390af63\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"db43429b23ba57ec\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/html-document/HtmlDocumentContent.js\":\"1ea14973ef9dcfa6\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/html-document/HtmlFrame.js\":\"d835034514ca4e3f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/html-document/actions.js\":\"2f1a2659104c696b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/html-document/blockType.js\":\"7bffe89bbed2e0a6\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/html-document/confirmRunScripts.js\":\"0f39e23b125cdf53\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/html-document/dataExtension.js\":\"c7c7236b0fb5a093\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/html-document/frameAnnotations.js\":\"61ef6d0c50000488\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/html-document/frameDocument.js\":\"8a739fe53c412757\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/html-document/frameTheme.js\":\"c9d98c76b71d33fd\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/html-document/index.js\":\"44aed5679759caf0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/html-document/scriptConsent.js\":\"51cdea8e711a99ec\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/html-document/sourceMap.js\":\"4806ac2492432cbf\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/html-document/useDocumentScripts.js\":\"5fc47d546b5ca9c3\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/interaction-metrics/index.js\":\"d5523c4b1ef3c968\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/interaction-metrics/record.js\":\"0a1eae63d07720d6\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/interaction-metrics/recordStore.js\":\"319a54f770e50575\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/interaction-metrics/responsiveness.js\":\"a4a70a84572682d6\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/interaction-metrics/schedule.js\":\"479c75da9e9b2040\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/interaction-metrics/sessionContext.js\":\"b3d548cc3c59fb35\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"cb42908dee9a0f7f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"d7e391432be69a9d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/keybindings-settings/actions.js\":\"6832c86d4baf00b0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/keybindings-settings/config.js\":\"d50a6b5cef29679e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/keybindings-settings/dataExtension.js\":\"33aa72006ad0999f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/keybindings-settings/effect.js\":\"0465d55062fe3e2d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/keybindings-settings/index.js\":\"8840103d77df08c2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/keybindings-settings/keyCapture.js\":\"9db8aae77bcc08b5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/keybindings-settings/overrideStore.js\":\"ca406168516c31ec\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"028603438d919b62\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/left-sidebar/HeaderItem.js\":\"a78d6941c54507a7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/left-sidebar/LeftSidebar.js\":\"e1d3110b7b8b4629\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/left-sidebar/actions.js\":\"894e2e744c61792b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/left-sidebar/facet.js\":\"d35aa9ba3b12f2c4\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/left-sidebar/index.js\":\"03930d5656f270ae\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/left-sidebar/shortcuts.js\":\"b76d64d3c6e9e794\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/left-sidebar/toggleStore.js\":\"a62428f0a57b482a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/merge-blocks/MergePicker.js\":\"1aaab1b5bc4f673f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/merge-blocks/index.js\":\"8066ff80ca69bf71\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/merge-blocks/mergeAction.js\":\"b5a5cddc88470580\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/merge-blocks/strategy.js\":\"b3ce7f23fd55dc5f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/mobile-bottom-nav/Button.js\":\"d8be024bd03fd526\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"3deecb3abab8585b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/mobile-bottom-nav/defaultItems.js\":\"cc68544751e55c95\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/mobile-bottom-nav/facet.js\":\"cf0113d25947d9dd\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/mobile-bottom-nav/index.js\":\"40352ac838241227\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"437dcbdb7208de8c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/mobile-keyboard-toolbar/actions.js\":\"45b1d574402eea97\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"1925686bd8083016\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/mobile-keyboard-toolbar/facet.js\":\"c924ed76ba07a869\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/mobile-keyboard-toolbar/index.js\":\"f2b479184e6b880c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/move-blocks/MoveDestinationPicker.js\":\"dcd1ab695bd3fded\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/move-blocks/blockSubtreeMembership.js\":\"63c35eb3c0c3dd5d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/move-blocks/contextMenuItem.js\":\"7ceec1b2a1be04ae\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/move-blocks/index.js\":\"6e42061521b0fde4\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/move-blocks/moveAction.js\":\"f523b503aef1c4f9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/move-blocks/moveBlocks.js\":\"f3ec0e1b81e837a0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/move-blocks/selectionAfterMove.js\":\"25d894257ed732e4\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/onboarding/TutorialBanner.js\":\"b93c1457a4081118\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/onboarding/action.js\":\"dca8b740ecb397a9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/onboarding/bannerDismissal.js\":\"45aa4a8e69de8b9d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/onboarding/documents/cheatSheet.js\":\"fab1690c847ad89e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/onboarding/index.js\":\"401e36bb4c603fb8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/onboarding/keys.js\":\"e14aae2f4390af49\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/onboarding/landing.js\":\"e953a8bd1066b618\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/onboarding/outline.js\":\"f5ccd3f29981ebc3\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/onboarding/seed.js\":\"d516c1f7eaa8397a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/perf-monitor/PerfTrendDialog.js\":\"c0a4b4d12cb726c2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/perf-monitor/analyze.js\":\"e50131ce2b80e597\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/perf-monitor/diagnosticsSource.js\":\"ea504f00c6372069\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/perf-monitor/index.js\":\"720b7a1ec76d2395\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/perf-monitor/load.js\":\"643760bf4d668d0e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/perf-monitor/monitorRun.js\":\"7367acd7099107ba\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/perf-monitor/schedule.js\":\"9b05935739bf3b38\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/perf-monitor/series.js\":\"0403c0c6fc9e7d9a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/perf-monitor/store.js\":\"5b722a7efbd2d48c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/perf-monitor/trendAction.js\":\"4a87822eca9befba\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/perf-monitor/verdict.js\":\"41e10df6103d02d2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/plain-outliner/clickToEditAction.js\":\"972d4d4ec51ea4a4\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/plain-outliner/index.js\":\"8270371b86d64cf9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/plain-outliner/interactions.js\":\"d87e96051c35edf9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"8763ed36d93daa91\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/properties-migration/MigrationGate.js\":\"48fb175c8833946f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/properties-migration/MigrationGateDialog.js\":\"892d9657a008590a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/properties-migration/action.js\":\"810a8e6b96012036\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/properties-migration/index.js\":\"30889564157b9ea6\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/properties-migration/localRunMessage.js\":\"2f402b63328ad708\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/properties-migration/plugin.js\":\"2fc2f3d630537666\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/properties-migration/progressReport.js\":\"abc971e38a10748d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/properties-migration/sweepProgress.js\":\"2673ecb4e3d69cd5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/property-rows/FieldRowRenderer.js\":\"80df190119436e07\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/property-rows/ValueRowRenderer.js\":\"1d8d15acd654f3f7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/property-rows/actions.js\":\"c8765c2f915b1530\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/property-rows/autocomplete.js\":\"676324dc57bbc51b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/property-rows/fieldRow.js\":\"9c2e0da8f714fbf9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/property-rows/index.js\":\"10061dbe87da8225\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/property-rows/referenceWarning.js\":\"f73710839d7fa62d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/property-rows/valueAutocomplete.js\":\"f1635469893b910b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/property-rows/valueSchema.js\":\"d5ceb31e4f3e92ab\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/quick-find/HeaderItem.js\":\"739799f9d5deef40\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/quick-find/QuickFind.js\":\"a0022f557c685be8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/quick-find/index.js\":\"e76182a58de6dd66\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/quick-find/recents.js\":\"b8c24ea7b3412d9e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/quick-find/resultItems.js\":\"d97b2fea80e7d2c0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/quick-find/selection.js\":\"62e220b8a271380c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/quick-find/toggleStore.js\":\"f4740a97ad8893f9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/recents/HeaderItem.js\":\"73e2614756b5397c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/recents/RecentsPageBlockRenderer.js\":\"bb880bce66f29b38\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/recents/grouping.js\":\"5ed3021ea7b1258b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/recents/index.js\":\"8b987eaa14d1b958\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/recents/target.js\":\"a5ebc0a6514cbfe9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/codeMirrorExtensions.js\":\"b2c272ce650af434\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/contentPrefill.js\":\"bad13edd3653a866\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/dataExtension.js\":\"5210c0c3d049a4c8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/index.js\":\"d8d5fd1084dd7844\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"cc73d9779c92f907\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/invalidation.js\":\"48bfe02b08a06690\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/localSchema.js\":\"30132a4916b7e457\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/markdown/blockrefs/index.js\":\"295d40297705441d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"962596b626e3a58e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/markdown/index.js\":\"d55097488857ce6c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/markdown/referenceNode.js\":\"a0bdc771467fb27a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/markdown/remark-reference-occurrences.js\":\"358c3eb8bf029dfb\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"c9b7aee74b5c59cd\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/markdown/wikilinks/index.js\":\"de88518fc42a4985\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"39b63ab39f38ec5d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"5536cc3bf6398626\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/mergeRetargetProcessor.js\":\"84ba3dfa7be677b4\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/parseFence.js\":\"7b4a12b357bec709\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/referenceParser.js\":\"0361d9f2fd1199b3\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/referenceProjection.js\":\"e8bce1e18a2951f1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/referencesProcessor.js\":\"a8cacf2fb69b0733\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/renameProcessor.js\":\"73694eefaa51484e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/spanReplacement.js\":\"1b1570bfa3812bb8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/rich-paste/htmlToOutline.js\":\"6c859c3aa7ac3cd2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/rich-paste/index.js\":\"3e1f3f1eeee4b977\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/rich-paste/normalizeClipboardDom.js\":\"31420112b12b3ba4\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/rich-paste/pasteDecision.js\":\"55a0c3b82f244173\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/action.js\":\"cc131faf634223f7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/blockIds.js\":\"3fb360f6a126a525\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/content.js\":\"7215a0ae0c070678\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/effect.js\":\"6ebb7f4a25b01b51\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/ids.js\":\"4a7a643ac5c1f4a8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/import.js\":\"d866bf1cf667f5b0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/index.js\":\"838c61ee1cf803ea\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/plan.js\":\"ae8dc734153688f3\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/plugin.js\":\"c3c41bfb42fd462e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/promotion.js\":\"5f95c64e7d1d9e40\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/properties.js\":\"d5e565c0dfea4352\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/references.js\":\"16597c761de16392\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/report.js\":\"64e50f4db8671206\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/roamMemo.js\":\"d12f8c9567e0d93c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/runtime.js\":\"de231c86fed6126b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/schemaReconciliation.js\":\"7986edb0dcdf7f31\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/srsMarkers.js\":\"a4ab560ae8c3b759\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/todo.js\":\"7cceb90e46eda295\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/typeCandidates.js\":\"dcb671adbd429a66\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/types.js\":\"27c3922db4a12a54\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/search-health/index.js\":\"9fa3eca5d66cee27\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/search-health/store.js\":\"c6d8ee77e209424b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/shortcut-help/HeaderItem.js\":\"4afc7fd7b5d9b165\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"09ce8c8e0a1cc218\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/shortcut-help/index.js\":\"f880d3c7a6a3fbe8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/shortcut-help/model.js\":\"209a5407bd7eeadd\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/shortcut-help/toggleStore.js\":\"8b1c52e0405e1a2f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/shortcut-help/useKeyInspector.js\":\"dd1043e49e0ae5b6\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"d68035038d7b4c04\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/spatial-navigation/ShellDecorator.js\":\"d714f2236b3717cb\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/spatial-navigation/actions.js\":\"a18455f8988ec231\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/spatial-navigation/exclusionsFacet.js\":\"b840c88ec418bf82\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/spatial-navigation/index.js\":\"f14acbcbbec005d1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/spatial-navigation/shell.js\":\"51d4fadaeb6f1af9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/spatial-navigation/surface.js\":\"e2daaa4f1028e326\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/spatial-navigation/walker.js\":\"70e6b8587ce875ed\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-rescheduling/RescheduleToast.js\":\"03f63b1f9ffcae47\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-rescheduling/dataExtension.js\":\"4c45de3f2bcdff49\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-rescheduling/index.js\":\"2194abd47f629116\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-rescheduling/indicator.js\":\"805723d4643dc23a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-rescheduling/moveSrsState.js\":\"42ccef116927b27b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"2a74b6a1c1d08674\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-rescheduling/scheduler.js\":\"87982d07554369d3\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-rescheduling/schema.js\":\"85a42384bc1985a0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"1d96edcfec127296\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-rescheduling/srsClipboard.js\":\"d569a618aa3ec581\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"f7dfd7a0b71b2f50\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/DailyNoteReviewHint.js\":\"3b8526c595348f57\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/DeckPicker.js\":\"23da5c8991381628\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/ReviewControls.js\":\"723fc86a220293dd\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/ReviewDeckRenderer.js\":\"3f5ad7d301823c54\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/ReviewSession.js\":\"1b7654cb854b5f46\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/actions.js\":\"c91486d848f8fe06\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/archive.js\":\"84397a4520af1393\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/dataExtension.js\":\"82dabeb6d1cdb792\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/deck.js\":\"075f802cb034c6aa\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/dueQuery.js\":\"6f226022e2504126\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/gradeDecision.js\":\"36e5b8b6cf69a219\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/index.js\":\"1bdb84a3af68c356\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/keyHints.js\":\"97f1b563c9410ff5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/reviewCardLayout.js\":\"9dfa8883a5234964\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/reviewProgress.js\":\"96c5d0ce2531a775\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/schema.js\":\"f81997d7b3fac41c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/useDueCards.js\":\"2fd39d8d18466877\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/startup-metrics/index.js\":\"128a2cc1395b1a35\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/startup-metrics/record.js\":\"17b33c1fe80b05f6\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/storage-persistence/index.js\":\"df43dc4cf4c19276\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/storage-persistence/persistenceStatus.js\":\"88f551cf13aaf2e3\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/storage-persistence/requestAction.js\":\"b709c483fabd6a8d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/supertags/TypeChipsDecorator.js\":\"0f5adce1b02e4b71\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/supertags/codeMirrorExtensions.js\":\"41c03dcce15004fd\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/supertags/index.js\":\"183ec27748e80b58\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/supertags/typeAutocomplete.js\":\"fd02270eec461dc1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"6080f6e5de5784d8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/swipe-quick-actions/actions.js\":\"56419a26e7df5a6b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/swipe-quick-actions/anchor.js\":\"a19c2da544c7be6a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/swipe-quick-actions/events.js\":\"8683ff357926a84c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/swipe-quick-actions/gestureActions.js\":\"8b90d19ef4b5d50e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/swipe-quick-actions/index.js\":\"d95d8a9bfef885eb\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"e0629009f0f7f8e8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/sync-metrics/collect.js\":\"1e032873950da5f6\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/sync-metrics/index.js\":\"f30d568bbdfd11a8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/sync-metrics/record.js\":\"ae224fe8b5c31687\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/system-status/RejectionDialog.js\":\"fe6cc41ebb58cd35\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/system-status/SystemStatusHeaderItem.js\":\"62a890a26309be92\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/system-status/index.js\":\"773b79129f4cdf25\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/system-status/model.js\":\"a40dd460d55dc2c2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/system-status/queueCounts.js\":\"8c35e0f088fc7f21\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/system-status/rejectedHelpers.js\":\"1498688f3c7aac08\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/system-status/rematerializeAction.js\":\"783eacbd11b7752f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/system-status/useHysteresis.js\":\"d8c82f57df4742be\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/ColumnHeaders.js\":\"189bb7d3a65f836f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/QueryUi.js\":\"752091fa2cc2db6c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/TableLayout.js\":\"74cc28750406d473\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/actions.js\":\"180a0e5c7978e03b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/cellEdits.js\":\"f04bc5b9e21460b9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/childrenViews.js\":\"e862139110654f56\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/columns.js\":\"386b5b62fefa8ea8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/controller.js\":\"0761a4ba3fc03637\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/convert.js\":\"1e282869955d54f7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/dataExtension.js\":\"04cc6decfcebc6c4\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/index.js\":\"1adae757b7db2384\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/keys.js\":\"521e2db5f032fb3b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/model.js\":\"549be90cf8bf3ee4\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/query/QueryText.js\":\"0a14a42acae9a82f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/query/backfill.js\":\"f1bbb3c837e35aed\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/query/completion.js\":\"3ae0cf421824f2fe\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/query/format.js\":\"8a43fa4b9461a2e5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/query/parse.js\":\"0cb29a74a4070e76\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/query/queryValue.js\":\"e3fed4d84e126b18\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/query/registrations.js\":\"986d316d6cf40f32\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/query/source.js\":\"3dc41f484b3f6e6e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/registry.js\":\"87cc63e89347d855\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/rowGutter.js\":\"e1d2c03e061481f7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/rowVerbs.js\":\"45ecbdc20880beb9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/schema.js\":\"57811c1fc9cf7836\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/sort.js\":\"3a90ba2e0e91dd08\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/theme-toggle/effect.js\":\"1313728636f445e2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/theme-toggle/index.js\":\"264d947f8b2cd891\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/theme-toggle/theme.js\":\"76e6e6697720668a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/todo/actions.js\":\"4a04cd7f9594edbb\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/todo/dataExtension.js\":\"377ec424915a3df0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/todo/index.js\":\"b3f799ebac6d56bd\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/todo/schema.js\":\"410795c4a01ff0bc\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/touch-selection/TouchSelectionLayer.js\":\"455ee266e6eb754a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/touch-selection/actions.js\":\"3d278273ea438a4e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/touch-selection/defaultItems.js\":\"a72c872a9b62507a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/touch-selection/facet.js\":\"c2a5008bb3531af0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/touch-selection/holdRecognizer.js\":\"f391fafc11f7b320\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/touch-selection/index.js\":\"929d4a0924b8e2c0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/update-indicator/UpdateIndicator.js\":\"42e83cc717a3cefa\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/update-indicator/index.js\":\"7e50d09c5b69569c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/update-indicator/loadTimes.js\":\"78bf65963bf11922\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/video-player/VideoNotesRenderer.js\":\"91afdd0f2333564d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/video-player/VideoPlayerRenderer.js\":\"ba1630cfffd44cbf\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/video-player/VideoTimeStamp.js\":\"ac9870ff2f55d6fc\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/video-player/actions.js\":\"7082f446e5367360\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/video-player/index.js\":\"c932526b0562bb5f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/video-player/markdown.js\":\"72a596e5e53e48d2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/video-player/notes.js\":\"629d92d4bc8b53c6\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/video-player/registry.js\":\"c09e29c25415ab75\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/video-player/remark-timestamps.js\":\"07642e10532c0428\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/video-player/view.js\":\"0ec03acff4b99769\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/vim-link-hints/LinkHints.js\":\"81c181885eea79a3\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/vim-link-hints/index.js\":\"0b6b16cfffa77aff\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/vim-link-hints/model.js\":\"805c2539a9140806\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/vim-link-hints/settings.js\":\"85694caaf46ed09b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/vim-normal-mode/actions.js\":\"0e30e7f7cbba036b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/vim-normal-mode/index.js\":\"1f5f21a9e7a336f1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/vim-normal-mode/interactions.js\":\"3e17f556dfe8c976\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/workspace-header/index.js\":\"89b2375fe889e281\",\"/knowledge-medium/pr-preview/pr-1948/src/registerServiceWorker.js\":\"6be543b9ec80a07d\",\"/knowledge-medium/pr-preview/pr-1948/src/requestPersistentStorage.js\":\"03baab66b09b578d\",\"/knowledge-medium/pr-preview/pr-1948/src/services/authRequestDeadline.js\":\"5057809a836584f1\",\"/knowledge-medium/pr-preview/pr-1948/src/services/authStorage.js\":\"576da396c232e3df\",\"/knowledge-medium/pr-preview/pr-1948/src/services/powersync.js\":\"ff8ace9b84d70149\",\"/knowledge-medium/pr-preview/pr-1948/src/services/supabase.js\":\"74bd8b7137f960f2\",\"/knowledge-medium/pr-preview/pr-1948/src/services/uploadErrorClassifier.js\":\"c54ee668cebb647e\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/ActiveContexts.js\":\"1847cf5a06fb5837\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/HotkeyReconciler.js\":\"9fc7f931f43878c6\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/WipeLocalDataDialog.js\":\"d2a87fa914ae6e37\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/actionDispatch.js\":\"8f0332cd1f18cc0f\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/actionKeyHints.js\":\"c0a8b8feb3e19b44\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/actionRefItems.js\":\"12828ab75ab022df\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/applyKeybindingOverrides.js\":\"e959971254652cd8\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/blockActions.js\":\"09206290708e5dd3\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/blockMergeGesture.js\":\"c5bf2cee523aaf95\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/canonicalizeChord.js\":\"b5886478f5e37a83\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/defaultContexts.js\":\"49c226206a62e276\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/defaultShortcuts.js\":\"e9c6602493d08a59\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/effectiveActions.js\":\"ba14fa12f71a1378\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/formatChord.js\":\"32e61eef77145a61\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/gestureAction.js\":\"b956c793913094e5\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/gestureBinding.js\":\"f973be01a7fba5ac\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/holdRegistry.js\":\"14ad79546ac3fa29\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/keybindingConflicts.js\":\"9d981d4de926eec1\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/keybindingOverrides.js\":\"73b593eae647e486\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/pointerAction.js\":\"d8de001f49eb2aea\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/resolve.js\":\"091b9c5a1f42fa91\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/runAction.js\":\"2bba79780b5c1276\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/sequenceMatcher.js\":\"56d273e29c963ee6\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/types.js\":\"fdd6d68b2cfcf184\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/useActionContext.js\":\"2cd7f90ef06e07e4\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/useActionDiscovery.js\":\"90dc6b4771071830\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/utils.js\":\"2242917f64b55426\",\"/knowledge-medium/pr-preview/pr-1948/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1948/src/sw/bootStore.js\":\"0e9b3970c001dc6b\",\"/knowledge-medium/pr-preview/pr-1948/src/sw/previewDatabases.js\":\"ce6a57c2d25ab8b2\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/byteTransform.js\":\"541f032a749ce948\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/attachmentCleaner.js\":\"ebae3e170d793eef\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/bundle/attachmentParts.js\":\"57b3c703ad35f647\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/bundle/bundleParts.js\":\"1294c3390a8791c8\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/bundle/bundleRecord.js\":\"bf696d57f3e8ee29\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/bundle/manifest.js\":\"0fe143cba8a25466\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/bundle/takeBundle.js\":\"f4232dbf7d72d27b\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/bundle/verifyBundle.js\":\"38b4a8d731e3e3ba\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/cleaningStage.js\":\"1b173de3bee81615\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/conversionKey.js\":\"f58a2b7fe8275a99\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/conversionServer.js\":\"20d14345edb0c428\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/flip.js\":\"6094b69321cefafb\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/flipAttempts.js\":\"9aeb9cc446a45223\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/pages.js\":\"6d8f823f99994e4b\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/preflight.js\":\"565ab3c816041862\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/reseal.js\":\"2022c0ad9e9999da\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/runConversion.js\":\"800a00881ae4a7ec\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/runLock.js\":\"b9aa50b7a4466be8\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/sealing.js\":\"6a00c50faf7436ff\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/sealingStage.js\":\"22de35185cf36418\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/stage.js\":\"7cc17de05dac19c0\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/verifyReseal.js\":\"63f1e60ce2f3a640\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/crypto/aad.js\":\"81329c548a22ecfd\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/crypto/aead.js\":\"2c4d86d2dc98d63e\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/crypto/base32.js\":\"7eb81a83378bfbdd\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/crypto/base64url.js\":\"934aee6c9e8fa473\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/crypto/binaryEnvelope.js\":\"494519b3b3e79827\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/crypto/byteAead.js\":\"c279e3b99409dcf6\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/crypto/canary.js\":\"0663bb4d7a3fe1be\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/crypto/contentHash.js\":\"c94a83ca929eba27\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/crypto/contentKey.js\":\"45c4b7fdaf845527\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/crypto/derivedIdNamespace.js\":\"8c007b588a7d9110\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/crypto/envelope.js\":\"54caf25778a47117\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/crypto/hex.js\":\"c99245a49941ad9f\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/crypto/sha256Hex.js\":\"e4bf938556201844\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/crypto/workspaceKey.js\":\"e30b18ed1d5fedb6\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/keys/conversionState.js\":\"40dbe115b3227e1a\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/keys/flows/createEncryptedWorkspace.js\":\"8c34d6d7c8002ea5\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/keys/flows/pastedKey.js\":\"b6b8d9c14a5895ec\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"4a1dd252bd00e520\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/keys/flows/upgradeWorkspacePin.js\":\"5bd757387b870382\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/keys/keyStore.js\":\"130f0e2893096544\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/keys/mintWorkspaceKey.js\":\"70f2b4d41e137bd1\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/keys/modePin.js\":\"a441b686e3e99a60\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/keys/openWorkspaceKeys.js\":\"02826d43c7776b58\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/keys/resolveWorkspaceEntry.js\":\"8dd04cf5835adaa3\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/keys/resolver.js\":\"7b06a55fb0f6994c\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/keys/workspaceAccess.js\":\"46a99cb4c90d0ffe\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/transform.js\":\"e69a8319bad35207\",\"/knowledge-medium/pr-preview/pr-1948/src/themeBootDefaults.js\":\"45e798082081f2bf\",\"/knowledge-medium/pr-preview/pr-1948/src/types.js\":\"bf9533cf8368e2cc\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/ClientLocalSettings.js\":\"069435dcf878c9d3\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/abortableSleep.js\":\"03cef3aafa205dc6\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/array.js\":\"6ce9b7c4a1adc51d\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/backlinkAutocomplete.js\":\"473e2ee43c4f5220\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/blockCrumbs.js\":\"b749e050ab96089c\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/blockrefAutocomplete.js\":\"787052ea4ef6372c\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/cadencedIdleJob.js\":\"e59de6e7d6c9a336\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/callbackSet.js\":\"ab9ca89a24768644\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/clientId.js\":\"61db7a7cd23424bf\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/codemirror.js\":\"d5878fffb743d8ac\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/codemirrorCompletion.js\":\"b4c0a9e91b6d3549\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/copy.js\":\"fbc373ee59d05561\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/dailyPage.js\":\"2c3ed6c0f4308e2d\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/dbForensics.js\":\"917f4a9c2445eeda\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/dbForensicsHooks.js\":\"c5c55032bcc2b17d\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/deleteBlockThroughUi.js\":\"9f79cd5502d312fb\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/dialogs.js\":\"abc17243f3d0fc5e\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/dom.js\":\"ab8efad3d9f78ede\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/downloadBlob.js\":\"3ae458e745d40f6b\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/drawnWalk.js\":\"9ab0341210367856\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/exportSqliteDb.js\":\"98279b9d6429d81c\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/fileSystemAccess.js\":\"0ededc4e3da1e497\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/flipSlide.js\":\"7de85752a9ecc6d1\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/fnv1a.js\":\"329d6428691bb5b2\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/formatBytes.js\":\"6ecfe8c539123ebf\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/fuzzyRank.js\":\"984643a331ae0551\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/idbKeyedStore.js\":\"0faa17d6c0c51e28\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/idleCallbackPolyfill.js\":\"d513e882c30beb8c\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/keyboardAwareScroll.js\":\"a29a11833004a810\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/keyboardViewport.js\":\"174271662a71dfd1\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/lastWorkspace.js\":\"d51d0a7fcc4f7148\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/layoutColumns.js\":\"dab06069e62da303\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/layoutSessionDom.js\":\"73462884b399d68d\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/layoutSessionId.js\":\"6db5e88ed1335ecb\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/linkClickGestures.js\":\"2a96892a6e123b00\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/linkTargetAutocomplete.js\":\"fc5db0a8a996da3d\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/localDbCorruption.js\":\"7f069ae33295345f\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/localDbRecovery.js\":\"49675ee93ca09387\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/markdownParser.js\":\"e551522cd9e623f0\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/memoize.js\":\"2fa90a7140e170fd\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/nameFieldCommit.js\":\"5c1c77219b4afcae\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/nameList.js\":\"397b023426a1efec\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/navigation.js\":\"88939cc3b9655b1e\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/omnilinerNamespace.js\":\"8d19ba62b9380fcd\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/opfsPageScan.js\":\"5a6145b05f5b85a4\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/panelClearance.js\":\"5d9c79a24eb2d2c2\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/panelHistory.js\":\"1464a7ac5c7b9a68\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/panelLanes.js\":\"0005f702e2bad676\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/panelLayoutProjection.js\":\"5a1da23f377f33b7\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/panelScrollAnchor.js\":\"f153b18273dad1f8\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/panelUrlFlags.js\":\"51f268669bbb48c8\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/platform.js\":\"e7f4cc7479879c65\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/pluralize.js\":\"7f2512d0062ecda1\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/propertyCreation.js\":\"3c8808ccfa16101c\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/propertyNavigation.js\":\"a9f3920cc25d4cce\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/propertyValueContext.js\":\"1c811428b229db32\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/react.js\":\"878ea969a7044f77\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/relativeDate.js\":\"c684622ae21e750b\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/relativeTime.js\":\"6689e87561ed2af8\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/renderScope.js\":\"4bb76bd9ccda604e\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/resolvedThenable.js\":\"caa1672e67438e92\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/routing.js\":\"9786ea49f2d213bb\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/safeMode.js\":\"45708536abb12520\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/scheduleIdle.js\":\"9dc1a7be2d9f8ccc\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/screenWakeLock.js\":\"148aaba5124d3e0c\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/selection.js\":\"0e3e5e2689b8eef2\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/softKeyboardGrab.js\":\"7d6f5a1ac6b51071\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/startupTimeline.js\":\"a89acd08fe978f69\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/state.js\":\"074e57d78a77be35\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/string.js\":\"7eed0099649f6de8\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/surfaceZoom.js\":\"05289996ac61aeab\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/time.js\":\"34770e2ca24d81f7\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/toast.js\":\"354f5b7dbfaff40a\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/toggleStore.js\":\"3d019400d6478cb8\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/untilStopped.js\":\"bee7a0b7738e4d74\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/userActivity.js\":\"2a5766342d0f2a91\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/viewTransition.js\":\"844f30d06172643a\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/viewport.js\":\"07a1b8767bf304bd\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/webLock.js\":\"3c04ce8c202a470d\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/workspaceRecovery.js\":\"27c36a1494b27397\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/workspaceSnapshotStore.js\":\"41e9a8aeb3dd8499\",\"/knowledge-medium/pr-preview/pr-1948/src/vendor/react-compiler-runtime.js\":\"10718b3809acd4e0\",\"/knowledge-medium/pr-preview/pr-1948/src/vendor/react-dom-client.js\":\"4a1a77666c641247\",\"/knowledge-medium/pr-preview/pr-1948/src/vendor/react-dom-server-edge.js\":\"0da432e889e4d2d7\",\"/knowledge-medium/pr-preview/pr-1948/src/vendor/react-dom-server.js\":\"cebd9971df6047f7\",\"/knowledge-medium/pr-preview/pr-1948/src/vendor/react-dom-static-edge.js\":\"65316a2e1800cab5\",\"/knowledge-medium/pr-preview/pr-1948/src/vendor/react-dom-static.js\":\"0975788be988181e\",\"/knowledge-medium/pr-preview/pr-1948/src/vendor/react-dom-test-utils.js\":\"466d9577c66a8512\",\"/knowledge-medium/pr-preview/pr-1948/src/vendor/react-dom.js\":\"38b5062719226c27\",\"/knowledge-medium/pr-preview/pr-1948/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1948/src/vendor/react-jsx-runtime.js\":\"d6ce19e13ebd4f0a\",\"/knowledge-medium/pr-preview/pr-1948/src/vendor/react.js\":\"852668675260d1e8\",\"/knowledge-medium/pr-preview/pr-1948/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1948/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1948/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

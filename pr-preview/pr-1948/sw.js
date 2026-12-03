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
		buildId: "f6997cd83788-b62450fe",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1948/\":\"126e71b79edcc92e\",\"/knowledge-medium/pr-preview/pr-1948/index.html\":\"126e71b79edcc92e\",\"/knowledge-medium/pr-preview/pr-1948/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1948/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1948/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1948/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1948/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1948/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1948/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1948/assets/FacadeVFS-VCA1OTY_.js\":\"9aa50ff9b1c89ceb\",\"/knowledge-medium/pr-preview/pr-1948/assets/OPFSCoopSyncVFS-wXfRfJiR.js\":\"ebf2b4b9fc229483\",\"/knowledge-medium/pr-preview/pr-1948/assets/OPFSWriteAheadVFS-daz4XkKU.js\":\"2a964b602bde6f3a\",\"/knowledge-medium/pr-preview/pr-1948/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1948/assets/wa-sqlite-DME37KNx.js\":\"11d5c5fb85f067b9\",\"/knowledge-medium/pr-preview/pr-1948/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1948/assets/wa-sqlite-async-BGnWS61d.js\":\"abbd9a4980c63921\",\"/knowledge-medium/pr-preview/pr-1948/assets/worker-Dcbb5Nc9.js\":\"18bb9f59b5c800bd\",\"/knowledge-medium/pr-preview/pr-1948/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1948/chunks/app-B3nQu4mW.js\":\"f21b00159d136188\",\"/knowledge-medium/pr-preview/pr-1948/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1948/index.js\":\"f290d5729ebc0470\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1948/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1948/assets/AccessHandlePoolVFS-AteUvixD.js\":\"fb74b07cb234677f\",\"/knowledge-medium/pr-preview/pr-1948/assets/IDBBatchAtomicVFS-DfokIPi9.js\":\"14aab5ff5f81a311\",\"/knowledge-medium/pr-preview/pr-1948/assets/MemoryVFS-CHa1wC0P.js\":\"dfe541e3b6f1c050\",\"/knowledge-medium/pr-preview/pr-1948/assets/SimpleOpfsFileSystem-C9cnXuQ4.js\":\"965c08c812004997\",\"/knowledge-medium/pr-preview/pr-1948/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1948/assets/mc-wa-sqlite-D-NsLoIs.js\":\"5a21e1c879e29288\",\"/knowledge-medium/pr-preview/pr-1948/assets/mc-wa-sqlite-async-Drb7CtT1.js\":\"05bdc42f9d876abe\",\"/knowledge-medium/pr-preview/pr-1948/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1948/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1948/chunks/AccessHandlePoolVFS-D2-oPskh.js\":\"4e42a366bbae77da\",\"/knowledge-medium/pr-preview/pr-1948/chunks/FacadeVFS-Cc-VX6cw.js\":\"6b73bbdf2ebcce08\",\"/knowledge-medium/pr-preview/pr-1948/chunks/IDBBatchAtomicVFS-DRm3WH0o.js\":\"5935122aceba79c4\",\"/knowledge-medium/pr-preview/pr-1948/chunks/MemoryVFS-DofeyrLN.js\":\"97974da91cb8b241\",\"/knowledge-medium/pr-preview/pr-1948/chunks/OPFSCoopSyncVFS-BFQIpVfg.js\":\"5f02a576283002a0\",\"/knowledge-medium/pr-preview/pr-1948/chunks/OPFSWriteAheadVFS-CrKAk9ck.js\":\"eff24b6ec3571211\",\"/knowledge-medium/pr-preview/pr-1948/chunks/Preview-q6l0qk2k.js\":\"1629ddf29515771f\",\"/knowledge-medium/pr-preview/pr-1948/chunks/SimpleOpfsFileSystem-DBQq3OUG.js\":\"c882beecd603aa8c\",\"/knowledge-medium/pr-preview/pr-1948/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1948/chunks/card-BG3u6vbO.js\":\"0bdf4a7d4a72e555\",\"/knowledge-medium/pr-preview/pr-1948/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1948/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1948/chunks/dist-BHdezpOz.js\":\"c6e3da54d102d9a6\",\"/knowledge-medium/pr-preview/pr-1948/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1948/chunks/freezeExtensionImports-DxFpGXAi.js\":\"4a3ec74d1afafbd8\",\"/knowledge-medium/pr-preview/pr-1948/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1948/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1948/chunks/mc-wa-sqlite-DkOOp3yd.js\":\"bc406d02cbff7332\",\"/knowledge-medium/pr-preview/pr-1948/chunks/mc-wa-sqlite-async-Bo8rEKvf.js\":\"5b2ef1cd817055ae\",\"/knowledge-medium/pr-preview/pr-1948/chunks/react-BHW8f3MP.js\":\"589a22c2ca940b5a\",\"/knowledge-medium/pr-preview/pr-1948/chunks/react-BJVy00XR.js\":\"3686187e3c34e2a7\",\"/knowledge-medium/pr-preview/pr-1948/chunks/react-BYttz2W1.js\":\"23da884327b2b4d5\",\"/knowledge-medium/pr-preview/pr-1948/chunks/react-BmE_NP7z.js\":\"61a0663f3c7de18f\",\"/knowledge-medium/pr-preview/pr-1948/chunks/react-CrG2A8y0.js\":\"fd0817da92ec55c3\",\"/knowledge-medium/pr-preview/pr-1948/chunks/react-D2XZe6Cn.js\":\"f79f4ad0e8c1523a\",\"/knowledge-medium/pr-preview/pr-1948/chunks/react-DXxnRQ8m.js\":\"8dc9b69534b7d1b8\",\"/knowledge-medium/pr-preview/pr-1948/chunks/react-RCXjXYKl.js\":\"08634796863c85e7\",\"/knowledge-medium/pr-preview/pr-1948/chunks/react-dom-server-legacy.browser.production-Be1OksVI.js\":\"d82e838d78a36f9a\",\"/knowledge-medium/pr-preview/pr-1948/chunks/react-dom-server.browser.production-HubS3RnO.js\":\"b9dbaf3f355f80a3\",\"/knowledge-medium/pr-preview/pr-1948/chunks/react-dom-server.edge.production-0UW-2JBn.js\":\"83c32dc5d121575b\",\"/knowledge-medium/pr-preview/pr-1948/chunks/server.browser-HRUkVWo0.js\":\"c7e7901e4e5fc609\",\"/knowledge-medium/pr-preview/pr-1948/chunks/textarea-D1x1147I.js\":\"be01427b280d68fa\",\"/knowledge-medium/pr-preview/pr-1948/chunks/ui-B8fFi_SI.js\":\"ad127860b8ea8ce5\",\"/knowledge-medium/pr-preview/pr-1948/chunks/wa-sqlite-CAnYp9Rw.js\":\"1a1ad6a5da195c80\",\"/knowledge-medium/pr-preview/pr-1948/chunks/wa-sqlite-async-BDbrTaj_.js\":\"05e9ca79c67683ba\",\"/knowledge-medium/pr-preview/pr-1948/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1948/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1948/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1948/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1948/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1948/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1948/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1948/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1948/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1948/src/App.js\":\"f18dea9512862404\",\"/knowledge-medium/pr-preview/pr-1948/src/appUpdate.js\":\"0031414f516dab75\",\"/knowledge-medium/pr-preview/pr-1948/src/appVersion.js\":\"5141e6570ba2d931\",\"/knowledge-medium/pr-preview/pr-1948/src/bootstrap/initialLayout.js\":\"204980273e58f971\",\"/knowledge-medium/pr-preview/pr-1948/src/bootstrap/openWorkspaceData.js\":\"764fbcbc811b2ab7\",\"/knowledge-medium/pr-preview/pr-1948/src/bootstrap/resolveWorkspace.js\":\"7909afc8f53fc22d\",\"/knowledge-medium/pr-preview/pr-1948/src/bootstrap/workspaceBootstrap.js\":\"8c775574f57e9cd3\",\"/knowledge-medium/pr-preview/pr-1948/src/components/BlockComponent.js\":\"ef71c3229be1f84a\",\"/knowledge-medium/pr-preview/pr-1948/src/components/BlockCrumbs.js\":\"c9ab880ea5b7960a\",\"/knowledge-medium/pr-preview/pr-1948/src/components/BlockEditor.js\":\"3a834cfb1b4d5f18\",\"/knowledge-medium/pr-preview/pr-1948/src/components/BlockLoadingPlaceholder.js\":\"4f8b2d50498cc530\",\"/knowledge-medium/pr-preview/pr-1948/src/components/BlockProperties.js\":\"15386445dcd7e2fe\",\"/knowledge-medium/pr-preview/pr-1948/src/components/BlockSearchPicker.js\":\"cd29612ed32d7253\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ConfirmBulkDeleteDialog.js\":\"32dfe760623b35b8\",\"/knowledge-medium/pr-preview/pr-1948/src/components/DividerHandle.js\":\"53784c2b63ee3993\",\"/knowledge-medium/pr-preview/pr-1948/src/components/DraftEditor.js\":\"d17cc0b2e9047c5f\",\"/knowledge-medium/pr-preview/pr-1948/src/components/GutterPill.js\":\"28de01e9dc8cdaf9\",\"/knowledge-medium/pr-preview/pr-1948/src/components/Header.js\":\"5b63c662ffbf69a8\",\"/knowledge-medium/pr-preview/pr-1948/src/components/LazyBlockComponent.js\":\"853435550aa7770e\",\"/knowledge-medium/pr-preview/pr-1948/src/components/Login.js\":\"21322c226e07149c\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ZoomableSurface.js\":\"699e6d1e36a516db\",\"/knowledge-medium/pr-preview/pr-1948/src/components/editModeKeepalive.js\":\"5616ebedb6e8448f\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyDisplay/PropertyDisplayScope.js\":\"fed7ce7269b73e62\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"7d3db773d8e0891a\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyEditors/RefPropertyEditor.js\":\"a72c45d05966baa2\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyEditors/RefTargetTypePicker.js\":\"ce89da634e23966c\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyEditors/SelectPropertyEditor.js\":\"2a254e33b9815bdf\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyEditors/TypesPropertyEditor.js\":\"272bab54ba650081\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyEditors/defaults.js\":\"0f2f0b6683657cbb\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyEditors/kernelValuePresets.js\":\"54712b1aa3a008db\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyEditors/selectablePresets.js\":\"f70ccdfb7888b6f8\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyEditors/typesPropertyUi.js\":\"cf61f413cfff780b\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyPanel/AddPropertyForm.js\":\"e911f7384c7af1b7\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyPanel/PropertyPicker.js\":\"e569d4335d9259d6\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyPanel/PropertyRow.js\":\"6f095178209438cc\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyPanel/Rows.js\":\"734f26fcb788626d\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyPanel/actions.js\":\"6ab8739bed73b9db\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyPanel/declarationOnly.js\":\"a2bb28ef958010bc\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyPanel/layout.js\":\"2f3f936b9c2e7f5b\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyPanel/model.js\":\"fe11a4442774b4bc\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyPanel/shapeUi.js\":\"1aaac9c39b62f766\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyPanel/shapes.js\":\"abd73bd0324af756\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyPanel/usePropertyEditingActivation.js\":\"5722a369360a2c85\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyPanel/visibility.js\":\"44505491723bb8c0\",\"/knowledge-medium/pr-preview/pr-1948/src/components/propertyPanelSections.js\":\"7eb5c061c0b28b2d\",\"/knowledge-medium/pr-preview/pr-1948/src/components/references/BlockEmbed.js\":\"6b83929ff12aec2d\",\"/knowledge-medium/pr-preview/pr-1948/src/components/references/BlockLink.js\":\"bc1214750e2bc9c7\",\"/knowledge-medium/pr-preview/pr-1948/src/components/references/BlockRef.js\":\"9b49ccdec2da9057\",\"/knowledge-medium/pr-preview/pr-1948/src/components/references/CompactReferenceLink.js\":\"c6e42923afac1278\",\"/knowledge-medium/pr-preview/pr-1948/src/components/references/ReferenceLink.js\":\"4894cb269655546c\",\"/knowledge-medium/pr-preview/pr-1948/src/components/references/cycleGuard.js\":\"bf8621d61568ee12\",\"/knowledge-medium/pr-preview/pr-1948/src/components/references/cycleGuardContext.js\":\"91fd7833a2061187\",\"/knowledge-medium/pr-preview/pr-1948/src/components/references/linkInteraction.js\":\"f59a2641391ac34c\",\"/knowledge-medium/pr-preview/pr-1948/src/components/references/referenceLayout.js\":\"451dea17246dcec1\",\"/knowledge-medium/pr-preview/pr-1948/src/components/references/useBlockRefAncestors.js\":\"bd4d3445d7de8fe4\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/BlockGutter.js\":\"8e324357753cc246\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/BlockInfoDialog.js\":\"610031016587f76a\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/BlockReadText.js\":\"ba26b84aa020afa2\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/BlockTypeBlockRenderer.js\":\"d80cc8f20b4ea60c\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/BulletHoverCard.js\":\"46a5b51a714d2a5c\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/CodeMirrorContentRenderer.js\":\"b2f3c1351bfcb653\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"406338e22888d24f\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/ColumnResizeHandles.js\":\"906911cbbde026af\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"41cfbfb36c99796e\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/DefaultBlockRenderer.js\":\"346afd186f767708\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/LayoutRenderer.js\":\"6595494fe488fdaa\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/MarkdownContentRenderer.js\":\"b99c4857971f2a90\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/MissingDataRenderer.js\":\"7b9dde173aa822c9\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/PanelRenderer.js\":\"09d6f38621a5eaee\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/PropertySchemaBlockRenderer.js\":\"7c58e971d3976283\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/TopLevelRenderer.js\":\"010eeef193bd075c\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/blockGutterMode.js\":\"1d049114283adf53\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/blockTitleText.js\":\"2d5290ba8134a622\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/fieldCreationKeydown.js\":\"3a752048c5188fda\",\"/knowledge-medium/pr-preview/pr-1948/src/components/renderer/layoutRootContext.js\":\"309313736fee052b\",\"/knowledge-medium/pr-preview/pr-1948/src/components/typeChip/TypeChip.js\":\"4341752b44ed1b8d\",\"/knowledge-medium/pr-preview/pr-1948/src/components/typeChip/chipStyle.js\":\"75c1e08abed8e050\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/anchored-floating.js\":\"d9e9cd1140a5a63d\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/button.js\":\"2df3a48b5ada0bdb\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/card.js\":\"193693e45f5fce7c\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/checkbox.js\":\"2f392389797f345c\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/collapsible.js\":\"e5ddd70399fb22e4\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/command.js\":\"585618e6a1210a05\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/context-menu.js\":\"218a106cb64e7bb9\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/dialog.js\":\"c2df22b96f7913a2\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/dropdown-menu.js\":\"8f6d32bc2a66c495\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/floating-listbox.js\":\"fa3b4dc9c2a49700\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/index.js\":\"58082da7f74ed6a3\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/input.js\":\"11791cafa35fcf55\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/kbd.js\":\"fc65132a0ad0a903\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/label.js\":\"0773003a80a3a471\",\"/knowledge-medium/pr-preview/pr-1948/src/components/ui/textarea.js\":\"7643e12e08c38bda\",\"/knowledge-medium/pr-preview/pr-1948/src/components/useEditModeYieldKeepalive.js\":\"59965f6b8d47f719\",\"/knowledge-medium/pr-preview/pr-1948/src/components/util/BootFallback.js\":\"af3d75162647c0d3\",\"/knowledge-medium/pr-preview/pr-1948/src/components/util/FocusedRowLazyMount.js\":\"73f2c6c3b61be791\",\"/knowledge-medium/pr-preview/pr-1948/src/components/util/LazyViewportMount.js\":\"5ccd2906897d0af7\",\"/knowledge-medium/pr-preview/pr-1948/src/components/util/LocalDbCorruptionFallback.js\":\"036e1e3d4874765f\",\"/knowledge-medium/pr-preview/pr-1948/src/components/util/error.js\":\"78e3f3dc0001d9ca\",\"/knowledge-medium/pr-preview/pr-1948/src/components/util/lazyMountRegistry.js\":\"b860314950a337da\",\"/knowledge-medium/pr-preview/pr-1948/src/components/util/suspense.js\":\"cdec81fdd8186530\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/CreateWorkspaceDialog.js\":\"976d7199045c93a8\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/PendingInvitations.js\":\"c467fa44692c30ca\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/SyncProgress.js\":\"c1d5e81d001e8f51\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/UnlockProgress.js\":\"9f908da61ca5dead\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/WorkspaceKeyGate.js\":\"4c68df53bf21b744\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/WorkspaceSettingsDialog.js\":\"c7675e8cc0a63475\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/WorkspaceSwitcher.js\":\"c86e31f76b99a4e8\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/WorkspaceSyncGate.js\":\"7dda33a5ec4b87f1\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/conversion/ConversionFlow.js\":\"e438bf967faff7a0\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/conversion/ConversionFlowHost.js\":\"d5e4d38808a93979\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/conversion/EncryptionSection.js\":\"bde295ce9c24fa41\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/conversion/attachmentPrompts.js\":\"9e2b14d4cd79bde5\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/conversion/bundleFolderPrompts.js\":\"a0c3ac79185c5a7f\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/conversion/conversionFlowDeps.js\":\"58fee4ec19de1585\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/conversion/conversionFlowStore.js\":\"bdf8ad66afcc829f\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/conversion/flowUi.js\":\"b7115741a48972b0\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/conversion/useConversionRun.js\":\"6fc8124a7d3ded9f\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/keyUi.js\":\"8425e080f7b5ce14\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/useCloseOnKeyLoss.js\":\"ff1d1f5a9ce0bd2d\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/useCloseOnServerE2ee.js\":\"e66dfa9b66f8d30d\",\"/knowledge-medium/pr-preview/pr-1948/src/components/workspace/workspaceUnlocked.js\":\"648797641991af1c\",\"/knowledge-medium/pr-preview/pr-1948/src/context/backgroundSubtree.js\":\"a017e9f3da683b7b\",\"/knowledge-medium/pr-preview/pr-1948/src/context/block.js\":\"32fd04615bd009c6\",\"/knowledge-medium/pr-preview/pr-1948/src/context/layoutWsContext.js\":\"8258daaebaa696ba\",\"/knowledge-medium/pr-preview/pr-1948/src/context/propertyDisplay.js\":\"b9b5e64bf52bc4f6\",\"/knowledge-medium/pr-preview/pr-1948/src/context/repo.js\":\"7ef63fbab004c8af\",\"/knowledge-medium/pr-preview/pr-1948/src/data/aliasClaim.js\":\"44e17161dfe30ede\",\"/knowledge-medium/pr-preview/pr-1948/src/data/aliasSeatNamespace.js\":\"47f5c0b8eddeb0d9\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/blockData.js\":\"66d5eac6a14e64ee\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/blockType.js\":\"bb8447a95281d287\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/changeScope.js\":\"75aa164bafe7982c\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/codecs.js\":\"6e32ac670c7cbd28\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/derivedData.js\":\"23b6ca29f83dd1a7\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/errors.js\":\"16c039a1a033ca66\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/events.js\":\"38c3fe0baf49eef3\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/handle.js\":\"aef0c895f488c5c8\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/index.js\":\"f49072d73dea2e66\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/mutator.js\":\"90e664eaf197574d\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/processor.js\":\"78cf78d632a430b9\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/propertySchema.js\":\"7b34a90d27a19188\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/query.js\":\"307bd605fcfd7012\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/sameTxProcessor.js\":\"8eff271b5691f98b\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/schema.js\":\"aef0c895f488c5c8\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/tx.js\":\"aef0c895f488c5c8\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/typedBlockQuery.js\":\"d69c8b0bde70b6e3\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/user.js\":\"6864be770b4f90a9\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/valuePresetCore.js\":\"2f61d8c27719eed6\",\"/knowledge-medium/pr-preview/pr-1948/src/data/api/valuePresets.js\":\"4c950beda3e9cf56\",\"/knowledge-medium/pr-preview/pr-1948/src/data/attachmentCleanerIOVerb.js\":\"1a7c8eaa4ac28b54\",\"/knowledge-medium/pr-preview/pr-1948/src/data/block.js\":\"f29c78c81f1d04ef\",\"/knowledge-medium/pr-preview/pr-1948/src/data/blockCache.js\":\"3666fd8d1dacd9b3\",\"/knowledge-medium/pr-preview/pr-1948/src/data/blockId.js\":\"b00b49a6397a7029\",\"/knowledge-medium/pr-preview/pr-1948/src/data/blockLiveness.js\":\"a6a7dfff39456840\",\"/knowledge-medium/pr-preview/pr-1948/src/data/blockMerge.js\":\"9fe2dba6935287b0\",\"/knowledge-medium/pr-preview/pr-1948/src/data/blockSchema.js\":\"05c662762fd54658\",\"/knowledge-medium/pr-preview/pr-1948/src/data/blockTypeLookup.js\":\"0d3e33efb33146be\",\"/knowledge-medium/pr-preview/pr-1948/src/data/blockTypes.js\":\"29ed45a70eb16d0c\",\"/knowledge-medium/pr-preview/pr-1948/src/data/childrenView.js\":\"cc2c9242d95b82b8\",\"/knowledge-medium/pr-preview/pr-1948/src/data/clientContext.js\":\"515cebcf3328d481\",\"/knowledge-medium/pr-preview/pr-1948/src/data/dbFileSiblings.js\":\"a3b7bf7d19dd9aaf\",\"/knowledge-medium/pr-preview/pr-1948/src/data/definitionSeeds.js\":\"f26bfc6ca2022ec1\",\"/knowledge-medium/pr-preview/pr-1948/src/data/derivedIds.js\":\"d95ac940f5a46d5c\",\"/knowledge-medium/pr-preview/pr-1948/src/data/drawnSubtree.js\":\"656c0344f9b514c3\",\"/knowledge-medium/pr-preview/pr-1948/src/data/facetBridge.js\":\"b32c0a55beaf5bea\",\"/knowledge-medium/pr-preview/pr-1948/src/data/facets.js\":\"496efa82a0216b19\",\"/knowledge-medium/pr-preview/pr-1948/src/data/globalState.js\":\"bece60f2f3e0e423\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/aliasClaimRederiveProcessor.js\":\"df4fcc7921f481f4\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/ancestorBatch.js\":\"df4be3db86215b87\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/blockTypeTypeifyProcessor.js\":\"fa54cf649a447f68\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/clientSchema.js\":\"e005564e962ad099\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/commitPipeline.js\":\"92124311aa4ca369\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/devAssertions.js\":\"04fb6bf46c553bab\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/firstSync.js\":\"bb374264db7d17d5\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/freshInitialLoad.js\":\"30811f4f09fdbee7\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/graphBackfillClaim.js\":\"ad3621952a87c98b\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/handleStore.js\":\"3c375f825669c3fb\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/idleMarkerJobs.js\":\"c44c6b5553cf104a\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/initialDownload.js\":\"1ebf78cea1ed7489\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/initializeClientDatabase.js\":\"4db145d1c4ea3d15\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/jsonCanonical.js\":\"47aa7dcda4fc8783\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/kernelInvalidation.js\":\"ddfec5b0f9d63eb9\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/kernelProcessors.js\":\"307f7f8d61dd680d\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/kernelQueries.js\":\"156aeec64cf0001d\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/mergeTypeMembershipProcessor.js\":\"7307c55a10a84e7e\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/normalizeReferencesProcessor.js\":\"fc83222eddb7dba3\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/poolInstrumentation.js\":\"a63b96007e90b15f\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/processorRunner.js\":\"991ccc6d3f9d4ae0\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/propertyCellBackfill.js\":\"34cb6ae74e7bef11\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/propertyChildMint.js\":\"81d272fd9238be00\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/propertyChildrenProcessor.js\":\"fe7b6cb3d2a70dde\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/propertyDefinitionChangeProcessor.js\":\"1c1d093f35151c79\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/propertyDefinitionSynthesis.js\":\"cdb02c00180620e4\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/propertyKeyScan.js\":\"081ac3f2a01a546c\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/propertySchemaResolution.js\":\"588511d59e5dd47e\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/propertyValueEdits.js\":\"7c2251f825fa4dad\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/raiseProtocol.js\":\"2939aa02d9b32023\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/readBatch.js\":\"117c6e82d12a9577\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/refProjection.js\":\"831fbc321a390e68\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/referenceTargetLookups.js\":\"3d702ff9cd4f40fa\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/referenceTargetProcessor.js\":\"0d6d9d3c80e9cfd6\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/replayMerge.js\":\"6599d7d452b643df\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/sqlBinds.js\":\"482dafa2a5ea4e49\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"d6913750934654b6\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/syncObserver/arrivalProcessors.js\":\"0b5c7d903cd9a9e2\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/syncObserver/invalidate.js\":\"dce09007e7121b9b\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/syncObserver/materialize.js\":\"152c339c3be2c61b\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/syncObserver/observer.js\":\"cb7925895fdac1e7\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/syncObserver/reconcile.js\":\"31365918e4696575\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/timingMetrics.js\":\"76fbb0c0876f2117\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/treeQueries.js\":\"42d1db0226f10492\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/txEngine.js\":\"87918e6e2c3dcb96\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/txSnapshots.js\":\"332ae85781569d6f\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/typedBlockQuery.js\":\"c448bd12943493fb\",\"/knowledge-medium/pr-preview/pr-1948/src/data/internals/undoManager.js\":\"6dd1f1512eb69fc9\",\"/knowledge-medium/pr-preview/pr-1948/src/data/invalidation.js\":\"676b7a365c63f99d\",\"/knowledge-medium/pr-preview/pr-1948/src/data/kernelDataExtension.js\":\"f8f45940ff985698\",\"/knowledge-medium/pr-preview/pr-1948/src/data/kernelPage.js\":\"5ab1bab067af30fe\",\"/knowledge-medium/pr-preview/pr-1948/src/data/kernelValuePresetCores.js\":\"651dc596b90aa302\",\"/knowledge-medium/pr-preview/pr-1948/src/data/localDbCorruptionSignal.js\":\"dd6f7254196ab929\",\"/knowledge-medium/pr-preview/pr-1948/src/data/localDbStorage.js\":\"8c81ddafcfb9134d\",\"/knowledge-medium/pr-preview/pr-1948/src/data/localDbVfs.js\":\"c343cc3e71e9f51a\",\"/knowledge-medium/pr-preview/pr-1948/src/data/localSchema.js\":\"13a4298096905542\",\"/knowledge-medium/pr-preview/pr-1948/src/data/maintenance.js\":\"27394d99ad7e9969\",\"/knowledge-medium/pr-preview/pr-1948/src/data/mergeProperties.js\":\"28380ae6c451ec89\",\"/knowledge-medium/pr-preview/pr-1948/src/data/metricsConsoleHook.js\":\"76536a345e5f4e3b\",\"/knowledge-medium/pr-preview/pr-1948/src/data/migrationsPage.js\":\"57c32f6e77d07d70\",\"/knowledge-medium/pr-preview/pr-1948/src/data/mutators.js\":\"44519ae13cde4417\",\"/knowledge-medium/pr-preview/pr-1948/src/data/orderKey.js\":\"32969ed6e3b20d09\",\"/knowledge-medium/pr-preview/pr-1948/src/data/orderKeyPlacement.js\":\"695b1687e2e2f333\",\"/knowledge-medium/pr-preview/pr-1948/src/data/outlineSurface.js\":\"bf3cd9d7ae34b626\",\"/knowledge-medium/pr-preview/pr-1948/src/data/pendingEditorContent.js\":\"735556ea963dcd2d\",\"/knowledge-medium/pr-preview/pr-1948/src/data/pendingUploadsSql.js\":\"95d777005bb34271\",\"/knowledge-medium/pr-preview/pr-1948/src/data/pluginStateExtensions.js\":\"00b3484ccc38d834\",\"/knowledge-medium/pr-preview/pr-1948/src/data/powerSyncLogger.js\":\"b50ea0a3684f6f72\",\"/knowledge-medium/pr-preview/pr-1948/src/data/projectorRuntime.js\":\"973724d2e81ae428\",\"/knowledge-medium/pr-preview/pr-1948/src/data/properties.js\":\"371cbb000257370b\",\"/knowledge-medium/pr-preview/pr-1948/src/data/propertiesPage.js\":\"df701b61c1a69ddb\",\"/knowledge-medium/pr-preview/pr-1948/src/data/propertyChildren.js\":\"ffbf3067961c671b\",\"/knowledge-medium/pr-preview/pr-1948/src/data/propertyDefinitionFanout.js\":\"e2cf046b5be7e8cd\",\"/knowledge-medium/pr-preview/pr-1948/src/data/propertyDefinitionMetadata.js\":\"1b7bfa59c675d224\",\"/knowledge-medium/pr-preview/pr-1948/src/data/propertyDefinitionRegistry.js\":\"09c23f4183342df5\",\"/knowledge-medium/pr-preview/pr-1948/src/data/propertyDisplayMode.js\":\"c8836818601fe764\",\"/knowledge-medium/pr-preview/pr-1948/src/data/propertyRowCreation.js\":\"7aeae6c60cadb285\",\"/knowledge-medium/pr-preview/pr-1948/src/data/propertySchemaCreation.js\":\"a897a32d26134dc9\",\"/knowledge-medium/pr-preview/pr-1948/src/data/propertySeeds.js\":\"163de1d33ffb9506\",\"/knowledge-medium/pr-preview/pr-1948/src/data/recentsPage.js\":\"3a50a5472c8368ef\",\"/knowledge-medium/pr-preview/pr-1948/src/data/refTargetComparableProperty.js\":\"fd6d3f097dacfb4d\",\"/knowledge-medium/pr-preview/pr-1948/src/data/referenceBlock.js\":\"14f19702c977e9b4\",\"/knowledge-medium/pr-preview/pr-1948/src/data/rejectedUploads.js\":\"3405886b8b275dd8\",\"/knowledge-medium/pr-preview/pr-1948/src/data/releasePowerSyncConnection.js\":\"9223ad4222081175\",\"/knowledge-medium/pr-preview/pr-1948/src/data/repo.js\":\"2e12a5b6b99aa9b3\",\"/knowledge-medium/pr-preview/pr-1948/src/data/repoProvider.js\":\"b601706045e72d30\",\"/knowledge-medium/pr-preview/pr-1948/src/data/rowProperty.js\":\"ff4e91e88d5fdbe0\",\"/knowledge-medium/pr-preview/pr-1948/src/data/searchFilter.js\":\"91e543b988f4c0cb\",\"/knowledge-medium/pr-preview/pr-1948/src/data/seedIdentityLedger.js\":\"d2a5388e3aa1590b\",\"/knowledge-medium/pr-preview/pr-1948/src/data/stateBlocks.js\":\"5a35e0cb0f8d96f5\",\"/knowledge-medium/pr-preview/pr-1948/src/data/structuralEditPolicy.js\":\"92526e10d2ac9b3b\",\"/knowledge-medium/pr-preview/pr-1948/src/data/structuralInsert.js\":\"f9f0dc6e4d1b1779\",\"/knowledge-medium/pr-preview/pr-1948/src/data/subtreeDelete.js\":\"d82750e73ffc0ad2\",\"/knowledge-medium/pr-preview/pr-1948/src/data/syncStreamLock.js\":\"2f75bb1a87c72d2a\",\"/knowledge-medium/pr-preview/pr-1948/src/data/syncedTableSqlRecognizer.js\":\"86c07f20a563b545\",\"/knowledge-medium/pr-preview/pr-1948/src/data/syncedTableWriteGuard.js\":\"aa83fec743536c78\",\"/knowledge-medium/pr-preview/pr-1948/src/data/targets.js\":\"eb9b9f5466659499\",\"/knowledge-medium/pr-preview/pr-1948/src/data/typeColors.js\":\"c7b964aa150d898c\",\"/knowledge-medium/pr-preview/pr-1948/src/data/typeDefinitionMetadata.js\":\"65471c6582b8d362\",\"/knowledge-medium/pr-preview/pr-1948/src/data/typeDefinitionRegistry.js\":\"7e8a343bed2339ca\",\"/knowledge-medium/pr-preview/pr-1948/src/data/typeExtraction.js\":\"33efd10806774c42\",\"/knowledge-medium/pr-preview/pr-1948/src/data/typeInitialValues.js\":\"9f780069fcd5048f\",\"/knowledge-medium/pr-preview/pr-1948/src/data/typePropertyGroups.js\":\"c71e9ce3fb40767e\",\"/knowledge-medium/pr-preview/pr-1948/src/data/typeSeeds.js\":\"68232f257c991b96\",\"/knowledge-medium/pr-preview/pr-1948/src/data/typeTagger.js\":\"1bdc2e544d5f4923\",\"/knowledge-medium/pr-preview/pr-1948/src/data/typedRecords.js\":\"d3ffb3f15202cd67\",\"/knowledge-medium/pr-preview/pr-1948/src/data/typesPage.js\":\"548726ee66a30860\",\"/knowledge-medium/pr-preview/pr-1948/src/data/userPrefs.js\":\"3423491d8167dc73\",\"/knowledge-medium/pr-preview/pr-1948/src/data/userSchemasService.js\":\"10bd2bebf7d478c9\",\"/knowledge-medium/pr-preview/pr-1948/src/data/userTypesService.js\":\"b30596c6d17b7740\",\"/knowledge-medium/pr-preview/pr-1948/src/data/valuePresetRegistry.js\":\"1115449aa9e8c596\",\"/knowledge-medium/pr-preview/pr-1948/src/data/visibleChildren.js\":\"2784a2fb9b01625e\",\"/knowledge-medium/pr-preview/pr-1948/src/data/workspaceConversion.js\":\"96a28d8636dd03b2\",\"/knowledge-medium/pr-preview/pr-1948/src/data/workspaceFirstSync.js\":\"424a1f01cafc5380\",\"/knowledge-medium/pr-preview/pr-1948/src/data/workspaceIdNamespace.js\":\"a79a203ebb9c8542\",\"/knowledge-medium/pr-preview/pr-1948/src/data/workspaceSchema.js\":\"6e6e9f4cb31ff563\",\"/knowledge-medium/pr-preview/pr-1948/src/data/workspaces.js\":\"51e9b1f2001157f5\",\"/knowledge-medium/pr-preview/pr-1948/src/data/writeAheadLog.js\":\"db8c3bde03e20d31\",\"/knowledge-medium/pr-preview/pr-1948/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1948/src/editor/BlockPasteShellDecorator.js\":\"087d9e8467afb45f\",\"/knowledge-medium/pr-preview/pr-1948/src/editor/atTrigger.js\":\"518646fad28a18b3\",\"/knowledge-medium/pr-preview/pr-1948/src/editor/autocomplete.js\":\"e99523979b5651e9\",\"/knowledge-medium/pr-preview/pr-1948/src/editor/codeMirrorExtensions.js\":\"df5996b39473465d\",\"/knowledge-medium/pr-preview/pr-1948/src/editor/contentFlush.js\":\"32d535cbc327cf56\",\"/knowledge-medium/pr-preview/pr-1948/src/editor/defaultInteractions.js\":\"7b80faaeb42deac9\",\"/knowledge-medium/pr-preview/pr-1948/src/editor/editSettleSignal.js\":\"1a57ec94ff3bdb52\",\"/knowledge-medium/pr-preview/pr-1948/src/editor/insertImage.js\":\"01822d47d83e5150\",\"/knowledge-medium/pr-preview/pr-1948/src/editor/referenceCompletionRange.js\":\"da2d4f90de87c03d\",\"/knowledge-medium/pr-preview/pr-1948/src/editor/referenceTargetTypes.js\":\"24237ca02a66c5f2\",\"/knowledge-medium/pr-preview/pr-1948/src/editor/syntaxContext.js\":\"5179182aab008b45\",\"/knowledge-medium/pr-preview/pr-1948/src/editor/triggerMatch.js\":\"174e5f45f77a6ab6\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/AppRuntimeProvider.js\":\"470fc0db422e0add\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/BlockFocusShellDecorator.js\":\"941a7c2e835bb7d6\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/ExtensionRenderBoundary.js\":\"dbbde70e942f508a\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/PanelContentRecovery.js\":\"abc21c2140703d54\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/apiCatalog.js\":\"a07c3fa54975de6d\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/appRuntimeController.js\":\"10c23834d1583eba\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/approveExtensionHere.js\":\"2f434fd9343342c3\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/armedCutAppMount.js\":\"6f4c8fde5a38991f\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/batchableKeyedStore.js\":\"3905c92b6c6af693\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/blockInteraction.js\":\"3cda25a5c1506db1\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/blockSelectionAction.js\":\"fce91c90da5236d6\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/buildApprovalRecord.js\":\"818fa769428e8a19\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/compileExtensionModule.js\":\"dfa608964debfb78\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/compiledModuleCache.js\":\"671561bbbf94c89d\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/continuousGestures.js\":\"b38313c8dfc41c67\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/core.js\":\"56e3823573e940f4\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/defaultRenderers.js\":\"b073d19ee5a995bd\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/definitionFanoutAppMount.js\":\"36fbc4342e3beb5c\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/dialogAppMount.js\":\"524ebb9f9ea1ad2f\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/dynamicExtensionSeeds.js\":\"7f9603ff79095ecc\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/dynamicExtensions.js\":\"f1c226c98e60f613\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/exampleExtensions.js\":\"d57de881fd49d2fb\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/extensionApprovalStatus.js\":\"98b0e04e1aa1ee7f\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/extensionImportPolicy.js\":\"b7a6c03d8f583336\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/extensionLoadErrorToast.js\":\"47117692544275b1\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/extensionLoadErrors.js\":\"7294f53546bec865\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/extensionLookup.js\":\"8a7d54f0124634ee\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/extensionToggles.js\":\"2ccec94b94a1859d\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/extensionUtilitiesCss.js\":\"3b62d2fb9d3e400a\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/kernelPageDeletionGuard.js\":\"eabcd8ccac72f29c\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/liveRuntime.js\":\"8a874aa8c51cd52b\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/normalizeExtensionSource.js\":\"e927c99c4248569b\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/openExtensionsSettings.js\":\"36014043b976c245\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/overridesCache.js\":\"f50875bfa3c833a3\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/pluginIds.js\":\"87dd37142e2d7b0d\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/processorRejectionToast.js\":\"b9dba38234055535\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/runtimeActions.js\":\"3bf091bfa7331205\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/runtimeContext.js\":\"7f1f07820406500d\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/staticAppExtensions.js\":\"fcdbb1a15fb991b5\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/staticDataExtensions.js\":\"96574ac2d507a0ad\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/toastAppMount.js\":\"4dfbd2f090db57b5\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/transpileExtension.js\":\"b1db79a865463181\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/useOverrides.js\":\"9ccf965c89976e73\",\"/knowledge-medium/pr-preview/pr-1948/src/extensions/useShortcutSurfaceActivations.js\":\"58dd76fbd0c170e2\",\"/knowledge-medium/pr-preview/pr-1948/src/facets/discoverToggleTree.js\":\"58d6196a1af4d0d5\",\"/knowledge-medium/pr-preview/pr-1948/src/facets/facet.js\":\"0ee952985e8e598f\",\"/knowledge-medium/pr-preview/pr-1948/src/facets/resolveAppRuntime.js\":\"29814a489f5c908c\",\"/knowledge-medium/pr-preview/pr-1948/src/facets/runtimeEvents.js\":\"dff3a08af02fc072\",\"/knowledge-medium/pr-preview/pr-1948/src/facets/togglable.js\":\"4a4fd9845c76e16e\",\"/knowledge-medium/pr-preview/pr-1948/src/facets/variantFacet.js\":\"e1101a14770d91d1\",\"/knowledge-medium/pr-preview/pr-1948/src/facets/verbFacet.js\":\"b4485b33058c6cf1\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/block.js\":\"0bfc247f2558994b\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/focusedChild.js\":\"ed221a5989a0427e\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/propertySchemas.js\":\"291436520e95d01b\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/typeRegistry.js\":\"8200cf9ee9b00dff\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/useAncestorCrumbs.js\":\"dc98daf00379de9e\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/useAutocompleteListbox.js\":\"6df6da8ecab73f40\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/useDebouncedSearch.js\":\"e6efd75e25c10ed2\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/useDebouncedValue.js\":\"adde71c06f9bb0a5\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/useFacetValue.js\":\"b77de2fafa1802b2\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/useIsFocalRender.js\":\"67b38461d04b8087\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/useIsReadOnly.js\":\"181f269798e0458d\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/useMaterializeBacklog.js\":\"6fed00980008be61\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/useMinuteClock.js\":\"e4c36edd7bdc24f2\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/usePanelLayoutProjection.js\":\"e16d7a3dff19c8c7\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/usePendingInvitations.js\":\"af7cace714236144\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/useRendererRegistry.js\":\"0fae8a819e61f822\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/useRetainedFieldRows.js\":\"3dff4feee67c72f8\",\"/knowledge-medium/pr-preview/pr-1948/src/hooks/useWorkspaces.js\":\"dc51289e5a848849\",\"/knowledge-medium/pr-preview/pr-1948/src/lib/utils.js\":\"42c71050ca46b0e9\",\"/knowledge-medium/pr-preview/pr-1948/src/main.js\":\"21385e3a52c731b6\",\"/knowledge-medium/pr-preview/pr-1948/src/markdown/MarkdownImage.js\":\"66281ddc6d97490f\",\"/knowledge-medium/pr-preview/pr-1948/src/markdown/blockSeparators.js\":\"1f266ab49b868d57\",\"/knowledge-medium/pr-preview/pr-1948/src/markdown/context.js\":\"6065d45c3d4426b2\",\"/knowledge-medium/pr-preview/pr-1948/src/markdown/defaultMarkdownExtension.js\":\"8c26c3e4fc8997af\",\"/knowledge-medium/pr-preview/pr-1948/src/markdown/extensions.js\":\"76da26db8bfdf3ab\",\"/knowledge-medium/pr-preview/pr-1948/src/markdown/renderMarkdownHtml.js\":\"c7b95fddbd6a09cd\",\"/knowledge-medium/pr-preview/pr-1948/src/minimal-editor.js\":\"7569c99936eb0913\",\"/knowledge-medium/pr-preview/pr-1948/src/paste/armedCut.js\":\"47dbc5d40b074a6c\",\"/knowledge-medium/pr-preview/pr-1948/src/paste/captureMediaVerb.js\":\"4f42e6f0800db711\",\"/knowledge-medium/pr-preview/pr-1948/src/paste/clipboard.js\":\"85737875f72e28f2\",\"/knowledge-medium/pr-preview/pr-1948/src/paste/decision.js\":\"5963339cd89d6b72\",\"/knowledge-medium/pr-preview/pr-1948/src/paste/operations.js\":\"835bce1bbd6713f7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/account-header/AccountHeaderItem.js\":\"a826b739d4ef7d13\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/account-header/index.js\":\"56d335f92ca7038b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"afa432c349801370\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-dispatch-companion/askAgent.js\":\"099a78c77a568168\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-dispatch-companion/askedStore.js\":\"76e999aacfff13b5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"fc24e2bbd0d8473d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-dispatch-companion/chipState.js\":\"c9b5932481fd6d4b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-dispatch-companion/dataExtension.js\":\"38adb4efc2b65e7c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-dispatch-companion/index.js\":\"bf3578b0faf22511\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"0354b6d25c5c7248\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-dispatch-companion/retryAgent.js\":\"3e93e39b9aa8dc2a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-dispatch-companion/schema.js\":\"b04dccdb5e3f5b9d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/AgentTokensDialog.js\":\"f8abda78e7555ce6\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/BridgePairingDialog.js\":\"95ba67767bf1c3ff\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/addMedia.js\":\"3e98497f6987e58b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/agentViews/backlinks.js\":\"d92689f070832776\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/agentViews/block.js\":\"12a6347d1f487ae4\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/agentViews/context.js\":\"0fa5e9c413ebc0ae\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/agentViews/displayIds.js\":\"43e4bec66dd3e202\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/agentViews/index.js\":\"679399bc7e609656\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/agentViews/outline.js\":\"402ce86976eac9a4\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/agentViews/properties.js\":\"b08315bb5e5aa148\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/agentViews/refs.js\":\"22e8aeeecef56507\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"86a0062247c99a4e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/agentViews/search.js\":\"3c45531375785660\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/agentViews/shared.js\":\"a34325547200abb1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"bb040c90d307557f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/agentViews/text.js\":\"df1b3d4940b4052f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/agentWrites.js\":\"695640ee27700bc7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/authoringCatalog.js\":\"009047df0dd89b30\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/blockRefTargets.js\":\"17fa8811d3a5be1b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/bridge.js\":\"8ed2de7a5ad55c3b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/bridgeLoop.js\":\"02a7345dfa90aebf\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/changeHistory.js\":\"0481bcbad834b97d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/commands.js\":\"35a80739c862d7cd\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/commentsCommands.js\":\"78113613c5006e8d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/dataExtension.js\":\"c919b4140b7783d5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/dataModelGuide.js\":\"859f8c892c849b58\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/dayPropertyInputs.js\":\"3b3dfdf4d76fa042\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/describeRuntime.js\":\"345047707d47ef15\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/extensionLint.js\":\"375d3d9758492486\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/grainAudit.js\":\"205958ae6d7e0862\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/healthCommand.js\":\"14164194db672ac9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/index.js\":\"c33904d0b436909f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/presetIdentity.js\":\"7d5b5a77f92a5309\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"b7031e4982599437\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/readMedia.js\":\"a41c79a68a76a1ca\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/schema.js\":\"c5f9fb54aa8eecc5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/serialization.js\":\"16a427e3bdbfff97\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/targets.js\":\"09b5d0cdc126e486\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/tokens.js\":\"2218129c35cae4d0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/watchEvents.js\":\"459aca45f01c9f5c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/workspaceGuard.js\":\"4071e447d909142b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/agent-runtime/writeCommands.js\":\"60f11a273bc8af5d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/alias/AliasCollisionToast.js\":\"4e7f7062d2fefccf\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/alias/DuplicateNameBanner.js\":\"85809fdc30152830\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/alias/collisionMerge.js\":\"d3796c1b06763ace\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/alias/dataExtension.js\":\"89a4635de6d13bdb\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/alias/index.js\":\"408f96ea6489ca0f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/alias/mergeCollisionAction.js\":\"374fc68dd0e800d6\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/alias/pageStyling.js\":\"065272eca31d07dc\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/alias/rejectionToast.js\":\"9954ce04b2388c8f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/alias/syncProcessor.js\":\"a15d01090050498f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/actions.js\":\"8be09165f377c723\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/addComment.js\":\"e8177828c3cd3bd7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/anchor.js\":\"d092400a07de404e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/anchorState.js\":\"420f0819db24e3b6\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/commentCard.js\":\"c68d908f4c74572d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/commentLinks.js\":\"31d0cdd1c0ab9288\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/commentMoveActions.js\":\"9ece3a6031eff52d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/commentTargetPicker.js\":\"a33b4d122030a3a5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/confirmThreadDeletion.js\":\"31a80bfa74eb0c70\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/container.js\":\"a0fc3b0797c253e7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/dataExtension.js\":\"f0a9160141857f24\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/deleteComment.js\":\"8021acc1635abef4\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/highlights.js\":\"b78c54522ef2deeb\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/index.js\":\"cfa3bf0a520cc42d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/linkedCommentsPill.js\":\"087e08c32cd7ebbb\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/margin.js\":\"16575e715c17a1b6\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/marginAnchorLinks.js\":\"abaa67a743911853\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/marginSchema.js\":\"fa97dbc3192e3f3a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/newComment.js\":\"01c28860dea73675\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/placement.js\":\"f2625131f011ee29\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/queries.js\":\"a15d28c49bcd5025\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/quotePosition.js\":\"88896f17f01f2598\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/quotedIn.js\":\"dd421bfcaca551b9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/quotedRange.js\":\"94043c73b5f4b3a1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/rangeRefs.js\":\"a6d2547b57d3ab6d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/readHighlights.js\":\"c2fa05cf4b70e7cd\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/readSelection.js\":\"7289285d4fc2bf6b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/readSelectionUi.js\":\"b48fddb537c3edd8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/reanchor.js\":\"27743e393b5708e2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/schema.js\":\"428c9061e9e11dc2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/scope.js\":\"775686efcd7a4339\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/scopeThreads.js\":\"7998be4901cebf8e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/splitRetarget.js\":\"9bdc6797ae5417a2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/suggestionCard.js\":\"aef6cf335331c37b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/suggestions.js\":\"7dc86801a930e5b3\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/summaries.js\":\"173dec6993bdc663\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/summaryBatch.js\":\"67a004946355aece\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/surface.js\":\"3cca8950c4998b37\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/threadNavigation.js\":\"f0c0c270d7231bdb\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/threads.js\":\"e9087ba64eb5ddae\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/ui.js\":\"3a5b90b9bdbc9dc1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/annotations/uiStore.js\":\"da2fd88ba6e1fbf6\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/app-intents/appIntents.js\":\"b30791c4c2b06da0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/app-intents/index.js\":\"4f8f44c27e25f1a0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/app-update-prompt/index.js\":\"c6fc4e8131a7a644\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/app-update-prompt/status.js\":\"f3c7bf12cf675cd8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"20d31919197e3c28\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/MediaBlockRenderer.js\":\"3e1a40d1d89dd06b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/MediaDownLaneReplicator.js\":\"89234bbd53169eca\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/MediaUploadReconciler.js\":\"10ba4d61918eec3c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/assetDownLane.js\":\"8125d855fda24566\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/assetResolver.js\":\"09cc2b0c396609a9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/assetUpload.js\":\"2f2b5c20916c0963\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/attachmentCleanerIO.js\":\"11a39b338c9b2d0b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/audit/supabaseAuditIO.js\":\"702205f86a286d7b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/blobStore.js\":\"d199c72686fc319c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/browserMedia.js\":\"b8f44eb820ab75b1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/byteStore.js\":\"2f4849d070c80e3c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/cleanerIO.js\":\"70d2f92f3ed7c11a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/cleanupAttachments.js\":\"e2c51a00e68245bd\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/dataExtension.js\":\"24ae596d34b1438e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/downLane.js\":\"72577fa82e36986e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/index.js\":\"ee7223fd98dd1d98\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/insertImageContribution.js\":\"be431a3d19b94a55\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/laneArming.js\":\"2a0fb067500a4105\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/laneLock.js\":\"61888c1106ef48d0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/mediaBlock.js\":\"9ada9811e76b5862\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/mediaCapture.js\":\"af0197afa2432d5c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/mediaLanes.js\":\"a8948541a887950a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/mediaViewers.js\":\"0ebe2b019d9ff50f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/mediaViewersFacet.js\":\"986a76afd425170a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/pasteCapture.js\":\"6d229265936d6925\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/resolver.js\":\"dfa96dedef0998be\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/retryUploadsAction.js\":\"43977af331547521\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/storagePaths.js\":\"16364907a844dac0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/uploadDrain.js\":\"ed9509e67b70d52a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/uploadLaneStatus.js\":\"2fad208fcbfd815d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/uploadReconcile.js\":\"b37ecd869957f892\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/uploadRecovery.js\":\"440e90b91f68e408\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/uploadStore.js\":\"4fa0c601297eebf1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/attachments/useAssetObjectUrl.js\":\"2b6c321f232f65d4\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"b80aac73d991eab6\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks-view/BacklinksViewSection.js\":\"236fa30eff5f4cc3\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks-view/facet.js\":\"0b3b8d8b1683503d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks-view/index.js\":\"9950459c22fcc548\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks-view/prop.js\":\"34fd22bd4b07ddd2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/BacklinkFilters.js\":\"429cff4121c9fb87\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"e52eaec46be13f08\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/BlockEntry.js\":\"c677a8dd8603161c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/LinkedReferences.js\":\"4579598060b56d4a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"351679cb90038507\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/dailyNoteDefaults.js\":\"7fe593689ae4d688\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/dataExtension.js\":\"0331e4d5d66207aa\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/edgeExclusions.js\":\"cb8cc13abdec1d83\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/filterProperty.js\":\"481c4cee583458b0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/index.js\":\"b79396b72c7d969f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"8eea71a71df0d6dd\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/inline-counts/applies.js\":\"00b95bd2b9632fb3\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/inline-counts/countQuery.js\":\"bb78035d79d0f532\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/inline-counts/expansionStore.js\":\"0867d596c146cee7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/inline-counts/index.js\":\"81d9c5ae2a8b7016\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"c3f885e777b8fff4\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/presentationInvalidation.js\":\"6a7c610043ee5c5f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/propertyEditorOverride.js\":\"df122c3956c2074a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/propertyFilter.js\":\"d270f443afd5d007\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/query.js\":\"7f9917cbda361e1d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/resolveFilter.js\":\"61cf876ca69a8053\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/sourceBatch.js\":\"a2f06f88b987e228\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/sources.js\":\"40e7ed636be19d57\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/useBacklinks.js\":\"39d2c2d5e48faf33\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"96a42d62e364edc9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/birthday/BirthdayCelebration.js\":\"20eecafac726916d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/birthday/BirthdayOverlay.js\":\"d29cffefdda97fb5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/birthday/gate.js\":\"c4d16c01aa74b195\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/birthday/index.js\":\"33bb96a86c824b63\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/birthday/wolfTheme.js\":\"840db7baabf118c2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-drag/BlockDragLayer.js\":\"24bfc95060f7ac7b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-drag/dragController.js\":\"cd63299b83b19bd8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-drag/dropTarget.js\":\"97cb54b8e7bec7c7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-drag/index.js\":\"9dc4b8d818c8b04d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-drag/projection.js\":\"f9ef09837ecb534e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-info/BlockMetaCard.js\":\"4c38857dcf236a97\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-info/index.js\":\"bfd6bcfd27520d97\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-tagging/AddTagDialog.js\":\"2195e978459f62d0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"d38b7a9f1cbb49c5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-tagging/TagNameIssueHint.js\":\"587af1bd8895005f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-tagging/addTagAction.js\":\"2fee918d46f12d3b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-tagging/appendTag.js\":\"57e673c9365f66b0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-tagging/config.js\":\"8b39898e81fecb12\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-tagging/dataExtension.js\":\"38ad47972d5551da\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-tagging/index.js\":\"44b4c2f935757d34\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/block-tagging/propertyEditorOverride.js\":\"28ad89d31780b069\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/breadcrumbs/BreadcrumbList.js\":\"7a76530e3034d623\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"771a190662060279\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/breadcrumbs/Breadcrumbs.js\":\"0d0825dc1bd4b1d9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"a32a80a7ccf4bbc7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"4e5004b3f16ef6d1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/breadcrumbs/index.js\":\"35d0129ae8e9da0f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"a31335b1f54afaea\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/character-counter/CharacterCountItem.js\":\"23b23beddbefbc4e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/character-counter/ProfilePropertyEditor.js\":\"b1738594799c378c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/character-counter/actions.js\":\"88d4a189e8d1cde3\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/character-counter/blockType.js\":\"be6b678b024f668e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/character-counter/charCount.js\":\"db6a0db997695df7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/character-counter/dataExtension.js\":\"653fe63c10d47142\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/character-counter/index.js\":\"dea96ea6c0141cb2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/character-counter/profiles.js\":\"be572ce1c8670e05\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/character-counter/properties.js\":\"266751a1cf9a7f28\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/character-counter/subtree.js\":\"9d1bcb8454b2c53c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/character-counter/textCounts.js\":\"9b9978c2cce5d50b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/colemak-keybindings/index.js\":\"921b188131def3d9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/command-palette/CommandPalette.js\":\"0e69b896e2fd3aad\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/command-palette/HeaderItem.js\":\"c89f1d1038e5889a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/command-palette/context.js\":\"cc4682533202e211\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/command-palette/index.js\":\"25755f6ad9ec4981\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/command-palette/selection.js\":\"a809a9c4679d3524\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/command-palette/toggleStore.js\":\"78b60cfa4a030c17\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/command-palette/useCommandPaletteActions.js\":\"6edd143b954746c4\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/contributors/ContributorBadges.js\":\"6962e12ca06fc1a2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/contributors/ProfilePicture.js\":\"45e67951ed2b218e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/contributors/author.js\":\"cdac5de66a62b5c6\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/contributors/codeMirrorExtensions.js\":\"cbb93284c7d94f4b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/contributors/dataExtension.js\":\"1addac357c58d627\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/contributors/index.js\":\"50443521f17907ca\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/contributors/mentionAutocomplete.js\":\"c0e104b541614021\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/contributors/processor.js\":\"5b4d09de91e930ac\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/contributors/profiles.js\":\"a68331e5ab0e25fd\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/contributors/queries.js\":\"883b3be5ed5ccfdc\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/contributors/schema.js\":\"a57dc6c7c064a543\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/contributors/useCommentAuthor.js\":\"c394851ad5b3fb5a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"032c55e9c7db414c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/cursor-follows-scroll/followOrigin.js\":\"2a5e0cf6f6074691\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/cursor-follows-scroll/index.js\":\"e53ff692e821f0bb\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"0a0f74786ac42072\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"52cc1c8f35273ef9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/CalendarGrid.js\":\"e697fe0c5417479a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/DailyNotePicker.js\":\"dce8c77517d794bd\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"14bde1bc1abce1d0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/DateNavDecorator.js\":\"4d62bec7a839f2ed\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/DateScrubOverlay.js\":\"3d87fbdbc5ef4e9c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/DayPropertyControl.js\":\"f687b13eb4483ba9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/DayValueReferenceControl.js\":\"f1d3334035766685\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/HeaderItem.js\":\"7c817b448902e5ac\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/ReschedulePicker.js\":\"55f560e1c785b04c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/SpreadDatesDialog.js\":\"4c5dcf5ecb060836\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/actions.js\":\"d02a695e81ee0805\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/blockDateAdapter.js\":\"4a2493a46da59db3\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/calendar.js\":\"9b6754380aeafd42\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/dailyNotes.js\":\"c0cc69df788fe5ba\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/dataExtension.js\":\"1ee27d6ff3f790c2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/dateScrubActions.js\":\"461b4a0fe180f200\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/dateScrubGesture.js\":\"2f2a43989cb802f1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/dateScrubGestureActions.js\":\"13fd52e09d82880b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/dateScrubRecognizer.js\":\"e6c985385f672aa9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/dayProperty.js\":\"1a41aa68de1e3204\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"9ea2ddec567f763b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/deletionGuard.js\":\"6f5f4effe75e0932\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/dueQuery.js\":\"ecac94e4770437c7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/index.js\":\"f99209628eaf7fff\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/landing.js\":\"e900f961f4a14600\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/localSchema.js\":\"af2638d70f049b42\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/referenceDateAdapter.js\":\"49c4d23ce1373423\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/rescheduleAction.js\":\"537f635376f06e3f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/schema.js\":\"487b169303ed7a28\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/spreadBlockDates.js\":\"52799118b0a5201b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/spreadDatesAction.js\":\"2ddc1e6594440f37\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/today.js\":\"0655e4a662a16c74\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"c55fa55fa401dc4a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"c21ab3287466fb15\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/data-integrity/audit.js\":\"8b92a3e7c6dd2d28\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/data-integrity/auditAction.js\":\"978df234ffe28c04\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/data-integrity/auditRanges.js\":\"09d42506b422fcbf\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/data-integrity/diagnosticsSource.js\":\"e76827bdf4143d5a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/data-integrity/divergenceScan.js\":\"9597e3858f8fa2d6\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/data-integrity/index.js\":\"62d7f55ffa3dc4d5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/data-integrity/propertyChildrenChecks.js\":\"5a125bff6d94866a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/data-integrity/referencesMirror.js\":\"171d900ad552c058\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/data-integrity/rowJson.js\":\"6da85c9f3c49078a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/data-integrity/schedule.js\":\"bc764f1779e195e3\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/data-integrity/store.js\":\"3cb2c9dd73673c30\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-maintenance/action.js\":\"f260fdd84bdc0290\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-maintenance/index.js\":\"68c660495c55db7d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-maintenance/plugin.js\":\"f63ca9be7c484081\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"ef909cb2961608a3\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-mirror/actions.js\":\"d2ceb2bda6a6ea0e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-mirror/changeMarker.js\":\"88ae8a232e0e8421\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-mirror/diagnostics.js\":\"213a56177c39dae2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-mirror/fileSystemAccess.js\":\"c26221f14d75f64b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-mirror/filenames.js\":\"1561430d1862766a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-mirror/index.js\":\"c39fe24be5e5e673\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-mirror/mirror.js\":\"7831fa8fe9a4ee7b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-mirror/runLock.js\":\"df37b0adf2a88202\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-mirror/runtimeHealth.js\":\"fd21950280edafdf\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-mirror/schedule.js\":\"d2dbf9cacea1680e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/db-mirror/store.js\":\"fe9aca029e26de65\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/default-themes/index.js\":\"75d32d9878e80177\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/default-themes/themes.js\":\"e37ff7d5d70578f0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/diagnostics/facet.js\":\"32a129dc99d47196\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/diagnostics/useDiagnostics.js\":\"652a261e44e809a9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extension-prompts/dismissals.js\":\"0e1970e2c6247be9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extension-prompts/index.js\":\"d2e07ec8b3535f00\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extension-prompts/status.js\":\"95123dc5dcb0dcd6\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extension-prompts/store.js\":\"ad6b21d0e2a80a2c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"19f991e8418dbd2c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extensions-settings/ExtensionsSettings.js\":\"e1a58d9484972d9a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extensions-settings/actions.js\":\"c23d465101b38a58\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extensions-settings/config.js\":\"0c9cb0ca9b6c4c06\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extensions-settings/dataExtension.js\":\"51e2d26a143fe087\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extensions-settings/effect.js\":\"e8c11f8dfb061e9d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extensions-settings/index.js\":\"a6e6d967b6263f0c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extensions-settings/propertyEditorOverride.js\":\"95e20aab62b6c4e3\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extensions-settings/useToggleTree.js\":\"271d9a535b06af71\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extract-type/ExtractTypeDialog.js\":\"6267cba49835b73d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"c242ba098e728474\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extract-type/PropertyShapePicker.js\":\"cde748915b45d58e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extract-type/action.js\":\"b18d15ff9908cb0d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/extract-type/index.js\":\"c5040fe7772e2407\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/find-replace/FindReplaceDialog.js\":\"f0cb79c5f431375a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/find-replace/HeaderItem.js\":\"a5e07959582c1fd1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/find-replace/dataExtension.js\":\"ed962b6103f3e681\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/find-replace/index.js\":\"942086c6ee2ea9ed\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/find-replace/search.js\":\"12799ae37991f883\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/find-replace/toggleStore.js\":\"2a3792a8fb7c0d80\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/LocationPropertyEditor.js\":\"f95ae7c3fb61f32f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/MapView.js\":\"83b8f460b68efa40\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/blockTypes.js\":\"96f51705f0165591\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/codeMirrorExtensions.js\":\"6e6da33ba4931d23\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/createOrFindPlace.js\":\"41849cde1891bc5f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/currentLocation.js\":\"13a5642081812da1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/dataExtension.js\":\"c1477368c42f1abd\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/geoContentDecorator.js\":\"e536afd847c315bc\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/googlePlacesClient.js\":\"a265c692fc834709\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/index.js\":\"3c4ee64214b5534a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/locationsPage.js\":\"47e4d23137d39ac1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/mapViewport.js\":\"11573d4bd64cae18\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/pickCurrentLocation.js\":\"0a46f65d0e0809bf\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/placeAutocomplete.js\":\"23e4d9aa53300d5a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/placeNameCollision.js\":\"273b3896001bfc39\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/properties.js\":\"8aa91ef0fe4ba597\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/propertyEditorOverrides.js\":\"b52e7f6b6ff4d3dc\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/query.js\":\"a690519dd565ec61\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/geo/usePlaceSearch.js\":\"a34eb5421ebe62dc\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"af17539829dbffdf\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"2ae6460955910773\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"c4c7bdaebff17841\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/grouped-backlinks/config.js\":\"5c4e6ccd00afe2f4\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/grouped-backlinks/dataExtension.js\":\"75a71c42669bef44\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/grouped-backlinks/facet.js\":\"fdcbf8dd8b0ee2e0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/grouped-backlinks/grouping.js\":\"74a906242f982a2c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/grouped-backlinks/index.js\":\"9893f2ec9fc0d04a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"3c3c35d6e4f3747d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/grouped-backlinks/query.js\":\"8cc806b2cea7296e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/grouped-backlinks/resolveConfig.js\":\"5489e51bfa1a7490\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"3e53630e1d272c94\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"1ec3b2d532e9dd01\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/html-document/HtmlDocumentContent.js\":\"54492296dfc74b4c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/html-document/HtmlFrame.js\":\"f59bf254de14e82f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/html-document/actions.js\":\"91822e06fbc9240d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/html-document/blockType.js\":\"bf22025e768ec12e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/html-document/confirmRunScripts.js\":\"cd4d4990801c1128\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/html-document/dataExtension.js\":\"44be660e238bec84\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/html-document/frameAnnotations.js\":\"238908afd6c531c1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/html-document/frameDocument.js\":\"f012101552f75b77\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/html-document/frameTheme.js\":\"19a85d202fa49f44\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/html-document/index.js\":\"d1bc234a2702861e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/html-document/scriptConsent.js\":\"80dcb0e57faea196\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/html-document/sourceMap.js\":\"b7fac7132181e2d9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/html-document/useDocumentScripts.js\":\"786d17676f00d313\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/interaction-metrics/index.js\":\"29521fd2ab798791\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/interaction-metrics/record.js\":\"4c5417cb731e266a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/interaction-metrics/recordStore.js\":\"0c9057dabc19e9dc\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/interaction-metrics/responsiveness.js\":\"42b5ba66607da9c8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/interaction-metrics/schedule.js\":\"557df350570bcecd\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/interaction-metrics/sessionContext.js\":\"23a33b3ac7b4065c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"dca2006f16a15e9c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"9c9e9a890311730a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/keybindings-settings/actions.js\":\"8a9b1eccad9c3a11\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/keybindings-settings/config.js\":\"7e3f4044fca76b87\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/keybindings-settings/dataExtension.js\":\"60f832f40c070004\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/keybindings-settings/effect.js\":\"d6eaf957f10dd77f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/keybindings-settings/index.js\":\"79e72831ba5b8ab6\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/keybindings-settings/keyCapture.js\":\"d0077dc25e654ea3\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/keybindings-settings/overrideStore.js\":\"192459352d6a9863\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"35450c84fb989701\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/left-sidebar/HeaderItem.js\":\"141f523d0e35e535\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/left-sidebar/LeftSidebar.js\":\"fcb895ca55f0d290\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/left-sidebar/actions.js\":\"383b68d8ddb73d52\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/left-sidebar/facet.js\":\"45730dfd23fdba61\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/left-sidebar/index.js\":\"7b04a1b690f47366\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/left-sidebar/shortcuts.js\":\"b68c4456a52ec7f5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/left-sidebar/toggleStore.js\":\"4ce824a8063f9d28\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/merge-blocks/MergePicker.js\":\"64c9e3fbb6c2d661\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/merge-blocks/index.js\":\"07064831a6c14f51\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/merge-blocks/mergeAction.js\":\"cf6a591df941310b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/merge-blocks/strategy.js\":\"bd4e7ed087ee75a2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/mobile-bottom-nav/Button.js\":\"f8eeaadb13d03346\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"a51348ad994c0723\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/mobile-bottom-nav/defaultItems.js\":\"fbd8aa166a7148bc\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/mobile-bottom-nav/facet.js\":\"5a2bbba5c2c209a2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/mobile-bottom-nav/index.js\":\"274293cb98ee7b53\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"79c564d7a04f4180\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/mobile-keyboard-toolbar/actions.js\":\"6b5e899d785c98c4\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"3abcea6561f69b25\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/mobile-keyboard-toolbar/facet.js\":\"df3a63c4cb585e40\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/mobile-keyboard-toolbar/index.js\":\"a902f64d3cdfe62f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/move-blocks/MoveDestinationPicker.js\":\"8d7f8c3bd1bc5814\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/move-blocks/blockSubtreeMembership.js\":\"572ebba3020833e1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/move-blocks/contextMenuItem.js\":\"dad9bd08ec992b52\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/move-blocks/index.js\":\"95c3708a71ffd83a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/move-blocks/moveAction.js\":\"27a98350510b4611\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/move-blocks/moveBlocks.js\":\"01b5dd6bb20b8894\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/move-blocks/selectionAfterMove.js\":\"33198496d7819636\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/onboarding/TutorialBanner.js\":\"a059f397b338ccf2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/onboarding/action.js\":\"2a02261112f91db7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/onboarding/bannerDismissal.js\":\"c72c41fecb3c10b7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/onboarding/documents/cheatSheet.js\":\"40c6ba19f7cb5d13\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/onboarding/index.js\":\"2eb9064f6dfc0ad9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/onboarding/keys.js\":\"fa82fbe519d1b774\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/onboarding/landing.js\":\"bf8a1fee29cbcc64\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/onboarding/outline.js\":\"7d7e3e022b2bab3d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/onboarding/seed.js\":\"2bace5359451d495\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/perf-monitor/PerfTrendDialog.js\":\"b13edc7f42ab2f5a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/perf-monitor/analyze.js\":\"0d3292b82878f40a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/perf-monitor/diagnosticsSource.js\":\"e80988974cb1e265\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/perf-monitor/index.js\":\"239840507a426cff\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/perf-monitor/load.js\":\"178bcdce0696f8a7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/perf-monitor/monitorRun.js\":\"90b0e03fc409b46a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/perf-monitor/schedule.js\":\"a841b0845f52663e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/perf-monitor/series.js\":\"5f3694b6a01155a0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/perf-monitor/store.js\":\"d70f478550543360\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/perf-monitor/trendAction.js\":\"ce466a7539f984da\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/perf-monitor/verdict.js\":\"d1888bd36319c2eb\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/plain-outliner/clickToEditAction.js\":\"4d12e5cfa91b14eb\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/plain-outliner/index.js\":\"94c83dd63e0dbf74\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/plain-outliner/interactions.js\":\"bf9e523f95940463\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"c8bab48980b82de1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/properties-migration/MigrationGate.js\":\"9563d969c590eaa4\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/properties-migration/MigrationGateDialog.js\":\"ef419825eb195b5e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/properties-migration/action.js\":\"d1aeb30c0a9f5d3c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/properties-migration/index.js\":\"9e9339fca55b9a02\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/properties-migration/localRunMessage.js\":\"dac4585dee3a38c7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/properties-migration/plugin.js\":\"79f5ec76f5106666\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/properties-migration/progressReport.js\":\"e379b9090bf05b26\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/properties-migration/sweepProgress.js\":\"3295f01d169d6f28\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/property-rows/FieldRowRenderer.js\":\"79eb023e9d0d0c94\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/property-rows/ValueRowRenderer.js\":\"6015939850f103bb\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/property-rows/actions.js\":\"e3fcdc8dd6a9d58f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/property-rows/autocomplete.js\":\"51f09504cefe1da8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/property-rows/fieldRow.js\":\"a323477106fd043c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/property-rows/index.js\":\"d99df659c6424ccb\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/property-rows/referenceWarning.js\":\"5ae892b4181f5b95\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/property-rows/valueAutocomplete.js\":\"df77946f311c649e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/property-rows/valueSchema.js\":\"e62c6018ae89a02b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/quick-find/HeaderItem.js\":\"9fddae15d32dba27\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/quick-find/QuickFind.js\":\"d2ef88d02d43088c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/quick-find/index.js\":\"f87358ec605e4873\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/quick-find/recents.js\":\"eeea6c36092957e9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/quick-find/resultItems.js\":\"af84fe0900b9ca6d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/quick-find/selection.js\":\"077acd89cb27d03a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/quick-find/toggleStore.js\":\"4c3bf8f77ebc2564\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/recents/HeaderItem.js\":\"05ff32eb0fe7033e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/recents/RecentsPageBlockRenderer.js\":\"5cbc97f51356e4f4\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/recents/grouping.js\":\"aa794d1d387ac309\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/recents/index.js\":\"9cbb515d42b40f33\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/recents/target.js\":\"5ab8c0d4365cecaa\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/codeMirrorExtensions.js\":\"e0e25c9bfe14393f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/contentPrefill.js\":\"eb80d3e5123c36be\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/dataExtension.js\":\"fd7c2072a9e9f9fa\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/index.js\":\"de5fa83ce705ed91\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"db840953037dc342\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/invalidation.js\":\"d6b64fd17813b5a4\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/localSchema.js\":\"e47e71ae76e02631\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/markdown/blockrefs/index.js\":\"130e2654ad3e0ff3\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"f93891604ba69f85\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/markdown/index.js\":\"d8d5cb91afc10c0a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/markdown/referenceNode.js\":\"2bf74b148ef39940\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/markdown/remark-reference-occurrences.js\":\"47058750e5844731\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"52881b25ee548ae7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/markdown/wikilinks/index.js\":\"c3f37b288a947295\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"15fac93b96961f88\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"de2e8606fe2e773f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/mergeRetargetProcessor.js\":\"4161ac8a41f96b01\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/parseFence.js\":\"2689de6a519ec171\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/referenceParser.js\":\"816de7a46d60d742\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/referenceProjection.js\":\"fa9f0dffde93aa46\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/referencesProcessor.js\":\"6e6f7e2514da48b1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/renameProcessor.js\":\"aca8a7a021220342\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/references/spanReplacement.js\":\"90f27b788ffd0c51\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/rich-paste/htmlToOutline.js\":\"0234b8b853d2ff7f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/rich-paste/index.js\":\"a63fc13ce24dfcdc\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/rich-paste/normalizeClipboardDom.js\":\"d6cbab22f23ba5e7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/rich-paste/pasteDecision.js\":\"0f91761faf23bea5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/action.js\":\"fb751a9e5267daf2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/blockIds.js\":\"6c15930ec6a1f3a2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/content.js\":\"4ef89e26a0b2fe3d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/effect.js\":\"ac9560ba8dd1ea47\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/ids.js\":\"890937369e9acba7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/import.js\":\"a58e43965112c29d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/index.js\":\"5e92aff3665b72d3\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/plan.js\":\"4799cfe894c1b4fc\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/plugin.js\":\"6b6ea9f1cb4ccac1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/promotion.js\":\"348b3458a0d582ec\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/properties.js\":\"37c97518e94b57a9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/references.js\":\"6c04475a4016805e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/report.js\":\"84c1f6b77f8a3b69\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/roamMemo.js\":\"61214bd43fe5be4d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/runtime.js\":\"3483e50ea8339cb7\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/schemaReconciliation.js\":\"ca319a20625c5b70\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/srsMarkers.js\":\"bab0adfd57aa8986\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/todo.js\":\"58bbb9d1136a1074\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/typeCandidates.js\":\"31d4639121f43976\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/roam-import/types.js\":\"096c83a4054fa772\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/search-health/index.js\":\"799f121d34b4766d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/search-health/store.js\":\"6fb822f8f704f391\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/shortcut-help/HeaderItem.js\":\"1f020a64b8229580\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"ad5f3363478c44bd\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/shortcut-help/index.js\":\"eff8df6816b0dbb9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/shortcut-help/model.js\":\"5894046188972c75\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/shortcut-help/toggleStore.js\":\"b1b258ad0bd3c7a1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/shortcut-help/useKeyInspector.js\":\"a3f4813386cb6dc0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"fa724dfe5c7be5ac\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/spatial-navigation/ShellDecorator.js\":\"b3975529293ef2f3\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/spatial-navigation/actions.js\":\"f4f94f18a73f7d68\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/spatial-navigation/exclusionsFacet.js\":\"8d056c8907dd0f10\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/spatial-navigation/index.js\":\"dbc55191c8dad337\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/spatial-navigation/shell.js\":\"b6806e90b8f51166\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/spatial-navigation/surface.js\":\"8f98afda075c1a05\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/spatial-navigation/walker.js\":\"c0c7ca29dcd365a2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-rescheduling/RescheduleToast.js\":\"cf56ea2124bf21e0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-rescheduling/dataExtension.js\":\"460ab0f2c1415d62\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-rescheduling/index.js\":\"0b1df28e7d993f69\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-rescheduling/indicator.js\":\"970c2ecacfc9a63a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-rescheduling/moveSrsState.js\":\"3c134c5085e97d2a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"793d0d022f6b9c22\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-rescheduling/scheduler.js\":\"c9b5f769fb31f53b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-rescheduling/schema.js\":\"4ed9037c1d487664\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"d9a1cabc30d32faa\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-rescheduling/srsClipboard.js\":\"1bb26b578244a2ed\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"ed7f62394fdb3468\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/DailyNoteReviewHint.js\":\"5ee8e639b8334a16\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/DeckPicker.js\":\"40cae461317807e5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/ReviewControls.js\":\"bebd2eda940d19e9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/ReviewDeckRenderer.js\":\"5bd62067a5aea51b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/ReviewSession.js\":\"366e4c2750e73860\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/actions.js\":\"c476dc953c03b49a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/archive.js\":\"69bd9c93592c5a47\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/dataExtension.js\":\"adbf5103a3e0499f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/deck.js\":\"e28b9434c8337161\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/dueQuery.js\":\"864ef2d46ec24b72\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/gradeDecision.js\":\"d9322fed8aed314d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/index.js\":\"b90e94db3f221440\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/keyHints.js\":\"9a18faf16823ea46\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/reviewCardLayout.js\":\"27740e10a1091a04\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/reviewProgress.js\":\"98f11d559f5fadad\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/schema.js\":\"23d4e7e654f524c5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/srs-review/useDueCards.js\":\"35b1db73b40a8f53\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/startup-metrics/index.js\":\"ebc7dd3744dcf266\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/startup-metrics/record.js\":\"2ac6a755cc6280ee\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/storage-persistence/index.js\":\"e553f2c15aeb4962\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/storage-persistence/persistenceStatus.js\":\"3fafd2912f32d6ff\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/storage-persistence/requestAction.js\":\"0dedbcf9ad1dd8ea\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/supertags/TypeChipsDecorator.js\":\"5ac3fac95e22ea97\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/supertags/codeMirrorExtensions.js\":\"169a74911d99bfee\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/supertags/index.js\":\"b91363a4dd003d5a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/supertags/typeAutocomplete.js\":\"ad1c64cc994e17af\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"6ec28e5aed91932a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/swipe-quick-actions/actions.js\":\"c6cc128054049d94\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/swipe-quick-actions/anchor.js\":\"e9bfe72fc18b8cd9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/swipe-quick-actions/events.js\":\"b975c473b602b575\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/swipe-quick-actions/gestureActions.js\":\"c54be9ddee6c309b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/swipe-quick-actions/index.js\":\"922418884093c0a2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"f1c79e9801e1ac5f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/sync-metrics/collect.js\":\"2af284c8e58ae648\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/sync-metrics/index.js\":\"69c51c2d97dfd7ac\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/sync-metrics/record.js\":\"dadcb0bac02b6010\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/system-status/RejectionDialog.js\":\"560e855f3624e9e1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/system-status/SystemStatusHeaderItem.js\":\"cdf99b1805a57aaf\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/system-status/index.js\":\"8f741f3bf961a376\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/system-status/model.js\":\"d86f052e1625b3c9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/system-status/queueCounts.js\":\"f4efaff7f4bd4f72\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/system-status/rejectedHelpers.js\":\"abde4476b57ee18f\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/system-status/rematerializeAction.js\":\"5bbe0e5561608311\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/system-status/useHysteresis.js\":\"00d3bbbcd3184c97\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/ColumnHeaders.js\":\"205bac45bb2b3a4a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/QueryUi.js\":\"998568e019aff003\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/TableLayout.js\":\"5ee629dcfb32acb1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/actions.js\":\"70e9fba9d20573b2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/cellEdits.js\":\"9f5a78fdd8340a80\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/childrenViews.js\":\"08376c66e789cfcb\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/columns.js\":\"ba7a25598645837e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/controller.js\":\"326cb7139b471ac6\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/convert.js\":\"ba801f93550e0066\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/dataExtension.js\":\"3830d25b6ce5edc9\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/index.js\":\"2bda9e08085cb4cc\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/keys.js\":\"563a957094638423\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/model.js\":\"4ef7b30d98a348d3\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/query/QueryText.js\":\"8fd57131a1c83426\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/query/backfill.js\":\"b7d83842ed50033b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/query/completion.js\":\"94b511d07dee1333\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/query/format.js\":\"f8c4aa612a960008\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/query/parse.js\":\"bb8a8854f1836b18\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/query/queryValue.js\":\"6ef15d0c76b4d407\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/query/registrations.js\":\"0bfc16a9959c777d\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/query/source.js\":\"680522954aba372c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/registry.js\":\"4e2d8044cf17548e\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/rowGutter.js\":\"2c7f900e83415916\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/rowVerbs.js\":\"1586a064f76bfc4b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/schema.js\":\"e15faef08755c13a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/tables/sort.js\":\"3295730ebc93c3b2\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/theme-toggle/effect.js\":\"58dfce322cb87fdf\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/theme-toggle/index.js\":\"d0ac351b7ff6d8f1\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/theme-toggle/theme.js\":\"699e8f2899bf0bdf\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/todo/actions.js\":\"81aaa3fcc22110cd\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/todo/dataExtension.js\":\"44edcc401067a5db\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/todo/index.js\":\"ed7ad9851525c1d8\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/todo/schema.js\":\"072fb5fbd775fb64\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/touch-selection/TouchSelectionLayer.js\":\"ed354a0eac2afe5c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/touch-selection/actions.js\":\"c33af8fe9dc06e62\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/touch-selection/defaultItems.js\":\"802b8716ebd3e7b5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/touch-selection/facet.js\":\"aa5a569c75dba703\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/touch-selection/holdRecognizer.js\":\"751b4f304cde93da\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/touch-selection/index.js\":\"6832e85d76591108\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/update-indicator/UpdateIndicator.js\":\"c959214ab64509e5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/update-indicator/index.js\":\"f6909342d4261dbb\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/update-indicator/loadTimes.js\":\"ad88686fc937e33a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/video-player/VideoNotesRenderer.js\":\"b6047ef461a8c623\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/video-player/VideoPlayerRenderer.js\":\"63416beebfa94f9c\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/video-player/VideoTimeStamp.js\":\"2a2c9dade6bd7a12\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/video-player/actions.js\":\"d393a0608263a968\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/video-player/index.js\":\"74d17a698a50caad\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/video-player/markdown.js\":\"27e3bc1cb66d2efd\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/video-player/notes.js\":\"1e479519434162f5\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/video-player/registry.js\":\"6af9794f8344b133\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/video-player/remark-timestamps.js\":\"37ca4ffaeacec513\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/video-player/view.js\":\"b410e668a4d947d0\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/vim-link-hints/LinkHints.js\":\"d8f9f9c427768281\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/vim-link-hints/index.js\":\"818ffa1d9c56fbc6\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/vim-link-hints/model.js\":\"ce6114f56c716a12\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/vim-link-hints/settings.js\":\"423d12c90e22f65b\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/vim-normal-mode/actions.js\":\"a9d1860ea47f1d68\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/vim-normal-mode/index.js\":\"c6bebe6f0aa45537\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/vim-normal-mode/interactions.js\":\"8c0b250c6048f70a\",\"/knowledge-medium/pr-preview/pr-1948/src/plugins/workspace-header/index.js\":\"e24601a0cd536135\",\"/knowledge-medium/pr-preview/pr-1948/src/registerServiceWorker.js\":\"fb14eca4e6349917\",\"/knowledge-medium/pr-preview/pr-1948/src/requestPersistentStorage.js\":\"5094abda94ce278e\",\"/knowledge-medium/pr-preview/pr-1948/src/services/authRequestDeadline.js\":\"044c0ff481d364aa\",\"/knowledge-medium/pr-preview/pr-1948/src/services/authStorage.js\":\"51597cd08fb6a7c1\",\"/knowledge-medium/pr-preview/pr-1948/src/services/powersync.js\":\"c2784bf8da3ba84a\",\"/knowledge-medium/pr-preview/pr-1948/src/services/supabase.js\":\"bd1b3b38225851ba\",\"/knowledge-medium/pr-preview/pr-1948/src/services/uploadErrorClassifier.js\":\"919123af655ea187\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/ActiveContexts.js\":\"6fef130858d36e41\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/HotkeyReconciler.js\":\"fadbd160a2510790\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/WipeLocalDataDialog.js\":\"57494699f0f7fa0c\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/actionDispatch.js\":\"704329559e6dba3f\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/actionKeyHints.js\":\"7f2a011bf3b45e09\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/actionRefItems.js\":\"08110193b14a0326\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/applyKeybindingOverrides.js\":\"14255f3624b0d802\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/blockActions.js\":\"9615eae67f28af7c\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/blockMergeGesture.js\":\"8cd952793cbabeef\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/canonicalizeChord.js\":\"1efd266248261c6d\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/defaultContexts.js\":\"1271ca61f6172818\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/defaultShortcuts.js\":\"f88f69df724baa29\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/effectiveActions.js\":\"5455230ca372d90b\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/formatChord.js\":\"1ebaf8d20f417f0e\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/gestureAction.js\":\"65d3135837c44b4c\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/gestureBinding.js\":\"cd47e523fd7d6113\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/holdRegistry.js\":\"cdb3712e315999a2\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/keybindingConflicts.js\":\"a0aa5368d69ec1a5\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/keybindingOverrides.js\":\"f278f5665de68118\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/pointerAction.js\":\"9fbe046d23eb4944\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/resolve.js\":\"a826f5685e9c842a\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/runAction.js\":\"79237bcc9794c721\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/sequenceMatcher.js\":\"4645f0b0838144d3\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/types.js\":\"4da17ca9c6943114\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/useActionContext.js\":\"0a80e39866d6772d\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/useActionDiscovery.js\":\"ba63133bd2fda5fa\",\"/knowledge-medium/pr-preview/pr-1948/src/shortcuts/utils.js\":\"04f14b3ee072c5f8\",\"/knowledge-medium/pr-preview/pr-1948/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1948/src/sw/bootStore.js\":\"a2c2d6273a548dbf\",\"/knowledge-medium/pr-preview/pr-1948/src/sw/previewDatabases.js\":\"8cb194c63a47558e\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/byteTransform.js\":\"34aae1a5fe11f96e\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/attachmentCleaner.js\":\"91bef58f21a2f533\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/bundle/attachmentParts.js\":\"cbd34316bdb460ac\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/bundle/bundleParts.js\":\"77a9789dce667c46\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/bundle/bundleRecord.js\":\"63b67b9052704c0e\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/bundle/manifest.js\":\"37539d2e5959aa2b\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/bundle/takeBundle.js\":\"9a74804f5f9ae78e\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/bundle/verifyBundle.js\":\"8d214e64b0aff395\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/cleaningStage.js\":\"b35dde560f8c5560\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/conversionKey.js\":\"bb9409455cf9491b\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/conversionServer.js\":\"1836a657d450d559\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/flip.js\":\"79773b72ca5fca52\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/flipAttempts.js\":\"bd71feef39abec92\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/pages.js\":\"21e33e72d2820200\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/preflight.js\":\"80ccd09ebea0e48d\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/reseal.js\":\"d6fddcf46859939b\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/runConversion.js\":\"1a27dc38c6ef9012\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/runLock.js\":\"bf0bf392d3cb9c68\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/sealing.js\":\"68869cf8cb27ed06\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/sealingStage.js\":\"ce608332e719f9d6\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/stage.js\":\"8c8c0b010de90a8c\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/conversion/verifyReseal.js\":\"de859925c3bd6cc5\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/crypto/aad.js\":\"786078da9856a142\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/crypto/aead.js\":\"218c940e7078be96\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/crypto/base32.js\":\"804a38e8ccdffea6\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/crypto/base64url.js\":\"ac6a58a87b6480db\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/crypto/binaryEnvelope.js\":\"7ce58f34c4adf105\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/crypto/byteAead.js\":\"0130addd598da011\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/crypto/canary.js\":\"81aa1c240202b1e4\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/crypto/contentHash.js\":\"3879f3464c196ea1\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/crypto/contentKey.js\":\"00c1887f5b4ecff4\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/crypto/derivedIdNamespace.js\":\"b803c81ff32d4a94\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/crypto/envelope.js\":\"ecc1c65f3c6ea0c7\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/crypto/hex.js\":\"07c5ad13ab4ba746\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/crypto/sha256Hex.js\":\"922498ab937e2395\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/crypto/workspaceKey.js\":\"bd792c84e27ab68e\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/keys/conversionState.js\":\"fdbdf1d30b9f2194\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/keys/flows/createEncryptedWorkspace.js\":\"40ffdd588a0661c2\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/keys/flows/pastedKey.js\":\"994bdaa16d37e305\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"a0d24d1e8bb5bff1\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/keys/flows/upgradeWorkspacePin.js\":\"1f080d30bc72c230\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/keys/keyStore.js\":\"b35c7e8409656e69\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/keys/mintWorkspaceKey.js\":\"6949a89cc254518c\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/keys/modePin.js\":\"3d0912401c26248b\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/keys/openWorkspaceKeys.js\":\"6f893639485432d5\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/keys/resolveWorkspaceEntry.js\":\"2e3a227add2a6c56\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/keys/resolver.js\":\"8e9477612fc4ba9e\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/keys/workspaceAccess.js\":\"76051feb78da9784\",\"/knowledge-medium/pr-preview/pr-1948/src/sync/transform.js\":\"930db7c753b34063\",\"/knowledge-medium/pr-preview/pr-1948/src/themeBootDefaults.js\":\"79957e18e171bff8\",\"/knowledge-medium/pr-preview/pr-1948/src/types.js\":\"aec2750e0fc458b8\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/ClientLocalSettings.js\":\"4774b11c8bd78a11\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/abortableSleep.js\":\"a9e72eb18d68012b\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/array.js\":\"20a1ed0d6d9331f4\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/backlinkAutocomplete.js\":\"2af23345eb4cc67a\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/blockCrumbs.js\":\"4c7afdd32e602d75\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/blockrefAutocomplete.js\":\"037d36ae28f6d31b\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/cadencedIdleJob.js\":\"24c723be29a7c557\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/callbackSet.js\":\"c47e710d694fd9bc\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/clientId.js\":\"3849bd74c069e5f3\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/codemirror.js\":\"7f2776b27273d092\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/codemirrorCompletion.js\":\"d1af4c3f0abdd3d7\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/copy.js\":\"73c967761d082fb0\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/dailyPage.js\":\"c1577fbd5fa4783f\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/dbForensics.js\":\"cb9e723f2ac27b9e\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/dbForensicsHooks.js\":\"6399bf3e431de452\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/deleteBlockThroughUi.js\":\"fc92a3bd739942ca\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/dialogs.js\":\"a161c6c9acd944bf\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/dom.js\":\"cbef96fb5551934f\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/downloadBlob.js\":\"5f76a45bac83cb33\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/drawnWalk.js\":\"f6049dbba66f7f5e\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/exportSqliteDb.js\":\"b5b1cc9c3bdd9b39\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/fileSystemAccess.js\":\"82234645d55fd6b9\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/flipSlide.js\":\"48c465e2291b1d13\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/fnv1a.js\":\"e167a273b18cd2a4\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/formatBytes.js\":\"54f67934b3b5fcfc\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/fuzzyRank.js\":\"45baa2273511c036\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/idbKeyedStore.js\":\"017405bd93bc78be\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/idleCallbackPolyfill.js\":\"5eca67459e9b6541\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/keyboardAwareScroll.js\":\"4aea5a6ef42cd06f\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/keyboardViewport.js\":\"c622b67c2b04689e\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/lastWorkspace.js\":\"1532e6ad9035494b\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/layoutColumns.js\":\"fc0b55e7a4bc32be\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/layoutSessionDom.js\":\"6dd64cfa367287dd\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/layoutSessionId.js\":\"366b6f947b85656b\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/linkClickGestures.js\":\"f73fd695f0834b24\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/linkTargetAutocomplete.js\":\"9b753930176ce11f\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/localDbCorruption.js\":\"e56fcc4fd445487e\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/localDbRecovery.js\":\"8087e7d1251812d4\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/markdownParser.js\":\"98e5fc1f0fd2c041\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/memoize.js\":\"5770665f6e79b1e7\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/nameFieldCommit.js\":\"5a70d0b31bce4afd\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/nameList.js\":\"d3a81a299edf5afe\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/navigation.js\":\"cffb3dfcb08ca134\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/omnilinerNamespace.js\":\"a6b62b4604071803\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/opfsPageScan.js\":\"0409cb3d422a289f\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/panelClearance.js\":\"bb466b5251a83e07\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/panelHistory.js\":\"fa3bca5a549a4da9\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/panelLanes.js\":\"ca3bf42712398a46\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/panelLayoutProjection.js\":\"77a643de981c7964\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/panelScrollAnchor.js\":\"f7c8f397049eeb3a\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/panelUrlFlags.js\":\"c0dc065855c318e3\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/platform.js\":\"ab7cac3ab3325905\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/pluralize.js\":\"b556cf969b337b46\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/propertyCreation.js\":\"9d90c63bcee4ca51\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/propertyNavigation.js\":\"a949c2403ccf4a59\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/propertyValueContext.js\":\"744ca389e881cdbb\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/react.js\":\"d96633d71cf319e4\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/relativeDate.js\":\"f08b218b185394c4\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/relativeTime.js\":\"02480da00374026f\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/renderScope.js\":\"263864954d46d973\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/resolvedThenable.js\":\"63b4092f6e04da41\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/routing.js\":\"7a37e81c0317f57d\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/safeMode.js\":\"5fb45b6b9c7f4089\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/scheduleIdle.js\":\"e07d8cc30936785e\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/screenWakeLock.js\":\"458cacfbcfe42b7e\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/selection.js\":\"9726a8dce49854b3\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/softKeyboardGrab.js\":\"f57d4dfba530880c\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/startupTimeline.js\":\"cef7b881f8dc017c\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/state.js\":\"ac72aa4b7b4bbd9e\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/string.js\":\"4b4f6be76b0a2dca\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/surfaceZoom.js\":\"aa603e562897b53b\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/time.js\":\"aa9125ee4d41f493\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/toast.js\":\"0e4b8c4c55719250\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/toggleStore.js\":\"0d9d9aabf44615fe\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/untilStopped.js\":\"a35710b74050e166\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/userActivity.js\":\"c1c1aca2bfe6a370\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/viewTransition.js\":\"7a23502a0bba2fb7\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/viewport.js\":\"c602e127e3959a8b\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/webLock.js\":\"ef5854c1e59ace93\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/workspaceRecovery.js\":\"e251e7a3b02e1c94\",\"/knowledge-medium/pr-preview/pr-1948/src/utils/workspaceSnapshotStore.js\":\"5f6315f385885aa1\",\"/knowledge-medium/pr-preview/pr-1948/src/vendor/react-compiler-runtime.js\":\"9af2ca9bea9e62e1\",\"/knowledge-medium/pr-preview/pr-1948/src/vendor/react-dom-client.js\":\"809a9676b8e99c4d\",\"/knowledge-medium/pr-preview/pr-1948/src/vendor/react-dom-server-edge.js\":\"9dbbf079601ce849\",\"/knowledge-medium/pr-preview/pr-1948/src/vendor/react-dom-server.js\":\"f97c05b36ecc3996\",\"/knowledge-medium/pr-preview/pr-1948/src/vendor/react-dom-static-edge.js\":\"765a05a44e07ab57\",\"/knowledge-medium/pr-preview/pr-1948/src/vendor/react-dom-static.js\":\"b8c076d954275775\",\"/knowledge-medium/pr-preview/pr-1948/src/vendor/react-dom-test-utils.js\":\"5e2e0e8992c2ae56\",\"/knowledge-medium/pr-preview/pr-1948/src/vendor/react-dom.js\":\"01945dbf213494b0\",\"/knowledge-medium/pr-preview/pr-1948/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1948/src/vendor/react-jsx-runtime.js\":\"95ff13bca81ef445\",\"/knowledge-medium/pr-preview/pr-1948/src/vendor/react.js\":\"b15770c031096adc\",\"/knowledge-medium/pr-preview/pr-1948/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1948/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1948/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

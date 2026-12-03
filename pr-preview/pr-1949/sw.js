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
		buildId: "b7944dce78e3-6a5392fc",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1949/\":\"104b7618f5252be0\",\"/knowledge-medium/pr-preview/pr-1949/index.html\":\"104b7618f5252be0\",\"/knowledge-medium/pr-preview/pr-1949/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1949/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1949/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1949/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1949/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1949/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1949/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1949/assets/FacadeVFS-BU-dQQNg.js\":\"8e173da4ff08b017\",\"/knowledge-medium/pr-preview/pr-1949/assets/OPFSCoopSyncVFS-DLsxT1VR.js\":\"4bcdef772d41f035\",\"/knowledge-medium/pr-preview/pr-1949/assets/OPFSWriteAheadVFS-Ceuh2Jq7.js\":\"730fa9f2d74ac7ce\",\"/knowledge-medium/pr-preview/pr-1949/assets/wa-sqlite-BupwnEzt.js\":\"56c15199f45feb2a\",\"/knowledge-medium/pr-preview/pr-1949/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1949/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1949/assets/wa-sqlite-async-BqUsBj2F.js\":\"283392d9974104a5\",\"/knowledge-medium/pr-preview/pr-1949/assets/worker-3wAcKaRa.js\":\"ae262cb9799eba34\",\"/knowledge-medium/pr-preview/pr-1949/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1949/chunks/app-hjbf4JGy.js\":\"a9f96f8d3999e100\",\"/knowledge-medium/pr-preview/pr-1949/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1949/index.js\":\"e2b57cefb8fb6f55\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1949/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1949/assets/AccessHandlePoolVFS-DWJg9Tg5.js\":\"753d248aadb7cd5d\",\"/knowledge-medium/pr-preview/pr-1949/assets/IDBBatchAtomicVFS-DT_oHPhQ.js\":\"a8d33ee9195c76f3\",\"/knowledge-medium/pr-preview/pr-1949/assets/MemoryVFS-ChrIOHE-.js\":\"7827404cd503493e\",\"/knowledge-medium/pr-preview/pr-1949/assets/SimpleOpfsFileSystem-BkePBvuY.js\":\"5deb6a27182584f5\",\"/knowledge-medium/pr-preview/pr-1949/assets/mc-wa-sqlite-BMCwauU-.js\":\"c063dc6c163cbfbb\",\"/knowledge-medium/pr-preview/pr-1949/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1949/assets/mc-wa-sqlite-async-CtClkPbV.js\":\"51f0028a86f6a518\",\"/knowledge-medium/pr-preview/pr-1949/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1949/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1949/chunks/AccessHandlePoolVFS-YvZEU_k5.js\":\"a2f0e36db9497cb5\",\"/knowledge-medium/pr-preview/pr-1949/chunks/FacadeVFS-Cqt12sLo.js\":\"c6af34603dc966d6\",\"/knowledge-medium/pr-preview/pr-1949/chunks/IDBBatchAtomicVFS-D8pm3-vM.js\":\"1892eb3034c06d8b\",\"/knowledge-medium/pr-preview/pr-1949/chunks/MemoryVFS-aEB2b5WI.js\":\"84bda829436aa61c\",\"/knowledge-medium/pr-preview/pr-1949/chunks/OPFSCoopSyncVFS-BwQzaNwo.js\":\"4ef91d8312e16cfa\",\"/knowledge-medium/pr-preview/pr-1949/chunks/OPFSWriteAheadVFS-BVjuQ-Q4.js\":\"ba241a9ed7f459a2\",\"/knowledge-medium/pr-preview/pr-1949/chunks/Preview-nDFate10.js\":\"fa54ada8ffd352d4\",\"/knowledge-medium/pr-preview/pr-1949/chunks/SimpleOpfsFileSystem-CU2mT31d.js\":\"6ab5b0b5d3dbf7de\",\"/knowledge-medium/pr-preview/pr-1949/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1949/chunks/card-DTE2tk3y.js\":\"320d64f7ded3ce83\",\"/knowledge-medium/pr-preview/pr-1949/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1949/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1949/chunks/dist-BEAvUOdJ.js\":\"f49cc804e9aa6353\",\"/knowledge-medium/pr-preview/pr-1949/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1949/chunks/freezeExtensionImports-CabQhUDQ.js\":\"cb86782657765bbe\",\"/knowledge-medium/pr-preview/pr-1949/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1949/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1949/chunks/mc-wa-sqlite-Chj5OC3s.js\":\"1e404eb1bfcc0d4c\",\"/knowledge-medium/pr-preview/pr-1949/chunks/mc-wa-sqlite-async-3LNlNwjN.js\":\"c24e99e8c7460f6a\",\"/knowledge-medium/pr-preview/pr-1949/chunks/react-B4naufJ1.js\":\"5d556ff91825e2cc\",\"/knowledge-medium/pr-preview/pr-1949/chunks/react-BPwN32Gc.js\":\"4ccb069e4b216999\",\"/knowledge-medium/pr-preview/pr-1949/chunks/react-CmTzt4Uh.js\":\"de73f32939c41460\",\"/knowledge-medium/pr-preview/pr-1949/chunks/react-CvBuiM_4.js\":\"0a200959d9d44112\",\"/knowledge-medium/pr-preview/pr-1949/chunks/react-CzoO3vGc.js\":\"ef67f273066563b4\",\"/knowledge-medium/pr-preview/pr-1949/chunks/react-D1Y7iNil.js\":\"a6943a524db31054\",\"/knowledge-medium/pr-preview/pr-1949/chunks/react-D9AWuOXf.js\":\"9fe806e8570c578f\",\"/knowledge-medium/pr-preview/pr-1949/chunks/react-DpRwyRx4.js\":\"bf43b0d6834a1f6a\",\"/knowledge-medium/pr-preview/pr-1949/chunks/react-dom-server-legacy.browser.production-BHsq5RUB.js\":\"f44d7ed7143f7341\",\"/knowledge-medium/pr-preview/pr-1949/chunks/react-dom-server.browser.production-PleA2d7L.js\":\"485cb5558b541c9b\",\"/knowledge-medium/pr-preview/pr-1949/chunks/react-dom-server.edge.production-CSu4OrF-.js\":\"356a4226f6c7def7\",\"/knowledge-medium/pr-preview/pr-1949/chunks/server.browser-BwhsYBF_.js\":\"42b4cf5a36896189\",\"/knowledge-medium/pr-preview/pr-1949/chunks/textarea-DbzYHHoy.js\":\"925384fbc7702c90\",\"/knowledge-medium/pr-preview/pr-1949/chunks/ui-ddjsvkgO.js\":\"9b19eab9409a9d21\",\"/knowledge-medium/pr-preview/pr-1949/chunks/wa-sqlite-CtK07P4k.js\":\"c83fa4bf511af2a6\",\"/knowledge-medium/pr-preview/pr-1949/chunks/wa-sqlite-async-DYdmUN0R.js\":\"983fc12de4c56af7\",\"/knowledge-medium/pr-preview/pr-1949/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1949/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1949/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1949/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1949/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1949/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1949/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1949/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1949/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1949/src/App.js\":\"577dec1dfd4f87e8\",\"/knowledge-medium/pr-preview/pr-1949/src/appUpdate.js\":\"e6852e330458d57d\",\"/knowledge-medium/pr-preview/pr-1949/src/appVersion.js\":\"7556ce29b40964e3\",\"/knowledge-medium/pr-preview/pr-1949/src/bootstrap/initialLayout.js\":\"ca7a40cce914b02c\",\"/knowledge-medium/pr-preview/pr-1949/src/bootstrap/openWorkspaceData.js\":\"af8c96c5e96c10d6\",\"/knowledge-medium/pr-preview/pr-1949/src/bootstrap/resolveWorkspace.js\":\"35ea75d6d1ee87fd\",\"/knowledge-medium/pr-preview/pr-1949/src/bootstrap/workspaceBootstrap.js\":\"a8f8f04b9edce24c\",\"/knowledge-medium/pr-preview/pr-1949/src/components/BlockComponent.js\":\"8a870eab64ea8489\",\"/knowledge-medium/pr-preview/pr-1949/src/components/BlockCrumbs.js\":\"e0fcc4badd555a5c\",\"/knowledge-medium/pr-preview/pr-1949/src/components/BlockEditor.js\":\"d97524c03d4a19da\",\"/knowledge-medium/pr-preview/pr-1949/src/components/BlockLoadingPlaceholder.js\":\"475a7722dd253b91\",\"/knowledge-medium/pr-preview/pr-1949/src/components/BlockProperties.js\":\"0163cb4e769ec742\",\"/knowledge-medium/pr-preview/pr-1949/src/components/BlockSearchPicker.js\":\"6a3ef8d7056ee922\",\"/knowledge-medium/pr-preview/pr-1949/src/components/ConfirmBulkDeleteDialog.js\":\"2ae4cca15f0ee40b\",\"/knowledge-medium/pr-preview/pr-1949/src/components/DividerHandle.js\":\"699367f36c03544f\",\"/knowledge-medium/pr-preview/pr-1949/src/components/DraftEditor.js\":\"fecb292dbb421d23\",\"/knowledge-medium/pr-preview/pr-1949/src/components/GutterPill.js\":\"df8b62cec1516f63\",\"/knowledge-medium/pr-preview/pr-1949/src/components/Header.js\":\"b68d8717dbddaf5a\",\"/knowledge-medium/pr-preview/pr-1949/src/components/LazyBlockComponent.js\":\"c1b09e3c1f276fcc\",\"/knowledge-medium/pr-preview/pr-1949/src/components/Login.js\":\"4817b78a9bb22ad6\",\"/knowledge-medium/pr-preview/pr-1949/src/components/ZoomableSurface.js\":\"c78b886b1ac0c709\",\"/knowledge-medium/pr-preview/pr-1949/src/components/editModeKeepalive.js\":\"319fe1dd8501074c\",\"/knowledge-medium/pr-preview/pr-1949/src/components/propertyDisplay/PropertyDisplayScope.js\":\"85937102194a7bc9\",\"/knowledge-medium/pr-preview/pr-1949/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"4d49b7900c52b1d0\",\"/knowledge-medium/pr-preview/pr-1949/src/components/propertyEditors/RefPropertyEditor.js\":\"1d1ae9a19411b017\",\"/knowledge-medium/pr-preview/pr-1949/src/components/propertyEditors/RefTargetTypePicker.js\":\"a22c60b4f4a63a1f\",\"/knowledge-medium/pr-preview/pr-1949/src/components/propertyEditors/SelectPropertyEditor.js\":\"2279d3e530497b58\",\"/knowledge-medium/pr-preview/pr-1949/src/components/propertyEditors/TypesPropertyEditor.js\":\"0333db3d49f50e85\",\"/knowledge-medium/pr-preview/pr-1949/src/components/propertyEditors/defaults.js\":\"764f24eac9892cc7\",\"/knowledge-medium/pr-preview/pr-1949/src/components/propertyEditors/kernelValuePresets.js\":\"cbb027e3fad8ad5a\",\"/knowledge-medium/pr-preview/pr-1949/src/components/propertyEditors/selectablePresets.js\":\"5c5904f741cd0b56\",\"/knowledge-medium/pr-preview/pr-1949/src/components/propertyEditors/typesPropertyUi.js\":\"7658a52763f96957\",\"/knowledge-medium/pr-preview/pr-1949/src/components/propertyPanel/AddPropertyForm.js\":\"4e9638c27c212a15\",\"/knowledge-medium/pr-preview/pr-1949/src/components/propertyPanel/PropertyPicker.js\":\"bf8207d7d87dbc33\",\"/knowledge-medium/pr-preview/pr-1949/src/components/propertyPanel/PropertyRow.js\":\"b5f4385ae3a190c0\",\"/knowledge-medium/pr-preview/pr-1949/src/components/propertyPanel/Rows.js\":\"84fbce1bdb015735\",\"/knowledge-medium/pr-preview/pr-1949/src/components/propertyPanel/actions.js\":\"eb90909aa2de745b\",\"/knowledge-medium/pr-preview/pr-1949/src/components/propertyPanel/declarationOnly.js\":\"432d10c147118359\",\"/knowledge-medium/pr-preview/pr-1949/src/components/propertyPanel/layout.js\":\"0da1883633ef3eae\",\"/knowledge-medium/pr-preview/pr-1949/src/components/propertyPanel/model.js\":\"77a8e1dd61d80f57\",\"/knowledge-medium/pr-preview/pr-1949/src/components/propertyPanel/shapeUi.js\":\"9fce9cf6a6d26f70\",\"/knowledge-medium/pr-preview/pr-1949/src/components/propertyPanel/shapes.js\":\"fb1f9390c6014851\",\"/knowledge-medium/pr-preview/pr-1949/src/components/propertyPanel/usePropertyEditingActivation.js\":\"9219411f136c9ee7\",\"/knowledge-medium/pr-preview/pr-1949/src/components/propertyPanel/visibility.js\":\"b12c60ca43a11b60\",\"/knowledge-medium/pr-preview/pr-1949/src/components/propertyPanelSections.js\":\"a6e2e884d5029287\",\"/knowledge-medium/pr-preview/pr-1949/src/components/references/BlockEmbed.js\":\"b9d27d904f4cc8b1\",\"/knowledge-medium/pr-preview/pr-1949/src/components/references/BlockLink.js\":\"0a5c61935c1c27dd\",\"/knowledge-medium/pr-preview/pr-1949/src/components/references/BlockRef.js\":\"32b3659fc50b8a32\",\"/knowledge-medium/pr-preview/pr-1949/src/components/references/CompactReferenceLink.js\":\"2dfc245f8ef31fd7\",\"/knowledge-medium/pr-preview/pr-1949/src/components/references/ReferenceLink.js\":\"9ed78317e14578a8\",\"/knowledge-medium/pr-preview/pr-1949/src/components/references/cycleGuard.js\":\"87dc6af48fd66946\",\"/knowledge-medium/pr-preview/pr-1949/src/components/references/cycleGuardContext.js\":\"cae69394255fa7e7\",\"/knowledge-medium/pr-preview/pr-1949/src/components/references/linkInteraction.js\":\"d19582ed9f09ab58\",\"/knowledge-medium/pr-preview/pr-1949/src/components/references/referenceLayout.js\":\"eecaa7f2f91d228d\",\"/knowledge-medium/pr-preview/pr-1949/src/components/references/useBlockRefAncestors.js\":\"e67ebd23162f63a6\",\"/knowledge-medium/pr-preview/pr-1949/src/components/renderer/BlockGutter.js\":\"864dc89a265576b5\",\"/knowledge-medium/pr-preview/pr-1949/src/components/renderer/BlockInfoDialog.js\":\"d54a3dc94937917b\",\"/knowledge-medium/pr-preview/pr-1949/src/components/renderer/BlockReadText.js\":\"38c387920eebb6a7\",\"/knowledge-medium/pr-preview/pr-1949/src/components/renderer/BlockTypeBlockRenderer.js\":\"43467566cf2392dc\",\"/knowledge-medium/pr-preview/pr-1949/src/components/renderer/BulletHoverCard.js\":\"69cc2c3f26ea8946\",\"/knowledge-medium/pr-preview/pr-1949/src/components/renderer/CodeMirrorContentRenderer.js\":\"e3fe9d41fdb76173\",\"/knowledge-medium/pr-preview/pr-1949/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"e701eb26e035fc35\",\"/knowledge-medium/pr-preview/pr-1949/src/components/renderer/ColumnResizeHandles.js\":\"382901d2c62c98f3\",\"/knowledge-medium/pr-preview/pr-1949/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"6a52bed4fe2c092a\",\"/knowledge-medium/pr-preview/pr-1949/src/components/renderer/DefaultBlockRenderer.js\":\"b7c93f19beee9e74\",\"/knowledge-medium/pr-preview/pr-1949/src/components/renderer/LayoutRenderer.js\":\"50bbff934d564c6d\",\"/knowledge-medium/pr-preview/pr-1949/src/components/renderer/MarkdownContentRenderer.js\":\"e79331ee484e646d\",\"/knowledge-medium/pr-preview/pr-1949/src/components/renderer/MissingDataRenderer.js\":\"c28aa1d9caefb91c\",\"/knowledge-medium/pr-preview/pr-1949/src/components/renderer/PanelRenderer.js\":\"90e51cb3fb46bfae\",\"/knowledge-medium/pr-preview/pr-1949/src/components/renderer/PropertySchemaBlockRenderer.js\":\"5d1193b3cb930556\",\"/knowledge-medium/pr-preview/pr-1949/src/components/renderer/TopLevelRenderer.js\":\"ef671808b44e6a18\",\"/knowledge-medium/pr-preview/pr-1949/src/components/renderer/blockGutterMode.js\":\"558cbaf1a50b01ea\",\"/knowledge-medium/pr-preview/pr-1949/src/components/renderer/blockTitleText.js\":\"f56cae1d8dd7ff10\",\"/knowledge-medium/pr-preview/pr-1949/src/components/renderer/fieldCreationKeydown.js\":\"3d59b9693c6d5fce\",\"/knowledge-medium/pr-preview/pr-1949/src/components/renderer/layoutRootContext.js\":\"130a64b13df6b132\",\"/knowledge-medium/pr-preview/pr-1949/src/components/typeChip/TypeChip.js\":\"d1f023036f7e6deb\",\"/knowledge-medium/pr-preview/pr-1949/src/components/typeChip/chipStyle.js\":\"c6c6405d5f9c9ecb\",\"/knowledge-medium/pr-preview/pr-1949/src/components/ui/anchored-floating.js\":\"c9282324fdb30db4\",\"/knowledge-medium/pr-preview/pr-1949/src/components/ui/button.js\":\"ccbd8f93a0f67589\",\"/knowledge-medium/pr-preview/pr-1949/src/components/ui/card.js\":\"8fce55f0f2282251\",\"/knowledge-medium/pr-preview/pr-1949/src/components/ui/checkbox.js\":\"f493ff0fa03d5c21\",\"/knowledge-medium/pr-preview/pr-1949/src/components/ui/collapsible.js\":\"91fb1490f29c6fae\",\"/knowledge-medium/pr-preview/pr-1949/src/components/ui/command.js\":\"0f1927f044bd1bef\",\"/knowledge-medium/pr-preview/pr-1949/src/components/ui/context-menu.js\":\"f8b8661ba0a45a0e\",\"/knowledge-medium/pr-preview/pr-1949/src/components/ui/dialog.js\":\"1ac9f427ade71723\",\"/knowledge-medium/pr-preview/pr-1949/src/components/ui/dropdown-menu.js\":\"27523bfe1ead9cfb\",\"/knowledge-medium/pr-preview/pr-1949/src/components/ui/floating-listbox.js\":\"481dd40ce39072cb\",\"/knowledge-medium/pr-preview/pr-1949/src/components/ui/index.js\":\"6a0683be8ad24417\",\"/knowledge-medium/pr-preview/pr-1949/src/components/ui/input.js\":\"e75ea44ecacdd7d0\",\"/knowledge-medium/pr-preview/pr-1949/src/components/ui/kbd.js\":\"afcd05541c0b2d15\",\"/knowledge-medium/pr-preview/pr-1949/src/components/ui/label.js\":\"a0835cccfbc0d3ac\",\"/knowledge-medium/pr-preview/pr-1949/src/components/ui/textarea.js\":\"25e29f6e22fc675a\",\"/knowledge-medium/pr-preview/pr-1949/src/components/useEditModeYieldKeepalive.js\":\"b84baa4ec22e5f40\",\"/knowledge-medium/pr-preview/pr-1949/src/components/util/BootFallback.js\":\"081eb46e99ec0d18\",\"/knowledge-medium/pr-preview/pr-1949/src/components/util/FocusedRowLazyMount.js\":\"60442c4007499953\",\"/knowledge-medium/pr-preview/pr-1949/src/components/util/LazyViewportMount.js\":\"5ac310a16184b95f\",\"/knowledge-medium/pr-preview/pr-1949/src/components/util/LocalDbCorruptionFallback.js\":\"8baae887bb351a7c\",\"/knowledge-medium/pr-preview/pr-1949/src/components/util/error.js\":\"4db18e15b315187f\",\"/knowledge-medium/pr-preview/pr-1949/src/components/util/lazyMountRegistry.js\":\"eadbaf70da21c809\",\"/knowledge-medium/pr-preview/pr-1949/src/components/util/suspense.js\":\"83336f10f9bd14cd\",\"/knowledge-medium/pr-preview/pr-1949/src/components/workspace/CreateWorkspaceDialog.js\":\"1d8ccfad673fec46\",\"/knowledge-medium/pr-preview/pr-1949/src/components/workspace/PendingInvitations.js\":\"0cb9fad3f3c94134\",\"/knowledge-medium/pr-preview/pr-1949/src/components/workspace/SyncProgress.js\":\"e02abee7aaa99531\",\"/knowledge-medium/pr-preview/pr-1949/src/components/workspace/UnlockProgress.js\":\"28ee8e759f0721e0\",\"/knowledge-medium/pr-preview/pr-1949/src/components/workspace/WorkspaceKeyGate.js\":\"242c290ad05a8551\",\"/knowledge-medium/pr-preview/pr-1949/src/components/workspace/WorkspaceSettingsDialog.js\":\"41e60d0f3de035bf\",\"/knowledge-medium/pr-preview/pr-1949/src/components/workspace/WorkspaceSwitcher.js\":\"662cc49c1d49dc52\",\"/knowledge-medium/pr-preview/pr-1949/src/components/workspace/WorkspaceSyncGate.js\":\"53d189eb83fcdad2\",\"/knowledge-medium/pr-preview/pr-1949/src/components/workspace/conversion/ConversionFlow.js\":\"7432ca23c7419c9a\",\"/knowledge-medium/pr-preview/pr-1949/src/components/workspace/conversion/ConversionFlowHost.js\":\"db0606594bb5c7ad\",\"/knowledge-medium/pr-preview/pr-1949/src/components/workspace/conversion/EncryptionSection.js\":\"801432a71a0368c7\",\"/knowledge-medium/pr-preview/pr-1949/src/components/workspace/conversion/attachmentPrompts.js\":\"964e71d9afabd81c\",\"/knowledge-medium/pr-preview/pr-1949/src/components/workspace/conversion/bundleFolderPrompts.js\":\"c5403cdf56b3d78c\",\"/knowledge-medium/pr-preview/pr-1949/src/components/workspace/conversion/conversionFlowDeps.js\":\"c7cd995a95cd10b3\",\"/knowledge-medium/pr-preview/pr-1949/src/components/workspace/conversion/conversionFlowStore.js\":\"44fdb54f6c3d1866\",\"/knowledge-medium/pr-preview/pr-1949/src/components/workspace/conversion/flowUi.js\":\"2cccfe6d89c0c1ba\",\"/knowledge-medium/pr-preview/pr-1949/src/components/workspace/conversion/useConversionRun.js\":\"a9d4eed5f9c719fe\",\"/knowledge-medium/pr-preview/pr-1949/src/components/workspace/keyUi.js\":\"c924843073869f4b\",\"/knowledge-medium/pr-preview/pr-1949/src/components/workspace/useCloseOnKeyLoss.js\":\"6842b438bc686a17\",\"/knowledge-medium/pr-preview/pr-1949/src/components/workspace/useCloseOnServerE2ee.js\":\"218c5497105af255\",\"/knowledge-medium/pr-preview/pr-1949/src/components/workspace/workspaceUnlocked.js\":\"a2b853f1bbf657e7\",\"/knowledge-medium/pr-preview/pr-1949/src/context/backgroundSubtree.js\":\"b4063b8a89cff176\",\"/knowledge-medium/pr-preview/pr-1949/src/context/block.js\":\"09b788d74994a3fd\",\"/knowledge-medium/pr-preview/pr-1949/src/context/layoutWsContext.js\":\"03c738a87cdfe1d5\",\"/knowledge-medium/pr-preview/pr-1949/src/context/propertyDisplay.js\":\"a3a9729299060782\",\"/knowledge-medium/pr-preview/pr-1949/src/context/repo.js\":\"65c11571d370b6d9\",\"/knowledge-medium/pr-preview/pr-1949/src/data/aliasClaim.js\":\"404beb90bc12a673\",\"/knowledge-medium/pr-preview/pr-1949/src/data/aliasSeatNamespace.js\":\"17c3583d327c86ff\",\"/knowledge-medium/pr-preview/pr-1949/src/data/api/blockData.js\":\"c308a33ec982b778\",\"/knowledge-medium/pr-preview/pr-1949/src/data/api/blockType.js\":\"8807ba3f3b288004\",\"/knowledge-medium/pr-preview/pr-1949/src/data/api/changeScope.js\":\"8178b6db3be4b6ab\",\"/knowledge-medium/pr-preview/pr-1949/src/data/api/codecs.js\":\"256e13a91d6b76fa\",\"/knowledge-medium/pr-preview/pr-1949/src/data/api/derivedData.js\":\"a77774816a776650\",\"/knowledge-medium/pr-preview/pr-1949/src/data/api/errors.js\":\"d2f3a62f4f49e224\",\"/knowledge-medium/pr-preview/pr-1949/src/data/api/events.js\":\"d75b28c054364434\",\"/knowledge-medium/pr-preview/pr-1949/src/data/api/handle.js\":\"6f3fecca7fe0dcc4\",\"/knowledge-medium/pr-preview/pr-1949/src/data/api/index.js\":\"41769d7d7f4ad9df\",\"/knowledge-medium/pr-preview/pr-1949/src/data/api/mutator.js\":\"8bab7a88c19ad241\",\"/knowledge-medium/pr-preview/pr-1949/src/data/api/processor.js\":\"6852ac75524dddae\",\"/knowledge-medium/pr-preview/pr-1949/src/data/api/propertySchema.js\":\"e64e4352bb3a56da\",\"/knowledge-medium/pr-preview/pr-1949/src/data/api/query.js\":\"2601bdce94fd7b0a\",\"/knowledge-medium/pr-preview/pr-1949/src/data/api/sameTxProcessor.js\":\"6901e5a71dad9360\",\"/knowledge-medium/pr-preview/pr-1949/src/data/api/schema.js\":\"6f3fecca7fe0dcc4\",\"/knowledge-medium/pr-preview/pr-1949/src/data/api/tx.js\":\"6f3fecca7fe0dcc4\",\"/knowledge-medium/pr-preview/pr-1949/src/data/api/typedBlockQuery.js\":\"ec36b0d926566483\",\"/knowledge-medium/pr-preview/pr-1949/src/data/api/user.js\":\"622bab2589d91f0c\",\"/knowledge-medium/pr-preview/pr-1949/src/data/api/valuePresetCore.js\":\"26221a7707ba1e7b\",\"/knowledge-medium/pr-preview/pr-1949/src/data/api/valuePresets.js\":\"580ff21bfedd17e0\",\"/knowledge-medium/pr-preview/pr-1949/src/data/attachmentCleanerIOVerb.js\":\"4ad53d825f65b9ef\",\"/knowledge-medium/pr-preview/pr-1949/src/data/block.js\":\"8ef0a6f82a397a20\",\"/knowledge-medium/pr-preview/pr-1949/src/data/blockCache.js\":\"816071b9914fe0a0\",\"/knowledge-medium/pr-preview/pr-1949/src/data/blockId.js\":\"1d89ca36cd118842\",\"/knowledge-medium/pr-preview/pr-1949/src/data/blockLiveness.js\":\"d9633adf13f6bc72\",\"/knowledge-medium/pr-preview/pr-1949/src/data/blockMerge.js\":\"996970463f5f23a2\",\"/knowledge-medium/pr-preview/pr-1949/src/data/blockSchema.js\":\"35552eee11c5d81b\",\"/knowledge-medium/pr-preview/pr-1949/src/data/blockTypeLookup.js\":\"c6d84d8f6dfe71ff\",\"/knowledge-medium/pr-preview/pr-1949/src/data/blockTypes.js\":\"7cb230469bca6398\",\"/knowledge-medium/pr-preview/pr-1949/src/data/childrenView.js\":\"b2c9808cec1a09ee\",\"/knowledge-medium/pr-preview/pr-1949/src/data/clientContext.js\":\"7b0a46a6ea97c848\",\"/knowledge-medium/pr-preview/pr-1949/src/data/dbFileSiblings.js\":\"49c203cd1022fc18\",\"/knowledge-medium/pr-preview/pr-1949/src/data/definitionSeeds.js\":\"6bc331483a5c0811\",\"/knowledge-medium/pr-preview/pr-1949/src/data/derivedIds.js\":\"d2afdabd4d89292b\",\"/knowledge-medium/pr-preview/pr-1949/src/data/drawnSubtree.js\":\"0bb273cc540286dc\",\"/knowledge-medium/pr-preview/pr-1949/src/data/facetBridge.js\":\"24de16fea9a94e27\",\"/knowledge-medium/pr-preview/pr-1949/src/data/facets.js\":\"ae53c485b50890db\",\"/knowledge-medium/pr-preview/pr-1949/src/data/globalState.js\":\"d8f766a2aa2da83b\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/aliasClaimRederiveProcessor.js\":\"79d9bbde3276db01\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/ancestorBatch.js\":\"3a858c698dc3037a\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/blockTypeTypeifyProcessor.js\":\"44eae4771a2d606a\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/clientSchema.js\":\"25846ca8126104c2\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/commitPipeline.js\":\"7096dd24ad90519f\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/devAssertions.js\":\"73f2f326994507a8\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/firstSync.js\":\"621fa00c47dd9250\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/freshInitialLoad.js\":\"1ec577482ca5bf69\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/graphBackfillClaim.js\":\"b49624f41bc6f753\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/handleStore.js\":\"3e68a8714b2db4b0\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/idleMarkerJobs.js\":\"86ba22459a5ec0e3\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/initialDownload.js\":\"6a5f19d980e636ad\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/initializeClientDatabase.js\":\"473129eb9bcc41d3\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/jsonCanonical.js\":\"ea1d046f6cd5747a\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/kernelInvalidation.js\":\"edefab7ae25192d3\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/kernelProcessors.js\":\"c8f10a2fa0a9b5bf\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/kernelQueries.js\":\"708ea0d34bf8738a\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/mergeTypeMembershipProcessor.js\":\"013cef283fbc06ba\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/normalizeReferencesProcessor.js\":\"c725ff33b353c669\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/poolInstrumentation.js\":\"1e80c6fe7d9a6689\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/processorRunner.js\":\"19205fb4159b2d9b\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/propertyCellBackfill.js\":\"7267dde6093370b2\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/propertyChildMint.js\":\"a772c6db22f62647\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/propertyChildrenProcessor.js\":\"04952bd425b50e0a\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/propertyDefinitionChangeProcessor.js\":\"f7bc102dfa8bb427\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/propertyDefinitionSynthesis.js\":\"999c775b3893c29c\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/propertyKeyScan.js\":\"613f3932d3aa1dff\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/propertySchemaResolution.js\":\"c0c0171b706030f4\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/propertyValueEdits.js\":\"6e84c6392aa4fa7d\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/raiseProtocol.js\":\"85fbf1b90e3075e4\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/readBatch.js\":\"94b588e0732a688f\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/refProjection.js\":\"77b2821dadd819b8\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/referenceTargetLookups.js\":\"3feccc37352d6705\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/referenceTargetProcessor.js\":\"d48f98fddb1b0ee4\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/replayMerge.js\":\"751315d72a8de25c\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/sqlBinds.js\":\"f096e821e6631f36\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"d5bad4ef729ae860\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/syncObserver/arrivalProcessors.js\":\"4633f0c473857ef0\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/syncObserver/invalidate.js\":\"080f9a856aa450fb\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/syncObserver/materialize.js\":\"c5a96f105c06ac09\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/syncObserver/observer.js\":\"c3a539ecea4805ae\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/syncObserver/reconcile.js\":\"86169dcde97c2c81\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/timingMetrics.js\":\"652c0c6af2e6d0d3\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/treeQueries.js\":\"d1b59ba1194bc7f2\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/txEngine.js\":\"d39f6fc421725ec8\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/txSnapshots.js\":\"c5dbec90b7ff15cf\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/typedBlockQuery.js\":\"fc67757e6cd9696e\",\"/knowledge-medium/pr-preview/pr-1949/src/data/internals/undoManager.js\":\"719d365bc6332660\",\"/knowledge-medium/pr-preview/pr-1949/src/data/invalidation.js\":\"57a5f7f05ac55f83\",\"/knowledge-medium/pr-preview/pr-1949/src/data/kernelDataExtension.js\":\"13f872a868b2c8d9\",\"/knowledge-medium/pr-preview/pr-1949/src/data/kernelPage.js\":\"b9a3051b23b326f8\",\"/knowledge-medium/pr-preview/pr-1949/src/data/kernelValuePresetCores.js\":\"5dbc585a9291d825\",\"/knowledge-medium/pr-preview/pr-1949/src/data/localDbCorruptionSignal.js\":\"a9dd0d0daf3fc6fb\",\"/knowledge-medium/pr-preview/pr-1949/src/data/localDbStorage.js\":\"d4235d62e2b3d00d\",\"/knowledge-medium/pr-preview/pr-1949/src/data/localDbVfs.js\":\"0b9906999644fccb\",\"/knowledge-medium/pr-preview/pr-1949/src/data/localSchema.js\":\"6fde15069caf14ef\",\"/knowledge-medium/pr-preview/pr-1949/src/data/maintenance.js\":\"142bbae72c7b1e5d\",\"/knowledge-medium/pr-preview/pr-1949/src/data/mergeProperties.js\":\"e11ac11cc9aee06d\",\"/knowledge-medium/pr-preview/pr-1949/src/data/metricsConsoleHook.js\":\"dfccfa8622cd8a88\",\"/knowledge-medium/pr-preview/pr-1949/src/data/migrationsPage.js\":\"f0901019d8abbf8a\",\"/knowledge-medium/pr-preview/pr-1949/src/data/mutators.js\":\"5b03d3502b66a308\",\"/knowledge-medium/pr-preview/pr-1949/src/data/orderKey.js\":\"f768d3d66047f406\",\"/knowledge-medium/pr-preview/pr-1949/src/data/orderKeyPlacement.js\":\"9cd6ca75795fc1f2\",\"/knowledge-medium/pr-preview/pr-1949/src/data/outlineSurface.js\":\"f511bd7f106f00fe\",\"/knowledge-medium/pr-preview/pr-1949/src/data/pendingEditorContent.js\":\"d3720f878a292c63\",\"/knowledge-medium/pr-preview/pr-1949/src/data/pendingUploadsSql.js\":\"803661531a01b578\",\"/knowledge-medium/pr-preview/pr-1949/src/data/pluginStateExtensions.js\":\"4d452328f59428c6\",\"/knowledge-medium/pr-preview/pr-1949/src/data/powerSyncLogger.js\":\"e99fe78780e1f4fd\",\"/knowledge-medium/pr-preview/pr-1949/src/data/projectorRuntime.js\":\"2bf3ef7717ecc097\",\"/knowledge-medium/pr-preview/pr-1949/src/data/properties.js\":\"20aef09293a7d09a\",\"/knowledge-medium/pr-preview/pr-1949/src/data/propertiesPage.js\":\"b7ce425b4871660e\",\"/knowledge-medium/pr-preview/pr-1949/src/data/propertyChildren.js\":\"51eaaa4f530faa3b\",\"/knowledge-medium/pr-preview/pr-1949/src/data/propertyDefinitionFanout.js\":\"135f1b90a9bcc6bb\",\"/knowledge-medium/pr-preview/pr-1949/src/data/propertyDefinitionMetadata.js\":\"47ee1b6fb2fc11e4\",\"/knowledge-medium/pr-preview/pr-1949/src/data/propertyDefinitionRegistry.js\":\"740e62d82cd63aa5\",\"/knowledge-medium/pr-preview/pr-1949/src/data/propertyDisplayMode.js\":\"f256d95c23eed2c9\",\"/knowledge-medium/pr-preview/pr-1949/src/data/propertyRowCreation.js\":\"bc1fea01ad9fc768\",\"/knowledge-medium/pr-preview/pr-1949/src/data/propertySchemaCreation.js\":\"9137385abf8849ac\",\"/knowledge-medium/pr-preview/pr-1949/src/data/propertySeeds.js\":\"eb1f5b2d7a4d7824\",\"/knowledge-medium/pr-preview/pr-1949/src/data/recentsPage.js\":\"a942c417bff10203\",\"/knowledge-medium/pr-preview/pr-1949/src/data/refTargetComparableProperty.js\":\"ffe623c144b67015\",\"/knowledge-medium/pr-preview/pr-1949/src/data/referenceBlock.js\":\"5e61c6a801673520\",\"/knowledge-medium/pr-preview/pr-1949/src/data/rejectedUploads.js\":\"5d85ab8854357f5f\",\"/knowledge-medium/pr-preview/pr-1949/src/data/releasePowerSyncConnection.js\":\"41a67ed7b2a8358b\",\"/knowledge-medium/pr-preview/pr-1949/src/data/repo.js\":\"d5b3d991fb4e3961\",\"/knowledge-medium/pr-preview/pr-1949/src/data/repoProvider.js\":\"01d265c7b70edc4f\",\"/knowledge-medium/pr-preview/pr-1949/src/data/rowProperty.js\":\"f8e46f05393ca074\",\"/knowledge-medium/pr-preview/pr-1949/src/data/searchFilter.js\":\"3e8b599815ce348b\",\"/knowledge-medium/pr-preview/pr-1949/src/data/seedIdentityLedger.js\":\"e035ebf40b475b99\",\"/knowledge-medium/pr-preview/pr-1949/src/data/stateBlocks.js\":\"cd204c87d591b22c\",\"/knowledge-medium/pr-preview/pr-1949/src/data/structuralEditPolicy.js\":\"445d92e4f8a54705\",\"/knowledge-medium/pr-preview/pr-1949/src/data/structuralInsert.js\":\"8cc605df53a22bfd\",\"/knowledge-medium/pr-preview/pr-1949/src/data/subtreeDelete.js\":\"c271d3dcfb74aeae\",\"/knowledge-medium/pr-preview/pr-1949/src/data/syncStreamLock.js\":\"a3e9b2c1a67f98ec\",\"/knowledge-medium/pr-preview/pr-1949/src/data/syncedTableSqlRecognizer.js\":\"e85feb258cd41149\",\"/knowledge-medium/pr-preview/pr-1949/src/data/syncedTableWriteGuard.js\":\"a11cbf453f5c547d\",\"/knowledge-medium/pr-preview/pr-1949/src/data/targets.js\":\"3a92adf47b3ec5a2\",\"/knowledge-medium/pr-preview/pr-1949/src/data/typeColors.js\":\"7b872f34a6c57725\",\"/knowledge-medium/pr-preview/pr-1949/src/data/typeDefinitionMetadata.js\":\"3db804b094268e65\",\"/knowledge-medium/pr-preview/pr-1949/src/data/typeDefinitionRegistry.js\":\"0e0cab5e32884941\",\"/knowledge-medium/pr-preview/pr-1949/src/data/typeExtraction.js\":\"b2ef251f5c5114b5\",\"/knowledge-medium/pr-preview/pr-1949/src/data/typeInitialValues.js\":\"37964dfcc16d2219\",\"/knowledge-medium/pr-preview/pr-1949/src/data/typePropertyGroups.js\":\"58610ebea04e24c8\",\"/knowledge-medium/pr-preview/pr-1949/src/data/typeSeeds.js\":\"18c4956d976b0da7\",\"/knowledge-medium/pr-preview/pr-1949/src/data/typeTagger.js\":\"d78bf6e795cecaa1\",\"/knowledge-medium/pr-preview/pr-1949/src/data/typedRecords.js\":\"022147d4baaddbf1\",\"/knowledge-medium/pr-preview/pr-1949/src/data/typesPage.js\":\"145b3590359dddda\",\"/knowledge-medium/pr-preview/pr-1949/src/data/userPrefs.js\":\"33109318316d554b\",\"/knowledge-medium/pr-preview/pr-1949/src/data/userSchemasService.js\":\"7463cf2c3034ddc5\",\"/knowledge-medium/pr-preview/pr-1949/src/data/userTypesService.js\":\"24b13190a4049601\",\"/knowledge-medium/pr-preview/pr-1949/src/data/valuePresetRegistry.js\":\"45d7d92bc19f05b9\",\"/knowledge-medium/pr-preview/pr-1949/src/data/visibleChildren.js\":\"d6edd34aafadd707\",\"/knowledge-medium/pr-preview/pr-1949/src/data/workspaceConversion.js\":\"5bd40ded85b2b796\",\"/knowledge-medium/pr-preview/pr-1949/src/data/workspaceFirstSync.js\":\"2c6c2150b8d67989\",\"/knowledge-medium/pr-preview/pr-1949/src/data/workspaceIdNamespace.js\":\"6aab1ef37564bde8\",\"/knowledge-medium/pr-preview/pr-1949/src/data/workspaceSchema.js\":\"3f388a3d46781778\",\"/knowledge-medium/pr-preview/pr-1949/src/data/workspaces.js\":\"dbadf2312cd00191\",\"/knowledge-medium/pr-preview/pr-1949/src/data/writeAheadLog.js\":\"c889eae07dbcfc44\",\"/knowledge-medium/pr-preview/pr-1949/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1949/src/editor/BlockPasteShellDecorator.js\":\"bfb9bbffd4be6209\",\"/knowledge-medium/pr-preview/pr-1949/src/editor/atTrigger.js\":\"87a337e23f51ae18\",\"/knowledge-medium/pr-preview/pr-1949/src/editor/autocomplete.js\":\"f07e5dfb152112c9\",\"/knowledge-medium/pr-preview/pr-1949/src/editor/codeMirrorExtensions.js\":\"2524397c6eb34714\",\"/knowledge-medium/pr-preview/pr-1949/src/editor/contentFlush.js\":\"d1fe41f7d3500ba5\",\"/knowledge-medium/pr-preview/pr-1949/src/editor/defaultInteractions.js\":\"ea2c6347d8ae1e7a\",\"/knowledge-medium/pr-preview/pr-1949/src/editor/editSettleSignal.js\":\"de0f3dd19e0ba2cb\",\"/knowledge-medium/pr-preview/pr-1949/src/editor/insertImage.js\":\"0df136718c385d02\",\"/knowledge-medium/pr-preview/pr-1949/src/editor/referenceCompletionRange.js\":\"f8c0e7fad7d24859\",\"/knowledge-medium/pr-preview/pr-1949/src/editor/referenceTargetTypes.js\":\"1935c5aff4e5f899\",\"/knowledge-medium/pr-preview/pr-1949/src/editor/syntaxContext.js\":\"e94481eddf6d67f7\",\"/knowledge-medium/pr-preview/pr-1949/src/editor/triggerMatch.js\":\"280fc171cca8e315\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/AppRuntimeProvider.js\":\"25ba9b8b87fbf0cf\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/BlockFocusShellDecorator.js\":\"015729f0409a504b\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/ExtensionRenderBoundary.js\":\"947a251a1f0b54f1\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/PanelContentRecovery.js\":\"ffade2601dfc63ee\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/apiCatalog.js\":\"b2bafb04576268cc\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/appRuntimeController.js\":\"df15454b8f9afc3a\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/approveExtensionHere.js\":\"e0e7181812cd57f6\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/armedCutAppMount.js\":\"2a0160b1b2befab1\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/batchableKeyedStore.js\":\"6822de39da7b082d\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/blockInteraction.js\":\"f791dc0046476ef6\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/blockSelectionAction.js\":\"d148278e3810c00f\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/buildApprovalRecord.js\":\"2ffb6d77c1a7c611\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/compileExtensionModule.js\":\"13a45b1c2a20f7dd\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/compiledModuleCache.js\":\"64138b3fb8945c6f\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/continuousGestures.js\":\"8dc41d229e684cef\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/core.js\":\"707fd3d19dee4654\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/defaultRenderers.js\":\"64fc9495a6f97355\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/definitionFanoutAppMount.js\":\"9b3afb15b0220b21\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/dialogAppMount.js\":\"b4ec0a0dd2111740\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/dynamicExtensionSeeds.js\":\"c6b643a5bebea6c6\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/dynamicExtensions.js\":\"dd81578422b05982\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/exampleExtensions.js\":\"fa6765c26ee8ebb9\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/extensionApprovalStatus.js\":\"de6713fab123ec3d\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/extensionImportPolicy.js\":\"a7f378edee592825\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/extensionLoadErrorToast.js\":\"1e0f4f31f982f36e\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/extensionLoadErrors.js\":\"e308527c02f41e09\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/extensionLookup.js\":\"b247013b16351f94\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/extensionToggles.js\":\"d0c2d27ee06dff59\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/extensionUtilitiesCss.js\":\"4a05818536b6c3ef\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/kernelPageDeletionGuard.js\":\"f63cd88a21359c11\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/liveRuntime.js\":\"2871d002d5ab7564\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/normalizeExtensionSource.js\":\"e8516d753d25f1d1\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/openExtensionsSettings.js\":\"6a40175664e76900\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/overridesCache.js\":\"44875e7bea137a73\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/pluginIds.js\":\"1fa98c03098cbaa0\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/processorRejectionToast.js\":\"236fec6b6ccbd4cd\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/runtimeActions.js\":\"6f5bf8259a2f1bf5\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/runtimeContext.js\":\"1231e54db1747023\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/staticAppExtensions.js\":\"0c11be4057c13d75\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/staticDataExtensions.js\":\"f40f49b4cb6ab821\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/toastAppMount.js\":\"ed66b0f152880170\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/transpileExtension.js\":\"868231f92296fdf8\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/useOverrides.js\":\"6426d266dc655877\",\"/knowledge-medium/pr-preview/pr-1949/src/extensions/useShortcutSurfaceActivations.js\":\"e9e1d955c94c7b7f\",\"/knowledge-medium/pr-preview/pr-1949/src/facets/discoverToggleTree.js\":\"2ab461dc9f5871cf\",\"/knowledge-medium/pr-preview/pr-1949/src/facets/facet.js\":\"0c29ef9d0659ba5c\",\"/knowledge-medium/pr-preview/pr-1949/src/facets/resolveAppRuntime.js\":\"4d822c2e2e6604f8\",\"/knowledge-medium/pr-preview/pr-1949/src/facets/runtimeEvents.js\":\"49b9f4f720310752\",\"/knowledge-medium/pr-preview/pr-1949/src/facets/togglable.js\":\"ed8653ddb35cdd87\",\"/knowledge-medium/pr-preview/pr-1949/src/facets/variantFacet.js\":\"20dc950ea98b75b8\",\"/knowledge-medium/pr-preview/pr-1949/src/facets/verbFacet.js\":\"c03dd3ce54c6f13e\",\"/knowledge-medium/pr-preview/pr-1949/src/hooks/block.js\":\"52a28eed23f0e0f0\",\"/knowledge-medium/pr-preview/pr-1949/src/hooks/focusedChild.js\":\"2413bc10728ba9eb\",\"/knowledge-medium/pr-preview/pr-1949/src/hooks/propertySchemas.js\":\"e6366b4c04125d97\",\"/knowledge-medium/pr-preview/pr-1949/src/hooks/typeRegistry.js\":\"1a481230857a0d77\",\"/knowledge-medium/pr-preview/pr-1949/src/hooks/useAncestorCrumbs.js\":\"056fbf959c22956f\",\"/knowledge-medium/pr-preview/pr-1949/src/hooks/useAutocompleteListbox.js\":\"6cfb743ea55a22e7\",\"/knowledge-medium/pr-preview/pr-1949/src/hooks/useDebouncedSearch.js\":\"b66dc78310a1995b\",\"/knowledge-medium/pr-preview/pr-1949/src/hooks/useDebouncedValue.js\":\"17f365bf91dad648\",\"/knowledge-medium/pr-preview/pr-1949/src/hooks/useFacetValue.js\":\"4ccbafc7f08c2d7f\",\"/knowledge-medium/pr-preview/pr-1949/src/hooks/useIsFocalRender.js\":\"842fde617c9e9b1b\",\"/knowledge-medium/pr-preview/pr-1949/src/hooks/useIsReadOnly.js\":\"e325bf3746ce0f28\",\"/knowledge-medium/pr-preview/pr-1949/src/hooks/useMaterializeBacklog.js\":\"80fda3af4abe1d6c\",\"/knowledge-medium/pr-preview/pr-1949/src/hooks/useMinuteClock.js\":\"08e78505c0f98386\",\"/knowledge-medium/pr-preview/pr-1949/src/hooks/usePanelLayoutProjection.js\":\"4f2ee54e370b6424\",\"/knowledge-medium/pr-preview/pr-1949/src/hooks/usePendingInvitations.js\":\"4198b685d664473a\",\"/knowledge-medium/pr-preview/pr-1949/src/hooks/useRendererRegistry.js\":\"55c58978c385a093\",\"/knowledge-medium/pr-preview/pr-1949/src/hooks/useRetainedFieldRows.js\":\"f1c297acc56a69ea\",\"/knowledge-medium/pr-preview/pr-1949/src/hooks/useWorkspaces.js\":\"f43c05e922ff1555\",\"/knowledge-medium/pr-preview/pr-1949/src/lib/utils.js\":\"38c80c4f540aa46a\",\"/knowledge-medium/pr-preview/pr-1949/src/main.js\":\"dff5221f0a645727\",\"/knowledge-medium/pr-preview/pr-1949/src/markdown/MarkdownImage.js\":\"58487886dea48163\",\"/knowledge-medium/pr-preview/pr-1949/src/markdown/blockSeparators.js\":\"6d852e82a74df204\",\"/knowledge-medium/pr-preview/pr-1949/src/markdown/context.js\":\"b33fd36d620da090\",\"/knowledge-medium/pr-preview/pr-1949/src/markdown/defaultMarkdownExtension.js\":\"7ce8825d666822e4\",\"/knowledge-medium/pr-preview/pr-1949/src/markdown/extensions.js\":\"43babc6b4b21a1f5\",\"/knowledge-medium/pr-preview/pr-1949/src/markdown/renderMarkdownHtml.js\":\"eeca3b06d5601816\",\"/knowledge-medium/pr-preview/pr-1949/src/minimal-editor.js\":\"85153c1b860d11cc\",\"/knowledge-medium/pr-preview/pr-1949/src/paste/armedCut.js\":\"7c9d3ccee27fc0ae\",\"/knowledge-medium/pr-preview/pr-1949/src/paste/captureMediaVerb.js\":\"0a3bc01e3e099a22\",\"/knowledge-medium/pr-preview/pr-1949/src/paste/clipboard.js\":\"7f8c11f38122e2a8\",\"/knowledge-medium/pr-preview/pr-1949/src/paste/decision.js\":\"0ffdcd5c230107cb\",\"/knowledge-medium/pr-preview/pr-1949/src/paste/operations.js\":\"7c1d3508d13f0c62\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/account-header/AccountHeaderItem.js\":\"66e460586509c2fc\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/account-header/index.js\":\"3eaa037cd9b2f791\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"f9a5277b67911686\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-dispatch-companion/askAgent.js\":\"868f290fddd890af\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-dispatch-companion/askedStore.js\":\"8242754cd9ce9d8d\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"477a5d00b28c0353\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-dispatch-companion/chipState.js\":\"c72470a0703e0109\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-dispatch-companion/dataExtension.js\":\"7f6abe587e0d92cd\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-dispatch-companion/index.js\":\"6860dbf5da196281\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"7d7dff542da0e046\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-dispatch-companion/retryAgent.js\":\"c423c9faa3a08208\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-dispatch-companion/schema.js\":\"769d43dad5ea7600\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/AgentTokensDialog.js\":\"51891f58d31c103b\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/BridgePairingDialog.js\":\"73480ec6cc412203\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/addMedia.js\":\"a5bda3d220ec20b6\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/agentViews/backlinks.js\":\"1cb92e7404a39f79\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/agentViews/block.js\":\"352fc8381dbd3248\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/agentViews/context.js\":\"cf81b099ffb7a286\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/agentViews/displayIds.js\":\"eb2e71c70d6d17cf\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/agentViews/index.js\":\"bec1abe2ffe80b9a\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/agentViews/outline.js\":\"d5eafc81ac3447ef\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/agentViews/properties.js\":\"ddec35106b7155d5\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/agentViews/refs.js\":\"e29a174fd909f5a2\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"36e85910513c14cd\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/agentViews/search.js\":\"c94c59eb530c7b6c\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/agentViews/shared.js\":\"688ef75e749ab3eb\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"3599ec4dff482f71\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/agentViews/text.js\":\"448361a51b8d4613\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/agentWrites.js\":\"57bf7a28f5d865d5\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/authoringCatalog.js\":\"6ba3b992ae503ad3\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/blockRefTargets.js\":\"c5bc003e260f0493\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/bridge.js\":\"b2376f577c834c77\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/bridgeLoop.js\":\"acbe74ed0c161ac7\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/changeHistory.js\":\"82f81fbd81628db3\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/commands.js\":\"601d4f9cc4128989\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/commentsCommands.js\":\"99b99fe36f31eba1\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/dataExtension.js\":\"e1fa71be26dfdc4f\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/dataModelGuide.js\":\"10406ffbbd6ff4fa\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/dayPropertyInputs.js\":\"84d06d270eaec86b\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/describeRuntime.js\":\"106bd952cbb18a88\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/extensionLint.js\":\"d00aea2ccaba8a99\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/grainAudit.js\":\"c5743e5c1393285f\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/healthCommand.js\":\"bcd0811187536376\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/index.js\":\"6e96bdad387aa9fd\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/presetIdentity.js\":\"1074058c11216b0b\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"ec62c77d69f02f02\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/readMedia.js\":\"4843897242031731\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/schema.js\":\"317365dd70a28530\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/serialization.js\":\"6aee17cdc810ccb9\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/targets.js\":\"a74557cf3928767f\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/tokens.js\":\"4f19bcffd93d6440\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/watchEvents.js\":\"ce0bc708218d49b0\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/workspaceGuard.js\":\"a9e3698e567277e8\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/agent-runtime/writeCommands.js\":\"f908a5f7e5234dee\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/alias/AliasCollisionToast.js\":\"cb08e1afc52f012f\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/alias/DuplicateNameBanner.js\":\"09592a77dfd5662b\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/alias/collisionMerge.js\":\"0bcd6bf3cbe52608\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/alias/dataExtension.js\":\"eb9c7cca666e732d\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/alias/index.js\":\"714b434ae77e7796\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/alias/mergeCollisionAction.js\":\"3567faaf8ae6526d\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/alias/pageStyling.js\":\"dd955fa361124343\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/alias/rejectionToast.js\":\"649c4a474fa2f55b\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/alias/syncProcessor.js\":\"130634f7d45fddbd\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/actions.js\":\"f09cb9e0178df650\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/addComment.js\":\"a4ede20dad2cfccd\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/anchor.js\":\"5ffba3c9f41f12c0\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/anchorState.js\":\"bf0c8608ff3e71e0\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/commentCard.js\":\"190322f50875561e\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/commentLinks.js\":\"ed7d0e9317653e91\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/commentMoveActions.js\":\"cc62e588127cb29a\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/commentTargetPicker.js\":\"15a1fb4ca295cdcd\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/confirmThreadDeletion.js\":\"391fe80594dab19f\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/container.js\":\"08573391cf6b9e13\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/dataExtension.js\":\"d834d1259a3eb516\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/deleteComment.js\":\"c895d35866afc5dd\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/highlights.js\":\"657dd1dc98923fe3\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/index.js\":\"d268c707b48099ee\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/linkedCommentsPill.js\":\"65939cbe4cb8eecb\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/margin.js\":\"485899f4c1516597\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/marginAnchorLinks.js\":\"9bf1a7e30039e10a\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/marginSchema.js\":\"ad96b73ca6480719\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/newComment.js\":\"7e6ed65c15b85e6e\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/placement.js\":\"35bcb93f0a543155\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/queries.js\":\"387e0b2bad6c06e6\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/quotePosition.js\":\"892db9975a98daca\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/quotedIn.js\":\"c8f94420c9214cee\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/quotedRange.js\":\"1146a9fd60c632e5\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/rangeRefs.js\":\"53e505f37f1f3219\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/readHighlights.js\":\"8ef613283fbfdea6\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/readSelection.js\":\"7d6d1fb674a2333f\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/readSelectionUi.js\":\"e2137019a2fb5b93\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/reanchor.js\":\"e0f4727f1a35a242\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/schema.js\":\"d7b4ca8b42e3baf3\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/scope.js\":\"a9a71e3a96be3575\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/scopeThreads.js\":\"07396710822fdd9e\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/splitRetarget.js\":\"d053be005178f202\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/suggestionCard.js\":\"6058a8fa588de2c9\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/suggestions.js\":\"505d8216ca524d43\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/summaries.js\":\"95eea24595a843e0\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/summaryBatch.js\":\"01dba881998a7d9e\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/surface.js\":\"ab7d76a792b9088b\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/threadNavigation.js\":\"55e39c9715fc7042\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/threads.js\":\"21b4fdbae42ab1f6\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/ui.js\":\"bc645c4065353cf1\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/annotations/uiStore.js\":\"48d80d1dceeecf23\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/app-intents/appIntents.js\":\"452f2927c5aa9c12\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/app-intents/index.js\":\"70dfbe432873dd70\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/app-update-prompt/index.js\":\"d9331f2da13fd8ab\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/app-update-prompt/status.js\":\"f32311b367b3081b\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"d71f61b29ec599ba\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/MediaBlockRenderer.js\":\"0bae592920b1e6ff\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/MediaDownLaneReplicator.js\":\"717d848de90071d0\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/MediaUploadReconciler.js\":\"3bd0ec2dd7381fd3\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/assetDownLane.js\":\"c3dea4daea93aabb\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/assetResolver.js\":\"6a8f8516786c4836\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/assetUpload.js\":\"af4bc1543102a2a1\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/attachmentCleanerIO.js\":\"b86eb73b39891771\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/audit/supabaseAuditIO.js\":\"2af1a4eb71fd1b43\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/blobStore.js\":\"8b286135f1f3a1d5\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/browserMedia.js\":\"bde896230174813b\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/byteStore.js\":\"c911628ed6c4fd73\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/cleanerIO.js\":\"1b666a0c1c70c06d\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/cleanupAttachments.js\":\"f79bcfbb959b0421\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/dataExtension.js\":\"b21edd5ee5af6a1f\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/downLane.js\":\"4edeabcabb3c93ec\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/index.js\":\"af18f43511241902\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/insertImageContribution.js\":\"c35a68eb50fbd433\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/laneArming.js\":\"251403297cfb1086\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/laneLock.js\":\"d5cb2d3ae14fcb2f\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/mediaBlock.js\":\"9ec65d6bff9b96ff\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/mediaCapture.js\":\"8a2f293443b5c3e5\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/mediaLanes.js\":\"b33af1b29670a864\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/mediaViewers.js\":\"3c043aa1f4022792\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/mediaViewersFacet.js\":\"f798bb55df09927f\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/pasteCapture.js\":\"daaa45dfef0ed4ee\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/resolver.js\":\"a3079f0263cfe2dd\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/retryUploadsAction.js\":\"da6b5f5d2101bfab\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/storagePaths.js\":\"aceb337c9395379d\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/uploadDrain.js\":\"91dd906d0167dc65\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/uploadLaneStatus.js\":\"5547b30d17334400\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/uploadReconcile.js\":\"b2a1c4605e0b77af\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/uploadRecovery.js\":\"e0aaf4e4239ad6e5\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/uploadStore.js\":\"c142f915aa1614dc\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/attachments/useAssetObjectUrl.js\":\"d900ad964744e718\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"73a68d270c4f2989\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks-view/BacklinksViewSection.js\":\"5a64f0c0179a402b\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks-view/facet.js\":\"c79ff096b6c295fb\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks-view/index.js\":\"0f4e59eb11cf3646\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks-view/prop.js\":\"f0f7d2e8249140b7\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks/BacklinkFilters.js\":\"c13c64a36256e005\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"2864b4ac06b041de\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks/BlockEntry.js\":\"5baf269d571658ee\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks/LinkedReferences.js\":\"eb1e110233792bf5\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"e3a62866185ec21d\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks/dailyNoteDefaults.js\":\"2c6d92f608f0d4f8\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks/dataExtension.js\":\"2cb76ffe7610682d\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks/edgeExclusions.js\":\"45550977dcd5198a\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks/filterProperty.js\":\"f404af95a42d9bdc\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks/index.js\":\"29b7bb7543b95a06\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"29127e83757c3c8e\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks/inline-counts/applies.js\":\"f5f2e656dace7402\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks/inline-counts/countQuery.js\":\"f0f867637856aa59\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks/inline-counts/expansionStore.js\":\"4d31c41ea73898a2\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks/inline-counts/index.js\":\"2a0958376a8a6b47\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"e2847f6614b2609d\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks/presentationInvalidation.js\":\"013780f79c5ea9b2\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks/propertyEditorOverride.js\":\"8890ee1229391950\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks/propertyFilter.js\":\"82f923ef77d0b912\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks/query.js\":\"b291b14b0f6fe9ac\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks/resolveFilter.js\":\"e1806fc048d48c6c\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks/sourceBatch.js\":\"0082ccee4abc6cb0\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks/sources.js\":\"b10379a5ece8409b\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks/useBacklinks.js\":\"ddf34415a1e6513f\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"e27cdde714cf19b1\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/birthday/BirthdayCelebration.js\":\"c3574aeedfb8f609\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/birthday/BirthdayOverlay.js\":\"5d4d14e76c4d47fc\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/birthday/gate.js\":\"44459571dc4d84a3\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/birthday/index.js\":\"22ce8ef4c4c30495\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/birthday/wolfTheme.js\":\"8a27fbbccdb75c03\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/block-drag/BlockDragLayer.js\":\"655dffeba4c567e8\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/block-drag/dragController.js\":\"63c2620e16631889\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/block-drag/dropTarget.js\":\"885df5b81787b2d4\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/block-drag/index.js\":\"4fc45b1b3233cb7b\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/block-drag/projection.js\":\"920132306f334887\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/block-info/BlockMetaCard.js\":\"db719424bcc81e9a\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/block-info/index.js\":\"78a24ea2e135998e\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/block-tagging/AddTagDialog.js\":\"ac3554df31079886\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"8965586607e45aa4\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/block-tagging/TagNameIssueHint.js\":\"9a65c2c430981ab8\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/block-tagging/addTagAction.js\":\"cefb8a87ce4e1a7a\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/block-tagging/appendTag.js\":\"563e9be94d7ace7c\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/block-tagging/config.js\":\"acc0c067eb8ceb03\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/block-tagging/dataExtension.js\":\"0c6de6170c7210fa\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/block-tagging/index.js\":\"17888f2b06a6e456\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/block-tagging/propertyEditorOverride.js\":\"ea970f0c42beec40\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/breadcrumbs/BreadcrumbList.js\":\"7899161b14cb9d4e\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"e97716e47e5cfe82\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/breadcrumbs/Breadcrumbs.js\":\"c9705d44de1f1f07\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"47331a2c0eb66120\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"51bb14489e5ec561\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/breadcrumbs/index.js\":\"004a5172fd128576\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"df811b98130337f5\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/character-counter/CharacterCountItem.js\":\"45e83d002a1bc6b4\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/character-counter/ProfilePropertyEditor.js\":\"54fafccc4479ad4f\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/character-counter/actions.js\":\"8cb64b995742adda\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/character-counter/blockType.js\":\"ac508cb0ad0b755c\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/character-counter/charCount.js\":\"6de8f8442d910855\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/character-counter/dataExtension.js\":\"8d9e686245aa64a0\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/character-counter/index.js\":\"2e10c4cb02d3dc2f\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/character-counter/profiles.js\":\"4681435b8c5b1f81\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/character-counter/properties.js\":\"6d00192c4c15d9c6\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/character-counter/subtree.js\":\"b37179b633c0937b\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/character-counter/textCounts.js\":\"7c63af77353e6ac3\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/colemak-keybindings/index.js\":\"28ee64d31d52473e\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/command-palette/CommandPalette.js\":\"a179aadc6ddfaddb\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/command-palette/HeaderItem.js\":\"4d09b24add4411c4\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/command-palette/context.js\":\"5c0a961192a928c2\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/command-palette/index.js\":\"efddab62888224bf\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/command-palette/selection.js\":\"ed3697a2a98016a2\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/command-palette/toggleStore.js\":\"8cf4ab31b7b4ecfd\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/command-palette/useCommandPaletteActions.js\":\"9ebae7d523a1d628\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/contributors/ContributorBadges.js\":\"bd4fb883628ec8ed\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/contributors/ProfilePicture.js\":\"e64f02a9f7ed16b7\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/contributors/author.js\":\"470727dc1ba04678\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/contributors/codeMirrorExtensions.js\":\"56a5b236bc213607\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/contributors/dataExtension.js\":\"49f7a42bc2e7a808\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/contributors/index.js\":\"d88f8f48719d49db\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/contributors/mentionAutocomplete.js\":\"1b64dd6e0145ecea\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/contributors/processor.js\":\"dcc902a7a7214a9f\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/contributors/profiles.js\":\"53923ff95332e770\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/contributors/queries.js\":\"7e306fef851bf213\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/contributors/schema.js\":\"30f73f161e69c18a\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/contributors/useCommentAuthor.js\":\"a38dcf919ab54ee7\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"c7ce7b354250e3b4\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/cursor-follows-scroll/followOrigin.js\":\"3d6c82b5eb797d83\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/cursor-follows-scroll/index.js\":\"43542d3787cfa5df\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"97964034b0b959ec\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"25dd0b14ddf2dbdc\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/CalendarGrid.js\":\"7b6bad984fc93f77\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/DailyNotePicker.js\":\"c73a07ad673e47d1\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"b472351007f3f84d\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/DateNavDecorator.js\":\"f50be0a4a3ec9dd1\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/DateScrubOverlay.js\":\"1b4ac67056cf0806\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/DayPropertyControl.js\":\"8bbded13fb33e163\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/DayValueReferenceControl.js\":\"7f4224cfc7582496\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/HeaderItem.js\":\"5014326007a26bc4\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/ReschedulePicker.js\":\"5bb6da72d97e4e40\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/SpreadDatesDialog.js\":\"67036cac46ea4eca\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/actions.js\":\"551a87ccaefe104f\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/blockDateAdapter.js\":\"2de8b823b3646bcd\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/calendar.js\":\"65140aa02ac07e2a\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/dailyNotes.js\":\"b13a770faafb18d6\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/dataExtension.js\":\"bbd37b965b672c8d\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/dateScrubActions.js\":\"878528047e7ad39c\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/dateScrubGesture.js\":\"73954ff07a21c135\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/dateScrubGestureActions.js\":\"09a7f2d568576b25\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/dateScrubRecognizer.js\":\"103c576e845fb14e\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/dayProperty.js\":\"62816c62382723ed\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"93116fb20b10cc16\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/deletionGuard.js\":\"79c832103d78e5b9\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/dueQuery.js\":\"0c8bffdcbf93356a\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/index.js\":\"65e7300e102c3771\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/landing.js\":\"70d2c694446f6100\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/localSchema.js\":\"68ba61f20cf1e283\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/referenceDateAdapter.js\":\"6c4458602da91dcb\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/rescheduleAction.js\":\"b7ffd6d8785f09b2\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/schema.js\":\"01f4834810539b9a\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/spreadBlockDates.js\":\"1fab05f65ffc8c6a\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/spreadDatesAction.js\":\"2ed39fb2c917ec4d\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/today.js\":\"95c598afa6ddbdd3\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"5bf1e782416e7321\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"7b0c7b191dbf67b7\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/data-integrity/audit.js\":\"3027d1da45d6800e\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/data-integrity/auditAction.js\":\"805bf1b39d065c11\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/data-integrity/auditRanges.js\":\"b72b01325828bc12\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/data-integrity/diagnosticsSource.js\":\"08af8dc892f2768e\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/data-integrity/divergenceScan.js\":\"4b6332e778df97e7\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/data-integrity/index.js\":\"8233a2bd557bf977\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/data-integrity/propertyChildrenChecks.js\":\"cfe6d202bd419c5b\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/data-integrity/referencesMirror.js\":\"d42081fa2ee75b58\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/data-integrity/rowJson.js\":\"55a035e32ae8e25e\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/data-integrity/schedule.js\":\"a2ef84ed9fa6a8af\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/data-integrity/store.js\":\"ce00af1d53b9da80\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/db-maintenance/action.js\":\"4b93f224f39409e9\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/db-maintenance/index.js\":\"3deb820ceb34829d\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/db-maintenance/plugin.js\":\"5bfd0ab4b1bfcf82\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"c3a6e6ebb2be8d2e\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/db-mirror/actions.js\":\"4d532e5e709a82c2\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/db-mirror/changeMarker.js\":\"1da4e6e2dca88737\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/db-mirror/diagnostics.js\":\"8465f3d13eab1b94\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/db-mirror/fileSystemAccess.js\":\"70a73b823f6c43be\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/db-mirror/filenames.js\":\"01a999dc5ca8022d\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/db-mirror/index.js\":\"8a39e661545c6e4a\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/db-mirror/mirror.js\":\"9807184aef3ee8f4\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/db-mirror/runLock.js\":\"819e2db6ba2fc09f\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/db-mirror/runtimeHealth.js\":\"0c3b0f4e922704b1\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/db-mirror/schedule.js\":\"9d5cf73bfb6dc45b\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/db-mirror/store.js\":\"3ca5df7757c32a6a\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/default-themes/index.js\":\"93d6799c65117ddb\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/default-themes/themes.js\":\"91bd3ffb6a0670d3\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/diagnostics/facet.js\":\"5f73f93ad08de137\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/diagnostics/useDiagnostics.js\":\"c7735c1d03c25e6c\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/extension-prompts/dismissals.js\":\"a3a4bd5d5978bf4e\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/extension-prompts/index.js\":\"6668ce3ae0d18eb2\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/extension-prompts/status.js\":\"bbebeb803288ae92\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/extension-prompts/store.js\":\"97772b9cbbc1fd9c\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"eb440415905ead84\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/extensions-settings/ExtensionsSettings.js\":\"8974b164e5ebf39d\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/extensions-settings/actions.js\":\"8c32a2baea472046\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/extensions-settings/config.js\":\"59346365b32b1197\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/extensions-settings/dataExtension.js\":\"cd9cc56b2043dd4d\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/extensions-settings/effect.js\":\"1390ff6e3b9b9d13\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/extensions-settings/index.js\":\"b53d7fa2f7f8fa50\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/extensions-settings/propertyEditorOverride.js\":\"a6c5229821879ce0\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/extensions-settings/useToggleTree.js\":\"6783cf72bc8e0c80\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/extract-type/ExtractTypeDialog.js\":\"649c1b3de449eb24\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"a0632a5b3df3b968\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/extract-type/PropertyShapePicker.js\":\"825225749883f388\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/extract-type/action.js\":\"2db2755a35766475\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/extract-type/index.js\":\"6b7320fab774f9d6\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/find-replace/FindReplaceDialog.js\":\"dc6d4c0ee5631362\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/find-replace/HeaderItem.js\":\"52e984f316bb65cb\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/find-replace/dataExtension.js\":\"42d5e57777e44acc\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/find-replace/index.js\":\"a343f656c0acecf7\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/find-replace/search.js\":\"0d3af0e2543448de\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/find-replace/toggleStore.js\":\"67a8e0b3dfd654fa\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/geo/LocationPropertyEditor.js\":\"349af7e6dbebc3de\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/geo/MapView.js\":\"adde9b992f493ce9\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/geo/blockTypes.js\":\"bf55abf734727685\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/geo/codeMirrorExtensions.js\":\"91b698c24de9b793\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/geo/createOrFindPlace.js\":\"9c2e5141d261df67\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/geo/currentLocation.js\":\"b7a5f1732aac42b7\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/geo/dataExtension.js\":\"4446feaea8a92c99\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/geo/geoContentDecorator.js\":\"b7e3cc6d208a7851\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/geo/googlePlacesClient.js\":\"3133519a0f2eadfe\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/geo/index.js\":\"ec3873cb4d76f2e6\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/geo/locationsPage.js\":\"032ca53b28e379aa\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/geo/mapViewport.js\":\"d765d9b5085e5ec9\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/geo/pickCurrentLocation.js\":\"a79832b78229bbf0\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/geo/placeAutocomplete.js\":\"ad65eb16798ece48\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/geo/placeNameCollision.js\":\"ed3223ee8bd2a1ac\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/geo/properties.js\":\"b81cacef0e0e676c\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/geo/propertyEditorOverrides.js\":\"dae09456d15953ed\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/geo/query.js\":\"c82586efc9fddfc0\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/geo/usePlaceSearch.js\":\"b2d172c4c450f9d0\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"62c44f7ca3f72322\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"967fd8fa09dc4669\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"ba42c53715c5784c\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/grouped-backlinks/config.js\":\"f4d6e58dd60b86aa\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/grouped-backlinks/dataExtension.js\":\"bbaa8c203c9b3333\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/grouped-backlinks/facet.js\":\"c9761c2636da51a8\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/grouped-backlinks/grouping.js\":\"2eb33fa0c7d3e721\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/grouped-backlinks/index.js\":\"7fd8f81c74530f2c\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"3dd4a4cad1cd556e\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/grouped-backlinks/query.js\":\"4b048eb9d5a7aeb0\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/grouped-backlinks/resolveConfig.js\":\"e10eac20600cd7c7\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"35d58904bddf77da\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"ba39a8d9b454bb8c\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/html-document/HtmlDocumentContent.js\":\"63ddbee23a2d88d3\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/html-document/HtmlFrame.js\":\"5184874301cf1b63\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/html-document/actions.js\":\"207344dee6e7ae6c\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/html-document/blockType.js\":\"c75e0b2c7eba4051\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/html-document/confirmRunScripts.js\":\"15199693fea723d0\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/html-document/dataExtension.js\":\"834f9a0c78ee6c84\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/html-document/frameAnnotations.js\":\"318dd97a61b0b7e4\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/html-document/frameDocument.js\":\"aa6cff7ca011535c\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/html-document/frameTheme.js\":\"52c25165eeac1dcb\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/html-document/index.js\":\"4ae2600335e37dea\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/html-document/scriptConsent.js\":\"4640f4100d15e4e0\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/html-document/sourceMap.js\":\"9bae3292ea3702aa\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/html-document/useDocumentScripts.js\":\"4f463a484f1daaf4\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/interaction-metrics/index.js\":\"2f36edbee16fcc63\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/interaction-metrics/record.js\":\"14b53f50b9fa3101\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/interaction-metrics/recordStore.js\":\"a482983d698fb791\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/interaction-metrics/responsiveness.js\":\"8667bd73a63ca9f4\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/interaction-metrics/schedule.js\":\"8c49b1f7b3f5bcb7\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/interaction-metrics/sessionContext.js\":\"e9f8239591b1f4c7\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"1e0c12c0132dc7bb\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"9010461b1bb2d9bf\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/keybindings-settings/actions.js\":\"90e8462ed5267100\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/keybindings-settings/config.js\":\"ba3bd2cb65e14845\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/keybindings-settings/dataExtension.js\":\"7cfa392c22528e32\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/keybindings-settings/effect.js\":\"1ba57415b718d846\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/keybindings-settings/index.js\":\"9adadf0b8f392cb2\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/keybindings-settings/keyCapture.js\":\"333d607d9e6db479\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/keybindings-settings/overrideStore.js\":\"9491ebe458254eff\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"addb26c60f313936\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/left-sidebar/HeaderItem.js\":\"66c992bf8f0c1119\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/left-sidebar/LeftSidebar.js\":\"a31520bd9d703c40\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/left-sidebar/actions.js\":\"b209c2308095c4ba\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/left-sidebar/facet.js\":\"40e881fc5cd7adbb\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/left-sidebar/index.js\":\"6634752f82d96a19\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/left-sidebar/shortcuts.js\":\"e4de0872214e3809\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/left-sidebar/toggleStore.js\":\"80726293aa0b488b\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/merge-blocks/MergePicker.js\":\"0524def5348f13f3\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/merge-blocks/index.js\":\"445b2db2491a9023\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/merge-blocks/mergeAction.js\":\"caf002135ac1ecd7\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/merge-blocks/strategy.js\":\"82e63b26b272b581\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/mobile-bottom-nav/Button.js\":\"fcf97514e3fe7e0e\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"d73de87ab04cab52\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/mobile-bottom-nav/defaultItems.js\":\"402895336b3883ff\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/mobile-bottom-nav/facet.js\":\"a8f6c8f911d2ab27\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/mobile-bottom-nav/index.js\":\"59e7f0b563ae8f22\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"e68bd4bee2560a14\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/mobile-keyboard-toolbar/actions.js\":\"ab1ffb5553ea8a31\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"d34edaf4a0ecff31\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/mobile-keyboard-toolbar/facet.js\":\"07136c2ddd755f57\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/mobile-keyboard-toolbar/index.js\":\"d538546a925435df\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/move-blocks/MoveDestinationPicker.js\":\"3442a6bd124ed05d\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/move-blocks/blockSubtreeMembership.js\":\"bceecb601279bbd8\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/move-blocks/contextMenuItem.js\":\"a7b0c61d958f77a6\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/move-blocks/index.js\":\"4eb672ba1a7bfbe4\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/move-blocks/moveAction.js\":\"052437d379b1ff00\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/move-blocks/moveBlocks.js\":\"2c5c6b88d4d4064c\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/move-blocks/selectionAfterMove.js\":\"7f3b476996690d17\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/onboarding/TutorialBanner.js\":\"c0693c2135aa35a7\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/onboarding/action.js\":\"635bd94d2f84f46a\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/onboarding/bannerDismissal.js\":\"81fcda84b12a9449\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/onboarding/documents/cheatSheet.js\":\"d5bd89d4b138347e\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/onboarding/index.js\":\"231dacb0fd978926\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/onboarding/keys.js\":\"f53883b303cd058f\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/onboarding/landing.js\":\"540234cb21242f76\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/onboarding/outline.js\":\"e9c8e20df587d15e\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/onboarding/seed.js\":\"7ae46738a9e98f11\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/perf-monitor/PerfTrendDialog.js\":\"a52e0116d038db69\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/perf-monitor/analyze.js\":\"6eedb5f1b08337eb\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/perf-monitor/diagnosticsSource.js\":\"3027b0534971211a\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/perf-monitor/index.js\":\"a7ad13c85df7fd71\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/perf-monitor/load.js\":\"5c32e0236313dbef\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/perf-monitor/monitorRun.js\":\"9517e1306fec3e68\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/perf-monitor/schedule.js\":\"f0ba6afa0b7851b1\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/perf-monitor/series.js\":\"87d37c994d0e7d72\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/perf-monitor/store.js\":\"50a64467e8af0a4d\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/perf-monitor/trendAction.js\":\"f05930f485c53550\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/perf-monitor/verdict.js\":\"a8c8f0fc3a325f92\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/plain-outliner/clickToEditAction.js\":\"f7744e227d1e40c2\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/plain-outliner/index.js\":\"bf7ea47e49253604\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/plain-outliner/interactions.js\":\"dfa3f4c21c661547\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"c254f097de4893f0\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/properties-migration/MigrationGate.js\":\"90aba1738c911807\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/properties-migration/MigrationGateDialog.js\":\"742a5dca002cffb7\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/properties-migration/action.js\":\"9aab8759b39b03ad\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/properties-migration/index.js\":\"b95f392d8066d3a1\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/properties-migration/localRunMessage.js\":\"eec96b74baae0f6d\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/properties-migration/plugin.js\":\"144c5ab7eeb86e11\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/properties-migration/progressReport.js\":\"2e29bf0bc22b43cc\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/properties-migration/sweepProgress.js\":\"0452cd0455f2f76c\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/property-rows/FieldRowRenderer.js\":\"314c5b73247112b3\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/property-rows/ValueRowRenderer.js\":\"51788d3802d41444\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/property-rows/actions.js\":\"c9cceffe654b8036\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/property-rows/autocomplete.js\":\"cc7f7a1372491a19\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/property-rows/fieldRow.js\":\"5e2c92150711b1d8\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/property-rows/index.js\":\"b4e1b856e3ea1aa5\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/property-rows/referenceWarning.js\":\"aab44e966d82af88\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/property-rows/valueAutocomplete.js\":\"108d8ede7272985d\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/property-rows/valueSchema.js\":\"60ebdaa9da4e7f91\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/quick-find/HeaderItem.js\":\"24e70188da154215\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/quick-find/QuickFind.js\":\"155c4c5ddfd6bd6c\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/quick-find/index.js\":\"615cfd62e9f5c921\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/quick-find/recents.js\":\"fff0c6b5bca17cc1\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/quick-find/resultItems.js\":\"5594ca115da6aa46\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/quick-find/selection.js\":\"303ec83328c85f6c\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/quick-find/toggleStore.js\":\"899b8ccc77e97739\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/recents/HeaderItem.js\":\"3522eb6f211504ef\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/recents/RecentsPageBlockRenderer.js\":\"db69f24379f11a2d\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/recents/grouping.js\":\"6e6563f7ea07a1a8\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/recents/index.js\":\"d05b79e5a4088482\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/recents/target.js\":\"4fba61397f41d4fc\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/references/codeMirrorExtensions.js\":\"b74e67190e08d1af\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/references/contentPrefill.js\":\"70def799550ea558\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/references/dataExtension.js\":\"7656a2dde7fe2b9a\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/references/index.js\":\"8bf6ae6c9bdf9e43\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"0def49fac50ccdad\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/references/invalidation.js\":\"2fd635db35ebe1f7\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/references/localSchema.js\":\"2ae0e3fca48772e0\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/references/markdown/blockrefs/index.js\":\"3a49cd6638d6010a\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"ff1460b5a78d3aa6\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/references/markdown/index.js\":\"f03976b2db87f126\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/references/markdown/referenceNode.js\":\"2590597526ae8e7d\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/references/markdown/remark-reference-occurrences.js\":\"ce043e8ea6e0a3d4\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"befc9449dd78d17f\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/references/markdown/wikilinks/index.js\":\"c2ae325cce709c5f\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"984decd01dff1fa6\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"5f4895b0e3f432eb\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/references/mergeRetargetProcessor.js\":\"170f42a276c8c61d\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/references/parseFence.js\":\"1766b519da02bb21\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/references/referenceParser.js\":\"e0353ce58c8c46d4\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/references/referenceProjection.js\":\"53e980f9fa00091b\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/references/referencesProcessor.js\":\"5c2454196c7eed7a\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/references/renameProcessor.js\":\"7426ae640b990669\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/references/spanReplacement.js\":\"22acc19c5106d78c\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/rich-paste/htmlToOutline.js\":\"34eb704aab6a5d90\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/rich-paste/index.js\":\"d090168c85caf34e\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/rich-paste/normalizeClipboardDom.js\":\"d164ff481cba5f9a\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/rich-paste/pasteDecision.js\":\"e209dcdfb5904d47\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/roam-import/action.js\":\"10d0b488d10c27d4\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/roam-import/blockIds.js\":\"4be474a7cb6355e1\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/roam-import/content.js\":\"c8274145d1838d44\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/roam-import/effect.js\":\"5fb643eda41f3fb9\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/roam-import/ids.js\":\"feebd92b8a5c2deb\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/roam-import/import.js\":\"d3273c9aa3bc92a4\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/roam-import/index.js\":\"89e7e53d86b11cc9\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/roam-import/plan.js\":\"c6eea27dd9b5ac58\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/roam-import/plugin.js\":\"861fe4fcc2ef74c7\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/roam-import/promotion.js\":\"a94969cf4c90d357\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/roam-import/properties.js\":\"bfa2359032aa1f25\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/roam-import/references.js\":\"0814d5eb2de138ea\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/roam-import/report.js\":\"4b2d7bffef92c89e\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/roam-import/roamMemo.js\":\"e75da0f5577f9547\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/roam-import/runtime.js\":\"435e4f8121e3415b\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/roam-import/schemaReconciliation.js\":\"5193210a534fb1a2\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/roam-import/srsMarkers.js\":\"9950c936e96d3a04\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/roam-import/todo.js\":\"ae2d1b0ae030dbc8\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/roam-import/typeCandidates.js\":\"dce847bf7ede2f17\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/roam-import/types.js\":\"13f13318670b8fa4\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/search-health/index.js\":\"fb44d75423f90125\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/search-health/store.js\":\"66976bf4e58fc826\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/shortcut-help/HeaderItem.js\":\"4b6fd644d1ed9d64\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"00ac21648db90398\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/shortcut-help/index.js\":\"1e1c09f782d22981\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/shortcut-help/model.js\":\"bc459837367a709b\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/shortcut-help/toggleStore.js\":\"77dfffcbbe013a71\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/shortcut-help/useKeyInspector.js\":\"16e971432b3349a2\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"0b1d3955a0b459e6\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/spatial-navigation/ShellDecorator.js\":\"8eaa3156c705d9f6\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/spatial-navigation/actions.js\":\"72892d934f6166d8\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/spatial-navigation/exclusionsFacet.js\":\"27f7fa574b0a7474\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/spatial-navigation/index.js\":\"ce738a19e4464dc5\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/spatial-navigation/shell.js\":\"7222c41ca17e9a73\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/spatial-navigation/surface.js\":\"c9ae5cd2ba9b285f\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/spatial-navigation/walker.js\":\"4a00e5bd71faad1f\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/srs-rescheduling/RescheduleToast.js\":\"eb4852f6e217ca75\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/srs-rescheduling/dataExtension.js\":\"7c5550181073086c\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/srs-rescheduling/index.js\":\"cd268eec5a2b79db\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/srs-rescheduling/indicator.js\":\"ee2f5b296a73224c\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/srs-rescheduling/moveSrsState.js\":\"f3fda08549d737e8\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"ac4152b006a36d04\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/srs-rescheduling/scheduler.js\":\"1d909ba9f7913fbd\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/srs-rescheduling/schema.js\":\"090bbc04504259a7\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"8e4d8ab80babe567\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/srs-rescheduling/srsClipboard.js\":\"2880708d703a66eb\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"5c3fbe9ab20e618c\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/srs-review/DailyNoteReviewHint.js\":\"0eceed4322459461\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/srs-review/DeckPicker.js\":\"f98ba729de0b190f\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/srs-review/ReviewControls.js\":\"52265da46ac203a8\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/srs-review/ReviewDeckRenderer.js\":\"41a4c96a3501c184\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/srs-review/ReviewSession.js\":\"1bc25da1cc959087\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/srs-review/actions.js\":\"02d5c69796727ec9\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/srs-review/archive.js\":\"f1907e988c885ddd\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/srs-review/dataExtension.js\":\"cae549614e78c153\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/srs-review/deck.js\":\"03e94036ff431435\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/srs-review/dueQuery.js\":\"48612263e143a53a\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/srs-review/gradeDecision.js\":\"17ceb7821c3d2aee\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/srs-review/index.js\":\"f14a49191af45cb3\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/srs-review/keyHints.js\":\"c65b2e672efc9a06\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/srs-review/reviewCardLayout.js\":\"1a52f444101e57ed\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/srs-review/reviewProgress.js\":\"498320b98c2d1a63\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/srs-review/schema.js\":\"9bcce4baaf399c15\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/srs-review/useDueCards.js\":\"aa75d7aa8ba4dda3\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/startup-metrics/index.js\":\"22706c18518368f9\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/startup-metrics/record.js\":\"6284cbf91e639a69\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/storage-persistence/index.js\":\"91708d84e16d26ea\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/storage-persistence/persistenceStatus.js\":\"1d6d68390627e960\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/storage-persistence/requestAction.js\":\"8e6615cc972a031a\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/supertags/TypeChipsDecorator.js\":\"9be73514f1e7c3bd\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/supertags/codeMirrorExtensions.js\":\"dd7570dc9d4f5ec4\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/supertags/index.js\":\"ebbe9f05ce3b4402\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/supertags/typeAutocomplete.js\":\"1d9dc5fee5966623\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"3293bbb3e3defb63\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/swipe-quick-actions/actions.js\":\"06081fabcb7d89cd\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/swipe-quick-actions/anchor.js\":\"debadd465262eae0\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/swipe-quick-actions/events.js\":\"52bd9814d63d2676\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/swipe-quick-actions/gestureActions.js\":\"86937292b2ab6354\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/swipe-quick-actions/index.js\":\"039cd60c403eb01a\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"9a8897ab8598d8bc\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/sync-metrics/collect.js\":\"e7bf178867f34596\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/sync-metrics/index.js\":\"3d7327fe9c6fe701\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/sync-metrics/record.js\":\"507eb258d14642e7\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/system-status/RejectionDialog.js\":\"af43be2a3ceefe2f\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/system-status/SystemStatusHeaderItem.js\":\"27f7fa5584e5eb0c\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/system-status/index.js\":\"2b72a0f0084c1158\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/system-status/model.js\":\"3c3b5cb6cb94c149\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/system-status/queueCounts.js\":\"8072476d65174fc6\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/system-status/rejectedHelpers.js\":\"f99739a3edae1418\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/system-status/rematerializeAction.js\":\"fef8a97429f45c33\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/system-status/useHysteresis.js\":\"1372ab2163c9d5ca\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/tables/ColumnHeaders.js\":\"14b5f579be714210\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/tables/QueryUi.js\":\"589cbec60d67e02f\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/tables/TableLayout.js\":\"93f7c638077d7208\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/tables/actions.js\":\"8f7533369b5f910a\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/tables/cellEdits.js\":\"dfb0baa5ae449b09\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/tables/childrenViews.js\":\"49017666a728411e\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/tables/columns.js\":\"d0e0e26e46397123\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/tables/controller.js\":\"7bfc487b66ff7f8d\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/tables/convert.js\":\"e1d7f3015b2bbfa9\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/tables/dataExtension.js\":\"1953ccd1b2d39ff9\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/tables/index.js\":\"ede8ba46f366bab3\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/tables/keys.js\":\"154007b67f3f1d1e\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/tables/model.js\":\"5af3ae0fbaebf9ed\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/tables/query/QueryText.js\":\"c03802c1cf13f917\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/tables/query/backfill.js\":\"ab5799ecca51372e\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/tables/query/completion.js\":\"73e33eaa9d81dc92\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/tables/query/format.js\":\"01e686215b886343\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/tables/query/parse.js\":\"a2eddb9efe6e4ef4\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/tables/query/queryValue.js\":\"391fd1de9a964d64\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/tables/query/registrations.js\":\"22af15bae508d003\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/tables/query/source.js\":\"1622796fca739437\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/tables/registry.js\":\"978c9d209dab3b9e\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/tables/rowGutter.js\":\"95cf547b76cd4351\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/tables/rowVerbs.js\":\"8dfa50110590f0b3\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/tables/schema.js\":\"e8df3509f22eb9c3\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/tables/sort.js\":\"be257e4a10e6c7ce\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/theme-toggle/effect.js\":\"e8f88f9241c70021\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/theme-toggle/index.js\":\"9a1df11b3f916fcf\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/theme-toggle/theme.js\":\"3d401c05c5dddef9\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/todo/actions.js\":\"f2403bff175a0bda\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/todo/dataExtension.js\":\"f780d30d492edd8a\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/todo/index.js\":\"3b530a104cb55b22\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/todo/schema.js\":\"e4ddfd39cf3b809e\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/touch-selection/TouchSelectionLayer.js\":\"9f7a347dda7015ac\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/touch-selection/actions.js\":\"d3ef3dc6ff54fccd\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/touch-selection/defaultItems.js\":\"f4206f6cebe4cecb\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/touch-selection/facet.js\":\"564b112ee79fb1c6\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/touch-selection/holdRecognizer.js\":\"195063bc813911e7\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/touch-selection/index.js\":\"b9e4493f014eacdb\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/update-indicator/UpdateIndicator.js\":\"681f59fe85f50bc3\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/update-indicator/index.js\":\"e668f80b0c345055\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/update-indicator/loadTimes.js\":\"bceb15eb149a7f4a\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/video-player/VideoNotesRenderer.js\":\"88bb3f533f3748bb\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/video-player/VideoPlayerRenderer.js\":\"2d40002c625c9781\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/video-player/VideoTimeStamp.js\":\"4c93de349a78bbde\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/video-player/actions.js\":\"e19a40dbff38abce\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/video-player/index.js\":\"90914a15235302d1\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/video-player/markdown.js\":\"6e24bc1c04e01ea9\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/video-player/notes.js\":\"83297d142d1d3a24\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/video-player/registry.js\":\"c33fbfb08eb5d0de\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/video-player/remark-timestamps.js\":\"7d84bd4b7144a5ed\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/video-player/view.js\":\"cf45158f573a6210\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/vim-link-hints/LinkHints.js\":\"62400279d5b5212a\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/vim-link-hints/index.js\":\"b1848b788866577b\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/vim-link-hints/model.js\":\"2093fe64a2ac0ea6\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/vim-link-hints/settings.js\":\"98e903679e597ca2\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/vim-normal-mode/actions.js\":\"638e17b30d7e8ec3\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/vim-normal-mode/index.js\":\"908bf6dac62fb233\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/vim-normal-mode/interactions.js\":\"3b14287c81725017\",\"/knowledge-medium/pr-preview/pr-1949/src/plugins/workspace-header/index.js\":\"cea6f746d9c6d63e\",\"/knowledge-medium/pr-preview/pr-1949/src/registerServiceWorker.js\":\"0184b6f3405cf686\",\"/knowledge-medium/pr-preview/pr-1949/src/requestPersistentStorage.js\":\"528dc648ef979904\",\"/knowledge-medium/pr-preview/pr-1949/src/services/authRequestDeadline.js\":\"b59ed06a2541d3b7\",\"/knowledge-medium/pr-preview/pr-1949/src/services/authStorage.js\":\"ef69b7b0c679134b\",\"/knowledge-medium/pr-preview/pr-1949/src/services/powersync.js\":\"ed43cad3052356de\",\"/knowledge-medium/pr-preview/pr-1949/src/services/supabase.js\":\"59e8ae8ade123a4a\",\"/knowledge-medium/pr-preview/pr-1949/src/services/uploadErrorClassifier.js\":\"952fb28f54f8b136\",\"/knowledge-medium/pr-preview/pr-1949/src/shortcuts/ActiveContexts.js\":\"0cc5b2657b80c952\",\"/knowledge-medium/pr-preview/pr-1949/src/shortcuts/HotkeyReconciler.js\":\"465f8dcf191bf05e\",\"/knowledge-medium/pr-preview/pr-1949/src/shortcuts/WipeLocalDataDialog.js\":\"477773684b415d30\",\"/knowledge-medium/pr-preview/pr-1949/src/shortcuts/actionDispatch.js\":\"bc3121a25c17176e\",\"/knowledge-medium/pr-preview/pr-1949/src/shortcuts/actionKeyHints.js\":\"6320c27ffd560a78\",\"/knowledge-medium/pr-preview/pr-1949/src/shortcuts/actionRefItems.js\":\"e0355d65ccf8af87\",\"/knowledge-medium/pr-preview/pr-1949/src/shortcuts/applyKeybindingOverrides.js\":\"d6d1762b66461be8\",\"/knowledge-medium/pr-preview/pr-1949/src/shortcuts/blockActions.js\":\"9bef92a72851f117\",\"/knowledge-medium/pr-preview/pr-1949/src/shortcuts/blockMergeGesture.js\":\"9409d2d0b6f8eb1f\",\"/knowledge-medium/pr-preview/pr-1949/src/shortcuts/canonicalizeChord.js\":\"c933c8ed812493fc\",\"/knowledge-medium/pr-preview/pr-1949/src/shortcuts/defaultContexts.js\":\"882f0feed5c83b92\",\"/knowledge-medium/pr-preview/pr-1949/src/shortcuts/defaultShortcuts.js\":\"b33a75738af78cf7\",\"/knowledge-medium/pr-preview/pr-1949/src/shortcuts/effectiveActions.js\":\"5717be99542bd95d\",\"/knowledge-medium/pr-preview/pr-1949/src/shortcuts/formatChord.js\":\"0325cb66357e669c\",\"/knowledge-medium/pr-preview/pr-1949/src/shortcuts/gestureAction.js\":\"256f247710e753c9\",\"/knowledge-medium/pr-preview/pr-1949/src/shortcuts/gestureBinding.js\":\"df73950ddb541fa4\",\"/knowledge-medium/pr-preview/pr-1949/src/shortcuts/holdRegistry.js\":\"243dee1078684a28\",\"/knowledge-medium/pr-preview/pr-1949/src/shortcuts/keybindingConflicts.js\":\"0e00ba82cc2bf286\",\"/knowledge-medium/pr-preview/pr-1949/src/shortcuts/keybindingOverrides.js\":\"766d1bc8e8e6ae3c\",\"/knowledge-medium/pr-preview/pr-1949/src/shortcuts/pointerAction.js\":\"3bfca95f4b7ee5ef\",\"/knowledge-medium/pr-preview/pr-1949/src/shortcuts/resolve.js\":\"dd59ed9fa0e40764\",\"/knowledge-medium/pr-preview/pr-1949/src/shortcuts/runAction.js\":\"05c87d46ee0fe337\",\"/knowledge-medium/pr-preview/pr-1949/src/shortcuts/sequenceMatcher.js\":\"6cd4c7abfde9b9fc\",\"/knowledge-medium/pr-preview/pr-1949/src/shortcuts/types.js\":\"69be76f462b7080e\",\"/knowledge-medium/pr-preview/pr-1949/src/shortcuts/useActionContext.js\":\"d28330f36677543b\",\"/knowledge-medium/pr-preview/pr-1949/src/shortcuts/useActionDiscovery.js\":\"cdb9aad3b226b630\",\"/knowledge-medium/pr-preview/pr-1949/src/shortcuts/utils.js\":\"a10711c70a67a038\",\"/knowledge-medium/pr-preview/pr-1949/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1949/src/sw/bootStore.js\":\"dbdf53d34cf851b9\",\"/knowledge-medium/pr-preview/pr-1949/src/sw/previewDatabases.js\":\"6d8fb34900ffad09\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/byteTransform.js\":\"a34e0dc3055f52ba\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/conversion/attachmentCleaner.js\":\"27c6e434111ca5b3\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/conversion/bundle/attachmentParts.js\":\"6873029afb89a337\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/conversion/bundle/bundleParts.js\":\"3b70ee2d4b153ebb\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/conversion/bundle/bundleRecord.js\":\"08f0ebf535b03d1f\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/conversion/bundle/manifest.js\":\"c6d35b313f85674a\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/conversion/bundle/takeBundle.js\":\"287426ddd3ab387d\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/conversion/bundle/verifyBundle.js\":\"c782d657d9a1770d\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/conversion/cleaningStage.js\":\"deda76758d4fed4f\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/conversion/conversionKey.js\":\"abaa598476bd14af\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/conversion/conversionServer.js\":\"f68538bec04ced21\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/conversion/flip.js\":\"aa7d3bd44195a35e\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/conversion/flipAttempts.js\":\"c1427de8a864b6f8\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/conversion/pages.js\":\"e4463b0cd2e446b0\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/conversion/preflight.js\":\"ecc3a3217c27e0ad\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/conversion/reseal.js\":\"5f1fbb2719aa3f4c\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/conversion/runConversion.js\":\"7d87f032b4074d03\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/conversion/runLock.js\":\"75389d5089a20113\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/conversion/sealing.js\":\"045caef21b323589\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/conversion/sealingStage.js\":\"660f2009a14ccd8d\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/conversion/stage.js\":\"29a8ee37f89b6d59\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/conversion/verifyReseal.js\":\"3a50e2d0d4f31f4f\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/crypto/aad.js\":\"b5db00cdada75798\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/crypto/aead.js\":\"fa559d9794b9b930\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/crypto/base32.js\":\"6ed9229cc263a115\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/crypto/base64url.js\":\"f9e35c880fa7ceee\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/crypto/binaryEnvelope.js\":\"8322b28630b71a21\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/crypto/byteAead.js\":\"47cd8ac1f2dcc26e\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/crypto/canary.js\":\"5699ba1211fe4fd9\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/crypto/contentHash.js\":\"46eea3d59192e5b0\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/crypto/contentKey.js\":\"be2ca6a7b3e82da3\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/crypto/derivedIdNamespace.js\":\"420b1e877c474d47\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/crypto/envelope.js\":\"389a0eb6fffbe065\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/crypto/hex.js\":\"c41cc0e957a471cb\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/crypto/sha256Hex.js\":\"8ed3b24159cc9033\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/crypto/workspaceKey.js\":\"4c6879825e22fd6e\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/keys/conversionState.js\":\"b5889367eda23fb4\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/keys/flows/createEncryptedWorkspace.js\":\"d7b8d82ec6042e4b\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/keys/flows/pastedKey.js\":\"b9e7be00b04ae763\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"76887b5adcc15714\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/keys/flows/upgradeWorkspacePin.js\":\"312d22003107e8be\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/keys/keyStore.js\":\"f3fe0dd24237f845\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/keys/mintWorkspaceKey.js\":\"e17887011fc81fce\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/keys/modePin.js\":\"a9292f5989d6a029\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/keys/openWorkspaceKeys.js\":\"d4fb893c20eed565\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/keys/resolveWorkspaceEntry.js\":\"8e23e5d14c50d2ab\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/keys/resolver.js\":\"161fc80e1694d9eb\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/keys/workspaceAccess.js\":\"1764dbef4a02801d\",\"/knowledge-medium/pr-preview/pr-1949/src/sync/transform.js\":\"89286ead474ae6d3\",\"/knowledge-medium/pr-preview/pr-1949/src/themeBootDefaults.js\":\"ac28edcefb89c65a\",\"/knowledge-medium/pr-preview/pr-1949/src/types.js\":\"bd9c4a8650d75e68\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/ClientLocalSettings.js\":\"2cabba37731e6926\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/abortableSleep.js\":\"613bda47b51a4345\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/array.js\":\"ac25523bced2fc47\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/backlinkAutocomplete.js\":\"f871740a74bdba9f\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/blockCrumbs.js\":\"c5a6fbce08a958bc\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/blockrefAutocomplete.js\":\"2ed39aa6db9f352d\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/cadencedIdleJob.js\":\"0ef38ca472485f28\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/callbackSet.js\":\"703c227017a6a2ab\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/clientId.js\":\"624e0ba796a995cb\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/codemirror.js\":\"3930887bfd74b560\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/codemirrorCompletion.js\":\"9ec17ef506d90f2c\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/copy.js\":\"3ab73493a8878d00\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/dailyPage.js\":\"db5e6e5227b64ba3\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/dbForensics.js\":\"5222a0ca57282716\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/dbForensicsHooks.js\":\"a77e64971e08c516\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/deleteBlockThroughUi.js\":\"58fe14b1449e5491\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/dialogs.js\":\"bbac20e1be6e6952\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/dom.js\":\"a971d5e2bfa21591\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/downloadBlob.js\":\"f657727cc313dc1d\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/drawnWalk.js\":\"63ac5ba6fb3a30ba\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/exportSqliteDb.js\":\"7be19da3a993b404\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/fileSystemAccess.js\":\"2d86f89353b4e832\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/flipSlide.js\":\"9d82838fd5c05b0f\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/fnv1a.js\":\"9901eb6dac1585d9\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/formatBytes.js\":\"a605fe5ea063529a\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/fuzzyRank.js\":\"328933b6af1feeec\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/idbKeyedStore.js\":\"c7fef7b0c47071da\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/idleCallbackPolyfill.js\":\"398aea96e30b0a77\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/keyboardAwareScroll.js\":\"d42b8ad9bbe56a69\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/keyboardViewport.js\":\"012665807092cc09\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/lastWorkspace.js\":\"a09f56debde3a9dc\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/layoutColumns.js\":\"2b6aa3c4f4695bd4\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/layoutSessionDom.js\":\"617ed4010925ddfc\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/layoutSessionId.js\":\"b4a7036388042b60\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/linkClickGestures.js\":\"ca6fec43b30343d3\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/linkTargetAutocomplete.js\":\"e9ffb6bf3f3865b7\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/localDbCorruption.js\":\"96bc5250618073e2\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/localDbRecovery.js\":\"93ee4f8ac5161fe5\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/markdownParser.js\":\"83772078f08bcb84\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/memoize.js\":\"e5cec1b1306323b2\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/nameFieldCommit.js\":\"c08ef4c415489951\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/nameList.js\":\"85169b6871432a3c\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/navigation.js\":\"e468f388a6e97269\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/omnilinerNamespace.js\":\"f52775b21f547d3b\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/opfsPageScan.js\":\"02d8af1a77cb7c60\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/panelClearance.js\":\"e11f9db73e9bae8e\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/panelHistory.js\":\"dd11897ae2706e7a\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/panelLanes.js\":\"a231990a99b2dc1f\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/panelLayoutProjection.js\":\"bf6db583134217f2\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/panelScrollAnchor.js\":\"a0bc1f4aa8ef5ce4\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/panelUrlFlags.js\":\"9b23fad9fb3ca9f8\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/platform.js\":\"0998d6c71c105257\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/pluralize.js\":\"9600f65cd42fa80a\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/propertyCreation.js\":\"5ff551fd7e8035e8\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/propertyNavigation.js\":\"baf54196f6a97612\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/propertyValueContext.js\":\"c60ce4a52d5d2ef1\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/react.js\":\"5686f9a55f77a375\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/relativeDate.js\":\"834d492577654b4d\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/relativeTime.js\":\"23b92efd9d483719\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/renderScope.js\":\"6db65cc62544cd36\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/resolvedThenable.js\":\"dcab33902f092bbb\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/routing.js\":\"11bae091d8d2cafd\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/safeMode.js\":\"2cea32f2bd592c77\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/scheduleIdle.js\":\"694333408edadee3\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/screenWakeLock.js\":\"4c6cb07596354150\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/selection.js\":\"3a1929b26b8fc1d0\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/softKeyboardGrab.js\":\"4106bbcc7793d33b\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/startupTimeline.js\":\"2f5391c2a0c1b2f2\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/state.js\":\"8852a53e1dd6dc9e\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/string.js\":\"52ac40598478ad24\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/surfaceZoom.js\":\"dc08ff22db3f390c\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/time.js\":\"36e228e01ffd976e\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/toast.js\":\"69ce16dcaa2cfbf5\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/toggleStore.js\":\"4d8c9457b94a49c6\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/untilStopped.js\":\"125c249d16617178\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/userActivity.js\":\"27c65b7d5e015cbc\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/viewTransition.js\":\"fc040504a1e1e4f1\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/viewport.js\":\"56b85435a203855c\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/webLock.js\":\"f28610cad34d11ae\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/workspaceRecovery.js\":\"ad746cafdd5665a3\",\"/knowledge-medium/pr-preview/pr-1949/src/utils/workspaceSnapshotStore.js\":\"8c496465051f8f0a\",\"/knowledge-medium/pr-preview/pr-1949/src/vendor/react-compiler-runtime.js\":\"b5451735c8565e25\",\"/knowledge-medium/pr-preview/pr-1949/src/vendor/react-dom-client.js\":\"a0211b7ed5b91388\",\"/knowledge-medium/pr-preview/pr-1949/src/vendor/react-dom-server-edge.js\":\"7ce6ca98c4738135\",\"/knowledge-medium/pr-preview/pr-1949/src/vendor/react-dom-server.js\":\"b65ec759171335c4\",\"/knowledge-medium/pr-preview/pr-1949/src/vendor/react-dom-static-edge.js\":\"1763837fe5c2f501\",\"/knowledge-medium/pr-preview/pr-1949/src/vendor/react-dom-static.js\":\"2c1ecbbe80c6e2fe\",\"/knowledge-medium/pr-preview/pr-1949/src/vendor/react-dom-test-utils.js\":\"863bbd3fe5f215b8\",\"/knowledge-medium/pr-preview/pr-1949/src/vendor/react-dom.js\":\"beb6cdb9aaf0c447\",\"/knowledge-medium/pr-preview/pr-1949/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1949/src/vendor/react-jsx-runtime.js\":\"edfd59ee0f643fac\",\"/knowledge-medium/pr-preview/pr-1949/src/vendor/react.js\":\"f001fb54d4a3412a\",\"/knowledge-medium/pr-preview/pr-1949/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1949/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1949/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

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
		buildId: "15f70d910ff3-ca1d82e2",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1950/\":\"fa5b5b71c6ffdb3b\",\"/knowledge-medium/pr-preview/pr-1950/index.html\":\"fa5b5b71c6ffdb3b\",\"/knowledge-medium/pr-preview/pr-1950/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1950/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1950/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1950/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1950/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1950/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1950/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1950/assets/FacadeVFS-CUXUAFsG.js\":\"eb7445809c28a0df\",\"/knowledge-medium/pr-preview/pr-1950/assets/OPFSCoopSyncVFS-yjWXmPHB.js\":\"82e5871aff62c7ed\",\"/knowledge-medium/pr-preview/pr-1950/assets/OPFSWriteAheadVFS-B46n1nJP.js\":\"d1affb1ed5b91b28\",\"/knowledge-medium/pr-preview/pr-1950/assets/wa-sqlite-CXY0NXe5.js\":\"6c44f64ae2fdf808\",\"/knowledge-medium/pr-preview/pr-1950/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1950/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1950/assets/wa-sqlite-async-BhlLIXtk.js\":\"79dedc5941be1117\",\"/knowledge-medium/pr-preview/pr-1950/assets/worker-CoiQRyaB.js\":\"8d7b9a088fd89aa1\",\"/knowledge-medium/pr-preview/pr-1950/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1950/chunks/app-BjHtFqZE.js\":\"a5311a0d539cad1d\",\"/knowledge-medium/pr-preview/pr-1950/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1950/index.js\":\"b4ac39ef3dc343af\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1950/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1950/assets/AccessHandlePoolVFS-aQ0wA_Ow.js\":\"563a3bab5c1cabc2\",\"/knowledge-medium/pr-preview/pr-1950/assets/IDBBatchAtomicVFS-BhQ8FWqb.js\":\"b2eb13c972e29c81\",\"/knowledge-medium/pr-preview/pr-1950/assets/MemoryVFS-D8U3JmZG.js\":\"4df2771d07f0ba9b\",\"/knowledge-medium/pr-preview/pr-1950/assets/SimpleOpfsFileSystem-DvOyFAyR.js\":\"800f3a80e82d0b18\",\"/knowledge-medium/pr-preview/pr-1950/assets/mc-wa-sqlite-C-_8skxN.js\":\"861b9898d9e40e49\",\"/knowledge-medium/pr-preview/pr-1950/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1950/assets/mc-wa-sqlite-async-CWWljW9y.js\":\"1a11fc704e06367b\",\"/knowledge-medium/pr-preview/pr-1950/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1950/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1950/chunks/AccessHandlePoolVFS-B-zAliu9.js\":\"9c8a4b3d596aae8c\",\"/knowledge-medium/pr-preview/pr-1950/chunks/FacadeVFS-DfP8Vhmc.js\":\"f7d40d2ea16e49b2\",\"/knowledge-medium/pr-preview/pr-1950/chunks/IDBBatchAtomicVFS-D2VJn3WU.js\":\"e4243e3be1d0352d\",\"/knowledge-medium/pr-preview/pr-1950/chunks/MemoryVFS-KwYYblSe.js\":\"7d2899a729260020\",\"/knowledge-medium/pr-preview/pr-1950/chunks/OPFSCoopSyncVFS-CUoojKjU.js\":\"4e757381de8e1f57\",\"/knowledge-medium/pr-preview/pr-1950/chunks/OPFSWriteAheadVFS-EB0-MUYn.js\":\"0b717b2892baf53b\",\"/knowledge-medium/pr-preview/pr-1950/chunks/Preview-D4wHlUIC.js\":\"547a1478189d5ae5\",\"/knowledge-medium/pr-preview/pr-1950/chunks/SimpleOpfsFileSystem-C3ShHSvv.js\":\"6562f8c8343afd7d\",\"/knowledge-medium/pr-preview/pr-1950/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1950/chunks/card-DNrZ-7yC.js\":\"756c323615d1dbd8\",\"/knowledge-medium/pr-preview/pr-1950/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1950/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1950/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1950/chunks/dist-WX72TQ5d.js\":\"f2562460999f9f16\",\"/knowledge-medium/pr-preview/pr-1950/chunks/freezeExtensionImports-C04P5zjp.js\":\"186e6df5d96df279\",\"/knowledge-medium/pr-preview/pr-1950/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1950/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1950/chunks/mc-wa-sqlite-C8P3_PU5.js\":\"1287b6bcc3ba7994\",\"/knowledge-medium/pr-preview/pr-1950/chunks/mc-wa-sqlite-async-CyIZqmAl.js\":\"fd8c41aaa6154421\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-8K9WxdS9.js\":\"d65d4bf53a759326\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-9lZQz1J2.js\":\"e79afc6888263e3b\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-CcorBnv0.js\":\"c9ff7a61b9f4b90f\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-D3wRKrLq.js\":\"86d030985fabb44f\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-DGteJvMv.js\":\"27080a2a34e58fdf\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-DYl_bKON.js\":\"8352ba58e12008b1\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-Dn3KjcdQ.js\":\"7c30f03eb90b877c\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-DpdufFRy.js\":\"ef6130982ac46f76\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-dom-server-legacy.browser.production-CSkTHG-b.js\":\"6a7321da88d83664\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-dom-server.browser.production-Q1Al2tOY.js\":\"ae8d097e7590acac\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-dom-server.edge.production-XFQ1XRz0.js\":\"60c5bdae3b09a823\",\"/knowledge-medium/pr-preview/pr-1950/chunks/server.browser-ELsZo0jo.js\":\"aa33233b056c4b44\",\"/knowledge-medium/pr-preview/pr-1950/chunks/textarea-q-EGR4tI.js\":\"1835804f92189e39\",\"/knowledge-medium/pr-preview/pr-1950/chunks/ui-CluDhhF9.js\":\"e371459e4ada3774\",\"/knowledge-medium/pr-preview/pr-1950/chunks/wa-sqlite-Blsmphe8.js\":\"cace7f7f6098255c\",\"/knowledge-medium/pr-preview/pr-1950/chunks/wa-sqlite-async-abzBbAFE.js\":\"3f5aae0bc08ab54e\",\"/knowledge-medium/pr-preview/pr-1950/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1950/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1950/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1950/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1950/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1950/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1950/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1950/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1950/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1950/src/App.js\":\"874c8ef071b6489d\",\"/knowledge-medium/pr-preview/pr-1950/src/appUpdate.js\":\"ed0c0f08f9a90bbd\",\"/knowledge-medium/pr-preview/pr-1950/src/appVersion.js\":\"325bb5420e4b8778\",\"/knowledge-medium/pr-preview/pr-1950/src/bootstrap/initialLayout.js\":\"deeb3220d2bfd252\",\"/knowledge-medium/pr-preview/pr-1950/src/bootstrap/openWorkspaceData.js\":\"3e0e33e6815cbf40\",\"/knowledge-medium/pr-preview/pr-1950/src/bootstrap/resolveWorkspace.js\":\"af693ad82424eaaa\",\"/knowledge-medium/pr-preview/pr-1950/src/bootstrap/workspaceBootstrap.js\":\"a208df9efa434570\",\"/knowledge-medium/pr-preview/pr-1950/src/components/BlockComponent.js\":\"e5b6244dde09a7a2\",\"/knowledge-medium/pr-preview/pr-1950/src/components/BlockCrumbs.js\":\"c95c0ee320c9c89b\",\"/knowledge-medium/pr-preview/pr-1950/src/components/BlockEditor.js\":\"2098b0e5ea104856\",\"/knowledge-medium/pr-preview/pr-1950/src/components/BlockLoadingPlaceholder.js\":\"e775b9b40a8ec06e\",\"/knowledge-medium/pr-preview/pr-1950/src/components/BlockProperties.js\":\"9aaa915947c9e665\",\"/knowledge-medium/pr-preview/pr-1950/src/components/BlockSearchPicker.js\":\"7891bb47422f2b95\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ConfirmBulkDeleteDialog.js\":\"ca46b81c8b294e9e\",\"/knowledge-medium/pr-preview/pr-1950/src/components/DividerHandle.js\":\"c2dd66c214babe1b\",\"/knowledge-medium/pr-preview/pr-1950/src/components/DraftEditor.js\":\"45891d3e339f7d8d\",\"/knowledge-medium/pr-preview/pr-1950/src/components/GutterPill.js\":\"f34f6c9d8427e7c1\",\"/knowledge-medium/pr-preview/pr-1950/src/components/Header.js\":\"e7f53de2808ac365\",\"/knowledge-medium/pr-preview/pr-1950/src/components/LazyBlockComponent.js\":\"879efad878e829e6\",\"/knowledge-medium/pr-preview/pr-1950/src/components/Login.js\":\"bb9207b79247aaa2\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ZoomableSurface.js\":\"b957de248bc8cc7f\",\"/knowledge-medium/pr-preview/pr-1950/src/components/editModeKeepalive.js\":\"f97aac2eaee264d0\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyDisplay/PropertyDisplayScope.js\":\"a1717ac814ac7346\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"ef7b940ab511337f\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/RefPropertyEditor.js\":\"83b48d85228272ca\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/RefTargetTypePicker.js\":\"1b9a8319441da038\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/SelectPropertyEditor.js\":\"d7a549ede994d209\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/TypesPropertyEditor.js\":\"4ce018617e35cb71\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/defaults.js\":\"691592f9c25587a2\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/kernelValuePresets.js\":\"2583619f2ade0a2c\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/selectablePresets.js\":\"17ad8689fc4a37cb\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/typesPropertyUi.js\":\"62ab720ad8abb33b\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/AddPropertyForm.js\":\"63d826b70095182a\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/PropertyPicker.js\":\"391eaee48743fe06\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/PropertyRow.js\":\"00d087fcf198b132\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/Rows.js\":\"6c38e8d020d43c47\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/actions.js\":\"66b3f84a69db1b1b\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/declarationOnly.js\":\"0f07375fae8ef99c\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/layout.js\":\"e8114724b450180e\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/model.js\":\"11b6ab47f71f0ac2\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/shapeUi.js\":\"682a1641af03026f\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/shapes.js\":\"939f635da6c90616\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/usePropertyEditingActivation.js\":\"e1d99f0480bdc9a2\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/visibility.js\":\"57c3d22a5c13d335\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanelSections.js\":\"459980224d90884a\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/BlockEmbed.js\":\"b2bad404bda379c0\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/BlockLink.js\":\"9b05b0e71590eda2\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/BlockRef.js\":\"47c6d60f7c30eae3\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/CompactReferenceLink.js\":\"3c0b4f096b527ab1\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/ReferenceLink.js\":\"3603f9c7fe48cf9f\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/cycleGuard.js\":\"b9d3221afca22ba3\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/cycleGuardContext.js\":\"87be5b5c83d01268\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/linkInteraction.js\":\"79938510a8566aae\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/referenceLayout.js\":\"335280be8bf4549f\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/useBlockRefAncestors.js\":\"8c821b7a59d93909\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/BlockGutter.js\":\"807c55c40c4dc432\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/BlockInfoDialog.js\":\"93384d3659667b24\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/BlockReadText.js\":\"950a1b1aacdeece0\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/BlockTypeBlockRenderer.js\":\"2073f0f3b03e28df\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/BulletHoverCard.js\":\"6d994b25c31054a8\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/CodeMirrorContentRenderer.js\":\"f95c886c5bd53983\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"6c6e6596797aa2f5\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/ColumnResizeHandles.js\":\"23674a7444493e35\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"efc8d42603952587\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/DefaultBlockRenderer.js\":\"0830b41687e79e14\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/LayoutRenderer.js\":\"6570325ad5cdfc1f\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/MarkdownContentRenderer.js\":\"250453692cc5d7b0\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/MissingDataRenderer.js\":\"084e0c34ad879705\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/PanelRenderer.js\":\"f7e58c63594293fa\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/PropertySchemaBlockRenderer.js\":\"9584af6ec65984cd\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/TopLevelRenderer.js\":\"02fe5d1185a6e4ad\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/blockGutterMode.js\":\"6b3234dc0c4f140d\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/blockTitleText.js\":\"f30f5b0b5f98e381\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/fieldCreationKeydown.js\":\"047e9d57b4408d56\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/layoutRootContext.js\":\"4d7010e7ed98053b\",\"/knowledge-medium/pr-preview/pr-1950/src/components/typeChip/TypeChip.js\":\"012771894e57b6a4\",\"/knowledge-medium/pr-preview/pr-1950/src/components/typeChip/chipStyle.js\":\"082055c4bb69c96d\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/anchored-floating.js\":\"e8ffd9732b556148\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/button.js\":\"6db90dc5d137e469\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/card.js\":\"983f6f5b8d20f764\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/checkbox.js\":\"dce31c3f2850fc58\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/collapsible.js\":\"0c4f460014e28337\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/command.js\":\"4a3e5dd0c0eafd39\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/context-menu.js\":\"4eb7317c5a5462e0\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/dialog.js\":\"e205ce7e233a3f8e\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/dropdown-menu.js\":\"99b234d4e9bcfb8d\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/floating-listbox.js\":\"dd8ca6cb6e8aba04\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/index.js\":\"6fb59f08e993701e\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/input.js\":\"70d22353fbb09387\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/kbd.js\":\"2a58b8359263084f\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/label.js\":\"76db4c9fd2d8967a\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/textarea.js\":\"86b3bf6e89a8b4b5\",\"/knowledge-medium/pr-preview/pr-1950/src/components/useEditModeYieldKeepalive.js\":\"2332e1c25ea82aab\",\"/knowledge-medium/pr-preview/pr-1950/src/components/util/BootFallback.js\":\"6983aac50cb58527\",\"/knowledge-medium/pr-preview/pr-1950/src/components/util/FocusedRowLazyMount.js\":\"8b7db1b7165d640a\",\"/knowledge-medium/pr-preview/pr-1950/src/components/util/LazyViewportMount.js\":\"483f0c9b3b99d504\",\"/knowledge-medium/pr-preview/pr-1950/src/components/util/LocalDbCorruptionFallback.js\":\"12d5491a74736fd5\",\"/knowledge-medium/pr-preview/pr-1950/src/components/util/error.js\":\"c8debd476d59a7d6\",\"/knowledge-medium/pr-preview/pr-1950/src/components/util/lazyMountRegistry.js\":\"86e9ae99954a749a\",\"/knowledge-medium/pr-preview/pr-1950/src/components/util/suspense.js\":\"5eed8286c14ff316\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/CreateWorkspaceDialog.js\":\"54e7215c9d26adaa\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/PendingInvitations.js\":\"6b71ec6201b2588f\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/SyncProgress.js\":\"c507a4e8e9613bf8\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/UnlockProgress.js\":\"19d08d399d58f987\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/WorkspaceKeyGate.js\":\"4da86bac96a3ad9c\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/WorkspaceSettingsDialog.js\":\"0a48a25c6c403073\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/WorkspaceSwitcher.js\":\"f2da3e0c669de6ca\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/WorkspaceSyncGate.js\":\"2ac33c2468214240\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/ConversionFlow.js\":\"7c6edd1406a9f0c2\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/ConversionFlowHost.js\":\"b0effaf0d8392765\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/EncryptionSection.js\":\"26a585dda944bbf9\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/attachmentPrompts.js\":\"9530f87e2646835d\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/bundleFolderPrompts.js\":\"d5eeb81ba3f58ea7\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/conversionFlowDeps.js\":\"f5c1a593d4600c24\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/conversionFlowStore.js\":\"c5ea5976e10f0e6f\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/flowUi.js\":\"fb454ad72b398edf\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/useConversionRun.js\":\"abe569be648d02c8\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/keyUi.js\":\"e60f4d965c6023be\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/useCloseOnKeyLoss.js\":\"cea73fc0ae675671\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/useCloseOnServerE2ee.js\":\"0f5835becc8ac817\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/workspaceUnlocked.js\":\"19bad9c9cb159822\",\"/knowledge-medium/pr-preview/pr-1950/src/context/backgroundSubtree.js\":\"651d2e663d4723ff\",\"/knowledge-medium/pr-preview/pr-1950/src/context/block.js\":\"eeb2c57bb85948d8\",\"/knowledge-medium/pr-preview/pr-1950/src/context/layoutWsContext.js\":\"c46df1a1f2952ca8\",\"/knowledge-medium/pr-preview/pr-1950/src/context/propertyDisplay.js\":\"65d5a4421d87cdc2\",\"/knowledge-medium/pr-preview/pr-1950/src/context/repo.js\":\"70aa7efd5fdc5fa2\",\"/knowledge-medium/pr-preview/pr-1950/src/data/aliasClaim.js\":\"9952bf425134be65\",\"/knowledge-medium/pr-preview/pr-1950/src/data/aliasSeatNamespace.js\":\"fbf890ceb5a2e48d\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/blockData.js\":\"ce69d0671b410a98\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/blockType.js\":\"651b5cb1205e3fd2\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/changeScope.js\":\"ef56522c06e1d13a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/codecs.js\":\"d1bb1db8d0c8dc1c\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/derivedData.js\":\"0a7e461c0f6e05a8\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/errors.js\":\"a5fcc65341f1534d\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/events.js\":\"1e24285aeda7cfea\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/handle.js\":\"8f683552cdc48661\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/index.js\":\"719d2e7bba88ec36\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/mutator.js\":\"b3e517651413347c\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/processor.js\":\"416033c0eccd83fd\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/propertySchema.js\":\"703460a3da0a59d3\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/query.js\":\"54631994e4a211df\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/sameTxProcessor.js\":\"3af9461f406d2313\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/schema.js\":\"8f683552cdc48661\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/tx.js\":\"8f683552cdc48661\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/typedBlockQuery.js\":\"7df07ab325a43505\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/user.js\":\"46c27c049abc08d7\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/valuePresetCore.js\":\"f649b4ac8e543f95\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/valuePresets.js\":\"993dac2e17cf8100\",\"/knowledge-medium/pr-preview/pr-1950/src/data/attachmentCleanerIOVerb.js\":\"fe8b9902d0af887c\",\"/knowledge-medium/pr-preview/pr-1950/src/data/block.js\":\"981cabebef2682f7\",\"/knowledge-medium/pr-preview/pr-1950/src/data/blockCache.js\":\"b3a1a8fa07afbee5\",\"/knowledge-medium/pr-preview/pr-1950/src/data/blockId.js\":\"e13af3b5e332dec0\",\"/knowledge-medium/pr-preview/pr-1950/src/data/blockLiveness.js\":\"0a9b959cf0b14218\",\"/knowledge-medium/pr-preview/pr-1950/src/data/blockMerge.js\":\"b2c9c440a49c7231\",\"/knowledge-medium/pr-preview/pr-1950/src/data/blockSchema.js\":\"7235b1031c276d8f\",\"/knowledge-medium/pr-preview/pr-1950/src/data/blockTypeLookup.js\":\"7f5682579c7cc654\",\"/knowledge-medium/pr-preview/pr-1950/src/data/blockTypes.js\":\"056364c1eeee346d\",\"/knowledge-medium/pr-preview/pr-1950/src/data/childrenView.js\":\"4025ebc98ac6ef3e\",\"/knowledge-medium/pr-preview/pr-1950/src/data/clientContext.js\":\"5e7cfbcc31baa177\",\"/knowledge-medium/pr-preview/pr-1950/src/data/dbFileSiblings.js\":\"4d1dea0c516ef31a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/definitionSeeds.js\":\"160122a98a72b386\",\"/knowledge-medium/pr-preview/pr-1950/src/data/derivedIds.js\":\"609071dd5856bec4\",\"/knowledge-medium/pr-preview/pr-1950/src/data/drawnSubtree.js\":\"aee7feda2b013328\",\"/knowledge-medium/pr-preview/pr-1950/src/data/facetBridge.js\":\"6114ce4842f76237\",\"/knowledge-medium/pr-preview/pr-1950/src/data/facets.js\":\"ed4ee1035e55070a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/globalState.js\":\"24d0f9d9a35081e7\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/aliasClaimRederiveProcessor.js\":\"2861ba3b86212432\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/ancestorBatch.js\":\"9249d899489c52fc\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/blockTypeTypeifyProcessor.js\":\"87a14b1ca3775cac\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/clientSchema.js\":\"d74ae26e903c186d\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/commitPipeline.js\":\"2c578f88f2b15b4c\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/devAssertions.js\":\"97b7e64f9e87a61d\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/firstSync.js\":\"73dfdf4937f62405\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/freshInitialLoad.js\":\"c00eedef51329dfc\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/graphBackfillClaim.js\":\"ea03e6cecc43019f\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/handleStore.js\":\"409bf1cabefa4708\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/idleMarkerJobs.js\":\"666c33ffdcbd9cf1\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/initialDownload.js\":\"bb6652f07d9363a6\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/initializeClientDatabase.js\":\"cc6dd7df903cfa42\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/jsonCanonical.js\":\"24bf38ec85cecc90\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/kernelInvalidation.js\":\"478daecfb3b036e3\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/kernelProcessors.js\":\"d2f0e5b3bb0a561a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/kernelQueries.js\":\"a0afee7c8b4d433a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/mergeTypeMembershipProcessor.js\":\"28da534d543647e1\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/normalizeReferencesProcessor.js\":\"6e9e5bf2cdb4c0ae\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/poolInstrumentation.js\":\"6170c298f7ba71b3\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/processorRunner.js\":\"eb9b55dd9d63dbac\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyCellBackfill.js\":\"16229c4766dd512e\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyChildMint.js\":\"114e218988aa8d0b\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyChildrenProcessor.js\":\"0549badf41e9ebfa\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyDefinitionChangeProcessor.js\":\"b8ea9e8cfdcc847d\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyDefinitionSynthesis.js\":\"8c541d2e5476f2cc\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyEditRefusal.js\":\"2c08d1587bd8d25a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyKeyScan.js\":\"9c7b61a8f5f5fd42\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertySchemaResolution.js\":\"5cb69a44cc0aae38\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyValueEdits.js\":\"0c0fb0ac851b7580\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/raiseProtocol.js\":\"548f5f16d36a1b2e\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/readBatch.js\":\"590d7a86b96e22fb\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/readerCatchUp.js\":\"654c75dc8a75c286\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/refProjection.js\":\"310ca61f68649b70\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/referenceTargetLookups.js\":\"82dd6f3c5d9868d1\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/referenceTargetProcessor.js\":\"2a731ef0dc5e1c22\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/replayMerge.js\":\"735891413fc80b9e\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/sqlBinds.js\":\"1f8c6d8da2839a19\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"12a1fb807990f9f1\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/syncObserver/arrivalProcessors.js\":\"d0dc00ea72f1a136\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/syncObserver/invalidate.js\":\"89ba9d090e626e4a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/syncObserver/materialize.js\":\"d9b4beb1e6c8b260\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/syncObserver/observer.js\":\"c725e1bc627c82b9\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/syncObserver/reconcile.js\":\"2f8575a0d27b51dc\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/timingMetrics.js\":\"5afaa1de89f0f1cd\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/treeQueries.js\":\"d414d9a7b1592cf7\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/txEngine.js\":\"e0d83da4a595a5a0\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/txSnapshots.js\":\"133d0382de865046\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/typedBlockQuery.js\":\"4526bbdb8836c8cb\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/undoManager.js\":\"dd796134fa288f1b\",\"/knowledge-medium/pr-preview/pr-1950/src/data/invalidation.js\":\"a271662bbe3f7f6f\",\"/knowledge-medium/pr-preview/pr-1950/src/data/kernelDataExtension.js\":\"5efa11fd497c1ba2\",\"/knowledge-medium/pr-preview/pr-1950/src/data/kernelPage.js\":\"24292b4c045036ae\",\"/knowledge-medium/pr-preview/pr-1950/src/data/kernelValuePresetCores.js\":\"bfdbc468f7f74559\",\"/knowledge-medium/pr-preview/pr-1950/src/data/localDbCorruptionSignal.js\":\"a76c52dcc42af9f3\",\"/knowledge-medium/pr-preview/pr-1950/src/data/localDbStorage.js\":\"88c20bb98fc429ea\",\"/knowledge-medium/pr-preview/pr-1950/src/data/localDbVfs.js\":\"1f294f382d0f4e5a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/localSchema.js\":\"84982634ba9f3bd5\",\"/knowledge-medium/pr-preview/pr-1950/src/data/maintenance.js\":\"ce36386d08ff6089\",\"/knowledge-medium/pr-preview/pr-1950/src/data/mergeProperties.js\":\"b5180645019590db\",\"/knowledge-medium/pr-preview/pr-1950/src/data/metricsConsoleHook.js\":\"aaa6aa22e5944216\",\"/knowledge-medium/pr-preview/pr-1950/src/data/migrationsPage.js\":\"5a31122b82241c56\",\"/knowledge-medium/pr-preview/pr-1950/src/data/mutators.js\":\"40f5d03bcad91b93\",\"/knowledge-medium/pr-preview/pr-1950/src/data/orderKey.js\":\"d8ce11019d17e715\",\"/knowledge-medium/pr-preview/pr-1950/src/data/orderKeyPlacement.js\":\"b42f3251b16e5775\",\"/knowledge-medium/pr-preview/pr-1950/src/data/outlineSurface.js\":\"ba40189ab8cfb2d7\",\"/knowledge-medium/pr-preview/pr-1950/src/data/pendingEditorContent.js\":\"20370abd0ce0d87e\",\"/knowledge-medium/pr-preview/pr-1950/src/data/pendingUploadsSql.js\":\"10383120c3484823\",\"/knowledge-medium/pr-preview/pr-1950/src/data/pluginStateExtensions.js\":\"71c9d2a45283f10a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/powerSyncLogger.js\":\"d77a0dfc0a7a7dbf\",\"/knowledge-medium/pr-preview/pr-1950/src/data/projectorRuntime.js\":\"dcf76b6130a639d2\",\"/knowledge-medium/pr-preview/pr-1950/src/data/properties.js\":\"1b501e913e4f070f\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertiesPage.js\":\"c2db9b08ca481e17\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertyChildren.js\":\"77d32604472698ea\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertyDefinitionFanout.js\":\"11f55386faaa6fd1\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertyDefinitionMetadata.js\":\"0152c0bc6b56aa9f\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertyDefinitionRegistry.js\":\"77c987b5fc40aa47\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertyDisplayMode.js\":\"01c07009c2cca637\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertyRowCreation.js\":\"debcf0f9d9ec2f19\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertySchemaCreation.js\":\"31a891fd456c23d2\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertySeeds.js\":\"d0c54390cb50bc42\",\"/knowledge-medium/pr-preview/pr-1950/src/data/recentsPage.js\":\"933e56cd0e8d4fbf\",\"/knowledge-medium/pr-preview/pr-1950/src/data/refTargetComparableProperty.js\":\"660f7516786adb30\",\"/knowledge-medium/pr-preview/pr-1950/src/data/referenceBlock.js\":\"b3a4b1921a1b108e\",\"/knowledge-medium/pr-preview/pr-1950/src/data/rejectedUploads.js\":\"6edc68cc118aa742\",\"/knowledge-medium/pr-preview/pr-1950/src/data/releasePowerSyncConnection.js\":\"e5e442f269c4a74a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/repo.js\":\"4c1853421969ad76\",\"/knowledge-medium/pr-preview/pr-1950/src/data/repoProvider.js\":\"2821ed048f6b0eb7\",\"/knowledge-medium/pr-preview/pr-1950/src/data/rowProperty.js\":\"d40bc595cb4ce5c6\",\"/knowledge-medium/pr-preview/pr-1950/src/data/searchFilter.js\":\"88215ff3712bec76\",\"/knowledge-medium/pr-preview/pr-1950/src/data/seedIdentityLedger.js\":\"07ab46a9992c7f55\",\"/knowledge-medium/pr-preview/pr-1950/src/data/stateBlocks.js\":\"59686e832650865b\",\"/knowledge-medium/pr-preview/pr-1950/src/data/structuralEditPolicy.js\":\"3af9a667c11e1456\",\"/knowledge-medium/pr-preview/pr-1950/src/data/structuralInsert.js\":\"0af5f40d3968d754\",\"/knowledge-medium/pr-preview/pr-1950/src/data/subtreeDelete.js\":\"7916d41caa6c8108\",\"/knowledge-medium/pr-preview/pr-1950/src/data/syncStreamLock.js\":\"51bc23ca090a7c08\",\"/knowledge-medium/pr-preview/pr-1950/src/data/syncedTableSqlRecognizer.js\":\"8dbcd2a37db73202\",\"/knowledge-medium/pr-preview/pr-1950/src/data/syncedTableWriteGuard.js\":\"8fd9db032216c33d\",\"/knowledge-medium/pr-preview/pr-1950/src/data/targets.js\":\"418aab648eb48500\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typeColors.js\":\"0f40d13e97844790\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typeDefinitionMetadata.js\":\"798cc7d671fb16d2\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typeDefinitionRegistry.js\":\"d3ceeb02ed0566d1\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typeExtraction.js\":\"e8b87168ed693a06\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typeInitialValues.js\":\"eec31bd88f4ad891\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typePropertyGroups.js\":\"abf569bae4661594\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typeSeeds.js\":\"864eb39d8265c277\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typeTagger.js\":\"7110da90cba70f2f\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typedRecords.js\":\"01f3f1724157d37f\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typesPage.js\":\"2a89683b320d03e7\",\"/knowledge-medium/pr-preview/pr-1950/src/data/userPrefs.js\":\"843fc8e5ddbed300\",\"/knowledge-medium/pr-preview/pr-1950/src/data/userSchemasService.js\":\"9cd39c8169b31b76\",\"/knowledge-medium/pr-preview/pr-1950/src/data/userTypesService.js\":\"8f2ed8f7f2d24e9a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/valuePresetRegistry.js\":\"e82eb2bd03775f09\",\"/knowledge-medium/pr-preview/pr-1950/src/data/visibleChildren.js\":\"0a6be874d1e25a8e\",\"/knowledge-medium/pr-preview/pr-1950/src/data/workspaceConversion.js\":\"91e352356c9226a0\",\"/knowledge-medium/pr-preview/pr-1950/src/data/workspaceFirstSync.js\":\"2e3fa70c195bf622\",\"/knowledge-medium/pr-preview/pr-1950/src/data/workspaceIdNamespace.js\":\"64aeec5253e0add3\",\"/knowledge-medium/pr-preview/pr-1950/src/data/workspaceSchema.js\":\"405ebb4787fc907c\",\"/knowledge-medium/pr-preview/pr-1950/src/data/workspaces.js\":\"badd72100975f69d\",\"/knowledge-medium/pr-preview/pr-1950/src/data/writeAheadLog.js\":\"f2b9660131655e1a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/BlockPasteShellDecorator.js\":\"fa1d2ef290d9d527\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/atTrigger.js\":\"815cb698df8878b3\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/autocomplete.js\":\"d5ea7fcf7d029e7e\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/codeMirrorExtensions.js\":\"46c187fefef1a639\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/contentFlush.js\":\"fd3f502a564b49d4\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/defaultInteractions.js\":\"c9e5c243daedc5f2\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/editSettleSignal.js\":\"76a37502d0ac0978\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/insertImage.js\":\"3a7f082520016ce4\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/referenceCompletionRange.js\":\"5e64a61c164704d5\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/referenceTargetTypes.js\":\"9ba579278bcd53d3\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/syntaxContext.js\":\"4841433999884bda\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/triggerMatch.js\":\"52c8c44a41e392ae\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/AppRuntimeProvider.js\":\"e57e6c7e4cb30d92\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/BlockFocusShellDecorator.js\":\"84b8be5be5cfd0e1\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/ExtensionRenderBoundary.js\":\"8f2bd0de4b83a697\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/PanelContentRecovery.js\":\"81d4c42b7fa3ab13\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/apiCatalog.js\":\"0416f7e716937e66\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/appRuntimeController.js\":\"88b689d89d22b29a\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/approveExtensionHere.js\":\"4e239668ceb5fee5\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/armedCutAppMount.js\":\"722d672af9ac4b3c\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/batchableKeyedStore.js\":\"5680149d50a38dbf\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/blockInteraction.js\":\"0223eca8e76c2541\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/blockSelectionAction.js\":\"60b29e76c504217a\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/buildApprovalRecord.js\":\"57863bc5bf963999\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/compileExtensionModule.js\":\"adafd12ee18b04e0\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/compiledModuleCache.js\":\"d014daea295c57a4\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/continuousGestures.js\":\"fbdf50bdf4e311d3\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/core.js\":\"f6c62e1eedf6d6d3\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/defaultRenderers.js\":\"50b5f7867090fcab\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/definitionFanoutAppMount.js\":\"a567fe765f8c31a1\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/dialogAppMount.js\":\"40cd641f10bbbda4\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/dynamicExtensionSeeds.js\":\"f89592ae8eb5d565\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/dynamicExtensions.js\":\"67813ede48457b40\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/exampleExtensions.js\":\"bbf8bd8198d18b41\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/extensionApprovalStatus.js\":\"7582eeb1df9523d2\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/extensionImportPolicy.js\":\"1ee9ed5dc54df8c5\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/extensionLoadErrorToast.js\":\"e14375d2c9259161\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/extensionLoadErrors.js\":\"ca728d9a4ad6436d\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/extensionLookup.js\":\"5eb3e35b4bd0ebb0\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/extensionToggles.js\":\"0071749f478d9e6b\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/extensionUtilitiesCss.js\":\"f2e4026e89cfa821\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/kernelPageDeletionGuard.js\":\"36d422691e5d6364\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/liveRuntime.js\":\"5c78d05bb2d68ca2\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/normalizeExtensionSource.js\":\"59c0326a3f57bd35\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/openExtensionsSettings.js\":\"db4af55024e444e2\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/overridesCache.js\":\"5a658bfd910de791\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/pluginIds.js\":\"b31457be9b6a4847\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/processorRejectionToast.js\":\"2a2aa632d1fae523\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/runtimeActions.js\":\"2cc7f62e8cd721f7\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/runtimeContext.js\":\"43b096c3191b106b\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/staticAppExtensions.js\":\"e7d851383b64a104\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/staticDataExtensions.js\":\"7ec8423905e59c95\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/toastAppMount.js\":\"acb526ea7952e05b\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/transpileExtension.js\":\"c19237ace13ed5b7\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/useOverrides.js\":\"af4ccac0d2de747c\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/useShortcutSurfaceActivations.js\":\"b640e4f9ac3a5134\",\"/knowledge-medium/pr-preview/pr-1950/src/facets/discoverToggleTree.js\":\"fc2ce53b357fa6be\",\"/knowledge-medium/pr-preview/pr-1950/src/facets/facet.js\":\"5fb6653a3d91f6d3\",\"/knowledge-medium/pr-preview/pr-1950/src/facets/resolveAppRuntime.js\":\"6cfb5d9c86414791\",\"/knowledge-medium/pr-preview/pr-1950/src/facets/runtimeEvents.js\":\"1ceca19a0694b38d\",\"/knowledge-medium/pr-preview/pr-1950/src/facets/togglable.js\":\"71e5743d6ea7dd4d\",\"/knowledge-medium/pr-preview/pr-1950/src/facets/variantFacet.js\":\"a39428c014132541\",\"/knowledge-medium/pr-preview/pr-1950/src/facets/verbFacet.js\":\"ac0293c3b6a677e0\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/block.js\":\"649349d78ddb01a5\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/focusedChild.js\":\"b3c7b7a43b29e7a5\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/propertySchemas.js\":\"df53b0257e950e42\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/typeRegistry.js\":\"5ae4ab224054de5b\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useAncestorCrumbs.js\":\"25fa5363c491a12d\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useAutocompleteListbox.js\":\"699eaba61b1e818c\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useDebouncedSearch.js\":\"256438fc5f14fdd5\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useDebouncedValue.js\":\"3a64f7623ab82faa\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useFacetValue.js\":\"236e234db257a850\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useIsFocalRender.js\":\"8d110fb7f1134cd3\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useIsReadOnly.js\":\"2a6b5a88054bbd7a\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useMaterializeBacklog.js\":\"ba066f1384925737\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useMinuteClock.js\":\"dffd94155985c069\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/usePanelLayoutProjection.js\":\"bcdd5159a6536f70\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/usePendingInvitations.js\":\"e2a5143112ae6c2c\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useRendererRegistry.js\":\"be158628656ffa99\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useRetainedFieldRows.js\":\"c3f3e8fdb1866132\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useWorkspaces.js\":\"a824f43291432619\",\"/knowledge-medium/pr-preview/pr-1950/src/lib/utils.js\":\"715645bcf1e3075b\",\"/knowledge-medium/pr-preview/pr-1950/src/main.js\":\"f0aee37c7f49b655\",\"/knowledge-medium/pr-preview/pr-1950/src/markdown/MarkdownImage.js\":\"51c5003acffec855\",\"/knowledge-medium/pr-preview/pr-1950/src/markdown/blockSeparators.js\":\"8277bf74560286d1\",\"/knowledge-medium/pr-preview/pr-1950/src/markdown/context.js\":\"7001dfe57f6c753e\",\"/knowledge-medium/pr-preview/pr-1950/src/markdown/defaultMarkdownExtension.js\":\"8ad8a608d16a19f6\",\"/knowledge-medium/pr-preview/pr-1950/src/markdown/extensions.js\":\"f5a1e9a44064d769\",\"/knowledge-medium/pr-preview/pr-1950/src/markdown/renderMarkdownHtml.js\":\"45f0a482ece4f364\",\"/knowledge-medium/pr-preview/pr-1950/src/minimal-editor.js\":\"3832bbd7fbd9ac5f\",\"/knowledge-medium/pr-preview/pr-1950/src/paste/armedCut.js\":\"5269701f30fa6305\",\"/knowledge-medium/pr-preview/pr-1950/src/paste/captureMediaVerb.js\":\"b15be8012d95d9da\",\"/knowledge-medium/pr-preview/pr-1950/src/paste/clipboard.js\":\"b88f5097aeec3944\",\"/knowledge-medium/pr-preview/pr-1950/src/paste/decision.js\":\"1ff731b3f3dde8ff\",\"/knowledge-medium/pr-preview/pr-1950/src/paste/operations.js\":\"cedb0f64e0c60622\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/account-header/AccountHeaderItem.js\":\"1fd623bcb6ed6126\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/account-header/index.js\":\"37b0a62c887f0ca4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"0fe22d2498f42b5d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/askAgent.js\":\"74c1edaf21b0427b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/askedStore.js\":\"a737a0dfc2e92b0a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"eb6aa484bd98e4de\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/chipState.js\":\"389830b30af0025a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/dataExtension.js\":\"8ca7dff06c5a1192\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/index.js\":\"d3cededd240fbd39\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"f7197a024264341c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/retryAgent.js\":\"af35d2db783d4824\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/schema.js\":\"798f929c8bb80d6f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/AgentTokensDialog.js\":\"2dcb814f2590ccfd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/BridgePairingDialog.js\":\"bbd4db7364fd5a90\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/addMedia.js\":\"853fe4687c080962\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/backlinks.js\":\"15498e13e17713d4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/block.js\":\"97438fe3771fa634\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/context.js\":\"db1e68f985c21306\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/displayIds.js\":\"2c0484a6cb2d40c6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/index.js\":\"043070c6c0f872c3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/outline.js\":\"5b60bde07569e0e1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/properties.js\":\"836ee028142b1032\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/refs.js\":\"7f7ad71c35206ea0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"5a83083f2e0b197d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/search.js\":\"484a30f997344488\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/shared.js\":\"ca542a37be02f3dd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"96703378ab4326c9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/text.js\":\"bd407539508b0f99\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentWrites.js\":\"a60a0b637a466559\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/authoringCatalog.js\":\"dc772e1c60fbe338\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/blockRefTargets.js\":\"189a97b3337a6ce5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/bridge.js\":\"2c18c84131f84f74\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/bridgeLoop.js\":\"6dcd7b74c0950218\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/changeHistory.js\":\"de0664161f442a77\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/commands.js\":\"ce6ce673d9016525\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/commentsCommands.js\":\"c54714b59c9bd764\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/dataExtension.js\":\"3efbd95222f1412f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/dataModelGuide.js\":\"fd1bd354990cfdff\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/dayPropertyInputs.js\":\"64091c3ca76dd4de\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/describeRuntime.js\":\"33cc927f3a800fd8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/extensionLint.js\":\"f4c9fb9ec8046734\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/grainAudit.js\":\"a935cf58498738e5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/healthCommand.js\":\"cf99a421bb93d1fe\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/index.js\":\"f64c9c7c3555e870\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/presetIdentity.js\":\"420d37cca1d9c8e8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"622bf1df913f9a96\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/readMedia.js\":\"5ff1625b0ee13993\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/schema.js\":\"08c3316ae84b87db\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/serialization.js\":\"7a3dce810aae2cd4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/targets.js\":\"986fcc85dca7b0d3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/tokens.js\":\"436d46546c7ff6e1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/watchEvents.js\":\"296d46818d9375d1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/workspaceGuard.js\":\"919b4d9fc0435535\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/writeCommands.js\":\"bf25dcba0bffdfa7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/AliasCollisionToast.js\":\"e284a77090c460f2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/DuplicateNameBanner.js\":\"d51b57890ea14f9c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/collisionMerge.js\":\"293b220b33948928\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/dataExtension.js\":\"e1e9ae71b96ddea4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/index.js\":\"b7109728b1125625\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/mergeCollisionAction.js\":\"d8c418def4ba6d62\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/pageStyling.js\":\"7bb796ef019db2d9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/rejectionToast.js\":\"27b56f0e1da518f8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/syncProcessor.js\":\"0deb4027ac7656ed\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/actions.js\":\"f15b6283e3150238\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/addComment.js\":\"b786ffb2b3d0bc1b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/anchor.js\":\"c5a85ebfa653151a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/anchorState.js\":\"8f442047ec998d10\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/commentCard.js\":\"dc50560da046ff06\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/commentLinks.js\":\"7f3d3382e59b03e7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/commentMoveActions.js\":\"5d7afcbbba4e445a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/commentTargetPicker.js\":\"de2d3747bb81555a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/confirmThreadDeletion.js\":\"80e416226fed4f8c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/container.js\":\"e2053d79e3842900\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/dataExtension.js\":\"c29e6fe17267c41c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/deleteComment.js\":\"0d588df9294bf7a9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/highlights.js\":\"3ebd60de666e2c58\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/index.js\":\"317f28a89c045fca\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/linkedCommentsPill.js\":\"9cfe6ce744c5b0dc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/margin.js\":\"053c574aea746bfe\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/marginAnchorLinks.js\":\"ac9c94fc11ccca3d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/marginSchema.js\":\"e1406584697ae1e5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/newComment.js\":\"488f1658026dc392\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/placement.js\":\"528dc21204d67685\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/queries.js\":\"1808b94624b980bd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/quotePosition.js\":\"b7edb25d3921804e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/quotedIn.js\":\"10fd66d163c041c3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/quotedRange.js\":\"f99c71e0694644f0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/rangeRefs.js\":\"87020cb61beb3194\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/readHighlights.js\":\"323f0d403545917d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/readSelection.js\":\"72d812cfd26d3e5c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/readSelectionUi.js\":\"9f68a79024bd7a36\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/reanchor.js\":\"fcaa3d777a07cc39\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/schema.js\":\"6e52352dbfa866ec\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/scope.js\":\"980e4e478ecf0717\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/scopeThreads.js\":\"13aa7a446c56916d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/splitRetarget.js\":\"63b618e8ea383636\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/suggestionCard.js\":\"794fa69137d34632\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/suggestions.js\":\"0c84980eada42ada\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/summaries.js\":\"57f8c69c356f8f17\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/summaryBatch.js\":\"5b45ecd5b25d5d6a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/surface.js\":\"647daae534cc1520\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/threadNavigation.js\":\"77fc8124671cec92\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/threads.js\":\"f98492ad0ffdc365\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/ui.js\":\"65dc86ae4ac7d852\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/uiStore.js\":\"8699acacdd824a0c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/app-intents/appIntents.js\":\"cfa9277895d98bc1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/app-intents/index.js\":\"07858a9fd04a9628\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/app-update-prompt/index.js\":\"c7957640e6625069\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/app-update-prompt/status.js\":\"959dc5826b62c03d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"49d478a4c6880b30\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/MediaBlockRenderer.js\":\"e00dbe68bd92570c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/MediaDownLaneReplicator.js\":\"73ee6e9ffdfa67dc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/MediaUploadReconciler.js\":\"90898a514c09f4ed\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/assetDownLane.js\":\"a7b62605c8e7156a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/assetResolver.js\":\"563879aad37a91e9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/assetUpload.js\":\"1a46e14366753827\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/attachmentCleanerIO.js\":\"69dd381129d3d48f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/audit/supabaseAuditIO.js\":\"3432dc95412c3124\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/blobStore.js\":\"fac3b6c2b74f63b0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/browserMedia.js\":\"bf74566c7534b5e4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/byteStore.js\":\"42593ccee5d8bc5d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/cleanerIO.js\":\"2e69e6c6b74c808b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/cleanupAttachments.js\":\"1c83df87a533d432\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/dataExtension.js\":\"21449b385a78d6a6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/downLane.js\":\"98722321553e560c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/index.js\":\"0390b41abbbc1bd9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/insertImageContribution.js\":\"b4363e3009ff7616\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/laneArming.js\":\"cc5d31db13b332ce\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/laneLock.js\":\"5a8427b9cf98a5b9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/mediaBlock.js\":\"5dad617e860d1c0a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/mediaCapture.js\":\"fe2d188ca5f2ee23\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/mediaLanes.js\":\"c5f5bf4f57790873\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/mediaViewers.js\":\"3807f4ab2c042f6d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/mediaViewersFacet.js\":\"c189a34738a513bc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/pasteCapture.js\":\"362e99cf5162a639\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/resolver.js\":\"9d9faab4a7f55011\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/retryUploadsAction.js\":\"a25fb03c1659ad95\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/storagePaths.js\":\"d80f39eadea0edd1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/uploadDrain.js\":\"5793ed673c136e11\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/uploadLaneStatus.js\":\"a8fd36287422c537\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/uploadReconcile.js\":\"deb773a023d239a6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/uploadRecovery.js\":\"f5c1f6ea5ad5c510\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/uploadStore.js\":\"d78fd58b57bcef1b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/useAssetObjectUrl.js\":\"87d88ed166f942c9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"4399f5e55d399007\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks-view/BacklinksViewSection.js\":\"327cdc0cf52ab190\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks-view/facet.js\":\"2ca71b40e3e65539\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks-view/index.js\":\"b4b2bd6312555cc7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks-view/prop.js\":\"137ba634e9ffec76\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/BacklinkFilters.js\":\"30c5aff5b401d9e6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"073d1706a9ad13fa\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/BlockEntry.js\":\"9846f2aee69c08c9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/LinkedReferences.js\":\"c4a11bc12e71f85d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"74861279ffb3f143\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/dailyNoteDefaults.js\":\"c36228634a4d1735\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/dataExtension.js\":\"2ff669aa7d436e88\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/edgeExclusions.js\":\"4f310c1c678093ad\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/filterProperty.js\":\"468ded2ff5fc1049\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/index.js\":\"fd7c97c4901dfa0e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"88cbfe682aae8287\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/inline-counts/applies.js\":\"8bde269ccb417d28\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/inline-counts/countQuery.js\":\"49cb381e763184ee\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/inline-counts/expansionStore.js\":\"32e533aacf30052a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/inline-counts/index.js\":\"0022eb81bcf8a571\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"5f8163ff01d701ec\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/presentationInvalidation.js\":\"282033c28a0aee58\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/propertyEditorOverride.js\":\"8c37dcecef74ce43\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/propertyFilter.js\":\"eb48418302517aa2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/query.js\":\"c7865b9cafd85eb6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/resolveFilter.js\":\"b5ab308f42525b11\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/sourceBatch.js\":\"e9815d7f32da2e92\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/sources.js\":\"ebbf2436a9115244\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/useBacklinks.js\":\"35d94050ec39d83f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"90fd0385fc55645f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/birthday/BirthdayCelebration.js\":\"e36ce863858d52c3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/birthday/BirthdayOverlay.js\":\"89ed6a07418fef5d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/birthday/gate.js\":\"89c7042c3566ef9a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/birthday/index.js\":\"b9e944af24ba6e1c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/birthday/wolfTheme.js\":\"fd3ffbd4e1426956\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-drag/BlockDragLayer.js\":\"3912e5fa18303111\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-drag/dragController.js\":\"52ae2fe81fd4e598\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-drag/dropTarget.js\":\"62e6a0a051dd4ff1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-drag/index.js\":\"4eddd300390f2b1d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-drag/projection.js\":\"4083762e471dcd91\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-info/BlockMetaCard.js\":\"c294d1a308a720a0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-info/index.js\":\"59ccff54f103083b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/AddTagDialog.js\":\"23ccf9f59176a4a0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"f2672a6b12708e07\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/TagNameIssueHint.js\":\"1745f175e0728030\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/addTagAction.js\":\"f69f69fbaf503711\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/appendTag.js\":\"eb9a02af7d2862ac\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/config.js\":\"c2794fd7947e33e4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/dataExtension.js\":\"9943cda74afa8d12\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/index.js\":\"ba61521ffd130307\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/propertyEditorOverride.js\":\"20f910fb92f8abe0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/breadcrumbs/BreadcrumbList.js\":\"493034c7915e9ff8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"13aa74e44f9b1468\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/breadcrumbs/Breadcrumbs.js\":\"c7ed6e24f77711d8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"e4e2b06d9ffdfa12\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"c131c172b564c868\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/breadcrumbs/index.js\":\"b987faf5f9baebf2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"8be4018bd35c5ca1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/CharacterCountItem.js\":\"2c2dc764fe5791fa\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/ProfilePropertyEditor.js\":\"728070bf8d511376\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/actions.js\":\"c287d67f265d580a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/blockType.js\":\"3a26c33ec98145a1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/charCount.js\":\"e26cd7a4d66e327d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/dataExtension.js\":\"1e468b9b222def28\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/index.js\":\"00016758ed2f68f3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/profiles.js\":\"9086315353639071\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/properties.js\":\"b78b337cc9c29d35\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/subtree.js\":\"c5be865b2ce306e0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/textCounts.js\":\"9e92275141dcc3dc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/colemak-keybindings/index.js\":\"3afba5910d5b7ff4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/command-palette/CommandPalette.js\":\"39be24b6bc53b11b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/command-palette/HeaderItem.js\":\"c0f35585d15ed1a4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/command-palette/context.js\":\"f2d42dc174dfd25b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/command-palette/index.js\":\"01fc0ce22faf309a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/command-palette/selection.js\":\"073f092fbd1d5ace\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/command-palette/toggleStore.js\":\"eadd4c1f861a9aa5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/command-palette/useCommandPaletteActions.js\":\"9ba95fc72bc69825\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/ContributorBadges.js\":\"dfd094fcbeca9246\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/ProfilePicture.js\":\"2ea62b2595cb8f34\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/author.js\":\"c18a51f12ac90db1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/codeMirrorExtensions.js\":\"c0a80a4bf8197193\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/dataExtension.js\":\"ada9c76ee8cb1967\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/index.js\":\"2fb09e2ad99d2233\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/mentionAutocomplete.js\":\"89def20d17515b39\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/processor.js\":\"e16852a4e14f142d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/profiles.js\":\"5166cf9d599dabe6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/queries.js\":\"b3a0281d05ec7b5c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/schema.js\":\"8cb8acffc944894c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/useCommentAuthor.js\":\"ea60a5ce7b7b1fbe\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"a9e33dadc5ce0b56\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/cursor-follows-scroll/followOrigin.js\":\"71c5ded8181f84a3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/cursor-follows-scroll/index.js\":\"92867c083e264e73\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"295ebcbe34566f9a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"fed88fb245a981e2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/CalendarGrid.js\":\"556316d355d36755\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/DailyNotePicker.js\":\"bfb1e9e1fcb4098b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"58f38c990c9d1f87\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/DateNavDecorator.js\":\"dbe0510a57fe3cab\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/DateScrubOverlay.js\":\"b5216f88f0071a70\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/DayPropertyControl.js\":\"d3ed993bcc480290\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/DayValueReferenceControl.js\":\"253885ff2af330d8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/HeaderItem.js\":\"e0936281be15c7ef\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/ReschedulePicker.js\":\"33adffad7e15d7ca\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/SpreadDatesDialog.js\":\"bbd7a993c366772f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/actions.js\":\"c9a22106c41dde57\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/blockDateAdapter.js\":\"5f89abd75707a241\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/calendar.js\":\"10364ea8862763fe\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dailyNotes.js\":\"64f2af8102472e4a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dataExtension.js\":\"eb8fa05f33740c23\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dateScrubActions.js\":\"85a69b92f128e66d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dateScrubGesture.js\":\"9d88b114c5e8facd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dateScrubGestureActions.js\":\"8858fbfac3a8bb68\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dateScrubRecognizer.js\":\"aa620d5e5021bab5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dayProperty.js\":\"ba0fa539fe334aa0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"fc9df459c709c53a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/deletionGuard.js\":\"77d33cbf250da9d2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dueQuery.js\":\"6fc6e3108edcadae\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/index.js\":\"b3c67efa495874e0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/landing.js\":\"ce3b9cead5d507ec\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/localSchema.js\":\"b8ce0dbaeaeb228b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/referenceDateAdapter.js\":\"94b210d5394a8a29\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/rescheduleAction.js\":\"20cc707dbff35070\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/schema.js\":\"5c2623cbe9a051ce\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/spreadBlockDates.js\":\"4d8d5471f56ba2e5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/spreadDatesAction.js\":\"b73a2c0e971c564d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/today.js\":\"46d06f5a3a70aea0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"1a275c28378f39ca\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"1bc1c6e6cb7b4436\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/audit.js\":\"12122066e91c4d95\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/auditAction.js\":\"bd182ec505e90216\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/auditRanges.js\":\"4739bd5ebe701740\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/diagnosticsSource.js\":\"880b8e8f0d998bdf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/divergenceScan.js\":\"4713a7e3425b0fdd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/index.js\":\"1aaadb6ac7546d74\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/propertyChildrenChecks.js\":\"cd1725e9ed2e4360\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/referencesMirror.js\":\"b8d60992955ecd0f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/rowJson.js\":\"eb94e90731392158\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/schedule.js\":\"513d22ae56868652\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/store.js\":\"3c142bbda863ee89\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-maintenance/action.js\":\"5175cedcfbd385eb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-maintenance/index.js\":\"ada707af9972fbe2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-maintenance/plugin.js\":\"24d1fb908617e163\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"e8da69d304adaa63\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/actions.js\":\"c377913e58ad9eff\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/changeMarker.js\":\"580f64b1f73cf713\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/diagnostics.js\":\"6aedee1c83b4d5fd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/fileSystemAccess.js\":\"37acef91cd6b8eca\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/filenames.js\":\"33d38142b6760806\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/index.js\":\"ea95be0926aea0d2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/mirror.js\":\"f240b97669932eb6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/runLock.js\":\"359b2616a8833335\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/runtimeHealth.js\":\"f7e465c9639b3a1c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/schedule.js\":\"25e4380eb251a4c9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/store.js\":\"62d4a9550e4a4cc9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/default-themes/index.js\":\"3a5e4f8c5785cea4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/default-themes/themes.js\":\"a40dd7de7beaa1de\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/diagnostics/facet.js\":\"8bebf2ceff920815\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/diagnostics/useDiagnostics.js\":\"8c71b1c147292349\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extension-prompts/dismissals.js\":\"33833267b57c0638\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extension-prompts/index.js\":\"6753908a5dea9466\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extension-prompts/status.js\":\"38be02723827c2e3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extension-prompts/store.js\":\"3a6862c72a4992b9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"414b294f42704bce\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/ExtensionsSettings.js\":\"c3664dc8a6cdd974\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/actions.js\":\"d1c6cc43424fdcc8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/config.js\":\"e94a6bbb6a4848a4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/dataExtension.js\":\"9d495ffc4619a7ea\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/effect.js\":\"0460e11870093148\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/index.js\":\"f0f24df212aeb4b4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/propertyEditorOverride.js\":\"f19eaec5c8ecae11\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/useToggleTree.js\":\"45fc8b28724d4a77\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extract-type/ExtractTypeDialog.js\":\"f0d9ba18c612ddd6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"dabd8bd89c4e3ac9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extract-type/PropertyShapePicker.js\":\"5a0fa25022329cb9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extract-type/action.js\":\"2a614896af243293\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extract-type/index.js\":\"fdf5f480907e47bf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/find-replace/FindReplaceDialog.js\":\"8a2b76eea9534b86\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/find-replace/HeaderItem.js\":\"671f85087a2a6a45\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/find-replace/dataExtension.js\":\"59405081d2f523c7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/find-replace/index.js\":\"2d33c7c73f5d062a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/find-replace/search.js\":\"5a23d1a09c039000\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/find-replace/toggleStore.js\":\"f38423a25901b529\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/LocationPropertyEditor.js\":\"75643bd476c0110d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/MapView.js\":\"e1970e67df808c7d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/blockTypes.js\":\"16a482b5f90ca699\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/codeMirrorExtensions.js\":\"3547004c6908fe08\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/createOrFindPlace.js\":\"1529e5cdd4cf08c1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/currentLocation.js\":\"7cd83204a84b4f53\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/dataExtension.js\":\"dfcdb7e6f7ec1c9c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/geoContentDecorator.js\":\"51043b4b8b308ad0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/googlePlacesClient.js\":\"ba0c1c28bbe214ae\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/index.js\":\"94d96ad185b3a0fd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/locationsPage.js\":\"db577143e15ba9bb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/mapViewport.js\":\"780574168063d5f8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/pickCurrentLocation.js\":\"8ff0d64b0c00e24c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/placeAutocomplete.js\":\"8805c351ba30d927\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/placeNameCollision.js\":\"c209e6a9bfe3c720\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/properties.js\":\"bbf021ef03a40185\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/propertyEditorOverrides.js\":\"11828ecd47b8bf26\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/query.js\":\"f90c417484c58e2b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/usePlaceSearch.js\":\"c28bffc64805e268\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"41156b8419dfb2b1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"534bfb0eb69ca743\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"da69cc459ba097ce\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/config.js\":\"ad509088045f9645\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/dataExtension.js\":\"a51aa4d339024af0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/facet.js\":\"3574dc67f3dc1851\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/grouping.js\":\"f7678c954134a4e8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/index.js\":\"95be28bdd8e2c4c7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"736c1291dd274f5d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/query.js\":\"1ba790209ffedfb2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/resolveConfig.js\":\"efb627e8e75b1483\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"83943ce1b8032afc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"eb147e71f0e13d5f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/HtmlDocumentContent.js\":\"d1115957e0362c91\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/HtmlFrame.js\":\"bc5988367dbb2dad\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/actions.js\":\"b6d04980d4afec30\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/blockType.js\":\"b50234337fa5aa87\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/confirmRunScripts.js\":\"cd120eb66c588356\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/dataExtension.js\":\"cf82aab959f018b1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/frameAnnotations.js\":\"3e5702651e95f611\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/frameDocument.js\":\"e0b57c6124c47477\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/frameTheme.js\":\"e99337c192a93b30\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/index.js\":\"b42f6906852925bd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/scriptConsent.js\":\"3b1782ca18dae11b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/sourceMap.js\":\"b206edcc24c51fc2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/useDocumentScripts.js\":\"5f1ebd2eff6cd293\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/interaction-metrics/index.js\":\"4082f8131d357a2a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/interaction-metrics/record.js\":\"f58f91db714bb5bf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/interaction-metrics/recordStore.js\":\"cba7c78836655e18\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/interaction-metrics/responsiveness.js\":\"f14aa7857c73ebbc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/interaction-metrics/schedule.js\":\"b2253adcb07d0f71\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/interaction-metrics/sessionContext.js\":\"8de3ae302f3c95b5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"23972a02583df103\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"f6faafefde57ad09\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/actions.js\":\"05bf336df8ebbb2b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/config.js\":\"b223e0ea5238bf71\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/dataExtension.js\":\"c99c6d64faca4f4e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/effect.js\":\"15fe6cd6b1047856\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/index.js\":\"d500761b4cf81e63\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/keyCapture.js\":\"62ccf272f4175392\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/overrideStore.js\":\"8a9f34cf0b95f08f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"467085381758af07\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/left-sidebar/HeaderItem.js\":\"4bd0c05c59f61bae\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/left-sidebar/LeftSidebar.js\":\"e65748460452ca41\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/left-sidebar/actions.js\":\"027f0b950429868c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/left-sidebar/facet.js\":\"8f49c829de02b78f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/left-sidebar/index.js\":\"b1e16a11939fc345\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/left-sidebar/shortcuts.js\":\"244bedda5ee96de1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/left-sidebar/toggleStore.js\":\"f16820807b731946\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/merge-blocks/MergePicker.js\":\"44cc8a2877cf3939\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/merge-blocks/index.js\":\"92faa4ac07a8440d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/merge-blocks/mergeAction.js\":\"408f25cdc46006ff\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/merge-blocks/strategy.js\":\"d7cf503b8795d719\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-bottom-nav/Button.js\":\"aafd544442d90ea0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"24daabbf7bd2109e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-bottom-nav/defaultItems.js\":\"d288b95649868169\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-bottom-nav/facet.js\":\"3c9cc1f161ecb8d9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-bottom-nav/index.js\":\"9940ef9822cc2a1d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"71ffa7cab1723f67\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-keyboard-toolbar/actions.js\":\"e41e012c3380ccc9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"e400f27272b226f7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-keyboard-toolbar/facet.js\":\"37260ef27d76bdb3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-keyboard-toolbar/index.js\":\"ebb60027ca334c66\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/move-blocks/MoveDestinationPicker.js\":\"629d7e0671d655a3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/move-blocks/blockSubtreeMembership.js\":\"828e035b23932e03\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/move-blocks/contextMenuItem.js\":\"d60f5fd9662d61ec\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/move-blocks/index.js\":\"44afa796f3c72573\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/move-blocks/moveAction.js\":\"00a787e7117966db\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/move-blocks/moveBlocks.js\":\"58af62fe1e523ad8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/move-blocks/selectionAfterMove.js\":\"5267bd07f886fc0f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/TutorialBanner.js\":\"2ef097a0aa0910a1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/action.js\":\"8cffe06165e5e521\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/bannerDismissal.js\":\"653e32152fbee83a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/documents/cheatSheet.js\":\"9d43f0be3eed7e10\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/index.js\":\"feeeee2349be290b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/keys.js\":\"f252647ac8f97acc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/landing.js\":\"b395ca499df55f44\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/outline.js\":\"87c3eebbe022c3a6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/seed.js\":\"9718fda6a4d5cf48\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/PerfTrendDialog.js\":\"94448d30713a875c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/analyze.js\":\"0cbbcaf0c636fea3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/diagnosticsSource.js\":\"ab483bcda5b0f8fd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/index.js\":\"ab24116103b69127\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/load.js\":\"f1895f925a87ccd7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/monitorRun.js\":\"2483f1b52b9045bb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/schedule.js\":\"30746a0c9f5b2ef3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/series.js\":\"531c34ba8b0473ae\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/store.js\":\"c5c31bbeca45bc49\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/trendAction.js\":\"e4bf99724e934a93\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/verdict.js\":\"33beb0048cf0e9ac\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/plain-outliner/clickToEditAction.js\":\"c2646cc32412b6db\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/plain-outliner/index.js\":\"8d4b5e2e8f402933\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/plain-outliner/interactions.js\":\"a5ec44d41401a913\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"4009a8f3b4327660\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/MigrationGate.js\":\"d423451d4c435323\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/MigrationGateDialog.js\":\"b4947840c0984e03\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/action.js\":\"6ea7e4abcc10b44b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/index.js\":\"95bcf866f0bed205\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/localRunMessage.js\":\"99d11445cba3d6d9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/plugin.js\":\"4e1a991836565c21\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/progressReport.js\":\"5be385d4f0ad4e52\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/sweepProgress.js\":\"002e4681a3abd765\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/FieldRowRenderer.js\":\"8f0e18345532146f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/ValueRowRenderer.js\":\"3605504f8c2dacc4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/actions.js\":\"5d0b48e6f4a3b4ab\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/autocomplete.js\":\"558b91b254cf7b14\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/fieldRow.js\":\"20cbd51ffea81f1f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/index.js\":\"de3cbda25191e568\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/referenceWarning.js\":\"7f1ea05b7bc931b8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/valueAutocomplete.js\":\"44edc68aec4e958e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/valueSchema.js\":\"945a6167e7795ce0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/quick-find/HeaderItem.js\":\"f50e82d2e4ed636b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/quick-find/QuickFind.js\":\"2bdc8c5d815aa9cf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/quick-find/index.js\":\"37d8d5dfdca68e62\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/quick-find/recents.js\":\"96a078e4f398e932\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/quick-find/resultItems.js\":\"02d6aeb53028dbf1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/quick-find/selection.js\":\"a74e90c52f8c78c4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/quick-find/toggleStore.js\":\"d3247a0bcafff3db\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/recents/HeaderItem.js\":\"db495c7826bd000b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/recents/RecentsPageBlockRenderer.js\":\"2dcceffe1f1649e5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/recents/grouping.js\":\"db31b2340fb05823\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/recents/index.js\":\"4533fa6f255549af\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/recents/target.js\":\"c5a7c2b5d133cdeb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/codeMirrorExtensions.js\":\"e4b5cb72b4107d50\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/contentPrefill.js\":\"88a1e984e1e009ec\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/dataExtension.js\":\"70286f71d12904ae\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/index.js\":\"a077e225d2cbacc2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"1220e8ba7c006aeb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/invalidation.js\":\"5be2d8195301cee9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/localSchema.js\":\"c872bba4501d65af\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/blockrefs/index.js\":\"66981304625b1e69\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"1a7e8cb31f51b50f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/index.js\":\"71da39006b147a1b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/referenceNode.js\":\"ae03d2e43d012747\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/remark-reference-occurrences.js\":\"c85d23543b1f6c2e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"7bc652728f4d2fcc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/wikilinks/index.js\":\"1b885dff1e8db957\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"027ae7a217823709\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"ecf2ecad0d1fba1e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/mergeRetargetProcessor.js\":\"04bec66b21e8bafe\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/parseFence.js\":\"4e23cf52556315ba\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/referenceParser.js\":\"ead5e34baf5c9cd9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/referenceProjection.js\":\"1d3e96ada9d29f80\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/referencesProcessor.js\":\"1476b29504354366\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/renameProcessor.js\":\"ae54b8cd76f34cca\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/spanReplacement.js\":\"f4eeb5adf773bf40\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/rich-paste/htmlToOutline.js\":\"7e73730bcbb0dc79\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/rich-paste/index.js\":\"07cad5bc8b96fa38\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/rich-paste/normalizeClipboardDom.js\":\"5d0b8711efee5319\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/rich-paste/pasteDecision.js\":\"f93dbd9dfeb215c3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/action.js\":\"9e4bc45ebc03c8c9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/blockIds.js\":\"92aa847bf6ea6a65\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/content.js\":\"02c2cab459a7ae64\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/effect.js\":\"59754ca654f52929\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/ids.js\":\"986e091738d483da\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/import.js\":\"95b4935957fc5bc1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/index.js\":\"1278cbff0844d2f8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/plan.js\":\"e634e040a775dd97\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/plugin.js\":\"fede354e92902544\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/promotion.js\":\"57aa7c393d5ea793\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/properties.js\":\"4b78c02941d902af\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/references.js\":\"933bceb08054c158\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/report.js\":\"ef44852910295757\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/roamMemo.js\":\"ddd5566754dab66f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/runtime.js\":\"4e233a0b24529be3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/schemaReconciliation.js\":\"1baf91c44f5b5b13\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/srsMarkers.js\":\"d38098ace936bd9a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/todo.js\":\"ca146ad0571e29fa\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/typeCandidates.js\":\"756d0623a826554e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/types.js\":\"aa6aaa448b83089f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/search-health/index.js\":\"4781a5723142ac84\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/search-health/store.js\":\"cad6571f3d25770b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/shortcut-help/HeaderItem.js\":\"2b497a560f443a8a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"097d05d925cec983\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/shortcut-help/index.js\":\"b96a333a0eb4a216\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/shortcut-help/model.js\":\"57ffc10c126bbd0c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/shortcut-help/toggleStore.js\":\"61d1034e0b494882\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/shortcut-help/useKeyInspector.js\":\"83547578dd58105f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"715f94e136ba7d07\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/ShellDecorator.js\":\"58f4de6d50bce29c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/actions.js\":\"59bb86b49364d434\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/exclusionsFacet.js\":\"67520fb8b2195086\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/index.js\":\"34afd2b504f5cd57\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/shell.js\":\"5009f28979105d88\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/surface.js\":\"0918f7be0d34fb20\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/walker.js\":\"0a3209ce5a66cdc1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/RescheduleToast.js\":\"9db81a6cf37843ac\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/dataExtension.js\":\"73b602eafafe1a93\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/index.js\":\"ab7576ea8482d666\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/indicator.js\":\"8f7d1b7b6322d86f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/moveSrsState.js\":\"f754595f2ce45bd1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"f71db84893666dc9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/scheduler.js\":\"de8cf76e2aee323a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/schema.js\":\"acba4f72e8fce1b2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"c2f84ed964efad6b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/srsClipboard.js\":\"b279d425836c2f0e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"29577ef3a97908b2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/DailyNoteReviewHint.js\":\"9e8d8924f5d46946\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/DeckPicker.js\":\"e3600bcea0b70b00\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/ReviewControls.js\":\"08904f5b2ebeb798\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/ReviewDeckRenderer.js\":\"93886763047275b3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/ReviewSession.js\":\"d0c24fcf86bac7d2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/actions.js\":\"8292901d62823080\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/archive.js\":\"b4282603052552b9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/dataExtension.js\":\"eccb432202928763\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/deck.js\":\"1a24d0fc277d3657\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/dueQuery.js\":\"1ab4c589d339ed77\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/gradeDecision.js\":\"a09b7a2b309ae3d4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/index.js\":\"ba141652148b161d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/keyHints.js\":\"78758fa79752a977\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/reviewCardLayout.js\":\"5b4b93ae64d0a9c5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/reviewProgress.js\":\"eae93f15630b2b91\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/schema.js\":\"2502806333c112d7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/useDueCards.js\":\"bd1252134ec88350\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/startup-metrics/index.js\":\"9f21701b0f8ee66a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/startup-metrics/record.js\":\"49475005b0b3a004\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/storage-persistence/index.js\":\"d0b8b5da2dbd044f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/storage-persistence/persistenceStatus.js\":\"ddb4c37c502a6d90\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/storage-persistence/requestAction.js\":\"d72d3e37405e78e7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/supertags/TypeChipsDecorator.js\":\"897752c83ce258d8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/supertags/codeMirrorExtensions.js\":\"eda20671b38080e8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/supertags/index.js\":\"f05474268680aa11\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/supertags/typeAutocomplete.js\":\"c69bde66adf7ef8b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"64c58e61eeae4a1e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/swipe-quick-actions/actions.js\":\"01c666888c19905d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/swipe-quick-actions/anchor.js\":\"14f49e6cefc2b45c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/swipe-quick-actions/events.js\":\"5c14a113b464b16f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/swipe-quick-actions/gestureActions.js\":\"1c50f1bd37b5afaa\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/swipe-quick-actions/index.js\":\"d415e04b39db911c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"a885591e9e66fa25\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/sync-metrics/collect.js\":\"376ebe14ad0e008b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/sync-metrics/index.js\":\"c7ed5d6de3955f58\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/sync-metrics/record.js\":\"aadd6c4dbdc20e9f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/RejectionDialog.js\":\"1674c7c19bc7e58e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/SystemStatusHeaderItem.js\":\"85450f966e95c334\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/index.js\":\"0ce059929889ce5e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/model.js\":\"2c0d356c416edd44\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/queueCounts.js\":\"51380572d941ebc2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/rejectedHelpers.js\":\"c4028ea0e0a96efe\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/rematerializeAction.js\":\"492fa12af56e4137\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/useHysteresis.js\":\"4d24987280726ead\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/ColumnHeaders.js\":\"dbf1cb2b2cac1d32\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/QueryUi.js\":\"7c0f8224f641dd40\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/TableLayout.js\":\"27e617d9cedba2ce\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/actions.js\":\"96e009f623553756\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/cellEdits.js\":\"a69357da2026251b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/childrenViews.js\":\"26315e9090b54e1f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/columns.js\":\"f6462c275ff9655f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/controller.js\":\"806047cf2cfdff4c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/convert.js\":\"fbb10eef3b4c4f89\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/dataExtension.js\":\"e14ac089cb17b8b3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/index.js\":\"0adb9eb3e48ed4af\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/keys.js\":\"0e930e936e24a370\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/model.js\":\"9dd6a1f8bd19aa3b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/QueryText.js\":\"44b83ed433d99f1c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/backfill.js\":\"54a74add1e5a0333\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/completion.js\":\"0bb07b5a336fd261\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/format.js\":\"74c8ddf1c1b5d4ac\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/parse.js\":\"af47aec3ce5c213a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/queryValue.js\":\"3f36ef8587f8c6b5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/registrations.js\":\"33dd618098fa4e21\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/source.js\":\"1fbd7c834087211a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/registry.js\":\"71cf1accf7bbca02\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/rowGutter.js\":\"f9ce57c96cad25b0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/rowVerbs.js\":\"e0a52f0cd53e4064\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/schema.js\":\"7b24e104a705416a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/sort.js\":\"500593fe3eeb860e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/theme-toggle/effect.js\":\"cd5674946263fe1a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/theme-toggle/index.js\":\"e1aada087cdfde56\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/theme-toggle/theme.js\":\"0e55437b75344d78\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/todo/actions.js\":\"4cb294f39623807b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/todo/dataExtension.js\":\"6b977d77467dabe7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/todo/index.js\":\"62fc136c91250e09\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/todo/schema.js\":\"ba836eed3f22379b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/touch-selection/TouchSelectionLayer.js\":\"b317420fbd3812ab\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/touch-selection/actions.js\":\"f5bfc5ccf3550cc4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/touch-selection/defaultItems.js\":\"d142ec1315b7fb59\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/touch-selection/facet.js\":\"846ee0f58eb7086a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/touch-selection/holdRecognizer.js\":\"811a22d03ee038b2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/touch-selection/index.js\":\"2216d5aa79848c69\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/update-indicator/UpdateIndicator.js\":\"94b033de1b796014\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/update-indicator/index.js\":\"54b1d2e7456cf5ea\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/update-indicator/loadTimes.js\":\"8e330c8e29f50ae4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/VideoNotesRenderer.js\":\"8c3066faed7767b5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/VideoPlayerRenderer.js\":\"c5587733b19909bf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/VideoTimeStamp.js\":\"2acb2fbd0df3cdc4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/actions.js\":\"f5840ec08cdcb716\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/index.js\":\"f514463ddecb3168\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/markdown.js\":\"6cf2bc20bd5f0aa9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/notes.js\":\"8640d34d340ece51\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/registry.js\":\"ea06e1c33a0f558b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/remark-timestamps.js\":\"56e147b31a052f1c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/view.js\":\"f8894fa9cc512bf0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/vim-link-hints/LinkHints.js\":\"b3dffbda5304e5d4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/vim-link-hints/index.js\":\"bac60694311eab8a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/vim-link-hints/model.js\":\"752275c6865cc395\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/vim-link-hints/settings.js\":\"56ff7bbe8a873ec6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/vim-normal-mode/actions.js\":\"0d1087d64906f5ff\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/vim-normal-mode/index.js\":\"c982899f2c3f9feb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/vim-normal-mode/interactions.js\":\"ba1751627ee1b1b2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/workspace-header/index.js\":\"c698e294778e9be1\",\"/knowledge-medium/pr-preview/pr-1950/src/registerServiceWorker.js\":\"a2cf963986a721c2\",\"/knowledge-medium/pr-preview/pr-1950/src/requestPersistentStorage.js\":\"159fd528605204e8\",\"/knowledge-medium/pr-preview/pr-1950/src/services/authRequestDeadline.js\":\"b91ce67462a5a813\",\"/knowledge-medium/pr-preview/pr-1950/src/services/authStorage.js\":\"5f1c1d57c51e128c\",\"/knowledge-medium/pr-preview/pr-1950/src/services/powersync.js\":\"65ecc40bf4aacf85\",\"/knowledge-medium/pr-preview/pr-1950/src/services/supabase.js\":\"0ade2902f7ad77ec\",\"/knowledge-medium/pr-preview/pr-1950/src/services/uploadErrorClassifier.js\":\"8c2de1a1ceffba30\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/ActiveContexts.js\":\"03e403dce65c0ad0\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/HotkeyReconciler.js\":\"3286d0d6e27716d7\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/WipeLocalDataDialog.js\":\"f2af8820165d2524\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/actionDispatch.js\":\"259583f05a850c5b\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/actionKeyHints.js\":\"170547c521c55a5d\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/actionRefItems.js\":\"ed8422bbf645d40c\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/applyKeybindingOverrides.js\":\"ae8b51cc07479c4b\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/blockActions.js\":\"cf8e1a17d47395e6\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/blockMergeGesture.js\":\"beed2ff7f2bf62c6\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/canonicalizeChord.js\":\"3b0dd55b667c7341\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/defaultContexts.js\":\"cf4f57c5c3ce9c5c\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/defaultShortcuts.js\":\"c34d6dc1e1d7bace\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/effectiveActions.js\":\"d946531c6d196aff\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/formatChord.js\":\"80577356e6f81157\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/gestureAction.js\":\"dcc841aae6e37de1\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/gestureBinding.js\":\"f5103bf47eaa810a\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/holdRegistry.js\":\"25233d34b882c916\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/keybindingConflicts.js\":\"647ad776ee6dadd6\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/keybindingOverrides.js\":\"ac0c3a250f4b9f79\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/pointerAction.js\":\"7a2743238b3d7675\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/resolve.js\":\"ec0073437a89b93d\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/runAction.js\":\"6533f23742b9bb57\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/sequenceMatcher.js\":\"6c02642b84c1cecb\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/types.js\":\"cdb022d6073d2d53\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/useActionContext.js\":\"1fc4ab41ed1bd3ec\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/useActionDiscovery.js\":\"ac92aadf9b16c928\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/utils.js\":\"7275e25afa68229d\",\"/knowledge-medium/pr-preview/pr-1950/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1950/src/sw/bootStore.js\":\"1861c1ccbca16ac9\",\"/knowledge-medium/pr-preview/pr-1950/src/sw/previewDatabases.js\":\"6afea275d2ee22b8\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/byteTransform.js\":\"b3c4dac3b46e64b4\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/attachmentCleaner.js\":\"062d54c3949ce6f9\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/bundle/attachmentParts.js\":\"70e228af304ffdeb\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/bundle/bundleParts.js\":\"89dcd9f664d4bc70\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/bundle/bundleRecord.js\":\"8f058721f3ebcf7a\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/bundle/manifest.js\":\"80d8b8a78b66a697\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/bundle/takeBundle.js\":\"414e6b5a5e97ce9c\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/bundle/verifyBundle.js\":\"9cd88cee58c0692d\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/cleaningStage.js\":\"0ac53e390b61323c\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/conversionKey.js\":\"4d16d0744e5e0b45\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/conversionServer.js\":\"f1882e1780139204\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/flip.js\":\"a4abb48a4ee77053\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/flipAttempts.js\":\"1201da3817f96933\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/pages.js\":\"7e64dd707dde34d4\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/preflight.js\":\"1f8441221c9edda7\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/reseal.js\":\"d2014e65371225dd\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/runConversion.js\":\"069b7e6c6c9009a7\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/runLock.js\":\"8ce3e64a6156b346\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/sealing.js\":\"2cb24458af076b4b\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/sealingStage.js\":\"9594f5d942c2cce6\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/stage.js\":\"03058864a2f8bc61\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/verifyReseal.js\":\"c8e84ffc387ea2ed\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/aad.js\":\"bd0ca36c93c45a9e\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/aead.js\":\"6b9dbb67d714c3d5\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/base32.js\":\"1c0559be1c89b70f\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/base64url.js\":\"295c5ae4d62c36fc\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/binaryEnvelope.js\":\"9d920bf2889631b6\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/byteAead.js\":\"5ad77198d12bc39c\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/canary.js\":\"430d85c0f576a82b\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/contentHash.js\":\"8fd4cefef91e9554\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/contentKey.js\":\"40abb5e33a188c71\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/derivedIdNamespace.js\":\"f741a688edf5856e\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/envelope.js\":\"59471f7c5daa5d24\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/hex.js\":\"7ee0888bb19995f3\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/sha256Hex.js\":\"975d42e3baa7ff65\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/workspaceKey.js\":\"5e36dc58ee7542fc\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/conversionState.js\":\"2cb5e675be84ef8d\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/flows/createEncryptedWorkspace.js\":\"ae1adaaf18a3e637\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/flows/pastedKey.js\":\"712228e6567f017e\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"4f9de1ff69b1a66f\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/flows/upgradeWorkspacePin.js\":\"9da6a8d1eca6aafd\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/keyStore.js\":\"9a745fa9c099ad29\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/mintWorkspaceKey.js\":\"749093766525f92e\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/modePin.js\":\"c9b40a25410a0017\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/openWorkspaceKeys.js\":\"39e3e3676a0e8de9\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/resolveWorkspaceEntry.js\":\"6fc72632edbe4759\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/resolver.js\":\"e46ecf1374291e3e\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/workspaceAccess.js\":\"4efc5a24db81d943\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/transform.js\":\"5ad1c74226c24bd4\",\"/knowledge-medium/pr-preview/pr-1950/src/themeBootDefaults.js\":\"201d7d70bf5ad46e\",\"/knowledge-medium/pr-preview/pr-1950/src/types.js\":\"1ab4afca08027b7f\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/ClientLocalSettings.js\":\"138a56f043b8bc04\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/abortableSleep.js\":\"a77b05a2d0030f3c\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/array.js\":\"f74cf1dba3340299\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/backlinkAutocomplete.js\":\"4b11edd45fbba5da\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/blockCrumbs.js\":\"395388675ade4d8c\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/blockrefAutocomplete.js\":\"3d442b1fff9e129a\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/cadencedIdleJob.js\":\"45e13ca73a1a7399\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/callbackSet.js\":\"ddfa8099515175fe\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/clientId.js\":\"02c04c7135e5254b\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/codemirror.js\":\"b787646a3b2aa5a0\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/codemirrorCompletion.js\":\"d89c2990d5c4cd9e\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/copy.js\":\"c40287a9533916de\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/dailyPage.js\":\"ed97c57d580ddfec\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/dbForensics.js\":\"c70f5f27a5d1ed2c\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/dbForensicsHooks.js\":\"f523b544f3105308\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/deleteBlockThroughUi.js\":\"3c9731f44f4a87c0\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/dialogs.js\":\"03cd86fbee115174\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/dom.js\":\"f4e31613d7c0fd34\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/downloadBlob.js\":\"21e3bcaf9f008870\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/drawnWalk.js\":\"2e4261c9f5268a5e\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/exportSqliteDb.js\":\"2aef20f9954f009a\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/fileSystemAccess.js\":\"ce6a56e8214f494e\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/flipSlide.js\":\"38c7e614245dc954\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/fnv1a.js\":\"1179d5fa5000a3f8\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/formatBytes.js\":\"730d9d85037fe948\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/fuzzyRank.js\":\"597445073c2c9d37\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/idbKeyedStore.js\":\"a6d3832db60b6cad\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/idleCallbackPolyfill.js\":\"48fe4ee27d90926b\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/keyboardAwareScroll.js\":\"c0d10006e3247da4\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/keyboardViewport.js\":\"2c15efe59291f724\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/lastWorkspace.js\":\"f5be99308fbfa792\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/layoutColumns.js\":\"e1baf22ea97bbb19\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/layoutSessionDom.js\":\"4d652c8f0c4fe1cc\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/layoutSessionId.js\":\"f4973b792242255a\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/linkClickGestures.js\":\"f6bbf324cea76de5\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/linkTargetAutocomplete.js\":\"f0ab5ce79fa932f8\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/localDbCorruption.js\":\"595b344932a31415\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/localDbRecovery.js\":\"28d800db8d2109d1\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/markdownParser.js\":\"af6f177cfed5febf\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/memoize.js\":\"d3a29d4a38d4f7e5\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/nameFieldCommit.js\":\"bc4cc83261c91598\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/nameList.js\":\"c251f3636830d972\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/navigation.js\":\"5aa1680fa194fc70\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/omnilinerNamespace.js\":\"e99fa4699bd07f30\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/opfsPageScan.js\":\"190117ce3aa9b14e\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/panelClearance.js\":\"33718c8a4e567efd\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/panelHistory.js\":\"e4f01870a4e964de\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/panelLanes.js\":\"87ffef1cb74594d5\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/panelLayoutProjection.js\":\"ed2072a479c0a3f3\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/panelScrollAnchor.js\":\"8e31dea6c4c8ce84\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/panelUrlFlags.js\":\"5ffd0cec714676eb\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/platform.js\":\"45146263e5e07136\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/pluralize.js\":\"a15a05ca8927627e\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/propertyCreation.js\":\"e9e834a9ad924188\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/propertyNavigation.js\":\"e9b3ee4142c68b2f\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/propertyValueContext.js\":\"d7a27710ddb38c90\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/react.js\":\"1dace2159ee8d041\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/relativeDate.js\":\"f575b0cf21dfa5dd\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/relativeTime.js\":\"b7ebc5899148c482\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/renderScope.js\":\"a88fa52d6531faa4\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/resolvedThenable.js\":\"fde234f155c8fe15\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/routing.js\":\"8be409279e2f5a3b\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/safeMode.js\":\"6111a71d4fc923f4\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/scheduleIdle.js\":\"40b9e30e5fd3c94c\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/screenWakeLock.js\":\"b91468039f8d2ecd\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/selection.js\":\"7f956155b02a5bf5\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/softKeyboardGrab.js\":\"34f44f7cba1ac3f3\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/startupTimeline.js\":\"29ad5a1f22796fad\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/state.js\":\"107bf7d43d58c89f\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/string.js\":\"a56af17a7e521037\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/surfaceZoom.js\":\"0be02cd2b092c590\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/time.js\":\"ace995feb0f66684\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/toast.js\":\"6d59ed58e978ddf5\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/toggleStore.js\":\"ac056b4566e1162a\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/untilStopped.js\":\"40b4cfddc25dbc41\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/userActivity.js\":\"3502636f87f4122a\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/viewTransition.js\":\"ab2196023cd5cdd4\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/viewport.js\":\"87013e52eb270bb1\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/webLock.js\":\"51ba33bd95832aca\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/workspaceRecovery.js\":\"76b448e4e209549a\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/workspaceSnapshotStore.js\":\"e6c2431996fa8f3c\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-compiler-runtime.js\":\"97594cd2eaf3a4f0\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-dom-client.js\":\"f119893d890b8840\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-dom-server-edge.js\":\"73e37b357dd64d59\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-dom-server.js\":\"cd9b8c5ace4b0e22\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-dom-static-edge.js\":\"a658b19f7c9bd33e\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-dom-static.js\":\"fdd7c35c6070ac82\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-dom-test-utils.js\":\"0e867d4b0089b7b0\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-dom.js\":\"ab216f32f1d16c17\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-jsx-runtime.js\":\"c09a12f2cab704b0\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react.js\":\"e2cdd2b06ee576dd\",\"/knowledge-medium/pr-preview/pr-1950/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1950/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1950/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

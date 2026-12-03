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
		buildId: "ba65a257ab7a-f017ca1e",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1950/\":\"44f2cfb776bd8285\",\"/knowledge-medium/pr-preview/pr-1950/index.html\":\"44f2cfb776bd8285\",\"/knowledge-medium/pr-preview/pr-1950/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1950/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1950/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1950/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1950/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1950/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1950/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1950/assets/FacadeVFS-CUXUAFsG.js\":\"eb7445809c28a0df\",\"/knowledge-medium/pr-preview/pr-1950/assets/OPFSCoopSyncVFS-yjWXmPHB.js\":\"82e5871aff62c7ed\",\"/knowledge-medium/pr-preview/pr-1950/assets/OPFSWriteAheadVFS-B46n1nJP.js\":\"d1affb1ed5b91b28\",\"/knowledge-medium/pr-preview/pr-1950/assets/wa-sqlite-CXY0NXe5.js\":\"6c44f64ae2fdf808\",\"/knowledge-medium/pr-preview/pr-1950/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1950/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1950/assets/wa-sqlite-async-BhlLIXtk.js\":\"79dedc5941be1117\",\"/knowledge-medium/pr-preview/pr-1950/assets/worker-CoiQRyaB.js\":\"8d7b9a088fd89aa1\",\"/knowledge-medium/pr-preview/pr-1950/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1950/chunks/app-BcUODUvC.js\":\"930fad5e0503fdd9\",\"/knowledge-medium/pr-preview/pr-1950/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1950/index.js\":\"3cb7f3f91bbf1376\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1950/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1950/assets/AccessHandlePoolVFS-aQ0wA_Ow.js\":\"563a3bab5c1cabc2\",\"/knowledge-medium/pr-preview/pr-1950/assets/IDBBatchAtomicVFS-BhQ8FWqb.js\":\"b2eb13c972e29c81\",\"/knowledge-medium/pr-preview/pr-1950/assets/MemoryVFS-D8U3JmZG.js\":\"4df2771d07f0ba9b\",\"/knowledge-medium/pr-preview/pr-1950/assets/SimpleOpfsFileSystem-DvOyFAyR.js\":\"800f3a80e82d0b18\",\"/knowledge-medium/pr-preview/pr-1950/assets/mc-wa-sqlite-C-_8skxN.js\":\"861b9898d9e40e49\",\"/knowledge-medium/pr-preview/pr-1950/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1950/assets/mc-wa-sqlite-async-CWWljW9y.js\":\"1a11fc704e06367b\",\"/knowledge-medium/pr-preview/pr-1950/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1950/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1950/chunks/AccessHandlePoolVFS-BUm851tc.js\":\"0efbd4e3fd166895\",\"/knowledge-medium/pr-preview/pr-1950/chunks/FacadeVFS-IrJA3xzt.js\":\"ba407cf296d6c906\",\"/knowledge-medium/pr-preview/pr-1950/chunks/IDBBatchAtomicVFS-DaWSiiwB.js\":\"dac4ad5b6e818629\",\"/knowledge-medium/pr-preview/pr-1950/chunks/MemoryVFS-AdSyttt6.js\":\"9478193f0943229f\",\"/knowledge-medium/pr-preview/pr-1950/chunks/OPFSCoopSyncVFS-CDMtsk-i.js\":\"727901399fa0495d\",\"/knowledge-medium/pr-preview/pr-1950/chunks/OPFSWriteAheadVFS-glzCKJEm.js\":\"dff35d546fddd993\",\"/knowledge-medium/pr-preview/pr-1950/chunks/Preview-BaOIiSxJ.js\":\"48bd7837b1470f78\",\"/knowledge-medium/pr-preview/pr-1950/chunks/SimpleOpfsFileSystem-xjvG-F-X.js\":\"10b4d609412d1bdb\",\"/knowledge-medium/pr-preview/pr-1950/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1950/chunks/card-CxRFKQzL.js\":\"2e08034d58d7c72d\",\"/knowledge-medium/pr-preview/pr-1950/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1950/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1950/chunks/dist-BELDJ0p-.js\":\"d0fc0274ccc4ff49\",\"/knowledge-medium/pr-preview/pr-1950/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1950/chunks/freezeExtensionImports-DVOKfPFc.js\":\"4fdaaf0dd501fe8b\",\"/knowledge-medium/pr-preview/pr-1950/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1950/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1950/chunks/mc-wa-sqlite-C8P3_PU5.js\":\"1287b6bcc3ba7994\",\"/knowledge-medium/pr-preview/pr-1950/chunks/mc-wa-sqlite-async-CyIZqmAl.js\":\"fd8c41aaa6154421\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-BJ284L5Z.js\":\"039f9ead6a53d4d9\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-BxCv_lns.js\":\"86d90b21c87cbb93\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-C51cKVFN.js\":\"396ab3ea8ca6b5f4\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-D4MK4loA.js\":\"e89bb31cb5d2e022\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-D64OEE7r.js\":\"cf731d8b0a660ce1\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-DcqHMQOT.js\":\"c2d6d235154f1e11\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-dom-server-legacy.browser.production-CFgtfxu4.js\":\"63fb40f3e02badf8\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-dom-server.browser.production-eu6B8wfL.js\":\"1a33640bd43ee8f6\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-dom-server.edge.production-CKduUZ6W.js\":\"5e721e572b28e4d0\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-jKTRoiD4.js\":\"4e30d815a06e3112\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-jgSAf9oQ.js\":\"0a809e1f411f23bf\",\"/knowledge-medium/pr-preview/pr-1950/chunks/server.browser-9ZFa8nAF.js\":\"f223d6c881ed3e49\",\"/knowledge-medium/pr-preview/pr-1950/chunks/textarea-Bj-NyadF.js\":\"0436da652fe7f9f9\",\"/knowledge-medium/pr-preview/pr-1950/chunks/ui-5owVmcp5.js\":\"e9c1d50f8efc3c1e\",\"/knowledge-medium/pr-preview/pr-1950/chunks/wa-sqlite-Blsmphe8.js\":\"cace7f7f6098255c\",\"/knowledge-medium/pr-preview/pr-1950/chunks/wa-sqlite-async-abzBbAFE.js\":\"3f5aae0bc08ab54e\",\"/knowledge-medium/pr-preview/pr-1950/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1950/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1950/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1950/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1950/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1950/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1950/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1950/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1950/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1950/src/App.js\":\"7d0c583e50ecdce6\",\"/knowledge-medium/pr-preview/pr-1950/src/appUpdate.js\":\"6883ff7258ab57b9\",\"/knowledge-medium/pr-preview/pr-1950/src/appVersion.js\":\"cd2d85ea0a397c80\",\"/knowledge-medium/pr-preview/pr-1950/src/bootstrap/initialLayout.js\":\"89995bc336c6302e\",\"/knowledge-medium/pr-preview/pr-1950/src/bootstrap/openWorkspaceData.js\":\"78a4d76a87f5dacb\",\"/knowledge-medium/pr-preview/pr-1950/src/bootstrap/resolveWorkspace.js\":\"73d3a14d9ccc3085\",\"/knowledge-medium/pr-preview/pr-1950/src/bootstrap/workspaceBootstrap.js\":\"0917a13663fee08d\",\"/knowledge-medium/pr-preview/pr-1950/src/components/BlockComponent.js\":\"1c133eeb1bab9f83\",\"/knowledge-medium/pr-preview/pr-1950/src/components/BlockCrumbs.js\":\"d0e20df9530b27ef\",\"/knowledge-medium/pr-preview/pr-1950/src/components/BlockEditor.js\":\"158e9ad22facb418\",\"/knowledge-medium/pr-preview/pr-1950/src/components/BlockLoadingPlaceholder.js\":\"d3c0b0013bdc6c86\",\"/knowledge-medium/pr-preview/pr-1950/src/components/BlockProperties.js\":\"b5443178f2252625\",\"/knowledge-medium/pr-preview/pr-1950/src/components/BlockSearchPicker.js\":\"d3385ff44f800e09\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ConfirmBulkDeleteDialog.js\":\"72f9460bdda1f855\",\"/knowledge-medium/pr-preview/pr-1950/src/components/DividerHandle.js\":\"8e4553221dd3f06f\",\"/knowledge-medium/pr-preview/pr-1950/src/components/DraftEditor.js\":\"0398724c2e298b5d\",\"/knowledge-medium/pr-preview/pr-1950/src/components/GutterPill.js\":\"fb63a5ca5aa987a4\",\"/knowledge-medium/pr-preview/pr-1950/src/components/Header.js\":\"73fc09a18f075d0f\",\"/knowledge-medium/pr-preview/pr-1950/src/components/LazyBlockComponent.js\":\"01b4433e8abed94b\",\"/knowledge-medium/pr-preview/pr-1950/src/components/Login.js\":\"900f0eaf94a6ed4d\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ZoomableSurface.js\":\"cf5f01ba98eb1f29\",\"/knowledge-medium/pr-preview/pr-1950/src/components/editModeKeepalive.js\":\"ff61d5bae084dbd8\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyDisplay/PropertyDisplayScope.js\":\"62c3be1eed360b69\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"1dfb3d396ec22909\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/RefPropertyEditor.js\":\"9e1e1cf559db890f\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/RefTargetTypePicker.js\":\"cc29575714b2c75a\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/SelectPropertyEditor.js\":\"712cb1628241eefc\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/TypesPropertyEditor.js\":\"b55e1684cf805007\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/defaults.js\":\"168ac5a546320518\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/kernelValuePresets.js\":\"766f03e70ae82283\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/selectablePresets.js\":\"e5972dc4dc50ff32\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/typesPropertyUi.js\":\"d935d1b73bc90d52\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/AddPropertyForm.js\":\"f9c722824a0529a1\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/PropertyPicker.js\":\"a7b159343958a4ae\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/PropertyRow.js\":\"06fefdaa42729887\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/Rows.js\":\"9b6775f456434765\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/actions.js\":\"169e53df36e6618f\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/declarationOnly.js\":\"a1644fe4b396ecf7\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/layout.js\":\"68e625bfcc51ed84\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/model.js\":\"28d266818defab24\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/shapeUi.js\":\"90b93d97c922f49c\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/shapes.js\":\"712343457a3fbbda\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/usePropertyEditingActivation.js\":\"084f99034bed2dff\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/visibility.js\":\"fd76a11b11964951\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanelSections.js\":\"5681a29abdca6b74\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/BlockEmbed.js\":\"09a06dd2b87bd2f5\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/BlockLink.js\":\"56b5b3652b0085bc\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/BlockRef.js\":\"6ed14b95827bcb84\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/CompactReferenceLink.js\":\"b70ef6b4eafb176a\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/ReferenceLink.js\":\"a01f2102fa2001a5\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/cycleGuard.js\":\"88d60bec8f5f927c\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/cycleGuardContext.js\":\"a84d081e2b364041\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/linkInteraction.js\":\"d7fa7680c247e3da\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/referenceLayout.js\":\"39c4bf10f91cdff1\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/useBlockRefAncestors.js\":\"2d04a0dab7b38fb2\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/BlockGutter.js\":\"be83ad87c81b4b3f\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/BlockInfoDialog.js\":\"56799f2e8767b64b\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/BlockReadText.js\":\"ab5ef94463ce895f\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/BlockTypeBlockRenderer.js\":\"5132e51aef2e5384\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/BulletHoverCard.js\":\"730aa789a233c847\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/CodeMirrorContentRenderer.js\":\"ab94ffda309d2200\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"98651adb12f2f99a\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/ColumnResizeHandles.js\":\"2c0478c059b5da6b\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"03c1f1d51a000e56\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/DefaultBlockRenderer.js\":\"e06ed4b23a10d911\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/LayoutRenderer.js\":\"395100af63ffecb5\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/MarkdownContentRenderer.js\":\"3c45d91d1ccc456a\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/MissingDataRenderer.js\":\"d40eaf8dba2dbbdf\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/PanelRenderer.js\":\"d7c4a0143b82e54a\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/PropertySchemaBlockRenderer.js\":\"b9c741d76663f135\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/TopLevelRenderer.js\":\"8e9fe0096bb6602e\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/blockGutterMode.js\":\"f925e9977d92b399\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/blockTitleText.js\":\"785d4149507ec9bd\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/fieldCreationKeydown.js\":\"8ef634f0c1d7d86a\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/layoutRootContext.js\":\"bf5ed001bfaddae8\",\"/knowledge-medium/pr-preview/pr-1950/src/components/typeChip/TypeChip.js\":\"45986001ee31063a\",\"/knowledge-medium/pr-preview/pr-1950/src/components/typeChip/chipStyle.js\":\"8d8add7a632c242c\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/anchored-floating.js\":\"c97f24ca635002a8\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/button.js\":\"a5c5a87fca5ad96e\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/card.js\":\"07bf7ccf27c296a3\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/checkbox.js\":\"ebe32c75d9f4ad9b\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/collapsible.js\":\"a1bad1e41c751421\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/command.js\":\"1d1b1921654ba008\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/context-menu.js\":\"6d1d182630c189f9\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/dialog.js\":\"de3143e5c0b2cb5d\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/dropdown-menu.js\":\"0899636509c0bd02\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/floating-listbox.js\":\"1a03740a26f55a2e\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/index.js\":\"5ce88f75e27f27e2\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/input.js\":\"4d76337bdc6e0bc4\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/kbd.js\":\"c21fcdb30a11577e\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/label.js\":\"3541caa369f6be49\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/textarea.js\":\"3f251b672895145c\",\"/knowledge-medium/pr-preview/pr-1950/src/components/useEditModeYieldKeepalive.js\":\"c9f7b1e2c2a4ab9f\",\"/knowledge-medium/pr-preview/pr-1950/src/components/util/BootFallback.js\":\"63e905e089d51e3b\",\"/knowledge-medium/pr-preview/pr-1950/src/components/util/FocusedRowLazyMount.js\":\"4dbe0640fd46cf90\",\"/knowledge-medium/pr-preview/pr-1950/src/components/util/LazyViewportMount.js\":\"7eebf49ccf22295c\",\"/knowledge-medium/pr-preview/pr-1950/src/components/util/LocalDbCorruptionFallback.js\":\"8ba8aa252185bb79\",\"/knowledge-medium/pr-preview/pr-1950/src/components/util/error.js\":\"80f6a790d012208f\",\"/knowledge-medium/pr-preview/pr-1950/src/components/util/lazyMountRegistry.js\":\"341502dfe39476ca\",\"/knowledge-medium/pr-preview/pr-1950/src/components/util/suspense.js\":\"5b8c13e5cb588d99\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/CreateWorkspaceDialog.js\":\"1aedd4ee9c3edb64\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/PendingInvitations.js\":\"17e99eb9eea0de48\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/SyncProgress.js\":\"e77a34401b6f451d\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/UnlockProgress.js\":\"3a43ec4e34e056b0\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/WorkspaceKeyGate.js\":\"45e17cbef2a17b26\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/WorkspaceSettingsDialog.js\":\"2693760a2a1de11e\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/WorkspaceSwitcher.js\":\"bf8ea0bc4f586441\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/WorkspaceSyncGate.js\":\"376aa4c916e511e2\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/ConversionFlow.js\":\"f9cb4c52c9495d0a\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/ConversionFlowHost.js\":\"89f9c1a4639d914a\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/EncryptionSection.js\":\"2f5507efb81f11ba\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/attachmentPrompts.js\":\"c1e20a1419295f6d\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/bundleFolderPrompts.js\":\"f902914586658ca8\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/conversionFlowDeps.js\":\"eadb5f46dfc30489\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/conversionFlowStore.js\":\"db0a36ebde22f2db\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/flowUi.js\":\"ae3b45fd66c32aa1\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/useConversionRun.js\":\"8ba34a7027a5cbc5\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/keyUi.js\":\"eb054e03144a9792\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/useCloseOnKeyLoss.js\":\"d5745379ae067e96\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/useCloseOnServerE2ee.js\":\"8db7816b64aebed4\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/workspaceUnlocked.js\":\"ba3c7990f21c0a91\",\"/knowledge-medium/pr-preview/pr-1950/src/context/backgroundSubtree.js\":\"0c474f2f90a910ca\",\"/knowledge-medium/pr-preview/pr-1950/src/context/block.js\":\"6f267fa5a2a48e73\",\"/knowledge-medium/pr-preview/pr-1950/src/context/layoutWsContext.js\":\"7a138c935f704ff8\",\"/knowledge-medium/pr-preview/pr-1950/src/context/propertyDisplay.js\":\"c2b540e4d1a96cd9\",\"/knowledge-medium/pr-preview/pr-1950/src/context/repo.js\":\"41cd0b40925f0530\",\"/knowledge-medium/pr-preview/pr-1950/src/data/aliasClaim.js\":\"183e8a200503c400\",\"/knowledge-medium/pr-preview/pr-1950/src/data/aliasSeatNamespace.js\":\"d1715d7d843da5a2\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/blockData.js\":\"ddff5269db1c7de0\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/blockType.js\":\"cb6b5357481063f0\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/changeScope.js\":\"bb7afc84fca9b874\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/codecs.js\":\"f642d39e72cfe521\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/derivedData.js\":\"35d6cc02bda5885d\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/errors.js\":\"8214f57dda67bd27\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/events.js\":\"05bdebb03f2d1e5e\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/handle.js\":\"fbf3a4b0060dc058\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/index.js\":\"9614153dec33ff26\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/mutator.js\":\"4047bd4ffacf8fcd\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/processor.js\":\"a5f779abd4240087\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/propertySchema.js\":\"c815195af3e0495b\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/query.js\":\"88cac6f24a313a8d\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/sameTxProcessor.js\":\"57a03c1975f63913\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/schema.js\":\"fbf3a4b0060dc058\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/tx.js\":\"fbf3a4b0060dc058\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/typedBlockQuery.js\":\"beda1eaa891d271e\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/user.js\":\"676b348fea92fb9e\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/valuePresetCore.js\":\"7f0f8b44daf46c3e\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/valuePresets.js\":\"b17a10cfd5554413\",\"/knowledge-medium/pr-preview/pr-1950/src/data/attachmentCleanerIOVerb.js\":\"5332d2e9ad40d4dd\",\"/knowledge-medium/pr-preview/pr-1950/src/data/block.js\":\"215f3d50843f7629\",\"/knowledge-medium/pr-preview/pr-1950/src/data/blockCache.js\":\"143bcc389b4774f0\",\"/knowledge-medium/pr-preview/pr-1950/src/data/blockId.js\":\"64b16f80ca1c537a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/blockLiveness.js\":\"2eed0aaa8a00c7a4\",\"/knowledge-medium/pr-preview/pr-1950/src/data/blockMerge.js\":\"607012812ae64aeb\",\"/knowledge-medium/pr-preview/pr-1950/src/data/blockSchema.js\":\"513b59383fa2fb2b\",\"/knowledge-medium/pr-preview/pr-1950/src/data/blockTypeLookup.js\":\"6f678d1a060edfd2\",\"/knowledge-medium/pr-preview/pr-1950/src/data/blockTypes.js\":\"5c12d4071930b967\",\"/knowledge-medium/pr-preview/pr-1950/src/data/childrenView.js\":\"fc62e60ec558a4b5\",\"/knowledge-medium/pr-preview/pr-1950/src/data/clientContext.js\":\"3f40b4901ef36e32\",\"/knowledge-medium/pr-preview/pr-1950/src/data/dbFileSiblings.js\":\"e33ec94c540f214d\",\"/knowledge-medium/pr-preview/pr-1950/src/data/definitionSeeds.js\":\"b033902763967ab0\",\"/knowledge-medium/pr-preview/pr-1950/src/data/derivedIds.js\":\"3167ce60faa94766\",\"/knowledge-medium/pr-preview/pr-1950/src/data/drawnSubtree.js\":\"3a78faabe7952b7f\",\"/knowledge-medium/pr-preview/pr-1950/src/data/facetBridge.js\":\"517f8677f77eb581\",\"/knowledge-medium/pr-preview/pr-1950/src/data/facets.js\":\"52b5e8b008795f3b\",\"/knowledge-medium/pr-preview/pr-1950/src/data/globalState.js\":\"589441a0f24a1f7d\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/aliasClaimRederiveProcessor.js\":\"4f2324002e7bd9fc\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/ancestorBatch.js\":\"63379ead05625632\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/blockTypeTypeifyProcessor.js\":\"41fccfc05aea6452\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/clientSchema.js\":\"85d8c46230226861\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/commitPipeline.js\":\"ddf2d174e7edde39\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/devAssertions.js\":\"08665e282d6d5312\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/firstSync.js\":\"79deb181a8cf4f63\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/freshInitialLoad.js\":\"4cae32cd43cd2897\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/graphBackfillClaim.js\":\"d45dcc6a63148a4e\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/handleStore.js\":\"e16600d507121c66\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/idleMarkerJobs.js\":\"b86569e8b5ff6771\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/initialDownload.js\":\"82d9e969951b9381\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/initializeClientDatabase.js\":\"fb107bfefa7f2ef6\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/jsonCanonical.js\":\"801f0c14a86edde1\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/kernelInvalidation.js\":\"2b831302cbba8539\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/kernelProcessors.js\":\"6973da44b6b497b8\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/kernelQueries.js\":\"b4e48592ac3d7293\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/mergeTypeMembershipProcessor.js\":\"fba6f6dcbef7d4d7\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/normalizeReferencesProcessor.js\":\"2f744a5f87644bc1\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/poolInstrumentation.js\":\"b42c5dc99f3ef228\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/processorRunner.js\":\"de39c9cc087045b7\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyCellBackfill.js\":\"8caa35bc940a6594\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyChildMint.js\":\"5d296f9528faa78f\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyChildrenProcessor.js\":\"cd01f25053caf804\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyDefinitionChangeProcessor.js\":\"a419ea7ead81e36c\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyDefinitionSynthesis.js\":\"fa10a8ffdc764ca2\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyEditRefusal.js\":\"fd6549922e19d0cc\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyKeyScan.js\":\"59d8b8b318164c07\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertySchemaResolution.js\":\"34d2e44f097a56be\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyValueEdits.js\":\"367596f8fce1d76c\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/raiseProtocol.js\":\"354f4a4d2900adf9\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/readBatch.js\":\"784cdcbfd3a15ca6\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/readerCatchUp.js\":\"9606a061687bf2f9\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/refProjection.js\":\"f93a2a4256771251\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/referenceTargetLookups.js\":\"ca2b6656536c0237\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/referenceTargetProcessor.js\":\"1cce263fd9feaba0\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/replayMerge.js\":\"7782237a9228ef0b\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/sqlBinds.js\":\"67ae5a37851498af\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"7d061c058a0e834a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/syncObserver/arrivalProcessors.js\":\"f3541c335e489548\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/syncObserver/invalidate.js\":\"82d7cc637c0575c7\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/syncObserver/materialize.js\":\"02305e9c8f9f5b2b\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/syncObserver/observer.js\":\"b067f754a4dfef96\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/syncObserver/reconcile.js\":\"076b289b1d0d96c3\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/timingMetrics.js\":\"8fa459a0e27450fd\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/treeQueries.js\":\"f462b90d05970160\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/txEngine.js\":\"a437185a2ac0f0cc\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/txSnapshots.js\":\"b8ea4b00592f29af\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/typedBlockQuery.js\":\"05eec4598faec8fc\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/undoManager.js\":\"d150b91850273eb9\",\"/knowledge-medium/pr-preview/pr-1950/src/data/invalidation.js\":\"a1fe4c4d15c8ea17\",\"/knowledge-medium/pr-preview/pr-1950/src/data/kernelDataExtension.js\":\"992cf81cb7704633\",\"/knowledge-medium/pr-preview/pr-1950/src/data/kernelPage.js\":\"360b112ef1230c7f\",\"/knowledge-medium/pr-preview/pr-1950/src/data/kernelValuePresetCores.js\":\"6fce2124cb41403d\",\"/knowledge-medium/pr-preview/pr-1950/src/data/localDbCorruptionSignal.js\":\"b68a49ba6b6344e1\",\"/knowledge-medium/pr-preview/pr-1950/src/data/localDbStorage.js\":\"7431940068e36662\",\"/knowledge-medium/pr-preview/pr-1950/src/data/localDbVfs.js\":\"32774fc5cd9ee337\",\"/knowledge-medium/pr-preview/pr-1950/src/data/localSchema.js\":\"13fa9e84f2656b9d\",\"/knowledge-medium/pr-preview/pr-1950/src/data/maintenance.js\":\"b88c0d682a1968e5\",\"/knowledge-medium/pr-preview/pr-1950/src/data/mergeProperties.js\":\"838272574ad7c059\",\"/knowledge-medium/pr-preview/pr-1950/src/data/metricsConsoleHook.js\":\"4fe482caffa87680\",\"/knowledge-medium/pr-preview/pr-1950/src/data/migrationsPage.js\":\"b1f4ce3ac4e8716e\",\"/knowledge-medium/pr-preview/pr-1950/src/data/mutators.js\":\"efc8968473a75fb0\",\"/knowledge-medium/pr-preview/pr-1950/src/data/orderKey.js\":\"832306059c5d5fa9\",\"/knowledge-medium/pr-preview/pr-1950/src/data/orderKeyPlacement.js\":\"0cf609f4f336b70c\",\"/knowledge-medium/pr-preview/pr-1950/src/data/outlineSurface.js\":\"73e1858de6b7a8ea\",\"/knowledge-medium/pr-preview/pr-1950/src/data/pendingEditorContent.js\":\"075303e3b9bdc4ea\",\"/knowledge-medium/pr-preview/pr-1950/src/data/pendingUploadsSql.js\":\"dedd7a64f92a0995\",\"/knowledge-medium/pr-preview/pr-1950/src/data/pluginStateExtensions.js\":\"52441dc1b31ad12a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/powerSyncLogger.js\":\"fe7332b5268885fa\",\"/knowledge-medium/pr-preview/pr-1950/src/data/projectorRuntime.js\":\"62d93fddaa73dd16\",\"/knowledge-medium/pr-preview/pr-1950/src/data/properties.js\":\"f480a477f1473944\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertiesPage.js\":\"ce3a1310304a3115\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertyChildren.js\":\"5ef3c9860bfed9e1\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertyDefinitionFanout.js\":\"27202b3839d208c5\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertyDefinitionMetadata.js\":\"637862c45ba41d44\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertyDefinitionRegistry.js\":\"6f817b2b7e7b5582\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertyDisplayMode.js\":\"32835016dafec91d\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertyRowCreation.js\":\"42b3ad491fc367d0\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertySchemaCreation.js\":\"fdd3120f1ed88c7f\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertySeeds.js\":\"1ee966ecd8ae6c4c\",\"/knowledge-medium/pr-preview/pr-1950/src/data/recentsPage.js\":\"6ae6c3b36b3ce1e6\",\"/knowledge-medium/pr-preview/pr-1950/src/data/refTargetComparableProperty.js\":\"3af8241b2af32142\",\"/knowledge-medium/pr-preview/pr-1950/src/data/referenceBlock.js\":\"ad8ce7319f01016d\",\"/knowledge-medium/pr-preview/pr-1950/src/data/rejectedUploads.js\":\"0c5d479c4e41350e\",\"/knowledge-medium/pr-preview/pr-1950/src/data/releasePowerSyncConnection.js\":\"1db16d08d0d2e2e9\",\"/knowledge-medium/pr-preview/pr-1950/src/data/repo.js\":\"156e2387ab1699fe\",\"/knowledge-medium/pr-preview/pr-1950/src/data/repoProvider.js\":\"e0662bfec073a4d7\",\"/knowledge-medium/pr-preview/pr-1950/src/data/rowProperty.js\":\"0505f77230b7c1e7\",\"/knowledge-medium/pr-preview/pr-1950/src/data/searchFilter.js\":\"b4c066a719506f5a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/seedIdentityLedger.js\":\"e50de2808a0e3aef\",\"/knowledge-medium/pr-preview/pr-1950/src/data/stateBlocks.js\":\"4c35a57f58b1e774\",\"/knowledge-medium/pr-preview/pr-1950/src/data/structuralEditPolicy.js\":\"f8ae1bab62bcdcd1\",\"/knowledge-medium/pr-preview/pr-1950/src/data/structuralInsert.js\":\"c5349b167b858ca3\",\"/knowledge-medium/pr-preview/pr-1950/src/data/subtreeDelete.js\":\"f7c5fb3a7a561d9d\",\"/knowledge-medium/pr-preview/pr-1950/src/data/syncStreamLock.js\":\"039aed2972291ed4\",\"/knowledge-medium/pr-preview/pr-1950/src/data/syncedTableSqlRecognizer.js\":\"3f8ca3c15d5c79ca\",\"/knowledge-medium/pr-preview/pr-1950/src/data/syncedTableWriteGuard.js\":\"78f5b6ae935f85bf\",\"/knowledge-medium/pr-preview/pr-1950/src/data/targets.js\":\"12fcd054f38e6e20\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typeColors.js\":\"12fa24746f22dcd0\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typeDefinitionMetadata.js\":\"ed5ea9c341406064\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typeDefinitionRegistry.js\":\"3bc7a3f7644f8b78\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typeExtraction.js\":\"9eed17c2067d83a1\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typeInitialValues.js\":\"ed6180da3892eca4\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typePropertyGroups.js\":\"b55fb86a7b37dcb1\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typeSeeds.js\":\"b9ebb3491d8405ef\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typeTagger.js\":\"0ba7fa7b448756a5\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typedRecords.js\":\"339cc78bcb47811e\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typesPage.js\":\"b79bd308194616a2\",\"/knowledge-medium/pr-preview/pr-1950/src/data/userPrefs.js\":\"ad4a1ec9d4676990\",\"/knowledge-medium/pr-preview/pr-1950/src/data/userSchemasService.js\":\"3f2e306dcc397754\",\"/knowledge-medium/pr-preview/pr-1950/src/data/userTypesService.js\":\"2e9374cbd4030dc3\",\"/knowledge-medium/pr-preview/pr-1950/src/data/valuePresetRegistry.js\":\"3dbb6bcc2d4e6d91\",\"/knowledge-medium/pr-preview/pr-1950/src/data/visibleChildren.js\":\"3047bde825c94235\",\"/knowledge-medium/pr-preview/pr-1950/src/data/workspaceConversion.js\":\"caf0b3a7d51103b4\",\"/knowledge-medium/pr-preview/pr-1950/src/data/workspaceFirstSync.js\":\"fafb2f5fac6617bd\",\"/knowledge-medium/pr-preview/pr-1950/src/data/workspaceIdNamespace.js\":\"e79dd231846f10d9\",\"/knowledge-medium/pr-preview/pr-1950/src/data/workspaceSchema.js\":\"8702e761b609dd38\",\"/knowledge-medium/pr-preview/pr-1950/src/data/workspaces.js\":\"cec4f526e42d734a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/writeAheadLog.js\":\"11d7b4281dabd386\",\"/knowledge-medium/pr-preview/pr-1950/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/BlockPasteShellDecorator.js\":\"e1e2b350f9c99be0\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/atTrigger.js\":\"20b3ef2a4a248507\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/autocomplete.js\":\"3130a8fc439cc3ec\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/codeMirrorExtensions.js\":\"b54dd2a050a2c155\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/contentFlush.js\":\"d897c87bbe7ef39b\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/defaultInteractions.js\":\"e7169e58fcb1cd96\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/editSettleSignal.js\":\"8574a02d1043a468\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/insertImage.js\":\"c2c61810129128f3\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/referenceCompletionRange.js\":\"881394ed40bec60b\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/referenceTargetTypes.js\":\"d31123af63c799dd\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/syntaxContext.js\":\"4011c348849a87a7\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/triggerMatch.js\":\"49adb3b9c9d4eb5a\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/AppRuntimeProvider.js\":\"c6073bf146098562\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/BlockFocusShellDecorator.js\":\"e36d9989e661ec38\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/ExtensionRenderBoundary.js\":\"b22b85741da44c38\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/PanelContentRecovery.js\":\"636a8bc00ccd07da\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/apiCatalog.js\":\"9fb7b9da06ebe9fa\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/appRuntimeController.js\":\"2b327dcf920c7d27\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/approveExtensionHere.js\":\"febe3df1f47920d0\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/armedCutAppMount.js\":\"e609cac40b206950\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/batchableKeyedStore.js\":\"a52e8de28bf89ad9\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/blockInteraction.js\":\"c48eb4ef8bcd19aa\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/blockSelectionAction.js\":\"51a28e03a5b4eeaa\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/buildApprovalRecord.js\":\"c50091a9af36a59d\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/compileExtensionModule.js\":\"dabcb2ef7c0a9a17\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/compiledModuleCache.js\":\"0a6d22ee0da5112f\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/continuousGestures.js\":\"f35a5f178dddc0c5\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/core.js\":\"396202c0661b05c3\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/defaultRenderers.js\":\"cd31db303a36c9d2\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/definitionFanoutAppMount.js\":\"854ce4e5aee673f7\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/dialogAppMount.js\":\"5948192536e69faa\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/dynamicExtensionSeeds.js\":\"5484bdbd96eb7bab\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/dynamicExtensions.js\":\"b2a488552dc71f48\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/exampleExtensions.js\":\"e7687febbf125e6f\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/extensionApprovalStatus.js\":\"01ddf3d4a725a05a\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/extensionImportPolicy.js\":\"771e50a83ed6ec80\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/extensionLoadErrorToast.js\":\"c739f7796849b777\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/extensionLoadErrors.js\":\"b9a376c84a7a0132\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/extensionLookup.js\":\"35ba7aedbfc9b334\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/extensionToggles.js\":\"6851d7894f6c645c\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/extensionUtilitiesCss.js\":\"4f2b34b344d2418e\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/kernelPageDeletionGuard.js\":\"b91fa45997355d37\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/liveRuntime.js\":\"0f6623d6847b151d\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/normalizeExtensionSource.js\":\"ae8c6ac6a4fe2521\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/openExtensionsSettings.js\":\"681d63971a16dd5f\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/overridesCache.js\":\"840b7ea2e8d4ddaa\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/pluginIds.js\":\"7872cd35028acabe\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/processorRejectionToast.js\":\"e5a36b04c6842f94\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/runtimeActions.js\":\"4b7da7089bc0adc1\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/runtimeContext.js\":\"ff053cee855f72f1\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/staticAppExtensions.js\":\"2f545ce0d7d66959\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/staticDataExtensions.js\":\"91d0b58eef9fd6e6\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/toastAppMount.js\":\"5416a29c71ece871\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/transpileExtension.js\":\"bbd785b9ad405adf\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/useOverrides.js\":\"aba802a7b00a7114\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/useShortcutSurfaceActivations.js\":\"c3d46a2781467cd7\",\"/knowledge-medium/pr-preview/pr-1950/src/facets/discoverToggleTree.js\":\"2990f7f702cdc3ad\",\"/knowledge-medium/pr-preview/pr-1950/src/facets/facet.js\":\"9c3c5f95b3a5d84a\",\"/knowledge-medium/pr-preview/pr-1950/src/facets/resolveAppRuntime.js\":\"0a97a67f46f70259\",\"/knowledge-medium/pr-preview/pr-1950/src/facets/runtimeEvents.js\":\"f6dc4e903287a9ef\",\"/knowledge-medium/pr-preview/pr-1950/src/facets/togglable.js\":\"ccdc6abd7383da18\",\"/knowledge-medium/pr-preview/pr-1950/src/facets/variantFacet.js\":\"ce6c13fa8f8f69d7\",\"/knowledge-medium/pr-preview/pr-1950/src/facets/verbFacet.js\":\"58ed273bab94dd02\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/block.js\":\"8264837720d60d70\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/focusedChild.js\":\"4fbb9a64603b6b9a\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/propertySchemas.js\":\"1e90b911c2dba1e6\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/typeRegistry.js\":\"ffc46f5ee52bf313\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useAncestorCrumbs.js\":\"80b643ae0f3221e1\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useAutocompleteListbox.js\":\"3368cd78bc9f8ea6\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useDebouncedSearch.js\":\"08f5b2d827b692de\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useDebouncedValue.js\":\"878679121fed248f\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useFacetValue.js\":\"fb97acde4ec1e4b5\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useIsFocalRender.js\":\"d0c054edc4cf9a43\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useIsReadOnly.js\":\"6c1022ab4b670734\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useMaterializeBacklog.js\":\"fe7f8056e4eb9da6\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useMinuteClock.js\":\"2fcb29c4ea3bddb5\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/usePanelLayoutProjection.js\":\"5ef3ed73efe79a00\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/usePendingInvitations.js\":\"b98f696bd3cb72aa\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useRendererRegistry.js\":\"8283c329256629c6\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useRetainedFieldRows.js\":\"38dc6cfc616def0f\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useWorkspaces.js\":\"f3e075c764492c82\",\"/knowledge-medium/pr-preview/pr-1950/src/lib/utils.js\":\"2c28857b32c3982f\",\"/knowledge-medium/pr-preview/pr-1950/src/main.js\":\"401efa57af5b2c38\",\"/knowledge-medium/pr-preview/pr-1950/src/markdown/MarkdownImage.js\":\"377a8a6c8d57d193\",\"/knowledge-medium/pr-preview/pr-1950/src/markdown/blockSeparators.js\":\"5e441a5f5b94f64e\",\"/knowledge-medium/pr-preview/pr-1950/src/markdown/context.js\":\"4aab71591da9bde2\",\"/knowledge-medium/pr-preview/pr-1950/src/markdown/defaultMarkdownExtension.js\":\"06d3e0cc519bd5cb\",\"/knowledge-medium/pr-preview/pr-1950/src/markdown/extensions.js\":\"2e083602a3deb28b\",\"/knowledge-medium/pr-preview/pr-1950/src/markdown/renderMarkdownHtml.js\":\"7da27e67ce5ad98c\",\"/knowledge-medium/pr-preview/pr-1950/src/minimal-editor.js\":\"9709b335b531ae11\",\"/knowledge-medium/pr-preview/pr-1950/src/paste/armedCut.js\":\"159ef99a82fd5a16\",\"/knowledge-medium/pr-preview/pr-1950/src/paste/captureMediaVerb.js\":\"88458e7fb0282d35\",\"/knowledge-medium/pr-preview/pr-1950/src/paste/clipboard.js\":\"bd7371a0cb8bc3cb\",\"/knowledge-medium/pr-preview/pr-1950/src/paste/decision.js\":\"71c1dadb94eb95ed\",\"/knowledge-medium/pr-preview/pr-1950/src/paste/operations.js\":\"cd7b0fe00923dc34\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/account-header/AccountHeaderItem.js\":\"c10d076caffffe2b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/account-header/index.js\":\"57884f6b15aad3a7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"8ec2b669f36b4065\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/askAgent.js\":\"a5034efb432d92f8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/askedStore.js\":\"9a497d4153a1c561\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"53b9622bcb49330f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/chipState.js\":\"cddd6c805fb1447e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/dataExtension.js\":\"0b5baee25a9755d9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/index.js\":\"53cf4018362d1f8e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"265db779be26f5ff\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/retryAgent.js\":\"2d439945234a6bcb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/schema.js\":\"08400c4eee112d28\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/AgentTokensDialog.js\":\"c05139a82781a257\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/BridgePairingDialog.js\":\"22d42aebaa197c00\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/addMedia.js\":\"27e0a58e235f900d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/backlinks.js\":\"4bcbcddec5764f42\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/block.js\":\"3cc70ff7019a8a41\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/context.js\":\"bcb70e8c6ae67b83\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/displayIds.js\":\"ac7f1ee638de1b6e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/index.js\":\"ac73d337aabf603c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/outline.js\":\"a8369e34d81542d3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/properties.js\":\"c6a3f502dd4ae669\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/refs.js\":\"8696e3a02bb4ed78\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"cd1e360aa830502b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/search.js\":\"562d460fed205d35\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/shared.js\":\"4ec0e82ce8454d84\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"1a581990cc241f88\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/text.js\":\"18da2a52bb3a0aa8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentWrites.js\":\"df0b5aae10f3ff6f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/authoringCatalog.js\":\"156c056ecaf8f4d6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/blockRefTargets.js\":\"b00c338051fd54ef\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/bridge.js\":\"bc7a87107e89fabc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/bridgeLoop.js\":\"0cf60be7015e41d4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/changeHistory.js\":\"cca55ef7f529a156\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/commands.js\":\"fcb66386c9fd4af6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/commentsCommands.js\":\"9008b01ec9ba8c95\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/dataExtension.js\":\"0a229b781ce17191\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/dataModelGuide.js\":\"ed3a42a216baeabf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/dayPropertyInputs.js\":\"d4878cdf523e74a1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/describeRuntime.js\":\"9ab824c91769dc00\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/extensionLint.js\":\"f39ca3217a2dd875\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/grainAudit.js\":\"ffdcc0d65db61bd4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/healthCommand.js\":\"fdeca22b4c149704\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/index.js\":\"8a06342536dc5fbc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/presetIdentity.js\":\"cf477b4ecf7313ea\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"f5acaf9258319817\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/readMedia.js\":\"6ec731f192247d99\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/schema.js\":\"c335dd64deda5d31\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/serialization.js\":\"c3f65deadc3f1641\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/targets.js\":\"3ad29f743aeda5fa\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/tokens.js\":\"7e6600ee9b6396e1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/watchEvents.js\":\"8fd8977741be064a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/workspaceGuard.js\":\"60d82410b120cf22\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/writeCommands.js\":\"c12c4320b4b513cd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/AliasCollisionToast.js\":\"6ffa1dd061e051bf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/DuplicateNameBanner.js\":\"bff5c03eaf339ca6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/collisionMerge.js\":\"668a070ca94324cf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/dataExtension.js\":\"1bf4f167f4ae17d3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/index.js\":\"302ea30cd4c992c6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/mergeCollisionAction.js\":\"c6ac141221aa8a56\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/pageStyling.js\":\"2d9bc8ba43a25e43\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/rejectionToast.js\":\"6abb773a8f3950bc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/syncProcessor.js\":\"e1a550a1b936ef1d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/actions.js\":\"4d78b267594caf28\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/addComment.js\":\"6f3ed5f83ad41104\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/anchor.js\":\"a5b58f07390bc09c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/anchorState.js\":\"f672c354038f34ef\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/commentCard.js\":\"8a64e3ca8fc140c2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/commentLinks.js\":\"782ed9a69fdaf8fb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/commentMoveActions.js\":\"a8f55387fe35c41e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/commentTargetPicker.js\":\"2beb90a7e89a1511\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/confirmThreadDeletion.js\":\"4775c02c58562780\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/container.js\":\"f35b3b04725d18d4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/dataExtension.js\":\"0c7f144d7a824f10\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/deleteComment.js\":\"152fa7ab6425b0ed\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/highlights.js\":\"732422f07559659b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/index.js\":\"fe7a70710c8ec8c8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/linkedCommentsPill.js\":\"b5f681769e2a22ec\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/margin.js\":\"c360093852d2a574\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/marginAnchorLinks.js\":\"a87a299a55d946d6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/marginSchema.js\":\"afade9c298d5475f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/newComment.js\":\"bbdbed4f71530351\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/placement.js\":\"f63e34c24caa6682\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/queries.js\":\"94d6bdc1906a4701\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/quotePosition.js\":\"c61ba1b75ceaf4de\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/quotedIn.js\":\"7e35153ea87355b0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/quotedRange.js\":\"dae4ffc6093785ae\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/rangeRefs.js\":\"cb7ffb165af0edf5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/readHighlights.js\":\"3ba6853aed763360\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/readSelection.js\":\"e9eed6608ca08d69\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/readSelectionUi.js\":\"7ff6414a285f3365\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/reanchor.js\":\"64bf49c0db660dfd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/schema.js\":\"f735a3ba21ea14e5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/scope.js\":\"cc19f06140588385\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/scopeThreads.js\":\"ba8c3e9986e5c01d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/splitRetarget.js\":\"8aefdb507089abf0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/suggestionCard.js\":\"6008166334665dfc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/suggestions.js\":\"0918afc2e7da036b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/summaries.js\":\"2c985aa490c89677\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/summaryBatch.js\":\"96bf309352bfd9c6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/surface.js\":\"57957657f6b3d1dc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/threadNavigation.js\":\"b6fe957765dc9842\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/threads.js\":\"3f8fd20c78698657\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/ui.js\":\"5d56ce9edb1f6f69\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/uiStore.js\":\"72e5a86d968183e2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/app-intents/appIntents.js\":\"bb7586df4a3832ff\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/app-intents/index.js\":\"6d0038ca8678fa12\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/app-update-prompt/index.js\":\"c21834c2fa9aaf60\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/app-update-prompt/status.js\":\"aef289d035416f1e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"0ed69592d83d1c00\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/MediaBlockRenderer.js\":\"559ba2edcdaf9ac0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/MediaDownLaneReplicator.js\":\"c7f4bedce4b76b83\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/MediaUploadReconciler.js\":\"3b3f66467223ed7e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/assetDownLane.js\":\"16cde20acaca74e4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/assetResolver.js\":\"41e172b4eeccae1e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/assetUpload.js\":\"806459a492620997\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/attachmentCleanerIO.js\":\"e0127cc6bef2dfd2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/audit/supabaseAuditIO.js\":\"7afac4c1678dfb6a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/blobStore.js\":\"815df8c664910d8b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/browserMedia.js\":\"190eca4a963150f5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/byteStore.js\":\"b4d39ce89a6a6fe0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/cleanerIO.js\":\"79cc63416dd82430\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/cleanupAttachments.js\":\"e32ae07a7bf0c2c3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/dataExtension.js\":\"f78ea56da678a663\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/downLane.js\":\"6444b82f8f9b1e3c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/index.js\":\"964eb11edaaf04a2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/insertImageContribution.js\":\"431bc25f58d62005\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/laneArming.js\":\"48e2a7de21ccadc3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/laneLock.js\":\"aa21d0701957444c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/mediaBlock.js\":\"76f80a230eac531b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/mediaCapture.js\":\"7b86b29b51af8f47\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/mediaLanes.js\":\"8e490b17fe24df66\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/mediaViewers.js\":\"5e86ffd7eee20bad\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/mediaViewersFacet.js\":\"0dcf73328c3504c2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/pasteCapture.js\":\"b3eab1d7443ae7a7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/resolver.js\":\"8172ff18b72f1904\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/retryUploadsAction.js\":\"7aaca362668e598d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/storagePaths.js\":\"05324dbd6844b91f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/uploadDrain.js\":\"8b77b1dbf9740628\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/uploadLaneStatus.js\":\"3d8a2359336b0fa7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/uploadReconcile.js\":\"4e3dd196be53a4db\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/uploadRecovery.js\":\"c53f3af6401ce1d3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/uploadStore.js\":\"64e19b5358f79f5d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/useAssetObjectUrl.js\":\"af35b4096b28ffec\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"e8cf080bc9379cde\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks-view/BacklinksViewSection.js\":\"0bd13ee667879a48\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks-view/facet.js\":\"330af8b01684617f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks-view/index.js\":\"26a5299bc0f990de\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks-view/prop.js\":\"b796d64d110c6871\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/BacklinkFilters.js\":\"72a0c580e11d90ef\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"dd641fdd8af9a5b9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/BlockEntry.js\":\"d8d4051ed49bd3ec\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/LinkedReferences.js\":\"c8fefaa75161e2f5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"edeb22299e2d071d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/dailyNoteDefaults.js\":\"efb829ebe234dd68\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/dataExtension.js\":\"d23299d6258f399f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/edgeExclusions.js\":\"37b392d4ab998c98\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/filterProperty.js\":\"d20eb06050a54c77\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/index.js\":\"83867c76047dc0b9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"0035f84cea01f0bc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/inline-counts/applies.js\":\"cbd80551b1adc686\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/inline-counts/countQuery.js\":\"87da16e054ad7657\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/inline-counts/expansionStore.js\":\"39debd64cd5b7004\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/inline-counts/index.js\":\"9964a50d552a2e6e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"daf786bc674fe0db\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/presentationInvalidation.js\":\"e90ce2294dc20988\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/propertyEditorOverride.js\":\"d5d3ebd1b77c944c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/propertyFilter.js\":\"3a34d4dd1a1a4c8d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/query.js\":\"3c54baf66fc6ed65\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/resolveFilter.js\":\"4494274441bf95b9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/sourceBatch.js\":\"cc43becd6fbf3933\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/sources.js\":\"c8ec5a7d30fc6c40\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/useBacklinks.js\":\"f0bdfe673348fa49\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"0a64c2e7fa6c9305\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/birthday/BirthdayCelebration.js\":\"8721b1ce96424484\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/birthday/BirthdayOverlay.js\":\"4181071da4c3bfb4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/birthday/gate.js\":\"7b6aeddb3fe6684a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/birthday/index.js\":\"cef8580124fe0312\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/birthday/wolfTheme.js\":\"5051be3ba5a6bfb0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-drag/BlockDragLayer.js\":\"3027d0fd025ac229\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-drag/dragController.js\":\"837adf7ef66e0c3c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-drag/dropTarget.js\":\"aff6be690af33c44\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-drag/index.js\":\"8fff545466d05653\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-drag/projection.js\":\"f022b53b722eb5e9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-info/BlockMetaCard.js\":\"0744f7dd4b5f5beb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-info/index.js\":\"f8f1b73037583e06\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/AddTagDialog.js\":\"de56a0d38980ef91\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"b821ee417696d890\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/TagNameIssueHint.js\":\"60ea566664ff68c8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/addTagAction.js\":\"7286bd778b241101\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/appendTag.js\":\"621814fd644e7588\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/config.js\":\"16e7defe40589b95\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/dataExtension.js\":\"27eb66cbd808d0ac\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/index.js\":\"820dc1e018a88c16\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/propertyEditorOverride.js\":\"80eaba579fb29e7d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/breadcrumbs/BreadcrumbList.js\":\"410cafc589032d0c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"40986cc4264912b1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/breadcrumbs/Breadcrumbs.js\":\"12290936f611102e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"d2dfbe8d35b204f6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"f55e6c17810f5065\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/breadcrumbs/index.js\":\"fe451c5ec36bc528\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"aa7cdeba487c04fd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/CharacterCountItem.js\":\"ac60e242bea19772\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/ProfilePropertyEditor.js\":\"a77c8e970f601b8a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/actions.js\":\"37e4ac15b7f0e91b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/blockType.js\":\"87e45ff9e9d90d62\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/charCount.js\":\"1d4231f5fc10f6ef\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/dataExtension.js\":\"eccf6396d2b0ffff\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/index.js\":\"8ed0806f04de934d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/profiles.js\":\"3f372f53be13fcf3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/properties.js\":\"957a4cfe1e9f824d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/subtree.js\":\"a2c1d060535530b2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/textCounts.js\":\"7dbff3f6cee86d9f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/colemak-keybindings/index.js\":\"eede13309d35f8b0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/command-palette/CommandPalette.js\":\"0ebce7f86a3daeaa\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/command-palette/HeaderItem.js\":\"8f4e5b56a7fe1599\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/command-palette/context.js\":\"697b70e689265761\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/command-palette/index.js\":\"0cecfb8b02a53138\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/command-palette/selection.js\":\"0cb3166426c7a38d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/command-palette/toggleStore.js\":\"b0472c1589d9a5ff\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/command-palette/useCommandPaletteActions.js\":\"e8e97972c1219c42\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/ContributorBadges.js\":\"d0ff035d3243b449\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/ProfilePicture.js\":\"31de6871ca20978b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/author.js\":\"005daba6c5b781bc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/codeMirrorExtensions.js\":\"df701e8ef0664be3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/dataExtension.js\":\"e9d78311efad715e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/index.js\":\"199d94d2d7caae07\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/mentionAutocomplete.js\":\"159d89acb0aedd6f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/processor.js\":\"d9dd7fa1d50914e4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/profiles.js\":\"65d844a3bebd4bda\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/queries.js\":\"744546799bfc541c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/schema.js\":\"9eb437f3f8e3c0d3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/useCommentAuthor.js\":\"a10ae80d5d04237c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"5e7b7950822dc303\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/cursor-follows-scroll/followOrigin.js\":\"051e5289afb2194f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/cursor-follows-scroll/index.js\":\"064df8a4594a93c5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"adefab21ce43f70d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"2b865b3f3255f767\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/CalendarGrid.js\":\"6c7f5116d38cd05d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/DailyNotePicker.js\":\"1d4da6711424acc5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"e038d32ab748bc35\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/DateNavDecorator.js\":\"fa19d131068ff620\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/DateScrubOverlay.js\":\"5824ee3e91933cd6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/DayPropertyControl.js\":\"f29434abb044f504\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/DayValueReferenceControl.js\":\"3818c7c340b9ffd1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/HeaderItem.js\":\"ef8f1669e0c51b8b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/ReschedulePicker.js\":\"d82e71e59858f7e9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/SpreadDatesDialog.js\":\"f73cb61ff45aab40\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/actions.js\":\"95fa32b0e8b3d934\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/blockDateAdapter.js\":\"c8c6d86e8bc84973\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/calendar.js\":\"633920ebea92f258\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dailyNotes.js\":\"b9bb5386f4aed571\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dataExtension.js\":\"9b9adfb31cdb6bf3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dateScrubActions.js\":\"6141596f3e389cf1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dateScrubGesture.js\":\"815f8de8a4f676a6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dateScrubGestureActions.js\":\"64f21e23a1c2da1e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dateScrubRecognizer.js\":\"429f028e35a840e7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dayProperty.js\":\"9c2196f828b9e772\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"ebdd5de9deea7320\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/deletionGuard.js\":\"06e27582eb81258c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dueQuery.js\":\"6f364e7b65b3620d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/index.js\":\"6c22d8b948467866\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/landing.js\":\"ceb988a0ef2a19fb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/localSchema.js\":\"311d0196001d18ed\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/referenceDateAdapter.js\":\"65359ac5547fd30e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/rescheduleAction.js\":\"d496a474a4bd69ce\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/schema.js\":\"946b0ecb261c6bcb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/spreadBlockDates.js\":\"a38d1db2627864ce\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/spreadDatesAction.js\":\"1d3c8d7387d5c4e7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/today.js\":\"d96a5f1649fae901\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"5b2f46686ec5134f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"0b7e9128a33cc171\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/audit.js\":\"2713b9bc943c026f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/auditAction.js\":\"0b3b9cdd9c952bc2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/auditRanges.js\":\"f12519c4d3e44940\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/diagnosticsSource.js\":\"21c69a19d0666876\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/divergenceScan.js\":\"cf0cd9615ea2e124\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/index.js\":\"658b696a9db8081d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/propertyChildrenChecks.js\":\"3a31eb020ff23124\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/referencesMirror.js\":\"61520f7b59073ec0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/rowJson.js\":\"239f4da44fae7758\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/schedule.js\":\"6d33405a7d93ebdf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/store.js\":\"e6ed8a0d224ac16f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-maintenance/action.js\":\"1452ab5ed0f3b65a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-maintenance/index.js\":\"0bb7d5b239ed39ce\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-maintenance/plugin.js\":\"372f5abbdfeccab8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"8d7d320f36e69790\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/actions.js\":\"095145c046db3354\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/changeMarker.js\":\"f81f3ce59145aa50\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/diagnostics.js\":\"340c15654548883c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/fileSystemAccess.js\":\"1f16192da6f027d1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/filenames.js\":\"1857d7d1e98ade54\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/index.js\":\"3b5d0c040ef5b43d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/mirror.js\":\"e105bf01925f7fbf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/runLock.js\":\"e5df5ea3b251d2d5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/runtimeHealth.js\":\"b7ab4c928421684f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/schedule.js\":\"0e884d6c412b6a64\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/store.js\":\"f6331a6f1051a769\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/default-themes/index.js\":\"f82de2b08caee3dc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/default-themes/themes.js\":\"418701b9ec3a0633\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/diagnostics/facet.js\":\"250dbd8493c81b22\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/diagnostics/useDiagnostics.js\":\"acd01890c694801a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extension-prompts/dismissals.js\":\"34d6725a784e337e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extension-prompts/index.js\":\"4c63323df519ea0d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extension-prompts/status.js\":\"185b9d65a7c18479\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extension-prompts/store.js\":\"041ca9a3c1e0f685\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"3c264ae87594798c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/ExtensionsSettings.js\":\"2085a17e63206fdd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/actions.js\":\"88b41d08013bb5ed\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/config.js\":\"42fc09078965d795\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/dataExtension.js\":\"4e0070fe2ab5e81b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/effect.js\":\"6332cc744c1292b3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/index.js\":\"41144a0f3af02ed9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/propertyEditorOverride.js\":\"750ee9095bb2e400\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/useToggleTree.js\":\"f1c67e6cbb00d8c1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extract-type/ExtractTypeDialog.js\":\"132db0218bd6b982\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"f89a507ca4b073ed\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extract-type/PropertyShapePicker.js\":\"4cd686c7e76f3faf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extract-type/action.js\":\"956ed15e67a2a167\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extract-type/index.js\":\"a631e4ca8020cadc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/find-replace/FindReplaceDialog.js\":\"cade0781e3a7b274\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/find-replace/HeaderItem.js\":\"decc6c55278c8b28\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/find-replace/dataExtension.js\":\"f56498955f97d017\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/find-replace/index.js\":\"0f642a689d80dda5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/find-replace/search.js\":\"65eb8a5911d8ce05\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/find-replace/toggleStore.js\":\"7dc9a511cfe5248b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/LocationPropertyEditor.js\":\"fae4720db09796dc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/MapView.js\":\"a23218e2796dce0e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/blockTypes.js\":\"6f8f0a82ea0deaf2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/codeMirrorExtensions.js\":\"7b19af6d0e4715d8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/createOrFindPlace.js\":\"66ce33df640c2329\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/currentLocation.js\":\"437439e437bef3b5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/dataExtension.js\":\"037d947584050c50\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/geoContentDecorator.js\":\"0c456f0497715433\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/googlePlacesClient.js\":\"60f38486842606f6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/index.js\":\"a6b454042074cbec\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/locationsPage.js\":\"d390e1914683aa45\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/mapViewport.js\":\"c378a229915af740\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/pickCurrentLocation.js\":\"5ba060e41f6ea81a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/placeAutocomplete.js\":\"2d3a3b5f15746965\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/placeNameCollision.js\":\"79dbff6154535dea\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/properties.js\":\"87003d19c9d7a952\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/propertyEditorOverrides.js\":\"6d6e7c9acddb2339\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/query.js\":\"4e74cba4528e8805\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/usePlaceSearch.js\":\"da33b301862ded76\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"b7a399a8f1c11c7e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"4bcd4dc8bfdf4692\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"dfe6aedca2a42f2d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/config.js\":\"b4167987a34b3bf9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/dataExtension.js\":\"0b0e676ea9ee4d72\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/facet.js\":\"d4f43ca07f777d71\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/grouping.js\":\"0821b618dcc0986b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/index.js\":\"51c83944c9c690fa\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"0f7ea430bd60993d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/query.js\":\"5f589e1ae7fbec58\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/resolveConfig.js\":\"7d039e4bef03c273\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"1f7704032c49dd12\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"86941e870adcd20d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/HtmlDocumentContent.js\":\"8c7ad893417ad682\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/HtmlFrame.js\":\"c50ad37f324af73a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/actions.js\":\"80975f2c38055f30\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/blockType.js\":\"7bceaf83baa52b4f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/confirmRunScripts.js\":\"637eb5d2963172d8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/dataExtension.js\":\"a2a2c74e20eacdc6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/frameAnnotations.js\":\"9f1d417583f90588\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/frameDocument.js\":\"15f650bb6d614732\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/frameTheme.js\":\"6a68e8ce2c5818f8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/index.js\":\"ca95be17f4893f15\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/scriptConsent.js\":\"a4e39aa0cb32f593\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/sourceMap.js\":\"922e51e5b58ca8e2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/useDocumentScripts.js\":\"d3171aaa94731e23\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/interaction-metrics/index.js\":\"69cdba6eb02be6ec\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/interaction-metrics/record.js\":\"adc812db228064b7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/interaction-metrics/recordStore.js\":\"68053f311c94cb7d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/interaction-metrics/responsiveness.js\":\"eedcdf4ee3397c47\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/interaction-metrics/schedule.js\":\"ed4daf2a93e68e9d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/interaction-metrics/sessionContext.js\":\"ae227d07abd20f60\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"392743ca3182484a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"cb16c48b58c215cc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/actions.js\":\"942e652fb1923b45\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/config.js\":\"04952145495bcfa6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/dataExtension.js\":\"a4cbd1d0e702a495\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/effect.js\":\"52b20137e60029ba\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/index.js\":\"f95da89559d9db04\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/keyCapture.js\":\"36b43807de8fd436\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/overrideStore.js\":\"1d462bbed428c7bd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"930dac5e05da751e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/left-sidebar/HeaderItem.js\":\"ce3c8927da1ae8e6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/left-sidebar/LeftSidebar.js\":\"258e20c918fc3db5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/left-sidebar/actions.js\":\"71945fcbe00f2eba\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/left-sidebar/facet.js\":\"d099f7e6ba8c1b96\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/left-sidebar/index.js\":\"37e8d58510cb2744\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/left-sidebar/shortcuts.js\":\"0a57860e7c123a94\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/left-sidebar/toggleStore.js\":\"9e187507a1b60c10\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/merge-blocks/MergePicker.js\":\"ec474ea5e105c407\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/merge-blocks/index.js\":\"54b7fdfb1bb117c1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/merge-blocks/mergeAction.js\":\"d99d4260c0361f54\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/merge-blocks/strategy.js\":\"8007cf626ed41d1a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-bottom-nav/Button.js\":\"0266dd08c8f60347\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"95a1ff426afb76d4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-bottom-nav/defaultItems.js\":\"134a72f772029654\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-bottom-nav/facet.js\":\"345f3d36c446f832\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-bottom-nav/index.js\":\"33cb38f76a7f12bb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"bca07e74a335f68b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-keyboard-toolbar/actions.js\":\"8f12284c7aa6e52b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"fa6d435fcd10c427\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-keyboard-toolbar/facet.js\":\"2902966bc1a8790c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-keyboard-toolbar/index.js\":\"3b0fa84a9c04fe26\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/move-blocks/MoveDestinationPicker.js\":\"6545fb4cc492027f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/move-blocks/blockSubtreeMembership.js\":\"575a976540e5908d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/move-blocks/contextMenuItem.js\":\"7ff1390e424a8e0a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/move-blocks/index.js\":\"5a3636c0a0d5b1b0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/move-blocks/moveAction.js\":\"593d9d004bb3bb62\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/move-blocks/moveBlocks.js\":\"448eb2d321a3e684\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/move-blocks/selectionAfterMove.js\":\"a7f5a38bb096498a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/TutorialBanner.js\":\"d81c2d65ae813c90\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/action.js\":\"19d4af3af2b19310\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/bannerDismissal.js\":\"96b0d89a184c33d8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/documents/cheatSheet.js\":\"860613fe6cf58a55\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/index.js\":\"06c06ff97a397ed6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/keys.js\":\"98f74409c1d08d58\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/landing.js\":\"3b1ca49c0325851f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/outline.js\":\"95c23a3db328c292\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/seed.js\":\"3fb2927274083f03\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/PerfTrendDialog.js\":\"a8d7c3d289625a5f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/analyze.js\":\"a43a5462a77f418b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/diagnosticsSource.js\":\"48ae1e008972a2d5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/index.js\":\"2220a4b21bd92dfb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/load.js\":\"06ee7e8780459cac\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/monitorRun.js\":\"d9a6ccbeaaf66ee9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/schedule.js\":\"d3d16a0b9c14a6a7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/series.js\":\"28fb5cfb2be9e775\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/store.js\":\"f7dcf50ba2efc971\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/trendAction.js\":\"fba97c2b8a72b1bf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/verdict.js\":\"f83ba7d9245a6da8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/plain-outliner/clickToEditAction.js\":\"6e908c17c4ef9ab0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/plain-outliner/index.js\":\"60dfe114d91ab6f4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/plain-outliner/interactions.js\":\"bde20d080bb62ad9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"8b80d518d3d406e7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/MigrationGate.js\":\"4b9ec9b8c410cf9d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/MigrationGateDialog.js\":\"39137b1d90950d8b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/action.js\":\"fdc0e604dc4189d6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/index.js\":\"77aae2ed22d09b85\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/localRunMessage.js\":\"fa63008508522011\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/plugin.js\":\"4ffca1c26427788b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/progressReport.js\":\"b53a07a9f273e8e6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/sweepProgress.js\":\"96e9cfa056a56e80\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/FieldRowRenderer.js\":\"c740f92d1e81d7d6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/ValueRowRenderer.js\":\"bb4f7ab623487d13\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/actions.js\":\"0881c2d9e0289dfc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/autocomplete.js\":\"247ea5b0448892bc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/fieldRow.js\":\"96da1187ff47f112\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/index.js\":\"ac60e5557330308d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/referenceWarning.js\":\"e8fe3af6b2100564\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/valueAutocomplete.js\":\"ee5f79914fd2feaa\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/valueSchema.js\":\"f54d14ca2d1e8fbc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/quick-find/HeaderItem.js\":\"fc13f36738fcd937\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/quick-find/QuickFind.js\":\"6352b031eff70e3e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/quick-find/index.js\":\"0c33d1ed50427e74\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/quick-find/recents.js\":\"2fc726302b368878\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/quick-find/resultItems.js\":\"c9b5e0780f35846c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/quick-find/selection.js\":\"af154c6514516b07\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/quick-find/toggleStore.js\":\"7cf0aa3264b36140\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/recents/HeaderItem.js\":\"38d4e33ad28c9444\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/recents/RecentsPageBlockRenderer.js\":\"6d1270ca26674209\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/recents/grouping.js\":\"8bd87bf89a18f186\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/recents/index.js\":\"e973f109e2314be1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/recents/target.js\":\"de2060e3378f257b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/codeMirrorExtensions.js\":\"7d119746ece2e7a5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/contentPrefill.js\":\"86ff0a48df313334\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/dataExtension.js\":\"6f7cda0f63f7bc10\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/index.js\":\"b775b0731f34826b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"6c7d018acfbf83fe\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/invalidation.js\":\"d39dc19bca473ec0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/localSchema.js\":\"c32bd37183be8883\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/blockrefs/index.js\":\"7073e1f92041d761\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"aa6fb08ea252dfc3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/index.js\":\"387ceb8aca92b70b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/referenceNode.js\":\"ed0de690fa4d5903\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/remark-reference-occurrences.js\":\"bbfc48a798b6cb1e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"cca64bd450c02011\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/wikilinks/index.js\":\"ef8b8d7cd8d6435a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"cb96fa1756ee7aa2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"4cd5438215f66de5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/mergeRetargetProcessor.js\":\"da5d6ef64fb2075c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/parseFence.js\":\"9d84d6f32577db1f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/referenceParser.js\":\"65f76cc0ca420898\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/referenceProjection.js\":\"24c7e0d073956edb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/referencesProcessor.js\":\"6b62410cdbfb4ef3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/renameProcessor.js\":\"290fef4709a2513d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/spanReplacement.js\":\"863c5d7291569ed0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/rich-paste/htmlToOutline.js\":\"1ada718abd862e4d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/rich-paste/index.js\":\"c4f3dfab9480fed2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/rich-paste/normalizeClipboardDom.js\":\"db065f4bd944e916\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/rich-paste/pasteDecision.js\":\"6586a47ef70c8693\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/action.js\":\"bde9f904ca5a1316\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/blockIds.js\":\"14c7ab1a868523bc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/content.js\":\"433784ef6aabfc1a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/effect.js\":\"016056efc2b28339\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/ids.js\":\"947414951c770f57\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/import.js\":\"490df1a4487a5a4d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/index.js\":\"32a8e5adeb951eca\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/plan.js\":\"b3c5b158d1d6d7a1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/plugin.js\":\"7da29d1484f584f8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/promotion.js\":\"ea1d16a914e9df93\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/properties.js\":\"07721d846cb8f8e0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/references.js\":\"762c14239d0bcbad\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/report.js\":\"422484eff70de492\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/roamMemo.js\":\"498f51c5bb720b1e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/runtime.js\":\"09b444e8acad30a1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/schemaReconciliation.js\":\"9c9da53111ef7e94\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/srsMarkers.js\":\"d131d328497edc27\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/todo.js\":\"5690ca9b86d7f463\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/typeCandidates.js\":\"8bfe2cf57136c428\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/types.js\":\"ece91e5c50bf37cb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/search-health/index.js\":\"b4b4b29c52735832\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/search-health/store.js\":\"802535458150dda8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/shortcut-help/HeaderItem.js\":\"ad7aca23fe751aa1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"581d379dbf4a7b79\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/shortcut-help/index.js\":\"af5904bdb57062ca\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/shortcut-help/model.js\":\"65b5dfecf64548a2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/shortcut-help/toggleStore.js\":\"ae6e7d067f4c8ee4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/shortcut-help/useKeyInspector.js\":\"6c6765f23150f918\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"8046f0fbd613979a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/ShellDecorator.js\":\"167c7e2ff729749f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/actions.js\":\"854a16d6aa3048b1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/exclusionsFacet.js\":\"a143cf0e5e8fe40a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/index.js\":\"b0f5ee8b7d1fffc6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/shell.js\":\"a94f363a1e5ae68f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/surface.js\":\"d2fd2767b5dd9f49\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/walker.js\":\"e8700cef5495c8aa\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/RescheduleToast.js\":\"736ef73eceb90ba6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/dataExtension.js\":\"c7f12c578c953bb2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/index.js\":\"81448ed15a519699\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/indicator.js\":\"54d988b02a48bdc8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/moveSrsState.js\":\"ae80643f64a3ae83\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"fb01c8284c98bda8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/scheduler.js\":\"ac3aea7bcba654f6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/schema.js\":\"84b4a6907e8d2ae8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"0fb66f85aadd3a41\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/srsClipboard.js\":\"bd3caeabd32238c0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"ad207996dfff6dd3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/DailyNoteReviewHint.js\":\"2b4890a890fec2c3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/DeckPicker.js\":\"9f88e6a248597358\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/ReviewControls.js\":\"ea50b43a38f9f316\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/ReviewDeckRenderer.js\":\"fdc020b8ad9b24cc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/ReviewSession.js\":\"a76b29161f1f8964\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/actions.js\":\"3268454caa63a872\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/archive.js\":\"2595568c516790c2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/dataExtension.js\":\"44ad66404200a736\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/deck.js\":\"5c67b84f08b94d36\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/dueQuery.js\":\"1b26a062241dc1fc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/gradeDecision.js\":\"1d42578f8ee6f4d1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/index.js\":\"61db1f6e04b09623\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/keyHints.js\":\"230c0d710682c73b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/reviewCardLayout.js\":\"1d6de87eaa951cd3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/reviewProgress.js\":\"e997903bbd075a7e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/schema.js\":\"24d9cc44f34ccc46\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/useDueCards.js\":\"5dfa57e8ab008db9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/startup-metrics/index.js\":\"1bdc35e394a4f050\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/startup-metrics/record.js\":\"9a5411d3af57b998\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/storage-persistence/index.js\":\"cc2ed723134b5b1b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/storage-persistence/persistenceStatus.js\":\"31455fda728eadaf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/storage-persistence/requestAction.js\":\"e6059bbe74898174\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/supertags/TypeChipsDecorator.js\":\"830123d481553c23\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/supertags/codeMirrorExtensions.js\":\"3c254ed2f8c389a0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/supertags/index.js\":\"4b9bf690797dcd4f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/supertags/typeAutocomplete.js\":\"cabfc7c2e3fd988e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"4d38e4e0d0308c4c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/swipe-quick-actions/actions.js\":\"3f9ede101164af8c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/swipe-quick-actions/anchor.js\":\"6839b9b91c292a42\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/swipe-quick-actions/events.js\":\"ab1bfc05ea618832\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/swipe-quick-actions/gestureActions.js\":\"011d99b2e5a29dd1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/swipe-quick-actions/index.js\":\"cc0d6fa1830eaa7e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"2ea1b8af9d121544\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/sync-metrics/collect.js\":\"d7f9081c01f77a17\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/sync-metrics/index.js\":\"9326fef375cb87b5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/sync-metrics/record.js\":\"239fd0855b63a655\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/RejectionDialog.js\":\"5243898b1dff248a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/SystemStatusHeaderItem.js\":\"8eb4aaf5e9863d85\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/index.js\":\"e753d785ae76a823\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/model.js\":\"a7a87c6c0b1e2eb4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/queueCounts.js\":\"55261ea4cd360f91\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/rejectedHelpers.js\":\"ea127208ae450a2b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/rematerializeAction.js\":\"3061d8705575def8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/useHysteresis.js\":\"e6fdb15d3a9a29ad\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/ColumnHeaders.js\":\"b32ef5bd449fc61a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/QueryUi.js\":\"e7ba26b4bcbe6e94\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/TableLayout.js\":\"19ab3a73339269f6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/actions.js\":\"28b475149475a76a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/cellEdits.js\":\"9af790e0c65f0a81\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/childrenViews.js\":\"b407423203dc224d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/columns.js\":\"5996732abbe929c4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/controller.js\":\"e514acd5106b2b3e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/convert.js\":\"f5fa473abed14812\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/dataExtension.js\":\"fc2205a047a6d91d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/index.js\":\"2b0dda804d297931\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/keys.js\":\"d50acfd13d2aa9bd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/model.js\":\"f422ffc4312b3fa5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/QueryText.js\":\"03ab41c5f8ec1df4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/backfill.js\":\"7be3bdb52d54d1d2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/completion.js\":\"891ad24f22a037b7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/format.js\":\"5715d04171a1f29a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/parse.js\":\"44dade756219d112\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/queryValue.js\":\"4ae04235e0f3ad4b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/registrations.js\":\"3e44c943b3da1106\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/source.js\":\"8b3b81e00b28d3c4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/registry.js\":\"8bf0d26089437f8a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/rowGutter.js\":\"2f19f7ee19ba3919\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/rowVerbs.js\":\"4311171ba850b6c0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/schema.js\":\"fd5339eb9671af20\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/sort.js\":\"00bc9a1c063023cb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/theme-toggle/effect.js\":\"49f136f33ed290d1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/theme-toggle/index.js\":\"9b9f2b2bcf97e545\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/theme-toggle/theme.js\":\"e360deb65be59b8e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/todo/actions.js\":\"0d8f842f89c15798\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/todo/dataExtension.js\":\"7c36cc70403d4f7c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/todo/index.js\":\"f8b2ff154c8259f7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/todo/schema.js\":\"91e8051e8db708f9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/touch-selection/TouchSelectionLayer.js\":\"f4284ebeb28c4047\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/touch-selection/actions.js\":\"a3ef206e79239aa3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/touch-selection/defaultItems.js\":\"47085d91936d1415\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/touch-selection/facet.js\":\"00eb5cfb2ce3f7b9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/touch-selection/holdRecognizer.js\":\"f182f654212e3caf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/touch-selection/index.js\":\"7dd8dde518368b67\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/update-indicator/UpdateIndicator.js\":\"64efd0375ef539e5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/update-indicator/index.js\":\"239bf792fff76320\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/update-indicator/loadTimes.js\":\"9575858f7e7d9516\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/VideoNotesRenderer.js\":\"4a6e7a381b5d7662\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/VideoPlayerRenderer.js\":\"78c8acc3ce98503f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/VideoTimeStamp.js\":\"94428d53218f6c6e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/actions.js\":\"6bf8de8df94404fd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/index.js\":\"5919973f6c8a18e2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/markdown.js\":\"338db9d5bf585dce\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/notes.js\":\"9c88f51be329f7dc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/registry.js\":\"e3a2bb6c9abf51b6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/remark-timestamps.js\":\"917a1cb5756a200d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/view.js\":\"74ee27bbf4c9e21c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/vim-link-hints/LinkHints.js\":\"9cc80fb70845eee0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/vim-link-hints/index.js\":\"fdb0ade2ac82ad19\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/vim-link-hints/model.js\":\"f79a20faacd5d1bc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/vim-link-hints/settings.js\":\"70371f271ee0b806\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/vim-normal-mode/actions.js\":\"ba3814a6c3b43dd5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/vim-normal-mode/index.js\":\"6c8da702c6327bfd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/vim-normal-mode/interactions.js\":\"dd4ac2f062bb59d6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/workspace-header/index.js\":\"e07d5d98c64bf8b6\",\"/knowledge-medium/pr-preview/pr-1950/src/registerServiceWorker.js\":\"4a0d5153a0956287\",\"/knowledge-medium/pr-preview/pr-1950/src/requestPersistentStorage.js\":\"57e37e4325aa9d43\",\"/knowledge-medium/pr-preview/pr-1950/src/services/authRequestDeadline.js\":\"bdda5e3fae948a4d\",\"/knowledge-medium/pr-preview/pr-1950/src/services/authStorage.js\":\"ed802b6b99678a8f\",\"/knowledge-medium/pr-preview/pr-1950/src/services/powersync.js\":\"a90901e5cae48e5e\",\"/knowledge-medium/pr-preview/pr-1950/src/services/supabase.js\":\"707861e49c8b5884\",\"/knowledge-medium/pr-preview/pr-1950/src/services/uploadErrorClassifier.js\":\"8c7c5cc1bd75875f\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/ActiveContexts.js\":\"99f11943e91f29d4\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/HotkeyReconciler.js\":\"d45d0df49d0e2721\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/WipeLocalDataDialog.js\":\"20b1760b4b26538a\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/actionDispatch.js\":\"0ccdc1a0ecc8bf15\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/actionKeyHints.js\":\"f570657e0aea6020\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/actionRefItems.js\":\"04c00e2c0f688963\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/applyKeybindingOverrides.js\":\"3bafcb00b8c1459c\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/blockActions.js\":\"5d1c8973030d3cd8\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/blockMergeGesture.js\":\"0b70e97bb39c2bba\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/canonicalizeChord.js\":\"e2ff9db19d9b17b7\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/defaultContexts.js\":\"2a72dea0c5ca5d1f\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/defaultShortcuts.js\":\"778b97a1e1e23ade\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/effectiveActions.js\":\"a9e88d8b1e07110e\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/formatChord.js\":\"0c1bfea49301177a\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/gestureAction.js\":\"ebefe98344c02910\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/gestureBinding.js\":\"1cb20db5c4b8c2f2\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/holdRegistry.js\":\"1443834c118f108d\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/keybindingConflicts.js\":\"4d11da3ac8fdd3d8\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/keybindingOverrides.js\":\"b084e3835608a414\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/pointerAction.js\":\"3f2a94461c102d38\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/resolve.js\":\"5eceab07f4e676c6\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/runAction.js\":\"c1abea30bb5ec5dd\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/sequenceMatcher.js\":\"8de65d8fac1bdb4a\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/types.js\":\"92985099c3730245\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/useActionContext.js\":\"a96e763cfb5e6aef\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/useActionDiscovery.js\":\"47f8f7ddf7ea71f0\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/utils.js\":\"81c771135a2a5f78\",\"/knowledge-medium/pr-preview/pr-1950/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1950/src/sw/bootStore.js\":\"9bb8a853d29ec69c\",\"/knowledge-medium/pr-preview/pr-1950/src/sw/previewDatabases.js\":\"27992a23590b2498\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/byteTransform.js\":\"7d471851bc128dcf\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/attachmentCleaner.js\":\"192acab1468e8983\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/bundle/attachmentParts.js\":\"6421732a708e64cf\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/bundle/bundleParts.js\":\"ebd855ce9d5dd824\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/bundle/bundleRecord.js\":\"458fac9916ac08c4\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/bundle/manifest.js\":\"ea47727ecdb8c53f\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/bundle/takeBundle.js\":\"6015262b0a9ee2ec\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/bundle/verifyBundle.js\":\"ec22cb5dc6bd0642\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/cleaningStage.js\":\"68ec493cf84e4a75\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/conversionKey.js\":\"ba900432d387ed69\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/conversionServer.js\":\"9817d978bff5cdfd\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/flip.js\":\"c9499e03601696d3\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/flipAttempts.js\":\"9d82b875b6876116\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/pages.js\":\"baf4d61d07143baa\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/preflight.js\":\"264675d79585b0d4\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/reseal.js\":\"ca39b57d59d3e2c6\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/runConversion.js\":\"4543a7fcacdbb0a2\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/runLock.js\":\"d7f0a8201ae6e489\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/sealing.js\":\"bbb36eb3dc121fa8\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/sealingStage.js\":\"6c8e4ce2d00186f0\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/stage.js\":\"f93b2725b2ca1f17\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/verifyReseal.js\":\"7a6b94640a07c545\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/aad.js\":\"969fda78b68c1ccc\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/aead.js\":\"6addb36512520784\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/base32.js\":\"a5ed4b733354ee44\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/base64url.js\":\"3016f55e4c402552\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/binaryEnvelope.js\":\"f7430144aab1e301\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/byteAead.js\":\"f7c8b5a297876d2a\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/canary.js\":\"a166796eaacf3ee2\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/contentHash.js\":\"6e95252933c238c7\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/contentKey.js\":\"21d22c1386695b6f\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/derivedIdNamespace.js\":\"3dc27ebcd0e0cfbb\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/envelope.js\":\"08b6bc4c1660bcc2\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/hex.js\":\"f269b00d5f326f7b\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/sha256Hex.js\":\"75aad059b3b1d6b6\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/workspaceKey.js\":\"98692a09d6ee89c2\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/conversionState.js\":\"5ae7feec2eba089b\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/flows/createEncryptedWorkspace.js\":\"767331765a3dab8e\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/flows/pastedKey.js\":\"4164d92d888755df\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"0c274b22a2ff30a3\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/flows/upgradeWorkspacePin.js\":\"bdf5eadc6cebdce0\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/keyStore.js\":\"d381c985ca018536\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/mintWorkspaceKey.js\":\"766f79b8fb5dd3f4\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/modePin.js\":\"5a8eace7f9897840\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/openWorkspaceKeys.js\":\"2afcd7b4de89a4ee\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/resolveWorkspaceEntry.js\":\"ecd2a3cd912c301d\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/resolver.js\":\"d1e073e3a0c1d533\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/workspaceAccess.js\":\"723049e8c608895d\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/transform.js\":\"8555cf9fc38e31cd\",\"/knowledge-medium/pr-preview/pr-1950/src/themeBootDefaults.js\":\"715b3aca236ed0bf\",\"/knowledge-medium/pr-preview/pr-1950/src/types.js\":\"c747f063c1f21974\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/ClientLocalSettings.js\":\"fb26611d22469396\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/abortableSleep.js\":\"67ad1f9bf9399e57\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/array.js\":\"664fec253f1ef964\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/backlinkAutocomplete.js\":\"7f2239afbdd4554a\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/blockCrumbs.js\":\"2935fcf06e626017\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/blockrefAutocomplete.js\":\"80b39ae43100290a\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/cadencedIdleJob.js\":\"73e762bd8f5a5f1e\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/callbackSet.js\":\"504b71865862498c\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/clientId.js\":\"fbdb92d3780fe4c5\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/codemirror.js\":\"2daa01db7ff6f1ad\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/codemirrorCompletion.js\":\"17d225708ebfa247\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/copy.js\":\"adc98e67dc91ef66\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/dailyPage.js\":\"0b60a1c84b16ee2c\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/dbForensics.js\":\"e78c376c63b48b72\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/dbForensicsHooks.js\":\"d312e2a99d5f9604\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/deleteBlockThroughUi.js\":\"474bf9e860174370\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/dialogs.js\":\"7650590303d6a1d5\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/dom.js\":\"81247e7437bb0d62\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/downloadBlob.js\":\"6adfc634a3ce9883\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/drawnWalk.js\":\"a5968972b5258c42\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/exportSqliteDb.js\":\"0c91089483db1a3b\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/fileSystemAccess.js\":\"cedb0348ea5cd708\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/flipSlide.js\":\"5c0f2e87e225e0de\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/fnv1a.js\":\"481aaaf4aff7fba1\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/formatBytes.js\":\"47cfbfdf0708be86\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/fuzzyRank.js\":\"78fef469bd83f10c\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/idbKeyedStore.js\":\"71150dd18145a98e\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/idleCallbackPolyfill.js\":\"d282016d9c8d2dba\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/keyboardAwareScroll.js\":\"4a6c524ccc26e07b\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/keyboardViewport.js\":\"33e5230877d9689b\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/lastWorkspace.js\":\"4dcc35992dbd3213\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/layoutColumns.js\":\"f40933b02539ebf2\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/layoutSessionDom.js\":\"7b48905bf2de107b\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/layoutSessionId.js\":\"d323ea6a7b97d378\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/linkClickGestures.js\":\"8e41f2854b49124a\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/linkTargetAutocomplete.js\":\"85c49b02252fd5a8\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/localDbCorruption.js\":\"914b735ff215c1fc\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/localDbRecovery.js\":\"7939171c8b260fbf\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/markdownParser.js\":\"284ed6135f042418\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/memoize.js\":\"d06a4ea38a9ae8ba\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/nameFieldCommit.js\":\"79b75505f9b13c8e\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/nameList.js\":\"3fe91583ee051256\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/navigation.js\":\"f0f13d3eec736b9d\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/omnilinerNamespace.js\":\"31fc6f33ac9a51f9\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/opfsPageScan.js\":\"681733f20f3295ab\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/panelClearance.js\":\"7454661b48d6615f\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/panelHistory.js\":\"3bc10312a123b111\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/panelLanes.js\":\"fe0f4a79a0a2e3f6\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/panelLayoutProjection.js\":\"4a3ea9e3d51aa841\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/panelScrollAnchor.js\":\"24efeedb5fae0bec\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/panelUrlFlags.js\":\"ce7b704f1b45bdfb\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/platform.js\":\"44fac1f3e59f12ed\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/pluralize.js\":\"eedb6fc0bc8243f3\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/propertyCreation.js\":\"ceca3dccb4b16c97\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/propertyNavigation.js\":\"cb8201e9c495f651\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/propertyValueContext.js\":\"f5e7fd9ca8e2b25f\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/react.js\":\"fb6afcc1a126a606\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/relativeDate.js\":\"542dd94d69dda8f3\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/relativeTime.js\":\"b09314efecca40b7\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/renderScope.js\":\"c8dfff2b5d4cd469\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/resolvedThenable.js\":\"c5f066506f8004ed\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/routing.js\":\"f5ac2862d234c7de\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/safeMode.js\":\"a1cee46043e5916b\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/scheduleIdle.js\":\"b31270f6c846c371\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/screenWakeLock.js\":\"16d33a8a3e2e053e\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/selection.js\":\"df98eaf868fdd0f2\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/softKeyboardGrab.js\":\"27ee856ff616bf23\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/startupTimeline.js\":\"3929f0798766a584\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/state.js\":\"d52518fb0de59780\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/string.js\":\"ffa96fa687d79de6\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/surfaceZoom.js\":\"979147049c431b0d\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/time.js\":\"b83918af0c75600b\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/toast.js\":\"5000e3a7249095f1\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/toggleStore.js\":\"98c33c46454b9d06\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/untilStopped.js\":\"85256387edb63342\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/userActivity.js\":\"a00c62b8c67883e1\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/viewTransition.js\":\"ebfd35e5c4206acd\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/viewport.js\":\"48577699695abaa6\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/webLock.js\":\"97c4c444faf57809\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/workspaceRecovery.js\":\"37827e2db3d07ea1\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/workspaceSnapshotStore.js\":\"7b2cf2b3ee3045cd\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-compiler-runtime.js\":\"8d762c2660760538\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-dom-client.js\":\"b0d673914a1e8999\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-dom-server-edge.js\":\"82ed8282a3ae1ec6\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-dom-server.js\":\"8f4ca8e98dcf6c76\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-dom-static-edge.js\":\"fbffe995a570c70b\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-dom-static.js\":\"3350fe04ae615c52\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-dom-test-utils.js\":\"60612f8e8a899340\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-dom.js\":\"dc27592987c3a4c8\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-jsx-runtime.js\":\"75b722213c806d5a\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react.js\":\"0446678763c2fe69\",\"/knowledge-medium/pr-preview/pr-1950/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1950/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1950/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

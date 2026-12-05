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
		buildId: "3ad8fe722b5a-36950e34",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1950/\":\"8076b49e8175bdb7\",\"/knowledge-medium/pr-preview/pr-1950/index.html\":\"8076b49e8175bdb7\",\"/knowledge-medium/pr-preview/pr-1950/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1950/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1950/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1950/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1950/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1950/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1950/app.css\":\"aecd838431901431\",\"/knowledge-medium/pr-preview/pr-1950/assets/FacadeVFS-CUXUAFsG.js\":\"eb7445809c28a0df\",\"/knowledge-medium/pr-preview/pr-1950/assets/OPFSCoopSyncVFS-yjWXmPHB.js\":\"82e5871aff62c7ed\",\"/knowledge-medium/pr-preview/pr-1950/assets/OPFSWriteAheadVFS-B46n1nJP.js\":\"d1affb1ed5b91b28\",\"/knowledge-medium/pr-preview/pr-1950/assets/wa-sqlite-CXY0NXe5.js\":\"6c44f64ae2fdf808\",\"/knowledge-medium/pr-preview/pr-1950/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1950/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1950/assets/wa-sqlite-async-BhlLIXtk.js\":\"79dedc5941be1117\",\"/knowledge-medium/pr-preview/pr-1950/assets/worker-CoiQRyaB.js\":\"8d7b9a088fd89aa1\",\"/knowledge-medium/pr-preview/pr-1950/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1950/chunks/app-Co9t9bNx.js\":\"eba8a18e2434bd1b\",\"/knowledge-medium/pr-preview/pr-1950/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1950/index.js\":\"ddd46ccbb650e103\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1950/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1950/assets/AccessHandlePoolVFS-aQ0wA_Ow.js\":\"563a3bab5c1cabc2\",\"/knowledge-medium/pr-preview/pr-1950/assets/IDBBatchAtomicVFS-BhQ8FWqb.js\":\"b2eb13c972e29c81\",\"/knowledge-medium/pr-preview/pr-1950/assets/MemoryVFS-D8U3JmZG.js\":\"4df2771d07f0ba9b\",\"/knowledge-medium/pr-preview/pr-1950/assets/SimpleOpfsFileSystem-DvOyFAyR.js\":\"800f3a80e82d0b18\",\"/knowledge-medium/pr-preview/pr-1950/assets/mc-wa-sqlite-C-_8skxN.js\":\"861b9898d9e40e49\",\"/knowledge-medium/pr-preview/pr-1950/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1950/assets/mc-wa-sqlite-async-CWWljW9y.js\":\"1a11fc704e06367b\",\"/knowledge-medium/pr-preview/pr-1950/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1950/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1950/chunks/AccessHandlePoolVFS-Kr-OVsXP.js\":\"c18031df09ffd15b\",\"/knowledge-medium/pr-preview/pr-1950/chunks/FacadeVFS-BtAlxfbL.js\":\"62ee226305fca8be\",\"/knowledge-medium/pr-preview/pr-1950/chunks/IDBBatchAtomicVFS-CZdMsaUB.js\":\"d0bea4631f1c4ff9\",\"/knowledge-medium/pr-preview/pr-1950/chunks/MemoryVFS-9L42OuxD.js\":\"ff6498484d4d89c8\",\"/knowledge-medium/pr-preview/pr-1950/chunks/OPFSCoopSyncVFS-DH92HiJa.js\":\"035c29ff29ee5a69\",\"/knowledge-medium/pr-preview/pr-1950/chunks/OPFSWriteAheadVFS-0Te78SD4.js\":\"08b1b49fba0cb2c4\",\"/knowledge-medium/pr-preview/pr-1950/chunks/Preview-B3oI5VxJ.js\":\"cdd374f728fe8836\",\"/knowledge-medium/pr-preview/pr-1950/chunks/SimpleOpfsFileSystem-B1TAIU4e.js\":\"600f8fd8225ac64f\",\"/knowledge-medium/pr-preview/pr-1950/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1950/chunks/card-efWdvXeo.js\":\"96a1e54bb0f0807f\",\"/knowledge-medium/pr-preview/pr-1950/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1950/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1950/chunks/dist-BFnkb6ty.js\":\"34304cf204d5118d\",\"/knowledge-medium/pr-preview/pr-1950/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1950/chunks/freezeExtensionImports-B9mfY8bK.js\":\"c39449922cc1867e\",\"/knowledge-medium/pr-preview/pr-1950/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1950/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1950/chunks/mc-wa-sqlite-C8P3_PU5.js\":\"1287b6bcc3ba7994\",\"/knowledge-medium/pr-preview/pr-1950/chunks/mc-wa-sqlite-async-CyIZqmAl.js\":\"fd8c41aaa6154421\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react--ML2W8Y6.js\":\"00a2d5710e90d688\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-2HYEkZZg.js\":\"43a160689c45e733\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-B_nQY9v5.js\":\"c8c455a75ed0f1bf\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-BaBz2-la.js\":\"8623cec2e96bf53f\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-CKQWZav_.js\":\"7aa45986ae72cb8a\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-CU6lLuNa.js\":\"13b47d998c10b17a\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-CpS0NpzD.js\":\"6e56e72b37d13587\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-dom-server-legacy.browser.production-DLc0d6dW.js\":\"6948595216298add\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-dom-server.browser.production-Ddvc8txt.js\":\"953d9bcb07bfbc21\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-dom-server.edge.production-ZUUXGP_m.js\":\"e4939c7c819492eb\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-gBJyrucv.js\":\"c4ab0be4b11e5fdf\",\"/knowledge-medium/pr-preview/pr-1950/chunks/server.browser-Dv7pyh8h.js\":\"658f578dc15de036\",\"/knowledge-medium/pr-preview/pr-1950/chunks/textarea-B_Svirsx.js\":\"fbbb1be6699bf15a\",\"/knowledge-medium/pr-preview/pr-1950/chunks/ui-xW36xi4-.js\":\"c77ade5ce5f28042\",\"/knowledge-medium/pr-preview/pr-1950/chunks/wa-sqlite-Blsmphe8.js\":\"cace7f7f6098255c\",\"/knowledge-medium/pr-preview/pr-1950/chunks/wa-sqlite-async-abzBbAFE.js\":\"3f5aae0bc08ab54e\",\"/knowledge-medium/pr-preview/pr-1950/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1950/extension-utilities.css\":\"be3ad3b7890ad79c\",\"/knowledge-medium/pr-preview/pr-1950/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1950/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1950/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1950/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1950/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1950/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1950/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1950/src/App.js\":\"b69137ebec2db997\",\"/knowledge-medium/pr-preview/pr-1950/src/appUpdate.js\":\"90c04cd49552facf\",\"/knowledge-medium/pr-preview/pr-1950/src/appVersion.js\":\"2e644214a5a1fff4\",\"/knowledge-medium/pr-preview/pr-1950/src/bootstrap/initialLayout.js\":\"2fc0a144290a54bf\",\"/knowledge-medium/pr-preview/pr-1950/src/bootstrap/openWorkspaceData.js\":\"408a85ca458d6548\",\"/knowledge-medium/pr-preview/pr-1950/src/bootstrap/resolveWorkspace.js\":\"bbdc81840937f57f\",\"/knowledge-medium/pr-preview/pr-1950/src/bootstrap/workspaceBootstrap.js\":\"1df57c7c6f8ff8c0\",\"/knowledge-medium/pr-preview/pr-1950/src/components/BlockComponent.js\":\"fed971d652351545\",\"/knowledge-medium/pr-preview/pr-1950/src/components/BlockCrumbs.js\":\"e8e3e8e2ff71e432\",\"/knowledge-medium/pr-preview/pr-1950/src/components/BlockEditor.js\":\"9e15d171e544d804\",\"/knowledge-medium/pr-preview/pr-1950/src/components/BlockLoadingPlaceholder.js\":\"0a9bf0a8aff29347\",\"/knowledge-medium/pr-preview/pr-1950/src/components/BlockProperties.js\":\"9ca53414788a1ee4\",\"/knowledge-medium/pr-preview/pr-1950/src/components/BlockSearchPicker.js\":\"26cddc39e1ade820\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ConfirmBulkDeleteDialog.js\":\"d97e8b8e3ef11cd0\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ConsentDialog.js\":\"9abc141610a92a21\",\"/knowledge-medium/pr-preview/pr-1950/src/components/DividerHandle.js\":\"95ff4cf509d48393\",\"/knowledge-medium/pr-preview/pr-1950/src/components/DraftEditor.js\":\"2ba5de60a2de8cbf\",\"/knowledge-medium/pr-preview/pr-1950/src/components/GutterPill.js\":\"b0fcdb91157c4e26\",\"/knowledge-medium/pr-preview/pr-1950/src/components/Header.js\":\"317c649403f45499\",\"/knowledge-medium/pr-preview/pr-1950/src/components/LazyBlockComponent.js\":\"d44cf8b2c4db8ef6\",\"/knowledge-medium/pr-preview/pr-1950/src/components/Login.js\":\"234fffe183248d53\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ZoomableSurface.js\":\"fe11cc96919e54af\",\"/knowledge-medium/pr-preview/pr-1950/src/components/editModeKeepalive.js\":\"995bfddfb2cf6a74\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyDisplay/PropertyDisplayScope.js\":\"91030798102670ab\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"e35fb307d7cfe7bc\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/RefPropertyEditor.js\":\"e24c3a27504f7b2d\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/RefTargetTypePicker.js\":\"979b94e11f93afca\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/SelectPropertyEditor.js\":\"f7f61bab62fb9c00\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/TypesPropertyEditor.js\":\"7d298a7d295c6b7c\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/defaults.js\":\"b20eb375c71b0166\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/kernelValuePresets.js\":\"ff14258a6002df97\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/selectablePresets.js\":\"862491f830f4de5a\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/typesPropertyUi.js\":\"085d211bdb2f13d7\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/AddPropertyForm.js\":\"a71e86169bc3cf26\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/PropertyPicker.js\":\"9133073e1a4b4799\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/PropertyRow.js\":\"b5386594cdb5b8d5\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/Rows.js\":\"771439c0e171fe59\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/actions.js\":\"028f48fc4ba33867\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/declarationOnly.js\":\"2334066a895dc4e1\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/layout.js\":\"8c0323b8dfea9c12\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/model.js\":\"63c94fdbab9178b5\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/shapeUi.js\":\"62570ebd95725f92\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/shapes.js\":\"3cc0c3086755f9b4\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/usePropertyEditingActivation.js\":\"2a787da585c4110a\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/visibility.js\":\"125bf5ef1e4301f8\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanelSections.js\":\"5dd84fe2ed3f92b7\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/BlockEmbed.js\":\"3249d749ec0432e0\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/BlockLink.js\":\"ecbcfb053a1bf869\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/BlockRef.js\":\"544fca83b92b43cb\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/CompactReferenceLink.js\":\"5461ea053cb8b86e\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/ReferenceLink.js\":\"2a73d4f0cc5e188c\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/cycleGuard.js\":\"7a6ab7d68c19fba4\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/cycleGuardContext.js\":\"d28cf925112eeb38\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/linkInteraction.js\":\"739f6299d61ba255\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/referenceLayout.js\":\"2667e0a602bb3087\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/useBlockRefAncestors.js\":\"34cdfb5954b8cb17\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/BlockGutter.js\":\"96f07d34ed234244\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/BlockInfoDialog.js\":\"b6bb9d428255b06a\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/BlockReadText.js\":\"8d1f98634d9e813f\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/BlockTypeBlockRenderer.js\":\"e99bc96088fa7e16\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/BulletHoverCard.js\":\"83ac084a3e3cff2e\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/CodeMirrorContentRenderer.js\":\"8d7aeef7ab805cc1\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"dec02e21689b6292\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/ColumnResizeHandles.js\":\"37cbb2fa533174eb\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"6c59f043fc5697b8\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/DefaultBlockRenderer.js\":\"9fa71a7cba55aa53\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/LayoutRenderer.js\":\"f62b592509b90c13\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/MarkdownContentRenderer.js\":\"f778b3bc54df74a0\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/MissingDataRenderer.js\":\"6e2c40efe4834078\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/PanelRenderer.js\":\"2c4d4211f17b022d\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/PropertySchemaBlockRenderer.js\":\"80d8dd9a07a2c00e\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/TopLevelRenderer.js\":\"11ea9f936d560415\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/blockGutterMode.js\":\"cf923e65012e39ba\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/blockTitleText.js\":\"bffaf420d767db8d\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/layoutRootContext.js\":\"04aecb648bfcb6d2\",\"/knowledge-medium/pr-preview/pr-1950/src/components/typeChip/TypeChip.js\":\"deeb51a792006f3e\",\"/knowledge-medium/pr-preview/pr-1950/src/components/typeChip/chipStyle.js\":\"7d656d81f7e090ba\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/anchored-floating.js\":\"182784757f2cb74f\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/button.js\":\"f3036c1d983e9a57\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/card.js\":\"b4228d795dddff67\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/checkbox.js\":\"bcd08a0528ed7d72\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/collapsible.js\":\"b3a73a37638b7e7e\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/command.js\":\"637b26c95f116804\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/context-menu.js\":\"548936200b93c844\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/dialog.js\":\"38ac69ad94bb91c3\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/dropdown-menu.js\":\"bed75c7f0be4b2b3\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/floating-listbox.js\":\"b7ee995c822cd608\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/index.js\":\"c4b978c5d9e90117\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/input.js\":\"c04446a1c9d88504\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/kbd.js\":\"52658fe8bb061ce7\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/label.js\":\"b9b9a30820937668\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/textarea.js\":\"5c5b1d8c9da3894c\",\"/knowledge-medium/pr-preview/pr-1950/src/components/useEditModeYieldKeepalive.js\":\"474049b469251c0f\",\"/knowledge-medium/pr-preview/pr-1950/src/components/util/BootFallback.js\":\"8d0ee04447fecf85\",\"/knowledge-medium/pr-preview/pr-1950/src/components/util/FocusedRowLazyMount.js\":\"030353c19daf780a\",\"/knowledge-medium/pr-preview/pr-1950/src/components/util/LazyViewportMount.js\":\"eea4b171e33cf4f3\",\"/knowledge-medium/pr-preview/pr-1950/src/components/util/LocalDbCorruptionFallback.js\":\"9767e76be2d5b139\",\"/knowledge-medium/pr-preview/pr-1950/src/components/util/error.js\":\"7a0762d825dd52d9\",\"/knowledge-medium/pr-preview/pr-1950/src/components/util/lazyMountRegistry.js\":\"50b6a0d806559e19\",\"/knowledge-medium/pr-preview/pr-1950/src/components/util/suspense.js\":\"a216d356f6d7c581\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/CreateWorkspaceDialog.js\":\"092dc994e13c482c\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/PendingInvitations.js\":\"17f2c56998defdb0\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/SyncProgress.js\":\"8d6f20e8ecd85944\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/UnlockProgress.js\":\"13c7959e65111875\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/WorkspaceKeyGate.js\":\"759a7a0d7cde42b9\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/WorkspaceSettingsDialog.js\":\"974c5fa9f5484e8d\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/WorkspaceSwitcher.js\":\"be046d6ea3fcb99a\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/WorkspaceSyncGate.js\":\"634cf15a291d5e25\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/ConversionFlow.js\":\"5042a7e5905a95e0\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/ConversionFlowHost.js\":\"61d3b95136f74403\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/EncryptionSection.js\":\"f16c0a291c4460d4\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/attachmentPrompts.js\":\"259f9c8d501533ae\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/bundleFolderPrompts.js\":\"6db20f4bf1fe9b64\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/conversionFlowDeps.js\":\"6f29c0c4d9ba4d0b\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/conversionFlowStore.js\":\"03dedd6920dc035e\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/flowUi.js\":\"3825dc91247e21d1\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/useConversionRun.js\":\"d634f919330c3746\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/keyUi.js\":\"538b825a0a116d22\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/useCloseOnKeyLoss.js\":\"7c49e11e1e8d00f7\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/useCloseOnServerE2ee.js\":\"8d03c2c3d9e9461f\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/workspaceUnlocked.js\":\"365f5d39ec8a2aed\",\"/knowledge-medium/pr-preview/pr-1950/src/context/backgroundSubtree.js\":\"b01a9fe38d17fc6a\",\"/knowledge-medium/pr-preview/pr-1950/src/context/block.js\":\"8159b7a694c4620f\",\"/knowledge-medium/pr-preview/pr-1950/src/context/layoutWsContext.js\":\"2df16e8ab888e295\",\"/knowledge-medium/pr-preview/pr-1950/src/context/propertyDisplay.js\":\"ee8a060dd92abe61\",\"/knowledge-medium/pr-preview/pr-1950/src/context/repo.js\":\"0e9992c5a2435c40\",\"/knowledge-medium/pr-preview/pr-1950/src/data/aliasClaim.js\":\"f0a1c0b20da76d16\",\"/knowledge-medium/pr-preview/pr-1950/src/data/aliasSeatNamespace.js\":\"754417d0e34aaf61\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/blockData.js\":\"839b3d760307b986\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/blockType.js\":\"ff7cf004c4569453\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/changeScope.js\":\"2f6792e9c39e41f3\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/codecs.js\":\"69a600eba1f55089\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/derivedData.js\":\"00bd94af77b12e2f\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/errors.js\":\"3b835f41671c6d64\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/events.js\":\"7b8b0b61e45c23e5\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/handle.js\":\"059ef16cba159abb\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/index.js\":\"b579ee5d5b7c4050\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/mutator.js\":\"2f40dd7bcb1de0ab\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/processor.js\":\"e4e54d572a95167b\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/propertySchema.js\":\"5b25a565b401ed47\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/query.js\":\"917eb757ab3bad12\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/sameTxProcessor.js\":\"c0c3381ba99d6361\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/schema.js\":\"059ef16cba159abb\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/tx.js\":\"059ef16cba159abb\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/typedBlockQuery.js\":\"8fa743a881827109\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/user.js\":\"48da9efaa59cf83c\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/valuePresetCore.js\":\"c35aea5707449cff\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/valuePresets.js\":\"34f00760a242abaf\",\"/knowledge-medium/pr-preview/pr-1950/src/data/attachmentCleanerIOVerb.js\":\"dad79552bd64d2f8\",\"/knowledge-medium/pr-preview/pr-1950/src/data/block.js\":\"fe842519f618f475\",\"/knowledge-medium/pr-preview/pr-1950/src/data/blockCache.js\":\"f7a80641a7ab0f3e\",\"/knowledge-medium/pr-preview/pr-1950/src/data/blockId.js\":\"babfa67275dcc9c5\",\"/knowledge-medium/pr-preview/pr-1950/src/data/blockLiveness.js\":\"b21041f5364886e6\",\"/knowledge-medium/pr-preview/pr-1950/src/data/blockMerge.js\":\"6d047f15abe4b6ca\",\"/knowledge-medium/pr-preview/pr-1950/src/data/blockSchema.js\":\"8871a7944ba88229\",\"/knowledge-medium/pr-preview/pr-1950/src/data/blockTypeLookup.js\":\"b77ab6031c66a5cc\",\"/knowledge-medium/pr-preview/pr-1950/src/data/blockTypes.js\":\"318ce1c17e9b8e09\",\"/knowledge-medium/pr-preview/pr-1950/src/data/childrenView.js\":\"68971e8e4e5b5334\",\"/knowledge-medium/pr-preview/pr-1950/src/data/clientContext.js\":\"f07c4dcc3f335faa\",\"/knowledge-medium/pr-preview/pr-1950/src/data/dbFileSiblings.js\":\"9f914314cf3e7833\",\"/knowledge-medium/pr-preview/pr-1950/src/data/definitionSeeds.js\":\"eea5d33c9c4536e8\",\"/knowledge-medium/pr-preview/pr-1950/src/data/derivedIds.js\":\"56b9c4336d8af7e1\",\"/knowledge-medium/pr-preview/pr-1950/src/data/drawnSubtree.js\":\"5b3da1378453a67f\",\"/knowledge-medium/pr-preview/pr-1950/src/data/facetBridge.js\":\"a50d00f6a65acc86\",\"/knowledge-medium/pr-preview/pr-1950/src/data/facets.js\":\"50236f1e20a8587e\",\"/knowledge-medium/pr-preview/pr-1950/src/data/globalState.js\":\"18b7add8c30f5d24\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/aliasClaimRederiveProcessor.js\":\"3aec88328c7b2d17\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/ancestorBatch.js\":\"af6e7046dd0a3568\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/blockTypeTypeifyProcessor.js\":\"5901b5dc0963d0e1\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/clientSchema.js\":\"e18b45a4cf30042a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/commitPipeline.js\":\"fe61880376dd37eb\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/devAssertions.js\":\"36add5f0e7e936e8\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/firstSync.js\":\"ad046e48b9341320\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/freshInitialLoad.js\":\"57d60d3607f24660\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/graphBackfillClaim.js\":\"3a269951514e7943\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/handleStore.js\":\"a3787f8aba74a9e4\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/idleMarkerJobs.js\":\"454af66771932776\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/initialDownload.js\":\"276c5f266434e0f5\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/initializeClientDatabase.js\":\"dfab7c17f28e26d2\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/jsonCanonical.js\":\"076286c140817d37\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/kernelInvalidation.js\":\"b18f01db8b06c1f7\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/kernelProcessors.js\":\"aee3e7aa932798fc\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/kernelQueries.js\":\"31b72c71b9a6b4b2\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/mergeTypeMembershipProcessor.js\":\"cff3c173114b7c9f\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/normalizeReferencesProcessor.js\":\"74c0ccdca3d43382\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/poolInstrumentation.js\":\"3b36256f1c27bdbd\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/processorRunner.js\":\"c66760847cf94339\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyCellBackfill.js\":\"4e1bcd3b7d925420\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyChildMint.js\":\"c86a04f2fe4bf1d1\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyChildrenProcessor.js\":\"be5eb3cac8a2860f\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyDefinitionChangeProcessor.js\":\"54fd259ec13e00fc\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyDefinitionSynthesis.js\":\"f3dd1510bba9c44c\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyEditRefusal.js\":\"5e4e226636b58cd7\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyKeyScan.js\":\"5bb59e9f8bc6cd1e\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertySchemaResolution.js\":\"935df35e5c462813\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyValueEdits.js\":\"d2b67fa0e9281991\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/raiseProtocol.js\":\"89bcd0de62cb6290\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/readBatch.js\":\"31d9491c645490da\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/readerCatchUp.js\":\"116fc0ef43709e23\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/refProjection.js\":\"3b0b90ee900824fb\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/referenceTargetLookups.js\":\"1d42afff15730758\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/referenceTargetProcessor.js\":\"5a78f672362cce6b\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/replayMerge.js\":\"cdae1ec2c734a60c\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/sqlBinds.js\":\"e6b02e43f28d8889\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"d8992441aa7f5673\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/syncObserver/arrivalProcessors.js\":\"976bc9137d8523c6\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/syncObserver/invalidate.js\":\"9cb54e53ac2a2630\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/syncObserver/materialize.js\":\"1098875191ec515b\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/syncObserver/observer.js\":\"b659487a2aa9f92d\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/syncObserver/reconcile.js\":\"686e392562c1a228\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/timingMetrics.js\":\"057b1b7c9e0d9074\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/treeQueries.js\":\"a72ace1861d57f50\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/txEngine.js\":\"26640ef71dfba639\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/txSnapshots.js\":\"3f02dd109b2adcc0\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/typedBlockQuery.js\":\"1bbbf3e3b6133315\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/undoManager.js\":\"136cc7f3eb815d9c\",\"/knowledge-medium/pr-preview/pr-1950/src/data/invalidation.js\":\"3bd5d3d9d2e7b536\",\"/knowledge-medium/pr-preview/pr-1950/src/data/kernelDataExtension.js\":\"5d11adf4dc6699cb\",\"/knowledge-medium/pr-preview/pr-1950/src/data/kernelPage.js\":\"dd544e004e590f72\",\"/knowledge-medium/pr-preview/pr-1950/src/data/kernelValuePresetCores.js\":\"c563c46811ddca69\",\"/knowledge-medium/pr-preview/pr-1950/src/data/localDbCorruptionSignal.js\":\"7d8a7deac9091220\",\"/knowledge-medium/pr-preview/pr-1950/src/data/localDbStorage.js\":\"976de32066545ef5\",\"/knowledge-medium/pr-preview/pr-1950/src/data/localDbVfs.js\":\"f861b15c4162ae01\",\"/knowledge-medium/pr-preview/pr-1950/src/data/localSchema.js\":\"9a5c45300a5f2d14\",\"/knowledge-medium/pr-preview/pr-1950/src/data/maintenance.js\":\"c96e499f53cdb8e7\",\"/knowledge-medium/pr-preview/pr-1950/src/data/mergeProperties.js\":\"47e21ac5a1b42cc8\",\"/knowledge-medium/pr-preview/pr-1950/src/data/metricsConsoleHook.js\":\"6542acceff045934\",\"/knowledge-medium/pr-preview/pr-1950/src/data/migrationsPage.js\":\"b1dad1105b4398e2\",\"/knowledge-medium/pr-preview/pr-1950/src/data/mutators.js\":\"4c965ffbd778f3d5\",\"/knowledge-medium/pr-preview/pr-1950/src/data/orderKey.js\":\"2bbd780275f03512\",\"/knowledge-medium/pr-preview/pr-1950/src/data/orderKeyPlacement.js\":\"b1fec3c7dc4d3096\",\"/knowledge-medium/pr-preview/pr-1950/src/data/outlineSurface.js\":\"fc9f21ed91a04873\",\"/knowledge-medium/pr-preview/pr-1950/src/data/pendingEditorContent.js\":\"3c22b530bc03d4d7\",\"/knowledge-medium/pr-preview/pr-1950/src/data/pendingUploadsSql.js\":\"885edfe045b4e86f\",\"/knowledge-medium/pr-preview/pr-1950/src/data/pluginStateExtensions.js\":\"d9d8be25824a2696\",\"/knowledge-medium/pr-preview/pr-1950/src/data/powerSyncLogger.js\":\"606416d72553c0c9\",\"/knowledge-medium/pr-preview/pr-1950/src/data/projectorRuntime.js\":\"b77369b268bdde54\",\"/knowledge-medium/pr-preview/pr-1950/src/data/properties.js\":\"f81576c4d0a75cb8\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertiesPage.js\":\"d5b067d8be48d0f6\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertyChildren.js\":\"3dcb19eb6e5e02ee\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertyDefinitionFanout.js\":\"b983f62b7dd28d3a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertyDefinitionMetadata.js\":\"82d303956cd9830d\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertyDefinitionRegistry.js\":\"7a4155943e5ccca5\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertyDisplayMode.js\":\"6166e4e43edcecbd\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertyRowCreation.js\":\"fe1f4b84a4077ee3\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertySchemaCreation.js\":\"782c17b315dd88e4\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertySeeds.js\":\"c89d0c290f12a34f\",\"/knowledge-medium/pr-preview/pr-1950/src/data/recentsPage.js\":\"9572eec10750a447\",\"/knowledge-medium/pr-preview/pr-1950/src/data/refTargetComparableProperty.js\":\"64f65a1bf626ac22\",\"/knowledge-medium/pr-preview/pr-1950/src/data/referenceBlock.js\":\"5364db8a57ed3853\",\"/knowledge-medium/pr-preview/pr-1950/src/data/rejectedUploads.js\":\"38322492c0a73fca\",\"/knowledge-medium/pr-preview/pr-1950/src/data/releasePowerSyncConnection.js\":\"1e44ac1923b9a3d1\",\"/knowledge-medium/pr-preview/pr-1950/src/data/repo.js\":\"74f6b014006a8c16\",\"/knowledge-medium/pr-preview/pr-1950/src/data/repoProvider.js\":\"6afeececd87bbc94\",\"/knowledge-medium/pr-preview/pr-1950/src/data/rowProperty.js\":\"e3b75606964011f0\",\"/knowledge-medium/pr-preview/pr-1950/src/data/searchFilter.js\":\"d4049dd39206cadd\",\"/knowledge-medium/pr-preview/pr-1950/src/data/seedIdentityLedger.js\":\"e0c742cba466da9a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/stateBlocks.js\":\"3e9771a28bd91836\",\"/knowledge-medium/pr-preview/pr-1950/src/data/structuralEditPolicy.js\":\"d282d99a0f0863c4\",\"/knowledge-medium/pr-preview/pr-1950/src/data/structuralInsert.js\":\"073ebb2940c5c05f\",\"/knowledge-medium/pr-preview/pr-1950/src/data/subtreeDelete.js\":\"6b2aa152bedc1a5f\",\"/knowledge-medium/pr-preview/pr-1950/src/data/syncStreamLock.js\":\"1d4fb80d3503556b\",\"/knowledge-medium/pr-preview/pr-1950/src/data/syncedTableSqlRecognizer.js\":\"3872b365c99cf524\",\"/knowledge-medium/pr-preview/pr-1950/src/data/syncedTableWriteGuard.js\":\"1411774e1fb95d3e\",\"/knowledge-medium/pr-preview/pr-1950/src/data/targets.js\":\"8ef0279863de2084\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typeColors.js\":\"ba07db95888c48dd\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typeDefinitionMetadata.js\":\"a9daabb0ac1d2c2d\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typeDefinitionRegistry.js\":\"b0240332b233179c\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typeExtraction.js\":\"8a69a0ae84d90d7d\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typeInitialValues.js\":\"52adf75142eac69f\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typePropertyGroups.js\":\"bf4a3c30bbb1299d\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typeSeeds.js\":\"bbab4a140181336f\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typeTagger.js\":\"887802391b08a96d\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typedRecords.js\":\"1d4b76f543e0d61e\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typesPage.js\":\"a385ae56042b113a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/userPrefs.js\":\"371207c86cfe81b2\",\"/knowledge-medium/pr-preview/pr-1950/src/data/userSchemasService.js\":\"8849e9124fa1dad2\",\"/knowledge-medium/pr-preview/pr-1950/src/data/userTypesService.js\":\"80f4ad22b7840417\",\"/knowledge-medium/pr-preview/pr-1950/src/data/valuePresetRegistry.js\":\"61eb99d24b80ba57\",\"/knowledge-medium/pr-preview/pr-1950/src/data/visibleChildren.js\":\"49d898cb72988721\",\"/knowledge-medium/pr-preview/pr-1950/src/data/workspaceConversion.js\":\"baf0a08ea492ce44\",\"/knowledge-medium/pr-preview/pr-1950/src/data/workspaceFirstSync.js\":\"ebd9954712fb7df0\",\"/knowledge-medium/pr-preview/pr-1950/src/data/workspaceIdNamespace.js\":\"32a6617e09be937e\",\"/knowledge-medium/pr-preview/pr-1950/src/data/workspaceSchema.js\":\"e49145f4c4b058b9\",\"/knowledge-medium/pr-preview/pr-1950/src/data/workspaces.js\":\"1908580eed1f09c0\",\"/knowledge-medium/pr-preview/pr-1950/src/data/writeAheadLog.js\":\"a867bc66a694fd83\",\"/knowledge-medium/pr-preview/pr-1950/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/BlockPasteShellDecorator.js\":\"f77ddc19808aed00\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/atTrigger.js\":\"40316ed7cff65e25\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/autocomplete.js\":\"4e6508f9a12da112\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/codeMirrorExtensions.js\":\"50fe7e76f795a368\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/contentFlush.js\":\"c5cfb3e1ca5f3f2c\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/defaultInteractions.js\":\"0158e825b2cbffc8\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/editSettleSignal.js\":\"6008b23ca739f69b\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/insertImage.js\":\"06802026eb9a0452\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/referenceCompletionRange.js\":\"9a4a829729a59470\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/referenceTargetTypes.js\":\"287bffd584c4b987\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/syntaxContext.js\":\"5d0b856485b01540\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/triggerMatch.js\":\"bb416a39933c3f99\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/AppRuntimeProvider.js\":\"d139bd312b111b13\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/BlockFocusShellDecorator.js\":\"fe7ea52e0210415e\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/ExtensionRenderBoundary.js\":\"3c66af91a0c793e7\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/PanelContentRecovery.js\":\"27f126ed397594b0\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/apiCatalog.js\":\"1c798903b3cc99ea\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/appRuntimeController.js\":\"00c6f00c176a021e\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/approveExtensionHere.js\":\"c3a48c9f7f074f4e\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/armedCutAppMount.js\":\"c17140bd5cbc407c\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/batchableKeyedStore.js\":\"9b50ce6ddbaec8e9\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/blockInteraction.js\":\"f593261551c4b6ae\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/blockSelectionAction.js\":\"1ea33210bf791555\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/buildApprovalRecord.js\":\"09c792fdb8564aa7\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/compileExtensionModule.js\":\"496c2687b160dec7\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/compiledModuleCache.js\":\"80e21337615b3a07\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/confirmExtensionApproval.js\":\"e0ea7181636a1dc1\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/continuousGestures.js\":\"898dcdd96ff36a4f\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/core.js\":\"e3accfa7979a99dd\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/defaultRenderers.js\":\"a9fd4c13e41f2206\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/definitionFanoutAppMount.js\":\"12d7f08ff18b49ba\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/dialogAppMount.js\":\"395639c0f3fe1e00\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/dynamicExtensionSeeds.js\":\"9ca997bb90187c12\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/dynamicExtensions.js\":\"4bff8f647546f7a5\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/exampleExtensions.js\":\"d5e34dcfd157fe49\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/extensionApprovalStatus.js\":\"24e2737970065a44\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/extensionImportPolicy.js\":\"c87d62e42b4b39c3\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/extensionLoadErrorToast.js\":\"03d9c102da0737c4\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/extensionLoadErrors.js\":\"69ac14feede7633f\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/extensionLookup.js\":\"6e14b4624ad60a5b\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/extensionToggles.js\":\"8744280325c27838\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/extensionUtilitiesCss.js\":\"4489bd3f38eaffc1\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/kernelPageDeletionGuard.js\":\"3a06599dfb7b2a47\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/liveRuntime.js\":\"7a706d3f8dfe5cf4\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/normalizeExtensionSource.js\":\"4cead18583665a1d\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/openExtensionsSettings.js\":\"dca2c4231e401089\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/overridesCache.js\":\"039aa9be25e45a07\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/pluginIds.js\":\"2387302182036ce7\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/processorRejectionToast.js\":\"26f4c61b0e0f71f1\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/runtimeActions.js\":\"5df89beaa3c49653\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/runtimeContext.js\":\"760a496d837b4bea\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/staticAppExtensions.js\":\"6a8e946966d1cd44\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/staticDataExtensions.js\":\"dcb7c235a8999737\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/toastAppMount.js\":\"0f6a10a2ccbbf919\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/transpileExtension.js\":\"52c95653753ddcee\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/useOverrides.js\":\"2507511310002541\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/useShortcutSurfaceActivations.js\":\"7941203667d36dcf\",\"/knowledge-medium/pr-preview/pr-1950/src/facets/discoverToggleTree.js\":\"d3fc5e2815e00c1d\",\"/knowledge-medium/pr-preview/pr-1950/src/facets/facet.js\":\"5cac85cc05251924\",\"/knowledge-medium/pr-preview/pr-1950/src/facets/resolveAppRuntime.js\":\"08925c7082c5158b\",\"/knowledge-medium/pr-preview/pr-1950/src/facets/runtimeEvents.js\":\"1d430ef6aab766b6\",\"/knowledge-medium/pr-preview/pr-1950/src/facets/togglable.js\":\"431b0cdc58f44534\",\"/knowledge-medium/pr-preview/pr-1950/src/facets/variantFacet.js\":\"cc682ab566e64dc8\",\"/knowledge-medium/pr-preview/pr-1950/src/facets/verbFacet.js\":\"0b3a798fe58e7e17\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/block.js\":\"39c72e6ddaed9a21\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/focusedChild.js\":\"6dec8779c4198f94\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/propertySchemas.js\":\"88561d2093362462\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/typeRegistry.js\":\"fd249f2b21b022e3\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useAncestorCrumbs.js\":\"c865a53f2be78953\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useAutocompleteListbox.js\":\"5cf5377ebbda0ad3\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useDebouncedSearch.js\":\"f3d5ef90d58588e7\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useDebouncedValue.js\":\"a86de91776f3b791\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useFacetValue.js\":\"4555b857e5c6ef5e\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useIsFocalRender.js\":\"8e9c20759cd8df13\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useIsReadOnly.js\":\"1248befc8ae82344\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useMaterializeBacklog.js\":\"1037291be3d3fe38\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useMinuteClock.js\":\"b775af90fb052e7b\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/usePanelLayoutProjection.js\":\"cfa68e51f495be9d\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/usePendingInvitations.js\":\"84250d31ac00e186\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useRendererRegistry.js\":\"e52f4ed3210b88d6\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useRetainedFieldRows.js\":\"25b05e56990d4a78\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useWorkspaces.js\":\"76ec77b97d34e9ec\",\"/knowledge-medium/pr-preview/pr-1950/src/lib/utils.js\":\"745ba306b98f8ca3\",\"/knowledge-medium/pr-preview/pr-1950/src/main.js\":\"481572178793fe93\",\"/knowledge-medium/pr-preview/pr-1950/src/markdown/MarkdownImage.js\":\"2371f385c9c9538e\",\"/knowledge-medium/pr-preview/pr-1950/src/markdown/blockSeparators.js\":\"7d1b818e89a2cb33\",\"/knowledge-medium/pr-preview/pr-1950/src/markdown/context.js\":\"4bb1b74bd6f594de\",\"/knowledge-medium/pr-preview/pr-1950/src/markdown/defaultMarkdownExtension.js\":\"968dcdcce0af4cd1\",\"/knowledge-medium/pr-preview/pr-1950/src/markdown/extensions.js\":\"b137621cb1c7c798\",\"/knowledge-medium/pr-preview/pr-1950/src/markdown/renderMarkdownHtml.js\":\"23034ba86b807477\",\"/knowledge-medium/pr-preview/pr-1950/src/minimal-editor.js\":\"793524512aee3d6f\",\"/knowledge-medium/pr-preview/pr-1950/src/paste/armedCut.js\":\"599012b7a3b33707\",\"/knowledge-medium/pr-preview/pr-1950/src/paste/captureMediaVerb.js\":\"69d6dde837b37670\",\"/knowledge-medium/pr-preview/pr-1950/src/paste/clipboard.js\":\"1fd214d0094250d3\",\"/knowledge-medium/pr-preview/pr-1950/src/paste/decision.js\":\"b8ffce525846f86c\",\"/knowledge-medium/pr-preview/pr-1950/src/paste/operations.js\":\"f2386ecba92b7fef\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/account-header/AccountHeaderItem.js\":\"b72bc576d193608c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/account-header/index.js\":\"95400b41159da450\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"cf84d0d865cde1ad\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/askAgent.js\":\"6ba5ddcdc3980954\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/askedStore.js\":\"a1a5e29b25d25209\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"32124c5ae62bdf72\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/chipState.js\":\"71b33b5f4d8bd1a9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/dataExtension.js\":\"6373979910b473fd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/index.js\":\"743002da2d1783a6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"74dfd2c5cabb52b1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/retryAgent.js\":\"851c49a4d19fd2f5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/schema.js\":\"423d1560ff2959b7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/AgentTokensDialog.js\":\"fbdb837cadfe09d3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/BridgePairingDialog.js\":\"489f847955f45aff\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/addMedia.js\":\"9f82a736232a30ba\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/backlinks.js\":\"c958e77cb07c7a77\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/block.js\":\"b181bb776c22dd98\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/context.js\":\"58984e4d40a86161\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/displayIds.js\":\"51b61c110f8e1787\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/index.js\":\"a1216428374aafae\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/outline.js\":\"11e78bcc7534b4f8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/properties.js\":\"0b3d13b28951eff1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/refs.js\":\"37991db8f2baa88e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"4350dcdaa86270fb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/search.js\":\"d7f16a96d8246077\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/shared.js\":\"637e3456bf7cc291\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"d7832fc56c3645bf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/text.js\":\"71a15713f1d32b7b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentWrites.js\":\"997df7f5ef54ab25\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/authoringCatalog.js\":\"d82f46c3aded1fd1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/blockRefTargets.js\":\"235799b3b240b187\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/bridge.js\":\"7f11279c5aadc296\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/bridgeLoop.js\":\"3baa84552250fd88\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/changeHistory.js\":\"6185025247f8f24c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/commands.js\":\"0b73a20d3327de20\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/commentsCommands.js\":\"a10527d1cb9aa9fd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/dataExtension.js\":\"1694797fef5a1b85\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/dataModelGuide.js\":\"a99be63659e0d934\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/dayPropertyInputs.js\":\"223b3b979114faaf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/describeRuntime.js\":\"74fa78b671151b17\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/extensionLint.js\":\"aa8b73c8175757a8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/grainAudit.js\":\"884eea9d154da2c4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/healthCommand.js\":\"ea75470ffad54a81\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/index.js\":\"e3c4a6c8682fa99b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/presetIdentity.js\":\"da860fae3fe2f019\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"22bdbf7d7a06d5b6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/readMedia.js\":\"315c3c5c7cd13fa9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/schema.js\":\"43b95f1b913c5a40\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/serialization.js\":\"9550cceb8848363c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/targets.js\":\"bff6c1ffeb71f01b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/tokens.js\":\"ddac0bb02a57be04\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/watchEvents.js\":\"a2897ecd0f89d228\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/workspaceGuard.js\":\"8692ed30f0388c13\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/writeCommands.js\":\"b463a18726841bf6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/AliasCollisionToast.js\":\"ac3328bb2d28e769\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/DuplicateNameBanner.js\":\"1c0dec99da343753\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/collisionMerge.js\":\"31d1c2845c7e9356\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/dataExtension.js\":\"e30155e48a959863\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/index.js\":\"89c3126ccbc91295\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/mergeCollisionAction.js\":\"5607dd21d18e92a1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/pageStyling.js\":\"0c60b146d5b50079\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/rejectionToast.js\":\"22a2fadb9d77b41e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/syncProcessor.js\":\"ee7a848743b62799\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/actions.js\":\"2aa422fba9432204\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/addComment.js\":\"b81bede74673b7ff\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/anchor.js\":\"f6a25d49db3c11f6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/anchorState.js\":\"139632bfe7f2755d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/commentCard.js\":\"676a8b048ca7bcaa\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/commentLinks.js\":\"aac5348c46c54b15\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/commentMoveActions.js\":\"2992b7c87542a1cf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/commentTargetPicker.js\":\"cb1c04d4f5b4a92d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/confirmThreadDeletion.js\":\"ed4f189732fca8ac\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/container.js\":\"82f50a1d802878bb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/dataExtension.js\":\"164d0b23d3d59186\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/deleteComment.js\":\"55f0c9cb23546470\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/highlights.js\":\"37d0f43bfbba257c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/index.js\":\"9a83ead1dfb265f3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/linkedCommentsPill.js\":\"942393ba3c8770af\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/margin.js\":\"5a0885f1d374a182\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/marginAnchorLinks.js\":\"83f8730480fc02b1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/marginSchema.js\":\"2476969fb615a96f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/newComment.js\":\"12548a61d9887030\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/placement.js\":\"6ca0841138310cbb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/queries.js\":\"c5db0e27e518bf91\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/quotePosition.js\":\"e263fdc9f7e4b55b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/quotedIn.js\":\"277cc11ad8ada634\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/quotedRange.js\":\"285fe8b48b032bb1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/rangeRefs.js\":\"f566c3f4cd971dac\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/readHighlights.js\":\"4e7a79c53a828c9c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/readSelection.js\":\"d8157efbd561f69a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/readSelectionUi.js\":\"d75dc77d460dcb39\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/reanchor.js\":\"704d25984cb44ebf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/schema.js\":\"59aff30e905f9d7f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/scope.js\":\"46999d37762a9c76\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/scopeThreads.js\":\"20e7beb8e360f82c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/splitRetarget.js\":\"dfda5562d595659c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/suggestionCard.js\":\"8409ab4df2f815aa\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/suggestions.js\":\"2fba535a7f20b662\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/summaries.js\":\"ee3bc46b3dc39ea6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/summaryBatch.js\":\"0220d5ec3af7c10e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/surface.js\":\"c5c6d80878b34341\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/threadNavigation.js\":\"d5fcbdf268a54a96\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/threads.js\":\"1e6ca774cf9a3eac\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/ui.js\":\"748f40bb052d5596\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/uiStore.js\":\"4df70895f7015c22\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/app-intents/appIntents.js\":\"dc6c5c6333f40156\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/app-intents/confirmSharedContent.js\":\"1c93b871e5544ab1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/app-intents/index.js\":\"b1f699ab97897f0a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/app-update-prompt/index.js\":\"ebb8877b8d60341d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/app-update-prompt/status.js\":\"36e3e4ca4f23caee\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"46f78d09b1a04f29\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/MediaBlockRenderer.js\":\"0b51073aa594d28e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/MediaDownLaneReplicator.js\":\"c2df39683de2e427\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/MediaUploadReconciler.js\":\"dc9f880ba2e104be\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/assetDownLane.js\":\"6dfdafb49a35d1e0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/assetResolver.js\":\"5fbd592f58e12638\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/assetUpload.js\":\"14066a35be8fda59\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/attachmentCleanerIO.js\":\"68a35d2c11077f33\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/audit/supabaseAuditIO.js\":\"decafa457353e029\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/blobStore.js\":\"7c0ee06b5fb3e6b0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/browserMedia.js\":\"d552733ab1cabca1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/byteStore.js\":\"7017e20323a4838c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/cleanerIO.js\":\"be8f58bdd521c0fd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/cleanupAttachments.js\":\"a0234dfe60d403a8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/dataExtension.js\":\"9517c0974deb0183\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/downLane.js\":\"9b55780979791ad6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/index.js\":\"14dbcdb283e8f08d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/insertImageContribution.js\":\"ee2e68b66a2fe62e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/laneArming.js\":\"69b78a1ec80f736c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/laneLock.js\":\"8ed77a02dfbe9f77\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/mediaBlock.js\":\"a2d812262b20b45d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/mediaCapture.js\":\"5c4951f416af5c6b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/mediaLanes.js\":\"fee28aa86f8d3794\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/mediaViewers.js\":\"323ee31de175ce69\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/mediaViewersFacet.js\":\"f8e03c8dcf6c2141\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/pasteCapture.js\":\"502ea2fbc3793391\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/resolver.js\":\"1396513b5677b113\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/retryUploadsAction.js\":\"a3f29a15a370501b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/storagePaths.js\":\"02a649ebbc902c89\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/uploadDrain.js\":\"945e05d27e92d60f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/uploadLaneStatus.js\":\"378d04311f104c72\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/uploadReconcile.js\":\"82a8d29470aabb99\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/uploadRecovery.js\":\"8cd6f92ba18d5dfe\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/uploadStore.js\":\"c6fbced74ef0ce3a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/useAssetObjectUrl.js\":\"c82b2ce3df0f168a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"3b51c7252f6b68cb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks-view/BacklinksViewSection.js\":\"3c851b752202a1fb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks-view/facet.js\":\"0e48905867eb5542\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks-view/index.js\":\"1085993a18bff4db\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks-view/prop.js\":\"a515ab527bd81f02\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/BacklinkFilters.js\":\"a1e0dcb82c65a2dd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"fca13e173c0e6513\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/BlockEntry.js\":\"700a16a4664e6d22\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/LinkedReferences.js\":\"dd299a8a0ecd7271\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"d5c8e16daccd5d6c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/dailyNoteDefaults.js\":\"c01f6c51fdebff8f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/dataExtension.js\":\"e74471a3c17e699d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/edgeExclusions.js\":\"6de880d1a8852369\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/filterProperty.js\":\"cc57ec093ef9e5a7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/index.js\":\"cb4a8dfc2e7b4cdb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"2fa3043bc01cbf82\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/inline-counts/applies.js\":\"98022a4adb7618c3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/inline-counts/countQuery.js\":\"8c40fd305d3fa577\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/inline-counts/expansionStore.js\":\"1bc5e1176d8c6515\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/inline-counts/index.js\":\"f377d11e6afa07b8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"360f80cee75f1536\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/presentationInvalidation.js\":\"1fd4f268ef06a91e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/propertyEditorOverride.js\":\"580abe3b6df178e6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/propertyFilter.js\":\"3513948944f53fdb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/query.js\":\"047fd8cbbd0dc22e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/resolveFilter.js\":\"32cf1c21a97503b3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/sourceBatch.js\":\"b882da841158d2c2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/sources.js\":\"c5499970fecadaf1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/useBacklinks.js\":\"07ad608216ebebe4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"9481dd6a7bd41418\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/birthday/BirthdayCelebration.js\":\"60ef458a65e16df4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/birthday/BirthdayOverlay.js\":\"4135825902826477\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/birthday/gate.js\":\"d06278dabb49ec64\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/birthday/index.js\":\"e3fc533efd44a775\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/birthday/wolfTheme.js\":\"dc4f183341546a03\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-drag/BlockDragLayer.js\":\"26b936667ccf87b4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-drag/dragController.js\":\"6c0fde59493f39d7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-drag/dropTarget.js\":\"db544f6e7af38c17\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-drag/index.js\":\"16436b900b391613\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-drag/projection.js\":\"b004ed905a6cac2b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-info/BlockMetaCard.js\":\"8578533c41866b0e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-info/index.js\":\"ed6ed5f6c1ea3c74\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/AddTagDialog.js\":\"a6c97c4ce6845f8f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"26e57ef42222e4f3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/TagNameIssueHint.js\":\"588a924299628e5e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/addTagAction.js\":\"69970ea17c5ffda1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/appendTag.js\":\"7c36021e2acfd917\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/config.js\":\"3759c65477bf1f5d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/dataExtension.js\":\"82324457fc5f583b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/index.js\":\"8f502d8154725bd1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/propertyEditorOverride.js\":\"53ab6c411e842ff8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/breadcrumbs/BreadcrumbList.js\":\"39ea5767f259955b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"74b0441f21a1103d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/breadcrumbs/Breadcrumbs.js\":\"ef0541386d95c6f7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"dc9dc53add68f5b9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"83a49f38b2a40aaf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/breadcrumbs/index.js\":\"ead36dadefd73c39\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"ed25832274eace25\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/CharacterCountItem.js\":\"ec45cd0e2cfb74ff\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/ProfilePropertyEditor.js\":\"7c41c8a30e0ed04e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/actions.js\":\"c698e8570d20fd45\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/blockType.js\":\"c7faf287dc9ac519\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/charCount.js\":\"0cfb44cc0e0eec29\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/dataExtension.js\":\"3fb38e110e8b3c12\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/index.js\":\"a1b2adfc468d9d6b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/profiles.js\":\"2834344266e1670d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/properties.js\":\"d3b8af5e5750becb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/subtree.js\":\"fbea3dc96f3fbe9e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/textCounts.js\":\"aed6932cc7cc859c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/colemak-keybindings/index.js\":\"b7ba66842b503896\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/command-palette/CommandPalette.js\":\"ddfb8762ba3f10d2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/command-palette/HeaderItem.js\":\"7fe996d35b00eb47\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/command-palette/context.js\":\"483b99004f62d48d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/command-palette/index.js\":\"b920366c3430a00e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/command-palette/selection.js\":\"f9273a0d7e4b1d0b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/command-palette/toggleStore.js\":\"16338537b77c6ae8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/command-palette/useCommandPaletteActions.js\":\"7e82ab2d8750b672\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/ContributorBadges.js\":\"57937f8a83a4f376\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/ProfilePicture.js\":\"cf794a5b7ffad4b9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/author.js\":\"6dc2f4513585ae60\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/codeMirrorExtensions.js\":\"9643f9fd5d05a341\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/dataExtension.js\":\"33f587d30ee1df50\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/index.js\":\"b221dc1a7ddd062a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/mentionAutocomplete.js\":\"bb4d22a7bfd457a3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/processor.js\":\"73b09f4aba251510\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/profiles.js\":\"5ac78059cd466ca5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/queries.js\":\"1c9c85fe75e33469\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/schema.js\":\"b74566bf3d3b8819\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/useCommentAuthor.js\":\"b1ae61e311f45877\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"63fc3ed6d0c771c5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/cursor-follows-scroll/followOrigin.js\":\"d175dc5523d3b2a7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/cursor-follows-scroll/index.js\":\"f799bf0ed66b0b6a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"fc007bee9dbeaf60\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"2d0b37bf1c5428c2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/CalendarGrid.js\":\"e61ebbb53722f352\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/DailyNotePicker.js\":\"31ecdafca92ca687\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"8ba38f0b30f301a5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/DateNavDecorator.js\":\"00a9415c9cff5109\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/DateScrubOverlay.js\":\"2eddc529831c0df0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/DayPropertyControl.js\":\"7820d915df3f757c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/DayValueReferenceControl.js\":\"90e63258bbb47571\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/HeaderItem.js\":\"6d744c5ad32c2b1a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/ReschedulePicker.js\":\"1874b34b738dcdee\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/SpreadDatesDialog.js\":\"708fbeb95dcd348d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/actions.js\":\"668f04fef28f4c3c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/blockDateAdapter.js\":\"4a7e120d6a8296d2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/calendar.js\":\"feeb82b192532a7a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dailyNotes.js\":\"25a7335b8daed2d6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dataExtension.js\":\"76c1c510d4295c3c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dateScrubActions.js\":\"9bd61c8adf5cc464\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dateScrubGesture.js\":\"b4ec866139acb0fe\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dateScrubGestureActions.js\":\"4a16d3071800c982\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dateScrubRecognizer.js\":\"b54c01dc9522b3f5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dayProperty.js\":\"4fef64323f29a02b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"16c48579360e5f2e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/deletionGuard.js\":\"c3c4946b7edbc16a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dueQuery.js\":\"970101aba0931caf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/index.js\":\"f8f078bc0141802a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/landing.js\":\"5f681fde3bd69bbf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/localSchema.js\":\"2fb62932733518c1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/referenceDateAdapter.js\":\"183cc1037e29967e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/rescheduleAction.js\":\"9b07354cdf4e3086\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/schema.js\":\"81e66c1543faab97\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/spreadBlockDates.js\":\"99d0d2f40a41827a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/spreadDatesAction.js\":\"3001db54001259c4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/today.js\":\"5bb205c3ae9bf8ff\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"e9562dc3ae826081\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"be1bbf1558a5efa2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/audit.js\":\"4472f6cbd3a42c96\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/auditAction.js\":\"6815a0b7b5f78c4b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/auditRanges.js\":\"d4d947974f06086e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/diagnosticsSource.js\":\"86fdb12a34336851\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/divergenceScan.js\":\"66e688106baae71f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/index.js\":\"9483490fd91bd2d1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/propertyChildrenChecks.js\":\"ba43d7ff91b4ade7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/referencesMirror.js\":\"7ce263d8759cc061\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/rowJson.js\":\"539ada32370515a2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/schedule.js\":\"7a467835cf2e69b6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/store.js\":\"8e8f695d41c177f3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-maintenance/action.js\":\"fdb4e1f678fd8b4b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-maintenance/index.js\":\"f90b8af36b2642dd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-maintenance/plugin.js\":\"7b6762f4cf6e44f3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"9c592db2fd2faf71\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/actions.js\":\"ffe738d2d7c7543e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/changeMarker.js\":\"412f97d71b83ce20\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/diagnostics.js\":\"a2f2f2e15de040eb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/fileSystemAccess.js\":\"11df01f59039c7af\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/filenames.js\":\"9c3bd8629e672118\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/index.js\":\"bf74302be366c65e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/mirror.js\":\"ca6a6390d6ade186\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/runLock.js\":\"bde2219f4c108bad\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/runtimeHealth.js\":\"ea45c0c506ed536d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/schedule.js\":\"8a80648626df1129\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/store.js\":\"fac8276b210a87b6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/default-themes/index.js\":\"967b6cd22de38db7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/default-themes/themes.js\":\"bf44cb1bf104b4f3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/diagnostics/facet.js\":\"ecc42a3bc782ebc3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/diagnostics/useDiagnostics.js\":\"e91acee70e94fcd6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extension-prompts/dismissals.js\":\"0effdf760314795c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extension-prompts/index.js\":\"4d6e731c56586dee\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extension-prompts/status.js\":\"5277d189374e32e9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extension-prompts/store.js\":\"73279c870be82469\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"8e89d3467851d202\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/ExtensionsSettings.js\":\"4f601b9eccbd6dfc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/actions.js\":\"868dc7ba8abd9e5d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/config.js\":\"14754e1d6d463185\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/dataExtension.js\":\"7d45e16f36c89d0e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/effect.js\":\"c97dcf1ff966a11c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/index.js\":\"4b2b75c77a531f69\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/propertyEditorOverride.js\":\"e2aba353d912ce12\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/useToggleTree.js\":\"7f211eb615063409\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extract-type/ExtractTypeDialog.js\":\"8c055e5ff92deeba\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"90627113e3e5bbc5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extract-type/PropertyShapePicker.js\":\"335e45c03c10959b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extract-type/action.js\":\"c32dd90efcbbd201\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extract-type/index.js\":\"c2c1eab50d3dd08f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/find-replace/FindReplaceDialog.js\":\"e8077facc70ad2be\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/find-replace/HeaderItem.js\":\"337fd0ab65af70cb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/find-replace/dataExtension.js\":\"ed6341c5490b87ff\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/find-replace/index.js\":\"21156d8e9310a685\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/find-replace/search.js\":\"c03d27b4fafb685f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/find-replace/toggleStore.js\":\"2234ce6bb5a5f3d9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/LocationPropertyEditor.js\":\"69bbb018eac2be7b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/MapView.js\":\"688cf92240d8ae59\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/blockTypes.js\":\"1fade1500b7cb6fd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/codeMirrorExtensions.js\":\"551b8494d2311224\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/createOrFindPlace.js\":\"de05d341f11c38cd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/currentLocation.js\":\"3b0a9301ac840cba\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/dataExtension.js\":\"791111d433bfca9a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/geoContentDecorator.js\":\"a79ba4994237e1d5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/googlePlacesClient.js\":\"fcd70b880e0a64ec\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/index.js\":\"6207e458447fba43\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/locationsPage.js\":\"70b8a4dd3cf02831\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/mapViewport.js\":\"ba3940a01ebb6c4a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/pickCurrentLocation.js\":\"112c24745fcd61b5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/placeAutocomplete.js\":\"65d2a704e549bbf7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/placeNameCollision.js\":\"b1bc2a7479e3315c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/properties.js\":\"357e82254acb875e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/propertyEditorOverrides.js\":\"32c93f52d8121c01\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/query.js\":\"d24c29c664b5fd85\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/usePlaceSearch.js\":\"3fb4bee733a57c59\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"2883b33237765a0e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"f167a77584a4d3a4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"79b809770487d963\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/config.js\":\"78689519de6de4fc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/dataExtension.js\":\"1420df406bf94b5c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/facet.js\":\"2d92e36f4c0c0531\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/grouping.js\":\"36ac34687c5f7952\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/index.js\":\"179ce03214754dd5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"077f10e343a13ac3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/query.js\":\"d81f7471d6f5093e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/resolveConfig.js\":\"2cd2a8091ae7a5e4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"2f74f5f2f523a4b8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"09017c40f8166fd3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/HtmlDocumentContent.js\":\"0fac77d46fc15562\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/HtmlFrame.js\":\"a4eb6b4c138a9895\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/actions.js\":\"d2e68383d7ad0d23\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/blockType.js\":\"07ae26fa9a97b28b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/confirmRunScripts.js\":\"c14732be4178a8f2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/dataExtension.js\":\"0d64f8e8e668d388\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/frameAnnotations.js\":\"7921644d87b06fbf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/frameDocument.js\":\"9887ec3e333f5724\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/frameTheme.js\":\"5b8646bff53d90d5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/index.js\":\"ae1f96d5776c4464\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/scriptConsent.js\":\"82b05707d15b8820\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/sourceMap.js\":\"70c397c3d9b45a4c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/useDocumentScripts.js\":\"2566e446d507c502\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/interaction-metrics/index.js\":\"cfbd2f4116651adc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/interaction-metrics/record.js\":\"06aa2e2831bb625f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/interaction-metrics/recordStore.js\":\"962e07d0b135b989\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/interaction-metrics/responsiveness.js\":\"40652f5eb05c3d7e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/interaction-metrics/schedule.js\":\"5569d2692ab26fb6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/interaction-metrics/sessionContext.js\":\"c0e532c5bf8defad\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"90441abfc4528b3a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"d0623de98dbe76d8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/actions.js\":\"e9a1aa6865c5b22a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/config.js\":\"83b884efeb244fd9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/dataExtension.js\":\"648079f3e4209ee9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/effect.js\":\"49d7e86ade54b3b5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/index.js\":\"24372a61ad9e5677\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/keyCapture.js\":\"d574afcb3b079ff5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/overrideStore.js\":\"8227ea511347128f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"20b169deae996ca7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/left-sidebar/HeaderItem.js\":\"6473a2b82943a3dc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/left-sidebar/LeftSidebar.js\":\"6757496e19b4fbbd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/left-sidebar/actions.js\":\"9f1d55c9b7b1b7b8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/left-sidebar/facet.js\":\"fe108f1eb497b6e1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/left-sidebar/index.js\":\"fc666ec4f33ae548\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/left-sidebar/shortcuts.js\":\"61584553b72d19c2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/left-sidebar/toggleStore.js\":\"4d5940fc3646ae3d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/merge-blocks/MergePicker.js\":\"7166471c2b8b65ae\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/merge-blocks/index.js\":\"cf5af33e91c4ef6c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/merge-blocks/mergeAction.js\":\"b703c376ea0525b9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/merge-blocks/strategy.js\":\"a15a530dc02e650c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-bottom-nav/Button.js\":\"251b4ddc7a0730e8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"6af1752b945c832a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-bottom-nav/defaultItems.js\":\"5a5bf39bf54d5a38\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-bottom-nav/facet.js\":\"fb46187752cc03d8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-bottom-nav/index.js\":\"c96cb1f3ed6100aa\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"1f1f35c433579136\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-keyboard-toolbar/actions.js\":\"856b401acd3a732b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"e0907c577941aaa9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-keyboard-toolbar/facet.js\":\"cc6cbde6eb61e9d3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-keyboard-toolbar/index.js\":\"929c665ac6a4edfb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/move-blocks/MoveDestinationPicker.js\":\"c15c4d216c3724d5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/move-blocks/blockSubtreeMembership.js\":\"c15cc6b5f3930032\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/move-blocks/contextMenuItem.js\":\"cf19258426c71f54\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/move-blocks/index.js\":\"09120a480f2dc149\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/move-blocks/moveAction.js\":\"b91e093a9a47c229\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/move-blocks/moveBlocks.js\":\"4c6f9ea273558c83\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/move-blocks/selectionAfterMove.js\":\"c922d08d02cdfbdb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/TutorialBanner.js\":\"6e61b48322fd79ec\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/action.js\":\"bb9c7b7af4043877\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/bannerDismissal.js\":\"3251b81b219905c7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/documents/cheatSheet.js\":\"9acdb27a2ed6c903\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/index.js\":\"f89babd5932669d2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/keys.js\":\"80c1e99dc94421a8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/landing.js\":\"f0bf0f89ec2c0421\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/outline.js\":\"c871dfed5f9f829d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/seed.js\":\"301111929ee05d3d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/PerfTrendDialog.js\":\"3c54529eae07df9a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/analyze.js\":\"8c10c91b965f83fc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/diagnosticsSource.js\":\"890ebcd18f88f035\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/index.js\":\"154a62c30b62e093\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/load.js\":\"341e995419a279d3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/monitorRun.js\":\"ebe0ebed14db4ee7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/schedule.js\":\"33e0aa5532872f46\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/series.js\":\"ac8b6681faea7079\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/store.js\":\"93666cf09cb0c0fe\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/trendAction.js\":\"7f22196028a6dc2c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/verdict.js\":\"c5a11eec813459c8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/plain-outliner/clickToEditAction.js\":\"302ace8cd2247878\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/plain-outliner/index.js\":\"393968b1e760421f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/plain-outliner/interactions.js\":\"8624e8bbf9213b67\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"bcbfbf4b653a907e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/MigrationGate.js\":\"0c41cfe88b50ec47\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/MigrationGateDialog.js\":\"cc67c5710a9f9f4c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/action.js\":\"aebc9316ff4c318e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/index.js\":\"264821049d3108a2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/localRunMessage.js\":\"35c4ef5fdd1e7627\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/plugin.js\":\"0b9d8b4078dbbae5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/progressReport.js\":\"7eaa6fcc3fb09f02\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/sweepProgress.js\":\"d57f634a53919a9a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/FieldRowRenderer.js\":\"1877b2d741910465\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/ValueRowRenderer.js\":\"0b12b1f107b73266\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/actions.js\":\"0602adb09eeed33f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/autocomplete.js\":\"770724f1dad5c012\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/fieldRow.js\":\"a8cc39c07636016f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/index.js\":\"5d76343d124da0df\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/referenceWarning.js\":\"c4752d5628e4438d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/valueAutocomplete.js\":\"b830d8e8cc87e56d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/valueSchema.js\":\"0aeaf143086ad82f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/quick-find/HeaderItem.js\":\"22c30163383301c7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/quick-find/QuickFind.js\":\"cd861e467766dd45\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/quick-find/index.js\":\"b713937ec07e4859\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/quick-find/recents.js\":\"5895e9a4c5c4ef31\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/quick-find/resultItems.js\":\"98eb6ba05876d4de\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/quick-find/selection.js\":\"9d34b8ef777e22c0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/quick-find/toggleStore.js\":\"596c48dce2979b16\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/recents/HeaderItem.js\":\"26254c85e6db55b5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/recents/RecentsPageBlockRenderer.js\":\"ef2a504d49798e8e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/recents/grouping.js\":\"2bebd26feae861e3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/recents/index.js\":\"36136f98f368d130\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/recents/target.js\":\"b741ba3ca65e0c3a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/codeMirrorExtensions.js\":\"544bdc4495825d6a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/contentPrefill.js\":\"b7d61804bebc4a31\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/dataExtension.js\":\"c6a0cd7019f83016\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/index.js\":\"6c0b486afa380e22\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"d2bfc340b5a4f95c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/invalidation.js\":\"bd5457f7c87c2d01\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/localSchema.js\":\"6b82fec920c086ff\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/blockrefs/index.js\":\"b666c76b0d180e23\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"02f9c43b164a2842\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/index.js\":\"8af973777e92a3af\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/referenceNode.js\":\"5d7bd085dc4f6831\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/remark-reference-occurrences.js\":\"92b70c15628fc5f7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"b63b6327eadec095\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/wikilinks/index.js\":\"2222605b7de3287e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"0301ff5fe63a3325\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"d6068332547ce413\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/mergeRetargetProcessor.js\":\"05d2a8332c27f6c8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/parseFence.js\":\"8baff704bae7141a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/referenceParser.js\":\"e7870820c94120ac\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/referenceProjection.js\":\"103a2ee5cd68783f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/referencesProcessor.js\":\"135feb11abe97e6a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/renameProcessor.js\":\"b411d5fbb61086f4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/spanReplacement.js\":\"7f2c85ea7bc5f8dd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/rich-paste/htmlToOutline.js\":\"5f8fc08debfd3c56\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/rich-paste/index.js\":\"6b774b5de3d3a1ad\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/rich-paste/normalizeClipboardDom.js\":\"2fb160eac7312d3c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/rich-paste/pasteDecision.js\":\"055f596ae2efb3cc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/action.js\":\"7ee2ace297e92198\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/blockIds.js\":\"038875ff0f3ad0bf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/content.js\":\"e1cce8ed57aad976\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/effect.js\":\"401968bf5bbe18db\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/ids.js\":\"3466ab1cc1ad33af\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/import.js\":\"df04ad987a91d5fa\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/index.js\":\"c34711831ea31c81\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/plan.js\":\"75be8b773378efcc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/plugin.js\":\"92aca3b7a71bf0cd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/promotion.js\":\"7fd519edfbff164c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/properties.js\":\"ceddc28500be1a07\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/references.js\":\"568db78aed4f9ffd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/report.js\":\"b944b784bc2d335f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/roamMemo.js\":\"31913e446caeeb9f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/runtime.js\":\"a918a252b8b60812\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/schemaReconciliation.js\":\"4fbb549ca7a9314d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/srsMarkers.js\":\"1bcb469751960f86\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/todo.js\":\"636a74c1de68ee11\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/typeCandidates.js\":\"04af13cbef95c209\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/types.js\":\"db8cca11115e93e6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/search-health/index.js\":\"df5cd4de8996e35e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/search-health/store.js\":\"0dcbe1f52e0e1d24\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/shortcut-help/HeaderItem.js\":\"13b32716b7ec578c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"ec32754c02b1a51b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/shortcut-help/index.js\":\"5950b7088e9a19b6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/shortcut-help/model.js\":\"675dcb5d4b8042da\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/shortcut-help/toggleStore.js\":\"6a10173310342cbc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/shortcut-help/useKeyInspector.js\":\"e0194ab746325308\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"1dcb36b43b355cc0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/ShellDecorator.js\":\"79254949b38b008b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/actions.js\":\"4c6ea9a12d478825\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/exclusionsFacet.js\":\"f81cb5b0a6835685\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/index.js\":\"fa2d48ed17abfaa6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/shell.js\":\"345d2e06f0200c5b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/surface.js\":\"9be86f7bda224ae8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/walker.js\":\"789206f744923077\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/RescheduleToast.js\":\"4668dc89e916f052\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/dataExtension.js\":\"5427370ad9126169\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/index.js\":\"7ab41acf17cfa0db\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/indicator.js\":\"35c3af338ff85019\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/moveSrsState.js\":\"ab7a7ca67b845806\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"7c805af831db5940\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/scheduler.js\":\"a377d8d3b46e95c1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/schema.js\":\"2f15b8eabcc10b4b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"f6fe43fd2ae342e9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/srsClipboard.js\":\"16ce2da23de2a0ad\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"a28424461c80fa1b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/DailyNoteReviewHint.js\":\"3a3dbdafe4956de0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/DeckPicker.js\":\"59cf0e9b361e690d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/ReviewControls.js\":\"a53461974a6cf5c3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/ReviewDeckRenderer.js\":\"9db31582266e4456\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/ReviewSession.js\":\"c507c9802209a310\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/actions.js\":\"b7d98c10784a5a23\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/archive.js\":\"ee1f1d3c31cca14c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/dataExtension.js\":\"ef882fa949a418c1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/deck.js\":\"b2b329c80a456e82\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/dueQuery.js\":\"a0a2dd2807e743b1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/gradeDecision.js\":\"fa7d09dba6fdd647\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/index.js\":\"af8f2002cb9c137b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/keyHints.js\":\"28ef7abfa6dbcff1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/reviewCardLayout.js\":\"da3a193b563b97f9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/reviewProgress.js\":\"dd561d73df200b06\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/schema.js\":\"42b307b903b318f8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/useDueCards.js\":\"a761d6699e0b74d3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/startup-metrics/index.js\":\"2893dc1b7469afe3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/startup-metrics/record.js\":\"65704c0d1c313a00\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/storage-persistence/index.js\":\"639e715f56e6417e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/storage-persistence/persistenceStatus.js\":\"dd9375fa6f917767\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/storage-persistence/requestAction.js\":\"cc24de61bb1d9201\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/supertags/TypeChipsDecorator.js\":\"24e9e9a40ca242c6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/supertags/codeMirrorExtensions.js\":\"de58a03697735505\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/supertags/index.js\":\"64e09eb81a5a1e6b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/supertags/typeAutocomplete.js\":\"762baf75522689dd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"a6397ff619011dde\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/swipe-quick-actions/actions.js\":\"696fabeff40c383e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/swipe-quick-actions/anchor.js\":\"7838a7abbe29c43b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/swipe-quick-actions/events.js\":\"c7456a8b6ace625f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/swipe-quick-actions/gestureActions.js\":\"9c1053ee52895fb2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/swipe-quick-actions/index.js\":\"1ddf2ab64be555b1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"b7d66935d67f566b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/sync-metrics/collect.js\":\"518c8c3ac8cee9e0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/sync-metrics/index.js\":\"37b53a17b516c90d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/sync-metrics/record.js\":\"0f2a4d5ab2372e9f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/RejectionDialog.js\":\"3309d2330c9dc10b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/SystemStatusHeaderItem.js\":\"e39090a96d7fe2db\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/index.js\":\"bcce594b23bbd4f8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/model.js\":\"da4fe4ccc0b46326\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/queueCounts.js\":\"ee8b363f2e5e20e8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/rejectedHelpers.js\":\"f60c18fe4ff37dcb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/rematerializeAction.js\":\"567bdce63608b073\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/useHysteresis.js\":\"98f44df7071a0323\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/ColumnHeaders.js\":\"4356d7af6ab444fb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/QueryUi.js\":\"ce33c5b80d5d5511\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/TableLayout.js\":\"14b15b6da58d27ad\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/actions.js\":\"d8ce4bb591d281ce\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/cellEdits.js\":\"ac8408a9f21586ed\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/childrenViews.js\":\"4d4ceedf65330795\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/columns.js\":\"7976f37796fe07d9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/controller.js\":\"b119c881c8cac6e6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/convert.js\":\"dbc8e98cfcc0ae94\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/dataExtension.js\":\"f1ed8122215bdf6c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/index.js\":\"e153e558ed84a331\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/keys.js\":\"20edcfd72da1089c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/model.js\":\"63c6b1a6f0ad72b7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/QueryText.js\":\"15b57071402eb4b8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/backfill.js\":\"6139ad7c3f51865a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/completion.js\":\"0708e58601e25b4b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/format.js\":\"7bda2b120ab3e787\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/parse.js\":\"da8b8981e0960bbd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/queryValue.js\":\"44140f4422477570\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/registrations.js\":\"7a0d3c5a6683f81e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/source.js\":\"be572ff21d9dd222\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/registry.js\":\"faec913d8b36a1fa\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/rowGutter.js\":\"589811c7dabdd076\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/rowVerbs.js\":\"8eab7959f7a9d5ad\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/schema.js\":\"33f371e8b2bd06e2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/sort.js\":\"4488322b3ae6ff9d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/theme-toggle/effect.js\":\"edbb9cdc6af25785\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/theme-toggle/index.js\":\"1de81f44006a98cf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/theme-toggle/theme.js\":\"71cd160177645a14\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/todo/actions.js\":\"038bb42de5e0195b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/todo/dataExtension.js\":\"8d0b9517ae5827c6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/todo/index.js\":\"e581cb71522eddfa\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/todo/schema.js\":\"baa64d992fde400e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/touch-selection/TouchSelectionLayer.js\":\"b4be6736df6eef6f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/touch-selection/actions.js\":\"869552a799359380\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/touch-selection/defaultItems.js\":\"a41bdaf069d9842e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/touch-selection/facet.js\":\"204cbebfe2ffd08a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/touch-selection/holdRecognizer.js\":\"4dd1eae7b16af8dc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/touch-selection/index.js\":\"4043f349569dfc32\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/update-indicator/UpdateIndicator.js\":\"88673d1f9b421232\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/update-indicator/index.js\":\"2b77365ebe5584c9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/update-indicator/loadTimes.js\":\"5963dfa5d3cf38c5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/VideoNotesRenderer.js\":\"6bc31e5946808a9a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/VideoPlayerRenderer.js\":\"fc1e8b67a4389714\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/VideoTimeStamp.js\":\"f6f17ae712d9da76\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/actions.js\":\"351e3968422de6bb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/index.js\":\"4dc52e532cdc9172\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/markdown.js\":\"dfd1e3f090a7267c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/notes.js\":\"16637ca5e2d1750b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/registry.js\":\"d6e7a8494f39fd3e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/remark-timestamps.js\":\"680f547b7ad11a8b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/view.js\":\"52ac1f57d31d86bb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/vim-link-hints/LinkHints.js\":\"18d9f675234621f9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/vim-link-hints/index.js\":\"b81a331fad4f33b2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/vim-link-hints/model.js\":\"2471bfd6489e691b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/vim-link-hints/settings.js\":\"35eed534d5b2da47\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/vim-normal-mode/actions.js\":\"876d695639e0fff9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/vim-normal-mode/index.js\":\"7e317c17217b33c3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/vim-normal-mode/interactions.js\":\"2af25c44222048cd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/workspace-header/index.js\":\"b69c331d8a77d6c1\",\"/knowledge-medium/pr-preview/pr-1950/src/registerServiceWorker.js\":\"70f002c0f2c3093f\",\"/knowledge-medium/pr-preview/pr-1950/src/requestPersistentStorage.js\":\"08719d5c711bc222\",\"/knowledge-medium/pr-preview/pr-1950/src/services/authRequestDeadline.js\":\"68cc39d27171f0a8\",\"/knowledge-medium/pr-preview/pr-1950/src/services/authStorage.js\":\"40b6638d836f75d1\",\"/knowledge-medium/pr-preview/pr-1950/src/services/powersync.js\":\"1b2ad19b127c06eb\",\"/knowledge-medium/pr-preview/pr-1950/src/services/supabase.js\":\"45a2101f85e630b7\",\"/knowledge-medium/pr-preview/pr-1950/src/services/uploadErrorClassifier.js\":\"95fb85e7d9487532\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/ActiveContexts.js\":\"b596ade5c2f2a739\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/HotkeyReconciler.js\":\"f716869b1b13f7ca\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/WipeLocalDataDialog.js\":\"5d3d4201a491ada7\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/actionDispatch.js\":\"8c6208068de1d5e1\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/actionKeyHints.js\":\"b39f7dd716095e76\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/actionRefItems.js\":\"446d4f6edaac5e32\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/applyKeybindingOverrides.js\":\"277dc5fbe64d17c6\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/blockActions.js\":\"75824588a03a9283\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/blockMergeGesture.js\":\"3bd459e4e6ada16e\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/canonicalizeChord.js\":\"6021d350165efc71\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/defaultContexts.js\":\"8b86bf8e608e31b1\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/defaultShortcuts.js\":\"8e1394b814aa4046\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/effectiveActions.js\":\"995a05c2bebcedbf\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/formatChord.js\":\"cd29a30c0fee272d\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/gestureAction.js\":\"41a7be80556523e4\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/gestureBinding.js\":\"08da19da36b47cbb\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/holdRegistry.js\":\"56b6c1289844e2d3\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/keybindingConflicts.js\":\"db96fae356a9ec3e\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/keybindingOverrides.js\":\"fa643456e424ebbd\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/pointerAction.js\":\"be2cb842af9fc270\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/resolve.js\":\"52720858d60f00a4\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/runAction.js\":\"8bc7691761c31c39\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/sequenceMatcher.js\":\"634f7021a993979c\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/types.js\":\"15ce43b0b71ddfb6\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/useActionContext.js\":\"78d753fc8b4c8817\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/useActionDiscovery.js\":\"e220c06854985941\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/utils.js\":\"6edec0e611bced8d\",\"/knowledge-medium/pr-preview/pr-1950/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1950/src/sw/bootStore.js\":\"db0198681c4d7abb\",\"/knowledge-medium/pr-preview/pr-1950/src/sw/previewDatabases.js\":\"9d8e7313f370be15\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/byteTransform.js\":\"f88511b74b2b5cf6\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/attachmentCleaner.js\":\"ecb72ba0310c23b2\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/bundle/attachmentParts.js\":\"47f075ffbc40422a\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/bundle/bundleParts.js\":\"30d78ed66d4cd95d\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/bundle/bundleRecord.js\":\"8f1003a7cc111e8f\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/bundle/manifest.js\":\"29871ad1e801bc5d\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/bundle/takeBundle.js\":\"fdd3d441660486d9\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/bundle/verifyBundle.js\":\"f4d1120f24136f53\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/cleaningStage.js\":\"ec3c07ec9bb6fe0a\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/conversionKey.js\":\"766658d0af0241b1\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/conversionServer.js\":\"ce730b6a35bfcb5c\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/flip.js\":\"ac163c3a314150c5\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/flipAttempts.js\":\"22c01dd8d62f24b9\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/pages.js\":\"4cf0f27b27ed30f7\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/preflight.js\":\"6f53442695d0cb0d\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/reseal.js\":\"f72ea5d8c34ec7c1\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/runConversion.js\":\"6f1b69a34ff0dc94\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/runLock.js\":\"4f7b764b372e429a\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/sealing.js\":\"4d6356de1a5f6693\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/sealingStage.js\":\"eb27cdfe4daf5b42\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/stage.js\":\"9374b6e15195d7fa\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/verifyReseal.js\":\"a1a5422294b6ed38\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/aad.js\":\"94b6f847450ab57e\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/aead.js\":\"194c48702e01a8fa\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/base32.js\":\"6e98fbd00baab451\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/base64url.js\":\"20ec5f1101bd52f6\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/binaryEnvelope.js\":\"3c109882bf05c71b\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/byteAead.js\":\"ad1b0324728bde33\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/canary.js\":\"c94b6df8b77bf1e9\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/contentHash.js\":\"e47dc731c84d490c\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/contentKey.js\":\"1eb9b3bc4faaaf14\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/derivedIdNamespace.js\":\"cfee36e02fc98d91\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/envelope.js\":\"c740822c6d596e19\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/hex.js\":\"6032e6ae1db57a66\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/sha256Hex.js\":\"723eed11c0fb294a\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/workspaceKey.js\":\"f0bc1cc5ca97de2a\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/conversionState.js\":\"77367b1074fc8daa\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/flows/createEncryptedWorkspace.js\":\"78e2c3a603643332\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/flows/pastedKey.js\":\"3ca0a17063edc5ed\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"589022af6a3634ca\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/flows/upgradeWorkspacePin.js\":\"b7aef36ff7edd707\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/keyStore.js\":\"9ab0a7bf4eca6329\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/mintWorkspaceKey.js\":\"79dad66b2ba72222\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/modePin.js\":\"d950d52cdf0e7239\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/openWorkspaceKeys.js\":\"f5d9e4aee48c19ab\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/resolveWorkspaceEntry.js\":\"b6e9819ff949a053\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/resolver.js\":\"f52c5049d807d756\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/workspaceAccess.js\":\"b666ecca6de801a6\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/transform.js\":\"5e372290c48475ab\",\"/knowledge-medium/pr-preview/pr-1950/src/themeBootDefaults.js\":\"24f9e7975a95357e\",\"/knowledge-medium/pr-preview/pr-1950/src/types.js\":\"b6b9f6717ec28187\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/ClientLocalSettings.js\":\"42afd3bba8d1342a\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/abortableSleep.js\":\"df06b37deda01648\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/array.js\":\"60646d09fec896f5\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/backlinkAutocomplete.js\":\"9eb8140a54f3963c\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/blockCrumbs.js\":\"ae0fa9d7d46db831\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/blockrefAutocomplete.js\":\"c19a500f638a2ff7\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/cadencedIdleJob.js\":\"34eadfe4210a75b6\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/callbackSet.js\":\"5cff2c4b5287b83a\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/clientId.js\":\"43e01c4f8a51f8ed\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/codemirror.js\":\"ab7a963178e6161d\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/codemirrorCompletion.js\":\"fbc9d9db0dbfa1e2\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/copy.js\":\"32265f9e7ea5b8dc\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/dailyPage.js\":\"2e9c2134c030216b\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/dbForensics.js\":\"e1c6566c29044d84\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/dbForensicsHooks.js\":\"12b5cf6e8f7cea24\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/deleteBlockThroughUi.js\":\"6ee4f82dc434b504\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/dialogs.js\":\"47de97818aae1adb\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/dom.js\":\"08dc646187972be0\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/downloadBlob.js\":\"e264a7cfb053d2b2\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/drawnWalk.js\":\"d88016a7179868fc\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/exportSqliteDb.js\":\"ac9de90e1959372c\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/fileSystemAccess.js\":\"c0621cba53a8f483\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/flipSlide.js\":\"f73e8a7124d7fc4c\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/fnv1a.js\":\"6407eef1420512ed\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/formatBytes.js\":\"cf76fc023b139173\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/fuzzyRank.js\":\"06f66a861d3563ec\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/idbKeyedStore.js\":\"86f2f020ec1aea77\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/idleCallbackPolyfill.js\":\"687e1c077ef0a75f\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/keyboardAwareScroll.js\":\"359576e92b88d995\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/keyboardViewport.js\":\"76c67898df69ec62\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/lastWorkspace.js\":\"e4fe72c283640ceb\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/layoutColumns.js\":\"72da6baaba760a37\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/layoutSessionDom.js\":\"bdd34ddfc8a34d66\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/layoutSessionId.js\":\"471561092d2101c5\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/linkClickGestures.js\":\"dee88dfd95f04539\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/linkTargetAutocomplete.js\":\"43cd1c66901d8a58\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/localDbCorruption.js\":\"0892e0771296b183\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/localDbRecovery.js\":\"27b02e407baa85dc\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/markdownParser.js\":\"16bf78980f0ce776\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/memoize.js\":\"ce7762890aa67457\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/nameFieldCommit.js\":\"51a834f1d3d5dac8\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/nameList.js\":\"bcfe94e324b395c0\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/navigation.js\":\"a16a9268f5ae5508\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/omnilinerNamespace.js\":\"e80aecbd14d8e3df\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/opfsPageScan.js\":\"90a8fefa101c5108\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/panelClearance.js\":\"79f63bc172e8f48c\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/panelHistory.js\":\"b18df2933e4b8b84\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/panelLanes.js\":\"abfe190b748995b8\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/panelLayoutProjection.js\":\"c09f3f55078d5111\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/panelScrollAnchor.js\":\"75ca3590f6fe7ebd\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/panelUrlFlags.js\":\"59cbed7934510e9d\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/platform.js\":\"e677ede77b75ed26\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/pluralize.js\":\"6b8575153ecb0025\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/propertyCreation.js\":\"ad750b384b426807\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/propertyNavigation.js\":\"5d39ec1984129329\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/propertyValueContext.js\":\"ee4580f171dd4529\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/react.js\":\"ae4d367494bf81d6\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/relativeDate.js\":\"cf5574e3e36970b8\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/relativeTime.js\":\"4faadbccbf212938\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/renderScope.js\":\"743a5b80e9248521\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/resolvedThenable.js\":\"03d1419e79fcd21e\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/routing.js\":\"c02db28811a94d20\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/safeMode.js\":\"ea6d6859dd3e2174\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/scheduleIdle.js\":\"f91ab623787b568b\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/screenWakeLock.js\":\"af0de3a486e7ff60\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/selection.js\":\"853fd867a44e80dd\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/softKeyboardGrab.js\":\"fc051c5d4d2b2dd4\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/startupTimeline.js\":\"b5c9f64bd8bf62d3\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/state.js\":\"f7a16bec58279a5c\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/string.js\":\"2fa461ebf7322a87\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/surfaceZoom.js\":\"bf38fa95f82d34dd\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/time.js\":\"29f7443c20f1dd88\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/toast.js\":\"efcdcac777692347\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/toggleStore.js\":\"bc5d1f3efac3d038\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/untilStopped.js\":\"c877e000a1f55e0d\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/userActivity.js\":\"3c6c249c36a11762\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/viewTransition.js\":\"ea80082c6a83a541\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/viewport.js\":\"36779aae3cb74ef9\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/webLock.js\":\"1567726dfd9f5b9d\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/workspaceRecovery.js\":\"29ebb4ab8a9734f0\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/workspaceSnapshotStore.js\":\"45944402666b44b9\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-compiler-runtime.js\":\"f025d0d03a7ba0d8\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-dom-client.js\":\"f5dc04b376c22f6b\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-dom-server-edge.js\":\"21615beb4aefbbe6\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-dom-server.js\":\"490f10f2fffed153\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-dom-static-edge.js\":\"e34ce03f8f54cbf4\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-dom-static.js\":\"ffd06a0533cbe22a\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-dom-test-utils.js\":\"1f1e80588201e518\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-dom.js\":\"431b5052dff448f6\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-jsx-runtime.js\":\"e1e9672b1aa28ec8\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react.js\":\"50e8bd8e4e8f81a6\",\"/knowledge-medium/pr-preview/pr-1950/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1950/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1950/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

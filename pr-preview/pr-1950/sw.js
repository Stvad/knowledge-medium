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
		buildId: "baeb59366c2d-0bd9fe37",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1950/\":\"a48b896fa3de82bf\",\"/knowledge-medium/pr-preview/pr-1950/index.html\":\"a48b896fa3de82bf\",\"/knowledge-medium/pr-preview/pr-1950/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1950/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1950/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1950/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1950/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1950/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1950/app.css\":\"aecd838431901431\",\"/knowledge-medium/pr-preview/pr-1950/assets/FacadeVFS-CUXUAFsG.js\":\"eb7445809c28a0df\",\"/knowledge-medium/pr-preview/pr-1950/assets/OPFSCoopSyncVFS-yjWXmPHB.js\":\"82e5871aff62c7ed\",\"/knowledge-medium/pr-preview/pr-1950/assets/OPFSWriteAheadVFS-B46n1nJP.js\":\"d1affb1ed5b91b28\",\"/knowledge-medium/pr-preview/pr-1950/assets/wa-sqlite-CXY0NXe5.js\":\"6c44f64ae2fdf808\",\"/knowledge-medium/pr-preview/pr-1950/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1950/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1950/assets/wa-sqlite-async-BhlLIXtk.js\":\"79dedc5941be1117\",\"/knowledge-medium/pr-preview/pr-1950/assets/worker-CoiQRyaB.js\":\"8d7b9a088fd89aa1\",\"/knowledge-medium/pr-preview/pr-1950/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1950/chunks/app-CLngRzYn.js\":\"1ae4358c4bf9b5a8\",\"/knowledge-medium/pr-preview/pr-1950/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1950/index.js\":\"9c6735a2e65c171a\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1950/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1950/assets/AccessHandlePoolVFS-aQ0wA_Ow.js\":\"563a3bab5c1cabc2\",\"/knowledge-medium/pr-preview/pr-1950/assets/IDBBatchAtomicVFS-BhQ8FWqb.js\":\"b2eb13c972e29c81\",\"/knowledge-medium/pr-preview/pr-1950/assets/MemoryVFS-D8U3JmZG.js\":\"4df2771d07f0ba9b\",\"/knowledge-medium/pr-preview/pr-1950/assets/SimpleOpfsFileSystem-DvOyFAyR.js\":\"800f3a80e82d0b18\",\"/knowledge-medium/pr-preview/pr-1950/assets/mc-wa-sqlite-C-_8skxN.js\":\"861b9898d9e40e49\",\"/knowledge-medium/pr-preview/pr-1950/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1950/assets/mc-wa-sqlite-async-CWWljW9y.js\":\"1a11fc704e06367b\",\"/knowledge-medium/pr-preview/pr-1950/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1950/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1950/chunks/AccessHandlePoolVFS-C_eITiwb.js\":\"f7a108bbc8a1d57c\",\"/knowledge-medium/pr-preview/pr-1950/chunks/FacadeVFS-DOe6u9Cn.js\":\"1839dcbae254192c\",\"/knowledge-medium/pr-preview/pr-1950/chunks/IDBBatchAtomicVFS-CHEqAnxP.js\":\"ae08d0d5e66b686b\",\"/knowledge-medium/pr-preview/pr-1950/chunks/MemoryVFS-CEBkSj2D.js\":\"b04b440a77279b90\",\"/knowledge-medium/pr-preview/pr-1950/chunks/OPFSCoopSyncVFS-DG65MRD3.js\":\"a550fc4cd16d2e82\",\"/knowledge-medium/pr-preview/pr-1950/chunks/OPFSWriteAheadVFS-E03LnBVj.js\":\"cdcc54750a1941c2\",\"/knowledge-medium/pr-preview/pr-1950/chunks/Preview-CPEI9iDk.js\":\"e633955e86a02b32\",\"/knowledge-medium/pr-preview/pr-1950/chunks/SimpleOpfsFileSystem-kYWzI_6O.js\":\"bb5b04a1c002f4d9\",\"/knowledge-medium/pr-preview/pr-1950/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1950/chunks/card-kydGyIv-.js\":\"3151a5c58fd0b480\",\"/knowledge-medium/pr-preview/pr-1950/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1950/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1950/chunks/dist-BGyX_67U.js\":\"0cd782a05e54af0f\",\"/knowledge-medium/pr-preview/pr-1950/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1950/chunks/freezeExtensionImports-BrEPHo7k.js\":\"0f8f11b19a037cba\",\"/knowledge-medium/pr-preview/pr-1950/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1950/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1950/chunks/mc-wa-sqlite-C8P3_PU5.js\":\"1287b6bcc3ba7994\",\"/knowledge-medium/pr-preview/pr-1950/chunks/mc-wa-sqlite-async-CyIZqmAl.js\":\"fd8c41aaa6154421\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react--mE0rHOE.js\":\"d302a802eb42c361\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-B_xKiXvV.js\":\"068882fe427fcb0a\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-Bou2RvQx.js\":\"75e3bd9d0016c7fc\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-ByBz9h-8.js\":\"87257d01002275e6\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-C1dzOLnM.js\":\"55a0b039a731a422\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-CWZCuFMj.js\":\"7dba1ba2e6ceacee\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-De7fFF0-.js\":\"4b46ffa5ea0ee690\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-TIZWnukm.js\":\"2661f8b0851bf6df\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-dom-server-legacy.browser.production-0macj_zd.js\":\"56d5c689f73e56fe\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-dom-server.browser.production-ZqJK-GrC.js\":\"1ba250094ead1371\",\"/knowledge-medium/pr-preview/pr-1950/chunks/react-dom-server.edge.production-BiOuZ8Fd.js\":\"c3f22fb3083a99a5\",\"/knowledge-medium/pr-preview/pr-1950/chunks/server.browser-CDHshINB.js\":\"1f179c042ab39a0f\",\"/knowledge-medium/pr-preview/pr-1950/chunks/textarea-qBOYjb_-.js\":\"773d05638f4725da\",\"/knowledge-medium/pr-preview/pr-1950/chunks/ui-CObEddrl.js\":\"382b75ee66b338d3\",\"/knowledge-medium/pr-preview/pr-1950/chunks/wa-sqlite-Blsmphe8.js\":\"cace7f7f6098255c\",\"/knowledge-medium/pr-preview/pr-1950/chunks/wa-sqlite-async-abzBbAFE.js\":\"3f5aae0bc08ab54e\",\"/knowledge-medium/pr-preview/pr-1950/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1950/extension-utilities.css\":\"be3ad3b7890ad79c\",\"/knowledge-medium/pr-preview/pr-1950/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1950/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1950/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1950/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1950/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1950/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1950/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1950/src/App.js\":\"d9ccafa98aef1d47\",\"/knowledge-medium/pr-preview/pr-1950/src/appUpdate.js\":\"1c65e0db80828b38\",\"/knowledge-medium/pr-preview/pr-1950/src/appVersion.js\":\"eaf70e61a89a2c72\",\"/knowledge-medium/pr-preview/pr-1950/src/bootstrap/initialLayout.js\":\"0f5b8e52a915bf9f\",\"/knowledge-medium/pr-preview/pr-1950/src/bootstrap/openWorkspaceData.js\":\"0707d019aeb95d89\",\"/knowledge-medium/pr-preview/pr-1950/src/bootstrap/resolveWorkspace.js\":\"8ba704ac544c44f3\",\"/knowledge-medium/pr-preview/pr-1950/src/bootstrap/workspaceBootstrap.js\":\"a939f6a12653cc21\",\"/knowledge-medium/pr-preview/pr-1950/src/components/BlockComponent.js\":\"b4c77c3b55f950a0\",\"/knowledge-medium/pr-preview/pr-1950/src/components/BlockCrumbs.js\":\"bbae8127a5a6a0b0\",\"/knowledge-medium/pr-preview/pr-1950/src/components/BlockEditor.js\":\"26ed98cefe79942c\",\"/knowledge-medium/pr-preview/pr-1950/src/components/BlockLoadingPlaceholder.js\":\"1a82e6602fb5250f\",\"/knowledge-medium/pr-preview/pr-1950/src/components/BlockProperties.js\":\"c083e5df994bcd55\",\"/knowledge-medium/pr-preview/pr-1950/src/components/BlockSearchPicker.js\":\"cc48d78de5fa00fa\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ConfirmBulkDeleteDialog.js\":\"9fb678968249d39c\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ConsentDialog.js\":\"985b951c260849e2\",\"/knowledge-medium/pr-preview/pr-1950/src/components/DividerHandle.js\":\"0995255b6ad06173\",\"/knowledge-medium/pr-preview/pr-1950/src/components/DraftEditor.js\":\"c250ea52989f1810\",\"/knowledge-medium/pr-preview/pr-1950/src/components/GutterPill.js\":\"73b70fd0236f8f03\",\"/knowledge-medium/pr-preview/pr-1950/src/components/Header.js\":\"310b02fd270afc53\",\"/knowledge-medium/pr-preview/pr-1950/src/components/LazyBlockComponent.js\":\"80c15dc8e172f0b5\",\"/knowledge-medium/pr-preview/pr-1950/src/components/Login.js\":\"5bc81b7a730c05a1\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ZoomableSurface.js\":\"16f00615f307672a\",\"/knowledge-medium/pr-preview/pr-1950/src/components/editModeKeepalive.js\":\"895e48a60593abf3\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyDisplay/PropertyDisplayScope.js\":\"a34764400a76dcda\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"d497de9587717e36\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/RefPropertyEditor.js\":\"e6d8dce98702b617\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/RefTargetTypePicker.js\":\"2efb207e68bc15ed\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/SelectPropertyEditor.js\":\"2afcf15c3d283b94\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/TypesPropertyEditor.js\":\"2296a090a6b54b86\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/defaults.js\":\"4e98c85104c38855\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/kernelValuePresets.js\":\"a94090b87276990f\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/selectablePresets.js\":\"6ac3790196f60726\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyEditors/typesPropertyUi.js\":\"d0504abfa0b07ad0\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/AddPropertyForm.js\":\"8f40953327c1353f\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/PropertyPicker.js\":\"91696752866b06e4\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/PropertyRow.js\":\"8a16ad8c62eee2bc\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/Rows.js\":\"5773ab3edb420a15\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/actions.js\":\"e08d5399ed9b806c\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/declarationOnly.js\":\"298d1d9f5f0c8d76\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/layout.js\":\"a4291c200332b79b\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/model.js\":\"6c662cb34a1354a3\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/shapeUi.js\":\"7346c91c25481b52\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/shapes.js\":\"964ffe81f481883f\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/usePropertyEditingActivation.js\":\"06196bf6742730ff\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanel/visibility.js\":\"3e76bc54b49e13f9\",\"/knowledge-medium/pr-preview/pr-1950/src/components/propertyPanelSections.js\":\"f4881266e2b1f2a1\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/BlockEmbed.js\":\"47b2cec3ad65c8a7\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/BlockLink.js\":\"21acc867c864299e\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/BlockRef.js\":\"f9ccd0343e548f97\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/CompactReferenceLink.js\":\"3ac4985dff437623\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/ReferenceLink.js\":\"791f3eb93a30613e\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/cycleGuard.js\":\"2bd43afa51873092\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/cycleGuardContext.js\":\"6c3c744a02511e1a\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/linkInteraction.js\":\"0b55bad73a26eba5\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/referenceLayout.js\":\"5c339b67fbcbf27c\",\"/knowledge-medium/pr-preview/pr-1950/src/components/references/useBlockRefAncestors.js\":\"de5c330f672607dd\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/BlockGutter.js\":\"e18fc8fdf975677a\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/BlockInfoDialog.js\":\"b6e257989be823db\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/BlockReadText.js\":\"609ef50ebc73e8cb\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/BlockTypeBlockRenderer.js\":\"186e38e2d57861d6\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/BulletHoverCard.js\":\"fa8c5541e714aac3\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/CodeMirrorContentRenderer.js\":\"7f9658b8f6f658eb\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"eb532dc5007a576c\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/ColumnResizeHandles.js\":\"184bca39dd77c0d3\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"de57d3aa28c49d95\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/DefaultBlockRenderer.js\":\"e685cc1127bdbdca\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/LayoutRenderer.js\":\"049c5715f3767e27\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/MarkdownContentRenderer.js\":\"868d623d3a770b31\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/MissingDataRenderer.js\":\"a6c4421c1c1d59e5\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/PanelRenderer.js\":\"42ac56abbaea07e3\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/PropertySchemaBlockRenderer.js\":\"90ed1f16c0952dc8\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/TopLevelRenderer.js\":\"f3360bd043d68e62\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/blockGutterMode.js\":\"0ddfcca00650b633\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/blockTitleText.js\":\"7eee9a0966142247\",\"/knowledge-medium/pr-preview/pr-1950/src/components/renderer/layoutRootContext.js\":\"d922342e98331d0a\",\"/knowledge-medium/pr-preview/pr-1950/src/components/typeChip/TypeChip.js\":\"f0a42a6b895e266d\",\"/knowledge-medium/pr-preview/pr-1950/src/components/typeChip/chipStyle.js\":\"7cd4a5b1dc7f78fd\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/anchored-floating.js\":\"da291d3fea760111\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/button.js\":\"4a5133d50901c47a\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/card.js\":\"30f7d815b4a24297\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/checkbox.js\":\"b4daea4edc991d26\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/collapsible.js\":\"99550587d2c83fa6\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/command.js\":\"1bee5eb683a87c7f\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/context-menu.js\":\"72b8537e0824ca55\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/dialog.js\":\"5df6728ff98bd10e\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/dropdown-menu.js\":\"6afb87d334e489d8\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/floating-listbox.js\":\"18317cff9f23dd31\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/index.js\":\"e9b0259fe1148e79\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/input.js\":\"4a6f842f43ef00fd\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/kbd.js\":\"b83388a0e17d3639\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/label.js\":\"ffabcbd6d0db2c46\",\"/knowledge-medium/pr-preview/pr-1950/src/components/ui/textarea.js\":\"7a1d0ccd3629206d\",\"/knowledge-medium/pr-preview/pr-1950/src/components/useEditModeYieldKeepalive.js\":\"0d879b7b46dced16\",\"/knowledge-medium/pr-preview/pr-1950/src/components/util/BootFallback.js\":\"4219b6108c759d71\",\"/knowledge-medium/pr-preview/pr-1950/src/components/util/FocusedRowLazyMount.js\":\"611a3119065e665c\",\"/knowledge-medium/pr-preview/pr-1950/src/components/util/LazyViewportMount.js\":\"d8e700e541601439\",\"/knowledge-medium/pr-preview/pr-1950/src/components/util/LocalDbCorruptionFallback.js\":\"4da8bf7286e868ea\",\"/knowledge-medium/pr-preview/pr-1950/src/components/util/error.js\":\"6cab04bb616580f0\",\"/knowledge-medium/pr-preview/pr-1950/src/components/util/lazyMountRegistry.js\":\"c418f5d4a7ccf340\",\"/knowledge-medium/pr-preview/pr-1950/src/components/util/suspense.js\":\"cc7de30bbb8e39fa\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/CreateWorkspaceDialog.js\":\"ab0c4a001699dd05\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/PendingInvitations.js\":\"3223de421044f759\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/SyncProgress.js\":\"2419c37f8d0d91ab\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/UnlockProgress.js\":\"187e82cd81b3bd97\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/WorkspaceKeyGate.js\":\"889b9a57baeaec21\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/WorkspaceSettingsDialog.js\":\"cb5fabad48f9975e\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/WorkspaceSwitcher.js\":\"4970f13860756135\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/WorkspaceSyncGate.js\":\"4c0f3c4ebeaa81dd\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/ConversionFlow.js\":\"bd653fccee059359\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/ConversionFlowHost.js\":\"aded7aa8ec2643fa\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/EncryptionSection.js\":\"a56b48db81a8e779\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/attachmentPrompts.js\":\"f6a9eed4c4b802cf\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/bundleFolderPrompts.js\":\"1249ca913351041d\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/conversionFlowDeps.js\":\"00c020aacdf72504\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/conversionFlowStore.js\":\"b47c1f1489875afd\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/flowUi.js\":\"084bdd383040e9e0\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/conversion/useConversionRun.js\":\"e3656bae8abfbf85\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/keyUi.js\":\"cbb06672a455a796\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/useCloseOnKeyLoss.js\":\"9336593140dfd6bf\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/useCloseOnServerE2ee.js\":\"cf42b21aa18fb7fe\",\"/knowledge-medium/pr-preview/pr-1950/src/components/workspace/workspaceUnlocked.js\":\"71646b102082717d\",\"/knowledge-medium/pr-preview/pr-1950/src/context/backgroundSubtree.js\":\"b8f868d5966bcb7f\",\"/knowledge-medium/pr-preview/pr-1950/src/context/block.js\":\"263e99ab1f24b97f\",\"/knowledge-medium/pr-preview/pr-1950/src/context/layoutWsContext.js\":\"dfb9225b683a9b4b\",\"/knowledge-medium/pr-preview/pr-1950/src/context/propertyDisplay.js\":\"abe439f592af29ad\",\"/knowledge-medium/pr-preview/pr-1950/src/context/repo.js\":\"e517cbe7ca3f4466\",\"/knowledge-medium/pr-preview/pr-1950/src/data/aliasClaim.js\":\"2587eb2dfb3a55c7\",\"/knowledge-medium/pr-preview/pr-1950/src/data/aliasSeatNamespace.js\":\"1351715c2560ad22\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/blockData.js\":\"ac24b825fb498257\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/blockType.js\":\"18f0d326a6a31309\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/changeScope.js\":\"044b505eeaa040d2\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/codecs.js\":\"a830eab49dd989b1\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/derivedData.js\":\"fe9d858a8b13e7ff\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/errors.js\":\"7b0f00d8151bc904\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/events.js\":\"0dbb66e7c800cf3e\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/handle.js\":\"3dc239e1c3ad1efa\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/index.js\":\"8490b4c8d44371de\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/mutator.js\":\"cdcbe6239f9942f1\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/processor.js\":\"7024d57bdc4ba0d6\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/propertySchema.js\":\"8fd5df17a2b928d9\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/query.js\":\"06d25f52688bbc94\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/sameTxProcessor.js\":\"59dffb50ec66a3bb\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/schema.js\":\"3dc239e1c3ad1efa\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/tx.js\":\"3dc239e1c3ad1efa\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/typedBlockQuery.js\":\"3681fc6ae6dc0528\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/user.js\":\"e5b5bae9e3ccc4de\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/valuePresetCore.js\":\"df57e7816a3cba6f\",\"/knowledge-medium/pr-preview/pr-1950/src/data/api/valuePresets.js\":\"33bf0481fe31daae\",\"/knowledge-medium/pr-preview/pr-1950/src/data/attachmentCleanerIOVerb.js\":\"47e22735a8491976\",\"/knowledge-medium/pr-preview/pr-1950/src/data/block.js\":\"cc06df9695b25bd4\",\"/knowledge-medium/pr-preview/pr-1950/src/data/blockCache.js\":\"5177d9427ee7b52e\",\"/knowledge-medium/pr-preview/pr-1950/src/data/blockId.js\":\"f31c4450b56337b5\",\"/knowledge-medium/pr-preview/pr-1950/src/data/blockLiveness.js\":\"adbbd0a2e3c1aaec\",\"/knowledge-medium/pr-preview/pr-1950/src/data/blockMerge.js\":\"1e7f36fbe8b2a4f7\",\"/knowledge-medium/pr-preview/pr-1950/src/data/blockSchema.js\":\"1fb28329df7eda12\",\"/knowledge-medium/pr-preview/pr-1950/src/data/blockTypeLookup.js\":\"ee4af6f6d18718dc\",\"/knowledge-medium/pr-preview/pr-1950/src/data/blockTypes.js\":\"7f6c941a7d52b10f\",\"/knowledge-medium/pr-preview/pr-1950/src/data/childrenView.js\":\"0113f04fae23b70e\",\"/knowledge-medium/pr-preview/pr-1950/src/data/clientContext.js\":\"77359349e3c2c6be\",\"/knowledge-medium/pr-preview/pr-1950/src/data/dbFileSiblings.js\":\"3ea68df9a4444272\",\"/knowledge-medium/pr-preview/pr-1950/src/data/definitionSeeds.js\":\"bcdd7088040b0a0c\",\"/knowledge-medium/pr-preview/pr-1950/src/data/derivedIds.js\":\"2838b5b5b83aefcf\",\"/knowledge-medium/pr-preview/pr-1950/src/data/drawnSubtree.js\":\"b02e6712eb8517ba\",\"/knowledge-medium/pr-preview/pr-1950/src/data/facetBridge.js\":\"c1ad6c9a30a07fbf\",\"/knowledge-medium/pr-preview/pr-1950/src/data/facets.js\":\"5096fe66d8a9fbdb\",\"/knowledge-medium/pr-preview/pr-1950/src/data/globalState.js\":\"48db935ad9e0b645\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/aliasClaimRederiveProcessor.js\":\"253ffac0c71a4d47\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/ancestorBatch.js\":\"cde69695fbc6ede8\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/blockTypeTypeifyProcessor.js\":\"e2d77e03ccbcd3f3\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/clientSchema.js\":\"95681fedb88bfc03\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/commitPipeline.js\":\"fdc6ecc2a5fd63b1\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/devAssertions.js\":\"faa06c92bdcb81a8\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/firstSync.js\":\"920bcdb88dd65b9c\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/freshInitialLoad.js\":\"1b5553963927470e\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/graphBackfillClaim.js\":\"53f09cbfb7649180\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/handleStore.js\":\"3f04ca6e2ea29acb\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/idleMarkerJobs.js\":\"e6bfd3bccd33734d\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/initialDownload.js\":\"0ec53442f6610f7a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/initializeClientDatabase.js\":\"d4a785708efed91f\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/jsonCanonical.js\":\"06934284170dd3a2\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/kernelInvalidation.js\":\"0895374611503d71\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/kernelProcessors.js\":\"76bd24e32a4f3868\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/kernelQueries.js\":\"84adb729bcaf89a6\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/mergeTypeMembershipProcessor.js\":\"03e52cddb90f3224\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/normalizeReferencesProcessor.js\":\"c08835c22e69a7dd\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/poolInstrumentation.js\":\"bce5187349ccb479\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/processorRunner.js\":\"1d3ea1cc66c80186\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyCellBackfill.js\":\"5e7fdacbf181fe0a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyChildMint.js\":\"8c23a23fcf223937\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyChildrenProcessor.js\":\"026f9fc5639eedd1\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyDefinitionChangeProcessor.js\":\"1a74bccdcc2490a1\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyDefinitionSynthesis.js\":\"8391ed0185f062bf\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyEditRefusal.js\":\"bba7ccb2d4014397\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyKeyScan.js\":\"aae4e19e48755eef\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertySchemaResolution.js\":\"d6168d02bbaa157d\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/propertyValueEdits.js\":\"d88cf3a7b2a57b4a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/raiseProtocol.js\":\"f67f9818826bf5b1\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/readBatch.js\":\"2b1c415448cc3f49\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/readerCatchUp.js\":\"e2b3ec1a5ba780f0\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/refProjection.js\":\"12e5efff82f58194\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/referenceTargetLookups.js\":\"68ed34ff2f36b175\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/referenceTargetProcessor.js\":\"a972ac5b9be48400\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/replayMerge.js\":\"c7a7862546aebb5a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/sqlBinds.js\":\"924de240c84c08b3\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"4a8f1b479722c680\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/syncObserver/arrivalProcessors.js\":\"0016fc3b8fb99e89\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/syncObserver/invalidate.js\":\"2bd0920732eb4c36\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/syncObserver/materialize.js\":\"5abe5351017402a5\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/syncObserver/observer.js\":\"8e4bcb70d3827646\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/syncObserver/reconcile.js\":\"fe3ed8fc62abf57b\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/timingMetrics.js\":\"9550c84a12f62183\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/treeQueries.js\":\"4b2d7e1fc5e2915a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/txEngine.js\":\"e37093cbb05239d5\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/txSnapshots.js\":\"cda2589552bfe29f\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/typedBlockQuery.js\":\"c9a15a63da638971\",\"/knowledge-medium/pr-preview/pr-1950/src/data/internals/undoManager.js\":\"7adbb37abcc19aa8\",\"/knowledge-medium/pr-preview/pr-1950/src/data/invalidation.js\":\"71cddd3654c7afcd\",\"/knowledge-medium/pr-preview/pr-1950/src/data/kernelDataExtension.js\":\"5f0c501f1fa8ac08\",\"/knowledge-medium/pr-preview/pr-1950/src/data/kernelPage.js\":\"af588b5e937fb94b\",\"/knowledge-medium/pr-preview/pr-1950/src/data/kernelValuePresetCores.js\":\"5fd75e523d8e980a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/localDbCorruptionSignal.js\":\"5df32d01d4af6cac\",\"/knowledge-medium/pr-preview/pr-1950/src/data/localDbStorage.js\":\"da053055d4c829d3\",\"/knowledge-medium/pr-preview/pr-1950/src/data/localDbVfs.js\":\"a3336e70e24bf009\",\"/knowledge-medium/pr-preview/pr-1950/src/data/localSchema.js\":\"b36174a1f8d3d06c\",\"/knowledge-medium/pr-preview/pr-1950/src/data/maintenance.js\":\"d69793b8049425ac\",\"/knowledge-medium/pr-preview/pr-1950/src/data/mergeProperties.js\":\"a7f7803b1fec0c49\",\"/knowledge-medium/pr-preview/pr-1950/src/data/metricsConsoleHook.js\":\"43f8fb99e2321ec0\",\"/knowledge-medium/pr-preview/pr-1950/src/data/migrationsPage.js\":\"4757e47153cce4c7\",\"/knowledge-medium/pr-preview/pr-1950/src/data/mutators.js\":\"141f8101dfe6128d\",\"/knowledge-medium/pr-preview/pr-1950/src/data/orderKey.js\":\"e5805f00d9fe25f7\",\"/knowledge-medium/pr-preview/pr-1950/src/data/orderKeyPlacement.js\":\"8c91b55db4396a41\",\"/knowledge-medium/pr-preview/pr-1950/src/data/outlineSurface.js\":\"15751cb9a252c309\",\"/knowledge-medium/pr-preview/pr-1950/src/data/pendingEditorContent.js\":\"755c3360dea1ca67\",\"/knowledge-medium/pr-preview/pr-1950/src/data/pendingUploadsSql.js\":\"22595e5d0f1e0f71\",\"/knowledge-medium/pr-preview/pr-1950/src/data/pluginStateExtensions.js\":\"22497c6e0f18cb9f\",\"/knowledge-medium/pr-preview/pr-1950/src/data/powerSyncLogger.js\":\"eea6c1dfd585a4f7\",\"/knowledge-medium/pr-preview/pr-1950/src/data/projectorRuntime.js\":\"d2d15c7b38fecd36\",\"/knowledge-medium/pr-preview/pr-1950/src/data/properties.js\":\"dda47ef95dfbc34a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertiesPage.js\":\"965c9e2730898efb\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertyChildren.js\":\"11e0b76c0e280b9a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertyDefinitionFanout.js\":\"478a355088fe2339\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertyDefinitionMetadata.js\":\"04a3bd5b95b53a90\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertyDefinitionRegistry.js\":\"d36c31ebd503a4b8\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertyDisplayMode.js\":\"5c932941a629a606\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertyRowCreation.js\":\"3baf49b2e2ca3995\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertySchemaCreation.js\":\"9a0a1e0e7b80e8df\",\"/knowledge-medium/pr-preview/pr-1950/src/data/propertySeeds.js\":\"987a13f9cd1de3d1\",\"/knowledge-medium/pr-preview/pr-1950/src/data/recentsPage.js\":\"ffb1a486c23dcca2\",\"/knowledge-medium/pr-preview/pr-1950/src/data/refTargetComparableProperty.js\":\"7430f78be4c2f579\",\"/knowledge-medium/pr-preview/pr-1950/src/data/referenceBlock.js\":\"4460bbf8b0b16678\",\"/knowledge-medium/pr-preview/pr-1950/src/data/rejectedUploads.js\":\"dab8d76c05679a13\",\"/knowledge-medium/pr-preview/pr-1950/src/data/releasePowerSyncConnection.js\":\"f851fffc40f94676\",\"/knowledge-medium/pr-preview/pr-1950/src/data/repo.js\":\"9f344f3f1e3bb491\",\"/knowledge-medium/pr-preview/pr-1950/src/data/repoProvider.js\":\"92758d8816900108\",\"/knowledge-medium/pr-preview/pr-1950/src/data/rowProperty.js\":\"62af5eae8df612d2\",\"/knowledge-medium/pr-preview/pr-1950/src/data/searchFilter.js\":\"b6a41982813cd1ab\",\"/knowledge-medium/pr-preview/pr-1950/src/data/seedIdentityLedger.js\":\"d0e5510e945eadb7\",\"/knowledge-medium/pr-preview/pr-1950/src/data/stateBlocks.js\":\"9f3c8a0c9fb6e197\",\"/knowledge-medium/pr-preview/pr-1950/src/data/structuralEditPolicy.js\":\"9a805ab7f293aaf2\",\"/knowledge-medium/pr-preview/pr-1950/src/data/structuralInsert.js\":\"b36fb3b3bab200c3\",\"/knowledge-medium/pr-preview/pr-1950/src/data/subtreeDelete.js\":\"f191593c99270cfc\",\"/knowledge-medium/pr-preview/pr-1950/src/data/syncStreamLock.js\":\"7060b6246f76bbc4\",\"/knowledge-medium/pr-preview/pr-1950/src/data/syncedTableSqlRecognizer.js\":\"a380245a4fb99b3c\",\"/knowledge-medium/pr-preview/pr-1950/src/data/syncedTableWriteGuard.js\":\"c8914b12fcbdd7ca\",\"/knowledge-medium/pr-preview/pr-1950/src/data/targets.js\":\"553849dd4856384a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typeColors.js\":\"284a7f5e1870eb45\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typeDefinitionMetadata.js\":\"8e29c709af224cd4\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typeDefinitionRegistry.js\":\"8ccbc06dab99adc4\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typeExtraction.js\":\"357f87873237e6e2\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typeInitialValues.js\":\"3d6ce0c83e679ca9\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typePropertyGroups.js\":\"de7b204ed8191dd0\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typeSeeds.js\":\"ea008a9fef780a25\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typeTagger.js\":\"1db269fa127c9673\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typedRecords.js\":\"a473b8de964146c6\",\"/knowledge-medium/pr-preview/pr-1950/src/data/typesPage.js\":\"54a1bb1f5b78fe4a\",\"/knowledge-medium/pr-preview/pr-1950/src/data/userPrefs.js\":\"749ee336cc29617e\",\"/knowledge-medium/pr-preview/pr-1950/src/data/userSchemasService.js\":\"d30bbc0227184ac1\",\"/knowledge-medium/pr-preview/pr-1950/src/data/userTypesService.js\":\"41dfe45032fd3138\",\"/knowledge-medium/pr-preview/pr-1950/src/data/valuePresetRegistry.js\":\"eab8b6cd5c5f645e\",\"/knowledge-medium/pr-preview/pr-1950/src/data/visibleChildren.js\":\"2cbd7ece1b708333\",\"/knowledge-medium/pr-preview/pr-1950/src/data/workspaceConversion.js\":\"c213bff6a718591b\",\"/knowledge-medium/pr-preview/pr-1950/src/data/workspaceFirstSync.js\":\"860fef0a4921e7e1\",\"/knowledge-medium/pr-preview/pr-1950/src/data/workspaceIdNamespace.js\":\"fcc697517f176edf\",\"/knowledge-medium/pr-preview/pr-1950/src/data/workspaceSchema.js\":\"64a1189708b87039\",\"/knowledge-medium/pr-preview/pr-1950/src/data/workspaces.js\":\"e186ecf31e5897e1\",\"/knowledge-medium/pr-preview/pr-1950/src/data/writeAheadLog.js\":\"04e82486e1327c99\",\"/knowledge-medium/pr-preview/pr-1950/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/BlockPasteShellDecorator.js\":\"da8404973b5fbd88\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/atTrigger.js\":\"fa8ac584697a7ea7\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/autocomplete.js\":\"eb0002627e855879\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/codeMirrorExtensions.js\":\"2c0230f9c3272e13\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/contentFlush.js\":\"ba841d7ef20399a0\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/defaultInteractions.js\":\"e7875b991398178b\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/editSettleSignal.js\":\"abf3d8d8eef3dc71\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/insertImage.js\":\"d3d469e4b5567951\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/referenceCompletionRange.js\":\"50f6abc7305e0560\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/referenceTargetTypes.js\":\"845491afd6bbe848\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/syntaxContext.js\":\"772f5fe4a2bbbf2f\",\"/knowledge-medium/pr-preview/pr-1950/src/editor/triggerMatch.js\":\"5e72e3999f497bb0\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/AppRuntimeProvider.js\":\"341f359b00d0ac1b\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/BlockFocusShellDecorator.js\":\"f449cfbb39e06a96\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/ExtensionRenderBoundary.js\":\"7f2b30334fb67f8a\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/PanelContentRecovery.js\":\"b445f2ba9486aa13\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/apiCatalog.js\":\"591d809c13b9c135\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/appRuntimeController.js\":\"889d9050016ad09d\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/approveExtensionHere.js\":\"d4f60514171dda10\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/armedCutAppMount.js\":\"77a5cdb9a1c0f217\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/batchableKeyedStore.js\":\"2385a883eee89e39\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/blockInteraction.js\":\"20ba9c42b9a15c03\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/blockSelectionAction.js\":\"d3b58171ea61007d\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/buildApprovalRecord.js\":\"fcac33670b17a31b\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/compileExtensionModule.js\":\"3c92414cfa5e0840\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/compiledModuleCache.js\":\"897517b0b1fa5ff4\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/confirmExtensionApproval.js\":\"bde722805c15e7af\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/continuousGestures.js\":\"9196aaf71c60d193\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/core.js\":\"4236551d0262d313\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/defaultRenderers.js\":\"3dad4cc93f37088d\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/definitionFanoutAppMount.js\":\"695a7705d1881d21\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/dialogAppMount.js\":\"9c6f0f21fc0692c9\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/dynamicExtensionSeeds.js\":\"d43d218d71948e51\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/dynamicExtensions.js\":\"31d7f86d087b8daf\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/exampleExtensions.js\":\"766e39df44c04f4e\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/extensionApprovalStatus.js\":\"28c31631684e4045\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/extensionImportPolicy.js\":\"24cfd923ba77f07e\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/extensionLoadErrorToast.js\":\"e06846a196ca0f51\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/extensionLoadErrors.js\":\"1e710af42c1109c9\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/extensionLookup.js\":\"4f1643073ad8682e\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/extensionToggles.js\":\"2fefb2a336b6ee65\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/extensionUtilitiesCss.js\":\"82ad54d84e940060\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/kernelPageDeletionGuard.js\":\"9afdbc7229b9b70d\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/liveRuntime.js\":\"442be68ea795ab23\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/normalizeExtensionSource.js\":\"3b5078c4cf67c372\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/openExtensionsSettings.js\":\"a29a21e00e41509c\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/overridesCache.js\":\"a82536624d7c3870\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/pluginIds.js\":\"5289d4d612455ee2\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/processorRejectionToast.js\":\"718571d394f7886a\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/runtimeActions.js\":\"9e47931888270148\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/runtimeContext.js\":\"06e3c14ba7f5635c\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/staticAppExtensions.js\":\"85a9843a62f4c216\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/staticDataExtensions.js\":\"01d3ed95d32e60c9\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/toastAppMount.js\":\"2b7eaa4636ee2207\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/transpileExtension.js\":\"b63420e93718f19d\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/useOverrides.js\":\"1432eac78be48479\",\"/knowledge-medium/pr-preview/pr-1950/src/extensions/useShortcutSurfaceActivations.js\":\"1f0e9635f8f61450\",\"/knowledge-medium/pr-preview/pr-1950/src/facets/discoverToggleTree.js\":\"ef7591b1f0e592c7\",\"/knowledge-medium/pr-preview/pr-1950/src/facets/facet.js\":\"3875cbe75ebe22ab\",\"/knowledge-medium/pr-preview/pr-1950/src/facets/resolveAppRuntime.js\":\"cf439ea984be7819\",\"/knowledge-medium/pr-preview/pr-1950/src/facets/runtimeEvents.js\":\"623a277304811240\",\"/knowledge-medium/pr-preview/pr-1950/src/facets/togglable.js\":\"9f6e0a9859a800df\",\"/knowledge-medium/pr-preview/pr-1950/src/facets/variantFacet.js\":\"f74e398b1c5746af\",\"/knowledge-medium/pr-preview/pr-1950/src/facets/verbFacet.js\":\"93248e990682978d\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/block.js\":\"e987a767133a18d1\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/focusedChild.js\":\"d22c8628d3a4836b\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/propertySchemas.js\":\"8b524d32739c996a\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/typeRegistry.js\":\"93cbafc3617e51fe\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useAncestorCrumbs.js\":\"4a43884bbce6431e\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useAutocompleteListbox.js\":\"40068e5c4633853e\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useDebouncedSearch.js\":\"3f74b6cebdf9d0bf\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useDebouncedValue.js\":\"9e5a2c7c025c7e74\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useFacetValue.js\":\"83e056b33d270258\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useIsFocalRender.js\":\"b8dd7bfb75407c35\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useIsReadOnly.js\":\"ecd30f97f2fcc7b1\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useMaterializeBacklog.js\":\"e5e391a8c000489a\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useMinuteClock.js\":\"b62d9c6c1b85db6e\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/usePanelLayoutProjection.js\":\"4ece6408f3c67324\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/usePendingInvitations.js\":\"7d5568f3755d6754\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useRendererRegistry.js\":\"e0b85306b1fa6c8a\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useRetainedFieldRows.js\":\"042f94b0f55bb779\",\"/knowledge-medium/pr-preview/pr-1950/src/hooks/useWorkspaces.js\":\"f0a997424b27b52e\",\"/knowledge-medium/pr-preview/pr-1950/src/lib/utils.js\":\"8932581bdd3dfeb7\",\"/knowledge-medium/pr-preview/pr-1950/src/main.js\":\"21544d68c5b71eb6\",\"/knowledge-medium/pr-preview/pr-1950/src/markdown/MarkdownImage.js\":\"ac1e44154b0827a7\",\"/knowledge-medium/pr-preview/pr-1950/src/markdown/blockSeparators.js\":\"996a6b9b91becdd0\",\"/knowledge-medium/pr-preview/pr-1950/src/markdown/context.js\":\"39387b9212bc74ad\",\"/knowledge-medium/pr-preview/pr-1950/src/markdown/defaultMarkdownExtension.js\":\"343f497f3e697a9e\",\"/knowledge-medium/pr-preview/pr-1950/src/markdown/extensions.js\":\"155379203502c29b\",\"/knowledge-medium/pr-preview/pr-1950/src/markdown/renderMarkdownHtml.js\":\"aec788f4a6c17349\",\"/knowledge-medium/pr-preview/pr-1950/src/minimal-editor.js\":\"c82584f6b2c831d5\",\"/knowledge-medium/pr-preview/pr-1950/src/paste/armedCut.js\":\"efdc0a64e6562cbb\",\"/knowledge-medium/pr-preview/pr-1950/src/paste/captureMediaVerb.js\":\"44b2eaa7d81175d9\",\"/knowledge-medium/pr-preview/pr-1950/src/paste/clipboard.js\":\"8f9a604cebbfb4a1\",\"/knowledge-medium/pr-preview/pr-1950/src/paste/decision.js\":\"22f5522f409e3f4e\",\"/knowledge-medium/pr-preview/pr-1950/src/paste/operations.js\":\"5b8b85ba9991b529\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/account-header/AccountHeaderItem.js\":\"86108d13acac3705\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/account-header/index.js\":\"ede76ba9b322eded\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"528397a0420c90fd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/askAgent.js\":\"7da291ab43cc3d20\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/askedStore.js\":\"deb2732fdff1a19c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"bc85f037112f4376\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/chipState.js\":\"371683f827c38ed2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/dataExtension.js\":\"a93160be80a278bf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/index.js\":\"caf67c5cf611f593\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"97e00a9ab9f74601\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/retryAgent.js\":\"c5eae54a70f15ffd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-dispatch-companion/schema.js\":\"8dceb56c3c7eebd2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/AgentTokensDialog.js\":\"a0355c1dc5abf470\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/BridgePairingDialog.js\":\"579c6410ef4972b9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/addMedia.js\":\"f59c2933adf84508\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/backlinks.js\":\"c61db4634ec003cf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/block.js\":\"14fb2d7763deca42\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/context.js\":\"0d63436191587a4d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/displayIds.js\":\"2d0536ab21b5d3b3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/index.js\":\"5b8eba2b45ce2981\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/outline.js\":\"13672dfebca805ab\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/properties.js\":\"7aaf836a9f91c7e4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/refs.js\":\"88d756d722e41174\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"f6aa26cbfc3d34a7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/search.js\":\"92b33d74921deb98\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/shared.js\":\"392416ae739cdcbe\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"553865fa5aa56c85\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentViews/text.js\":\"211b93845561b876\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/agentWrites.js\":\"e791befd4d911555\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/authoringCatalog.js\":\"1b6410a744f039c5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/blockRefTargets.js\":\"594a9d50e7843e23\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/bridge.js\":\"3a6d47fad00d308d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/bridgeLoop.js\":\"9a699e8ea54278dd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/changeHistory.js\":\"b907b74ad65b5e0a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/commands.js\":\"49bf6242e478274e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/commentsCommands.js\":\"2923d99bd124c1ff\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/dataExtension.js\":\"511ea60311f0a8c8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/dataModelGuide.js\":\"ee66d0418d39bb8e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/dayPropertyInputs.js\":\"271289962746ed61\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/describeRuntime.js\":\"9e9ceeccb6b5dcbd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/extensionLint.js\":\"315a4f55baa4ca83\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/grainAudit.js\":\"4efbd0a91ef4c6fb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/healthCommand.js\":\"ebb4c6baa9c6ac72\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/index.js\":\"c08b503dd840a247\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/presetIdentity.js\":\"abcf9ee770b7f10e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"4c31532192799eb4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/readMedia.js\":\"47942f25a367972d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/schema.js\":\"fada068e6ef1b25c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/serialization.js\":\"d4e28c9a6210201b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/targets.js\":\"262ab126e085c905\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/tokens.js\":\"b10a53c6361c8e9b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/watchEvents.js\":\"96849ed51e59ae64\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/workspaceGuard.js\":\"64d4a3246fd8d460\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/agent-runtime/writeCommands.js\":\"06c4ec8bb23e26cb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/AliasCollisionToast.js\":\"5a36566a43e273ef\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/DuplicateNameBanner.js\":\"0353b3ffa7c9fb52\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/collisionMerge.js\":\"19094eee25a0a452\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/dataExtension.js\":\"d9b5f80936a613bb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/index.js\":\"e1f8bbb07259c044\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/mergeCollisionAction.js\":\"b584c7b73040d100\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/pageStyling.js\":\"73f771928b3aea95\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/rejectionToast.js\":\"1a0fd0758acd1a94\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/alias/syncProcessor.js\":\"6768da5692deaf0b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/actions.js\":\"651ca5f8169d2580\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/addComment.js\":\"c0842f011a10932b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/anchor.js\":\"e8670b86e6262dd5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/anchorState.js\":\"407a8cfbdc6c6859\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/commentCard.js\":\"0da5d65aa2a557b1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/commentLinks.js\":\"0b3018cda0d3f0e3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/commentMoveActions.js\":\"4b2a20dfe9e267fa\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/commentTargetPicker.js\":\"44e42637ff24da4c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/confirmThreadDeletion.js\":\"bf0226e72c30f8c4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/container.js\":\"1404aadc18c43071\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/dataExtension.js\":\"3137c50a529eb5d9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/deleteComment.js\":\"f2a79c86ba01a665\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/highlights.js\":\"748e74d5bbd03891\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/index.js\":\"840d42583b223625\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/linkedCommentsPill.js\":\"2f9cec14dd96432b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/margin.js\":\"53070f7a3d2a645d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/marginAnchorLinks.js\":\"a93595ee8aed689d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/marginSchema.js\":\"07e74bbc3eae998a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/newComment.js\":\"4eca88ab22f69cff\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/placement.js\":\"f83263b29d76fcca\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/queries.js\":\"d6fa68eb7e25bf35\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/quotePosition.js\":\"b1d9ce08ec7a8cad\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/quotedIn.js\":\"b1f5dbb88395a13b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/quotedRange.js\":\"31c3b17de53febcc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/rangeRefs.js\":\"d87efd64a9664b53\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/readHighlights.js\":\"bc76f3ed869e4cd8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/readSelection.js\":\"ac57be9a2c3064a1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/readSelectionUi.js\":\"bda1571128499acf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/reanchor.js\":\"dbc3b74bb6ffa7fc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/schema.js\":\"1ab0c808e3129fe0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/scope.js\":\"071867e803b5a0c0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/scopeThreads.js\":\"29e4ae6f3bcd8a1f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/splitRetarget.js\":\"15e23cf617a77aeb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/suggestionCard.js\":\"25f5ce49fc7c2bf5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/suggestions.js\":\"ab6cf7ac1a8811b5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/summaries.js\":\"ca2c861ad36844e9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/summaryBatch.js\":\"e3929c49b2b10a68\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/surface.js\":\"2edea3160ba9102a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/threadNavigation.js\":\"8aa9c01fc55cffe0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/threads.js\":\"6b1f114d35dca8dc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/ui.js\":\"1200a8765b2d7189\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/annotations/uiStore.js\":\"2c9288e088cd8269\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/app-intents/appIntents.js\":\"77dc8b98073c376e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/app-intents/confirmSharedContent.js\":\"d98282aec92e7aba\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/app-intents/index.js\":\"29c796899a9ba520\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/app-update-prompt/index.js\":\"46c7469a8e66db0d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/app-update-prompt/status.js\":\"f4e307e8781a5a9d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"651fb7241dcbc472\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/MediaBlockRenderer.js\":\"1c337353836bcc0c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/MediaDownLaneReplicator.js\":\"d16e902f23433e51\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/MediaUploadReconciler.js\":\"768ba591c03385ca\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/assetDownLane.js\":\"b37927b45ddd3fd8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/assetResolver.js\":\"1bb68f464fbe4aae\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/assetUpload.js\":\"094382bcae199d0a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/attachmentCleanerIO.js\":\"734d98049fad2790\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/audit/supabaseAuditIO.js\":\"c908c037c6cac91a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/blobStore.js\":\"2b19a8739d5e945b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/browserMedia.js\":\"6d6448aaf9bd3cf4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/byteStore.js\":\"d2f6eed64e37854a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/cleanerIO.js\":\"d0c1ad3dfc150ae1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/cleanupAttachments.js\":\"8625983820cb67ee\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/dataExtension.js\":\"650b8482c048472d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/downLane.js\":\"4ab90e2d1f658efd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/index.js\":\"dfdf31c6515c9587\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/insertImageContribution.js\":\"ff8bec4563412faa\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/laneArming.js\":\"8ff44b8c8a92d0b6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/laneLock.js\":\"feaae4d8481067c9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/mediaBlock.js\":\"bcfbe80a7c978f64\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/mediaCapture.js\":\"63603ea0d7607c2d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/mediaLanes.js\":\"7f10b44eab3e1ffc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/mediaViewers.js\":\"07605515dcc4eb2f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/mediaViewersFacet.js\":\"7e1a3fc8da73d08a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/pasteCapture.js\":\"d33e578536e2b110\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/resolver.js\":\"085e5582cf1b8d0f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/retryUploadsAction.js\":\"c59479704df63dbb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/storagePaths.js\":\"a22c06ce06d8a52a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/uploadDrain.js\":\"f77cb69ce88d5c67\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/uploadLaneStatus.js\":\"09348e0783c2377d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/uploadReconcile.js\":\"d851b7104767ccca\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/uploadRecovery.js\":\"9d1e84f3e8b0f0b7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/uploadStore.js\":\"97a73eb361d90705\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/attachments/useAssetObjectUrl.js\":\"fced0889667e14ed\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"f7f9594b2c8184aa\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks-view/BacklinksViewSection.js\":\"a45267ab2fbe6e0b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks-view/facet.js\":\"d22b645fd078c414\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks-view/index.js\":\"4e42c84de2de0bf5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks-view/prop.js\":\"6b023ae8a26e9e89\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/BacklinkFilters.js\":\"375e09cec35e2d26\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"4565785d78efe297\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/BlockEntry.js\":\"dcc842af2fc53716\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/LinkedReferences.js\":\"3c8d8fdaa5ef94f7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"5444cc7ca51a3d54\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/dailyNoteDefaults.js\":\"da6c484a0639c837\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/dataExtension.js\":\"af7d013518e3dc1d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/edgeExclusions.js\":\"137ab627502d8001\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/filterProperty.js\":\"08c7cfd51f651924\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/index.js\":\"30a687cc42edd88c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"206c00dddf782af2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/inline-counts/applies.js\":\"5faf9620301d839c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/inline-counts/countQuery.js\":\"cf8ac6e2f14d619d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/inline-counts/expansionStore.js\":\"845cc9ff1684164e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/inline-counts/index.js\":\"86f849cf367aa2ca\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"3a77475272e9f9f9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/presentationInvalidation.js\":\"c18a4e2a1f7860aa\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/propertyEditorOverride.js\":\"a374e7ef3c77beb6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/propertyFilter.js\":\"a171f5c98bbe79ce\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/query.js\":\"50e74d47e6292bb6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/resolveFilter.js\":\"d41950754a7c00cd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/sourceBatch.js\":\"7023bc8b0f017ba5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/sources.js\":\"fcca207eab4d195a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/useBacklinks.js\":\"b979ae003fd0ea45\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"8e58dd5353bd461f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/birthday/BirthdayCelebration.js\":\"4245e0a6c0d112c2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/birthday/BirthdayOverlay.js\":\"17ad14f0a9d07a0f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/birthday/gate.js\":\"a2889c4c4e590222\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/birthday/index.js\":\"9a115490875e7914\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/birthday/wolfTheme.js\":\"264d883457f42648\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-drag/BlockDragLayer.js\":\"30ca457080a68daf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-drag/dragController.js\":\"6d07d2d12884dc57\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-drag/dropTarget.js\":\"9365deb67d9fe678\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-drag/index.js\":\"5f58b3b03cdc7c26\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-drag/projection.js\":\"3da3546fb58ee2c9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-info/BlockMetaCard.js\":\"5b1abe3dd0f6babd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-info/index.js\":\"cf8bfb3197181898\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/AddTagDialog.js\":\"00ca2bcd4fd49be2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"9e95d64013c2792b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/TagNameIssueHint.js\":\"b40cb497067d5bf0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/addTagAction.js\":\"ae0c84e0c2df7604\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/appendTag.js\":\"268ff674f23767d6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/config.js\":\"bcea6687907f0b0e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/dataExtension.js\":\"20da689947c34b97\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/index.js\":\"cad2de123a746449\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/block-tagging/propertyEditorOverride.js\":\"e30fc083a60b3a4c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/breadcrumbs/BreadcrumbList.js\":\"e72ea94e3c4f6d4f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"fccb8ea3a0c8edc3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/breadcrumbs/Breadcrumbs.js\":\"d243005fea1cf8e4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"2599fe92b5f34d22\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"1dc7e591746c6c3c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/breadcrumbs/index.js\":\"095404660b23bc3b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"ed2a1f926e185e71\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/CharacterCountItem.js\":\"34eaf864c2eb038d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/ProfilePropertyEditor.js\":\"b8428d2e8a80ad0f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/actions.js\":\"27c77dbe5884a54f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/blockType.js\":\"787d95cf420ae165\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/charCount.js\":\"7a9de222e1358e64\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/dataExtension.js\":\"53a5f773124e1ef3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/index.js\":\"c36fcce88f0081fc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/profiles.js\":\"145397e0eee7df5d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/properties.js\":\"a824018ad1b5c27d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/subtree.js\":\"2ec6d640247d5cc6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/character-counter/textCounts.js\":\"4da91cf7dd2245ba\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/colemak-keybindings/index.js\":\"b75589db27393f6a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/command-palette/CommandPalette.js\":\"990c1f1e8f775c2a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/command-palette/HeaderItem.js\":\"78bc4c94f457724f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/command-palette/context.js\":\"ff0efdaa190fff2f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/command-palette/index.js\":\"20822522757d5ce5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/command-palette/selection.js\":\"334ff38c55ec760d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/command-palette/toggleStore.js\":\"1d7c06bcf47c1d06\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/command-palette/useCommandPaletteActions.js\":\"3c44c1bb6426d561\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/ContributorBadges.js\":\"a439fa26b4357a2c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/ProfilePicture.js\":\"2178777b04998eea\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/author.js\":\"968097f975887be6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/codeMirrorExtensions.js\":\"44fb27cb1ab174f6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/dataExtension.js\":\"eccd46cf93237839\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/index.js\":\"55c9412c4484e444\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/mentionAutocomplete.js\":\"66555af2acd24c0d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/processor.js\":\"bdfbdfb4cf78f71c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/profiles.js\":\"4d6e7e132a94c32b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/queries.js\":\"e08b3b305e18b0a1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/schema.js\":\"a79f791081ab6679\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/contributors/useCommentAuthor.js\":\"a43a669769ebf023\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"cfcbcb1bb1d344ad\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/cursor-follows-scroll/followOrigin.js\":\"678429346b65f5db\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/cursor-follows-scroll/index.js\":\"9a1fbf9a782643c6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"384cb168ed01ac21\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"c6c0d0718800c525\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/CalendarGrid.js\":\"a7cd67c3314e00c8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/DailyNotePicker.js\":\"ce6fa627f2e7b7df\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"36ce59a20a618cdb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/DateNavDecorator.js\":\"9ad421d1b621ce3b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/DateScrubOverlay.js\":\"7d1585754a4bf06b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/DayPropertyControl.js\":\"bcbe08da31a5d5f1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/DayValueReferenceControl.js\":\"fe14d78b1cf764bf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/HeaderItem.js\":\"80d3f704d37cb342\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/ReschedulePicker.js\":\"ad9f1b87db3f3fa7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/SpreadDatesDialog.js\":\"b8866978f19202c4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/actions.js\":\"a88728fd430fdf89\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/blockDateAdapter.js\":\"bed992c73a8c2528\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/calendar.js\":\"e208cdd316586ab7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dailyNotes.js\":\"b8545b314797fb0f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dataExtension.js\":\"8bffa4dbdec87671\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dateScrubActions.js\":\"d044dc38ceca97cb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dateScrubGesture.js\":\"4d924e8c6deb9d0a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dateScrubGestureActions.js\":\"e8737a3a6e3781a6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dateScrubRecognizer.js\":\"d82d2b42ff5a0ba7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dayProperty.js\":\"291b0fdde35fef5e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"cda26b70ad899fc1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/deletionGuard.js\":\"ca22808f80a0bdbd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/dueQuery.js\":\"6c4dc37f2ba6ae82\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/index.js\":\"6217781280612cab\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/landing.js\":\"5cb6dbaf4d4f1d01\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/localSchema.js\":\"87b0c6fd2060ba42\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/referenceDateAdapter.js\":\"280665045ae1ad65\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/rescheduleAction.js\":\"f8fe8a24223665ce\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/schema.js\":\"f5cee4b03017579a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/spreadBlockDates.js\":\"781b019752b20326\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/spreadDatesAction.js\":\"72a467ace2046a6d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/today.js\":\"37e89fffe2d9b3cc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"7ad2be7c119f2faf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"768dcd9449c8fbf8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/audit.js\":\"6657db69e2aa9739\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/auditAction.js\":\"8332334905c83870\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/auditRanges.js\":\"23e9fed51ce7ab4f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/diagnosticsSource.js\":\"3d02c33a53e0242c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/divergenceScan.js\":\"cbd4452598637bdf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/index.js\":\"b2a35cd1f31f26ea\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/propertyChildrenChecks.js\":\"e508bbb07fc76271\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/referencesMirror.js\":\"cfbcb63077d47e64\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/rowJson.js\":\"8d7e97d2ff11ea28\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/schedule.js\":\"b92fc4528c443d0f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/data-integrity/store.js\":\"ea6db6523f220782\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-maintenance/action.js\":\"6a8d69c635330fe0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-maintenance/index.js\":\"44581870ff9ab815\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-maintenance/plugin.js\":\"e616baf0562b8997\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"237d5a7e7bdda7c9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/actions.js\":\"d0716ff9cffcb728\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/changeMarker.js\":\"e2cbd806246cee36\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/diagnostics.js\":\"46cbbc77f102aeee\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/fileSystemAccess.js\":\"3239a307292e8d42\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/filenames.js\":\"2f8db8f1f23ce4d0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/index.js\":\"89f2a7fcc975206d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/mirror.js\":\"51638c4b16e86c0d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/runLock.js\":\"853f41b658249a40\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/runtimeHealth.js\":\"37ce420c89b43d9d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/schedule.js\":\"c1ba366072aa9579\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/db-mirror/store.js\":\"897618ea891c7b46\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/default-themes/index.js\":\"8b247c3403f6f8c6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/default-themes/themes.js\":\"15141f02e76aae74\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/diagnostics/facet.js\":\"d22c4ea4c98a5a15\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/diagnostics/useDiagnostics.js\":\"6efcb35901155436\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extension-prompts/dismissals.js\":\"308979bfb9b97564\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extension-prompts/index.js\":\"de20f8d3a8c4522e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extension-prompts/status.js\":\"d94762046e0145f7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extension-prompts/store.js\":\"3928e3fe6e797f51\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"cf3c41ae13cdb745\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/ExtensionsSettings.js\":\"30e5c320bad48ffa\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/actions.js\":\"61d9d360217148b1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/config.js\":\"550eab76f4f68b72\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/dataExtension.js\":\"bffb9813d971b347\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/effect.js\":\"166f1a5c88e45511\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/index.js\":\"1b0386ba6fb6f050\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/propertyEditorOverride.js\":\"0d5a2fa9dda83412\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extensions-settings/useToggleTree.js\":\"af2ab5a93976ad2c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extract-type/ExtractTypeDialog.js\":\"7ec52be0d81f5aab\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"051c6eee0b532977\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extract-type/PropertyShapePicker.js\":\"7e0a51668db0aa4a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extract-type/action.js\":\"8ca12cc1fe9e4e4d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/extract-type/index.js\":\"f601324a225ebc68\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/find-replace/FindReplaceDialog.js\":\"db6da6fbe2064603\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/find-replace/HeaderItem.js\":\"6f84af427facbcac\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/find-replace/dataExtension.js\":\"3a8a616e4fd93c3d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/find-replace/index.js\":\"ca3ff05b0625e9bf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/find-replace/search.js\":\"6157dff3f2d3d828\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/find-replace/toggleStore.js\":\"d27682a0ef67dd13\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/LocationPropertyEditor.js\":\"b860aeceadd8da7c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/MapView.js\":\"d7c43fdcfd054557\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/blockTypes.js\":\"76bf5dcfb362204d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/codeMirrorExtensions.js\":\"db7c13988c1bb82f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/createOrFindPlace.js\":\"a70c90e5cc75c854\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/currentLocation.js\":\"4701ba637601c91a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/dataExtension.js\":\"9c04ea08ec9bc178\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/geoContentDecorator.js\":\"0d64aff3a207bd54\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/googlePlacesClient.js\":\"82ea429d2001e569\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/index.js\":\"21c3f9d4a17f3bf6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/locationsPage.js\":\"2b92b5f2f1d437ca\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/mapViewport.js\":\"c233f1492518e8ff\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/pickCurrentLocation.js\":\"eec7bca1e997c16f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/placeAutocomplete.js\":\"3086875a696fc778\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/placeNameCollision.js\":\"f9dc54b2b5402cb1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/properties.js\":\"52c10c0da6cb00a9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/propertyEditorOverrides.js\":\"5aa6be0aa2f2caca\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/query.js\":\"7a187de9f005437b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/geo/usePlaceSearch.js\":\"7a6daf7a8b88b0c4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"84c5e77601549ed2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"6ec3114b196ca4a1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"0eb75d4eb198cf5c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/config.js\":\"92fba9c3c6afb81f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/dataExtension.js\":\"da698cc4b21788f0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/facet.js\":\"6f95ba9963cbecd8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/grouping.js\":\"cf45dfe17fbd02ae\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/index.js\":\"18086af57fcf76c7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"eca422abd355dea9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/query.js\":\"a052dd69b5b01fc9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/resolveConfig.js\":\"aa88f11ca69fb401\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"79045d2025c6bfb4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"03e1432707c99b0e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/HtmlDocumentContent.js\":\"c71401c60d5319c3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/HtmlFrame.js\":\"9ec52c420db5d7bb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/actions.js\":\"77ced009bfc4da0b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/blockType.js\":\"ca2aece260787689\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/confirmRunScripts.js\":\"6087902254184914\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/dataExtension.js\":\"f3c6062fbf3816bc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/frameAnnotations.js\":\"5a3e0f3f59d6a890\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/frameDocument.js\":\"41ed5ca64428659d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/frameTheme.js\":\"1866487a62eb1e0e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/index.js\":\"68e1b484de4d183f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/scriptConsent.js\":\"34ef938b80288ae0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/sourceMap.js\":\"fccd485de53674c9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/html-document/useDocumentScripts.js\":\"91307e5b9a4766af\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/interaction-metrics/index.js\":\"5c797dab55235d89\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/interaction-metrics/record.js\":\"e728f056dd95f3bd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/interaction-metrics/recordStore.js\":\"ba2f3c471b6bbdca\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/interaction-metrics/responsiveness.js\":\"8069616f13d0d5e2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/interaction-metrics/schedule.js\":\"39a21896090cae21\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/interaction-metrics/sessionContext.js\":\"e7506d873f590b0c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"06c247dd5a1c6f88\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"5d2ab7917c3b45e9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/actions.js\":\"60c44c6a5e4aaa73\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/config.js\":\"b193379d85ee1c4c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/dataExtension.js\":\"c1cc1aec11a5d510\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/effect.js\":\"43a9bca4a223f754\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/index.js\":\"eaae676d6ae607f1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/keyCapture.js\":\"73e134625bace340\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/overrideStore.js\":\"1cdd9dd85cd084ef\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"e2e96191fee19548\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/left-sidebar/HeaderItem.js\":\"73d393d0b771e461\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/left-sidebar/LeftSidebar.js\":\"360cfd814c3c7594\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/left-sidebar/actions.js\":\"9a1e9ee0bd003bf6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/left-sidebar/facet.js\":\"d4c0819534db1cc9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/left-sidebar/index.js\":\"15e0348e0b53d97b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/left-sidebar/shortcuts.js\":\"b764323b9ee8bf8a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/left-sidebar/toggleStore.js\":\"b3947f99bda352c6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/merge-blocks/MergePicker.js\":\"e23844d38160a8b0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/merge-blocks/index.js\":\"2dc8af890a24772a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/merge-blocks/mergeAction.js\":\"58306614015412fe\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/merge-blocks/strategy.js\":\"a1c5c2f17a926f4a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-bottom-nav/Button.js\":\"37edaaa2acfc766a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"5b8e8ff736a7d1c5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-bottom-nav/defaultItems.js\":\"8f4a857deb38b9f2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-bottom-nav/facet.js\":\"f7202618185436d2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-bottom-nav/index.js\":\"32b02077965fe146\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"33631bfd88648998\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-keyboard-toolbar/actions.js\":\"5604c02ffc2942c5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"310109bae48279bd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-keyboard-toolbar/facet.js\":\"c2b29ac143718d0a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/mobile-keyboard-toolbar/index.js\":\"2599bf50985ae6ab\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/move-blocks/MoveDestinationPicker.js\":\"6e4574524222b903\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/move-blocks/blockSubtreeMembership.js\":\"d6d8c846249c56ce\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/move-blocks/contextMenuItem.js\":\"f948d534dfcffb45\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/move-blocks/index.js\":\"32f04594ef4424ce\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/move-blocks/moveAction.js\":\"bcfa72d6c981d6c2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/move-blocks/moveBlocks.js\":\"76fc4afa3f9e5b70\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/move-blocks/selectionAfterMove.js\":\"fc40d007dd069e43\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/TutorialBanner.js\":\"62058f10271f6bab\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/action.js\":\"b91836a6bb3f5bbe\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/bannerDismissal.js\":\"a0c33264ba080bc7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/documents/cheatSheet.js\":\"30ca372a999c09a0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/index.js\":\"2bce003b09ee2a4f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/keys.js\":\"22b924d0b92922ed\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/landing.js\":\"a5ac3780a33e581f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/outline.js\":\"555c40fc35a82f26\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/onboarding/seed.js\":\"92854bbd482a052d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/PerfTrendDialog.js\":\"37d4cb3b41b8a449\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/analyze.js\":\"47974a5ad6733fb4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/diagnosticsSource.js\":\"fd8f84eaa31673dd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/index.js\":\"04d0cbbbc73b49e5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/load.js\":\"79211c884884f4b0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/monitorRun.js\":\"6b130e52ac9781ef\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/schedule.js\":\"1c22195076334bb5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/series.js\":\"202c3d17d6e316cd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/store.js\":\"4ff5a2b66c90fed1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/trendAction.js\":\"1522185dd5f54149\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/perf-monitor/verdict.js\":\"84766a16dc981ffd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/plain-outliner/clickToEditAction.js\":\"85bc737a9dff37e1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/plain-outliner/index.js\":\"23a4c5ff3282025e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/plain-outliner/interactions.js\":\"894c0ab7f2e787c1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"077b65409ad77a06\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/MigrationGate.js\":\"21694f39b7b1f32d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/MigrationGateDialog.js\":\"484325f81a4046ed\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/action.js\":\"0e826feb2b3a0b38\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/index.js\":\"83c800ef76b9c86f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/localRunMessage.js\":\"36c72d1ff31c058d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/plugin.js\":\"d6780207cb9f30ed\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/progressReport.js\":\"164770f2961b2aa9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/properties-migration/sweepProgress.js\":\"501dc10e29ea879c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/FieldRowRenderer.js\":\"85bd89af4cf405b6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/ValueRowRenderer.js\":\"2eca07d7c274a79d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/actions.js\":\"3ca9067331e9b83f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/autocomplete.js\":\"87b7471a273c1e74\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/fieldRow.js\":\"6c1a450294dc4917\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/index.js\":\"9d0ad297728c47e1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/referenceWarning.js\":\"17c199861c9246da\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/valueAutocomplete.js\":\"f64b2c2d1bf19d7d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/property-rows/valueSchema.js\":\"bc8e24f9e7dd84d5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/quick-find/HeaderItem.js\":\"9f7e3871e5a260b4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/quick-find/QuickFind.js\":\"0f3e7e1c4cd9e131\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/quick-find/index.js\":\"39544331832a4e81\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/quick-find/recents.js\":\"1fba67873cfdb93f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/quick-find/resultItems.js\":\"3ecc5544f0219966\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/quick-find/selection.js\":\"349766eb1168d1b0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/quick-find/toggleStore.js\":\"87c82be222fdd9e0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/recents/HeaderItem.js\":\"190deaa8ca371786\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/recents/RecentsPageBlockRenderer.js\":\"76b988796d04c45c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/recents/grouping.js\":\"cc136ac641d7fd9e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/recents/index.js\":\"eb77aa52f0f43271\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/recents/target.js\":\"c0b5cbe5baa01517\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/codeMirrorExtensions.js\":\"2f6d29dc0fc7edf8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/contentPrefill.js\":\"6396d5ac3770671a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/dataExtension.js\":\"c7076bd6a50be0fa\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/index.js\":\"f6fa3cba2796d09b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"c5241fdf51472b29\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/invalidation.js\":\"46d67e2e42980b4e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/localSchema.js\":\"feff99d179e14a90\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/blockrefs/index.js\":\"c23998137ed2a91d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"88eedef148f58031\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/index.js\":\"cd3f2062f044e9d4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/referenceNode.js\":\"6d69110284c2c791\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/remark-reference-occurrences.js\":\"9b20bb12b8f06af0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"dd825dd28b67f8ee\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/wikilinks/index.js\":\"786932e0f2cb0b4b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"21aee72feec9b07b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"8e5a4b5c7231cb8a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/mergeRetargetProcessor.js\":\"3fbc979bdd08c154\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/parseFence.js\":\"51ee2a2bdfbee64f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/referenceParser.js\":\"98c336cea7ce947a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/referenceProjection.js\":\"10632c28eac83655\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/referencesProcessor.js\":\"a86ae02b8a4b681d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/renameProcessor.js\":\"16b180d17c1123fb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/references/spanReplacement.js\":\"a1ea0ece989d3b88\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/rich-paste/htmlToOutline.js\":\"3820dffd887b018b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/rich-paste/index.js\":\"a08896fb76031cf8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/rich-paste/normalizeClipboardDom.js\":\"64dd5a7e499dc97a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/rich-paste/pasteDecision.js\":\"36613cbb0edf3301\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/action.js\":\"fc8391f1cc235572\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/blockIds.js\":\"2c95420279710141\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/content.js\":\"7915b113f905de09\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/effect.js\":\"353bb17e6cf004b2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/ids.js\":\"0596f880d5ffa1bf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/import.js\":\"4120925b348060f5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/index.js\":\"fb53b46f0896520e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/plan.js\":\"551330118a9a4212\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/plugin.js\":\"916eac13d7ab62b8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/promotion.js\":\"76f4f4c70a0a1e15\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/properties.js\":\"2d7bbed4dd2f2380\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/references.js\":\"1de50ed3418a268c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/report.js\":\"018971729f8ff2b3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/roamMemo.js\":\"d961b969f3b54886\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/runtime.js\":\"15c0ddd2811b633a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/schemaReconciliation.js\":\"e4ba9edb082153d9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/srsMarkers.js\":\"f6af4f63371051a1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/todo.js\":\"6edb0f2cd0cdbc36\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/typeCandidates.js\":\"8bc4cb346248ebfb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/roam-import/types.js\":\"be86630d8f37a0ed\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/search-health/index.js\":\"860469b5ab38c623\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/search-health/store.js\":\"1f02313d2823a93b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/shortcut-help/HeaderItem.js\":\"8c062cdbc88a6001\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"11b1d24c17879bf9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/shortcut-help/index.js\":\"987cdee020944478\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/shortcut-help/model.js\":\"09a521f5b5de6e5f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/shortcut-help/toggleStore.js\":\"c6bda8a17ad41e7b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/shortcut-help/useKeyInspector.js\":\"d8b1331809eb732a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"1d54c63acbcec712\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/ShellDecorator.js\":\"2b7b323e76b5efc5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/actions.js\":\"76b1cb67b14fa6f2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/exclusionsFacet.js\":\"c7ee156a05b0db51\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/index.js\":\"f639449dc20165df\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/shell.js\":\"0a76dad9837b1160\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/surface.js\":\"f734e1e135b90a7f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/spatial-navigation/walker.js\":\"be92010e960d777c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/RescheduleToast.js\":\"03403509ae6caaf1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/dataExtension.js\":\"2a8c1fa9ff4bd9a5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/index.js\":\"af18875493ba59c7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/indicator.js\":\"c186dfe8a64d88b7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/moveSrsState.js\":\"9a1c1307968d2831\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"b692ae6139930021\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/scheduler.js\":\"793617c1c3a966c7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/schema.js\":\"e9c5deeb8841424a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"74cc5b4431d88adb\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/srsClipboard.js\":\"6d14ad68cf3451dc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"be0647a57f6f2a22\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/DailyNoteReviewHint.js\":\"b4d76b45885dd698\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/DeckPicker.js\":\"0d1bed9ab184a638\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/ReviewControls.js\":\"b19344f9f5f4d69a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/ReviewDeckRenderer.js\":\"24a175a3cf9a20ac\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/ReviewSession.js\":\"35e676cc4a09ea4a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/actions.js\":\"f726da2e562c1eda\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/archive.js\":\"4d3114593411c122\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/dataExtension.js\":\"b85ba1c62be1c69b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/deck.js\":\"ea7e2a5500d7e593\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/dueQuery.js\":\"9acc2a8dbf676f1e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/gradeDecision.js\":\"01655fae29e52608\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/index.js\":\"805cb514a90860b3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/keyHints.js\":\"7d1d365ba0bf312c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/reviewCardLayout.js\":\"72e43832a48bdb71\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/reviewProgress.js\":\"cb9ad574a3cfcb60\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/schema.js\":\"e87882b3cd280d88\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/srs-review/useDueCards.js\":\"2a153e0a953c15d1\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/startup-metrics/index.js\":\"78f131b1cf372a4e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/startup-metrics/record.js\":\"d17807080a7950b8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/storage-persistence/index.js\":\"99d4a37bf06e27f9\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/storage-persistence/persistenceStatus.js\":\"a19ab12eb575a3ba\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/storage-persistence/requestAction.js\":\"a052024f43d375e8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/supertags/TypeChipsDecorator.js\":\"914bd0df4465af71\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/supertags/codeMirrorExtensions.js\":\"77902419f898bfca\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/supertags/index.js\":\"f2620f370055f781\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/supertags/typeAutocomplete.js\":\"9ef7a60d4a0ab74f\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"649301a66e2a1d47\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/swipe-quick-actions/actions.js\":\"afc45f3c87092098\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/swipe-quick-actions/anchor.js\":\"28be930db4f71c40\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/swipe-quick-actions/events.js\":\"680e7cb8c042174b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/swipe-quick-actions/gestureActions.js\":\"10103b94bb97b6ac\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/swipe-quick-actions/index.js\":\"c7b0f2be331cac41\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"335623338f20e429\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/sync-metrics/collect.js\":\"eb137da94d771522\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/sync-metrics/index.js\":\"39ffa223389b623c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/sync-metrics/record.js\":\"b6126adcd535dc76\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/RejectionDialog.js\":\"ccc0f30b66c75ea8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/SystemStatusHeaderItem.js\":\"1a24afbaf5de678b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/index.js\":\"23898f46805730b6\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/model.js\":\"4caac36d6f9a07aa\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/queueCounts.js\":\"344db94fd3f77f54\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/rejectedHelpers.js\":\"011da973d84a3e43\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/rematerializeAction.js\":\"9632832a49f81f27\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/system-status/useHysteresis.js\":\"1a82e77e801a931c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/ColumnHeaders.js\":\"1073c41d7b7cc085\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/QueryUi.js\":\"71543e1193f1a749\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/TableLayout.js\":\"150c051c076a006a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/actions.js\":\"fb3172ba35f287e5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/cellEdits.js\":\"b4c191f6f8280497\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/childrenViews.js\":\"5d396349eb2d6398\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/columns.js\":\"3fb6223e0e86696d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/controller.js\":\"51b7fcba47139e4c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/convert.js\":\"5108bafa43612b3d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/dataExtension.js\":\"8beff9d0a690d459\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/index.js\":\"945688aeb3282932\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/keys.js\":\"7a79b9bb1751f03e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/model.js\":\"51af19d74e55b5e8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/QueryText.js\":\"f6052824a377b7e7\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/backfill.js\":\"b7282d5293d47645\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/completion.js\":\"47c4849ddabceb37\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/format.js\":\"a4fd5d00e4d27d89\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/parse.js\":\"bf5698918d7719cd\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/queryValue.js\":\"b93e49a593d0ede2\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/registrations.js\":\"dcf36dce4f443fab\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/query/source.js\":\"a8311b61384d5209\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/registry.js\":\"955fdba5c832d9b4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/rowGutter.js\":\"a346b442bd2066b5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/rowVerbs.js\":\"4cedf98fbdf06263\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/schema.js\":\"b38aea7d9a3b93c8\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/tables/sort.js\":\"5d4ec5cb093689aa\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/theme-toggle/effect.js\":\"ae99597d4134d139\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/theme-toggle/index.js\":\"e31ce8b062767145\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/theme-toggle/theme.js\":\"c7dc3f7871a9a2d5\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/todo/actions.js\":\"c63778addc8807c3\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/todo/dataExtension.js\":\"5d5a580711099d8d\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/todo/index.js\":\"53b5c3fb657e1690\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/todo/schema.js\":\"623f82ca24e3d145\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/touch-selection/TouchSelectionLayer.js\":\"9482a6bd88644eea\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/touch-selection/actions.js\":\"f0871b23c8655c06\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/touch-selection/defaultItems.js\":\"72027d8d18dd2d71\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/touch-selection/facet.js\":\"1e918a8e0e4a8e3e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/touch-selection/holdRecognizer.js\":\"b9bb8edf7bb5696e\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/touch-selection/index.js\":\"547a2bfdc0f964d4\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/update-indicator/UpdateIndicator.js\":\"a8ae91cefd660220\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/update-indicator/index.js\":\"01997bed68830384\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/update-indicator/loadTimes.js\":\"9eb475f3f6c00e77\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/VideoNotesRenderer.js\":\"81ac15e1f3a7f39c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/VideoPlayerRenderer.js\":\"1b8c2e05386d93cf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/VideoTimeStamp.js\":\"300c8a9028d96a62\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/actions.js\":\"5623f05a03d0e1a0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/index.js\":\"1943464b67c8434c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/markdown.js\":\"c5132f8de0534edc\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/notes.js\":\"f1d8f5828ff57012\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/registry.js\":\"ccf28137c83b10bf\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/remark-timestamps.js\":\"c894a5fd3fa26dbe\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/video-player/view.js\":\"c1b9814c1b3736c0\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/vim-link-hints/LinkHints.js\":\"125cc614e3a0d66c\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/vim-link-hints/index.js\":\"a6276766a793faec\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/vim-link-hints/model.js\":\"73bf78a8bdc4c298\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/vim-link-hints/settings.js\":\"3704c747055d210a\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/vim-normal-mode/actions.js\":\"b1b5350ca89b7967\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/vim-normal-mode/index.js\":\"8ed6a5ea8eea436b\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/vim-normal-mode/interactions.js\":\"b4681f8c7a3f3379\",\"/knowledge-medium/pr-preview/pr-1950/src/plugins/workspace-header/index.js\":\"8612f265b0e45ce0\",\"/knowledge-medium/pr-preview/pr-1950/src/registerServiceWorker.js\":\"e2fab04dc6a306c5\",\"/knowledge-medium/pr-preview/pr-1950/src/requestPersistentStorage.js\":\"35f357ad74469217\",\"/knowledge-medium/pr-preview/pr-1950/src/services/authRequestDeadline.js\":\"c9be939ce633f87c\",\"/knowledge-medium/pr-preview/pr-1950/src/services/authStorage.js\":\"bc61113f67c88d60\",\"/knowledge-medium/pr-preview/pr-1950/src/services/powersync.js\":\"abda8d0e09f3a5e6\",\"/knowledge-medium/pr-preview/pr-1950/src/services/supabase.js\":\"ec31866903737d31\",\"/knowledge-medium/pr-preview/pr-1950/src/services/uploadErrorClassifier.js\":\"62124e0968455ea5\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/ActiveContexts.js\":\"7981e2a072b42190\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/HotkeyReconciler.js\":\"3e8e8523fbf618b2\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/WipeLocalDataDialog.js\":\"a416115e39861e0e\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/actionDispatch.js\":\"c90e1bd3459fd735\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/actionKeyHints.js\":\"c6024e71f1095f68\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/actionRefItems.js\":\"976585fc1f6d3d8a\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/applyKeybindingOverrides.js\":\"5f37d02a34eab951\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/blockActions.js\":\"b01998bf5db2f4f7\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/blockMergeGesture.js\":\"120cbd288a60d291\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/canonicalizeChord.js\":\"03f0daf581a88ea3\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/defaultContexts.js\":\"0a2a0433170446a5\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/defaultShortcuts.js\":\"e2faf9448e7088c3\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/effectiveActions.js\":\"181b39679ed53dde\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/formatChord.js\":\"51e8046fdc553efa\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/gestureAction.js\":\"17f32cf68c664c94\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/gestureBinding.js\":\"40439fc5eb7acc8a\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/holdRegistry.js\":\"1a6892c1321eb3af\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/keybindingConflicts.js\":\"5130d36aae7f1dd3\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/keybindingOverrides.js\":\"e74c00751afa645a\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/pointerAction.js\":\"951dbcc11ca7791b\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/resolve.js\":\"a7e493b6d41741e2\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/runAction.js\":\"64181da8166014a5\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/sequenceMatcher.js\":\"4b4b737a865fa810\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/types.js\":\"516c741aa9a6bfe5\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/useActionContext.js\":\"fa1f0e308173b709\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/useActionDiscovery.js\":\"bdbd9a6ae89cb167\",\"/knowledge-medium/pr-preview/pr-1950/src/shortcuts/utils.js\":\"905c8bf596ee653d\",\"/knowledge-medium/pr-preview/pr-1950/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1950/src/sw/bootStore.js\":\"476ccdde0d4cf870\",\"/knowledge-medium/pr-preview/pr-1950/src/sw/previewDatabases.js\":\"dbf5716b005b371b\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/byteTransform.js\":\"bbd04fcee6f08587\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/attachmentCleaner.js\":\"bd18df6fd215f356\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/bundle/attachmentParts.js\":\"7c1f7e6ac7d59f76\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/bundle/bundleParts.js\":\"8f2a144623f1235a\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/bundle/bundleRecord.js\":\"6425bf17a34c6d67\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/bundle/manifest.js\":\"fff70a446c6e336d\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/bundle/takeBundle.js\":\"17f1bd1af4355282\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/bundle/verifyBundle.js\":\"ed640bd01c89aa7d\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/cleaningStage.js\":\"e917fdeb9a1551d5\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/conversionKey.js\":\"a9ca1136b1142d7d\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/conversionServer.js\":\"dca56cdcc2d60870\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/flip.js\":\"eb2ac422d35ec128\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/flipAttempts.js\":\"b7f1f21b657d40ee\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/pages.js\":\"82d375c6dcb1a8d4\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/preflight.js\":\"607c9106b62fca9d\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/reseal.js\":\"d1bd0ace3fb5dbc5\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/runConversion.js\":\"c810bc3160ffed0d\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/runLock.js\":\"4c1c988e4ce2081e\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/sealing.js\":\"b96165ad22a9b2ee\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/sealingStage.js\":\"03fbfb60bd2ae4b1\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/stage.js\":\"cee6c8105189f143\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/conversion/verifyReseal.js\":\"d3349ab2cef011ac\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/aad.js\":\"9e2b226c18534e0a\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/aead.js\":\"b25c1133fbc7c5dc\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/base32.js\":\"f160c021d318eb1a\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/base64url.js\":\"707c0f0bde11b42e\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/binaryEnvelope.js\":\"023ac9d985f36b40\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/byteAead.js\":\"e4066a5887cbe6e1\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/canary.js\":\"c6cb8591d10f8366\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/contentHash.js\":\"6b5c856c2d59f1c1\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/contentKey.js\":\"fa7419b670a74c36\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/derivedIdNamespace.js\":\"aae1870847821813\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/envelope.js\":\"8e98e3ccdaa2185c\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/hex.js\":\"5c66c6053584f0be\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/sha256Hex.js\":\"15bb0f628c93f0df\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/crypto/workspaceKey.js\":\"0354705ad86f8eea\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/conversionState.js\":\"07690350696c187e\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/flows/createEncryptedWorkspace.js\":\"543ba375d29ed854\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/flows/pastedKey.js\":\"a24e9e4aa0076429\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"6505756976b10375\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/flows/upgradeWorkspacePin.js\":\"42cfe53ad6783846\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/keyStore.js\":\"02450ad7e22454fd\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/mintWorkspaceKey.js\":\"633dbf113e70fd85\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/modePin.js\":\"153bbfa922fef0df\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/openWorkspaceKeys.js\":\"1d308471cebfdb76\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/resolveWorkspaceEntry.js\":\"c0c7379c7902944b\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/resolver.js\":\"00b04d90296eccce\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/keys/workspaceAccess.js\":\"45afd9ae45373d06\",\"/knowledge-medium/pr-preview/pr-1950/src/sync/transform.js\":\"ef2af37a9bf2dd09\",\"/knowledge-medium/pr-preview/pr-1950/src/themeBootDefaults.js\":\"a57cf47f38d3a974\",\"/knowledge-medium/pr-preview/pr-1950/src/types.js\":\"3be714bd84d5f696\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/ClientLocalSettings.js\":\"e942f845c18774c4\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/abortableSleep.js\":\"f2684d388a577522\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/array.js\":\"6166c2b0324f1294\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/backlinkAutocomplete.js\":\"e1be25f6c0a9f715\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/blockCrumbs.js\":\"f5adca98539c52e0\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/blockrefAutocomplete.js\":\"7f15154b70bdb25c\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/cadencedIdleJob.js\":\"35f527cc0ae71ada\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/callbackSet.js\":\"802d00feadc4a875\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/clientId.js\":\"c676e182028c8974\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/codemirror.js\":\"cb7c78c2b875b26b\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/codemirrorCompletion.js\":\"beee0c3431c81a87\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/copy.js\":\"cdb334d0ea88cf7d\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/dailyPage.js\":\"7aa73e99ffcd42e5\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/dbForensics.js\":\"c0404e00bd045281\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/dbForensicsHooks.js\":\"980845d4921674cd\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/deleteBlockThroughUi.js\":\"0722bbd47ac9a9c9\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/dialogs.js\":\"8ee1f85c493ea19c\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/dom.js\":\"c2785f8509fedd40\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/downloadBlob.js\":\"1c00dac8f403c694\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/drawnWalk.js\":\"40a048402f3d14c0\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/exportSqliteDb.js\":\"c7956be887bd50ff\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/fileSystemAccess.js\":\"10d0a4a93eb00417\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/flipSlide.js\":\"e8a99deeaa3cd9e8\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/fnv1a.js\":\"d36ec2ad66a8af9f\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/formatBytes.js\":\"1b22f9f748497423\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/fuzzyRank.js\":\"f0cd4f46abbb81ce\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/idbKeyedStore.js\":\"cfb2435a1e94bcfd\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/idleCallbackPolyfill.js\":\"36fe85a810e0e8a9\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/keyboardAwareScroll.js\":\"0631ad44981c71fa\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/keyboardViewport.js\":\"6b6223f84cbe585b\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/lastWorkspace.js\":\"f020bb327af14520\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/layoutColumns.js\":\"cbb0ec3abde0595e\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/layoutSessionDom.js\":\"18a9bb4b7e924cfd\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/layoutSessionId.js\":\"eaf1492e9dd222fd\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/linkClickGestures.js\":\"5edc482e119077bf\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/linkTargetAutocomplete.js\":\"095b0c5987dc7a22\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/localDbCorruption.js\":\"20269aedd67771d2\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/localDbRecovery.js\":\"853a1a3863288b00\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/markdownParser.js\":\"493cfdb9a03fecd2\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/memoize.js\":\"c3ee2421ed7b2a8f\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/nameFieldCommit.js\":\"c60428556cd176af\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/nameList.js\":\"018349e37143e364\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/navigation.js\":\"d555adfc9e9e2fb6\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/omnilinerNamespace.js\":\"bf9a917248e2501b\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/opfsPageScan.js\":\"d07a9562d356b460\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/panelClearance.js\":\"40b5d4dfeac3c26b\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/panelHistory.js\":\"03e2263bccdf530c\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/panelLanes.js\":\"95b0ddc37a54e1b0\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/panelLayoutProjection.js\":\"fa3e9beb4cd8f2f4\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/panelScrollAnchor.js\":\"59f6cf5dc3292af6\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/panelUrlFlags.js\":\"01b71c7362dfef7f\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/platform.js\":\"56fb7c56d7e0b677\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/pluralize.js\":\"2aae951c31552cd4\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/propertyCreation.js\":\"9ff43788be468770\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/propertyNavigation.js\":\"fea86bb073a85b30\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/propertyValueContext.js\":\"e633f7696af9e210\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/react.js\":\"82666c9f8c1aaa38\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/relativeDate.js\":\"dd2a9731698d0dab\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/relativeTime.js\":\"208042944fdbe0d8\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/renderScope.js\":\"d3e4af648b184fb1\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/resolvedThenable.js\":\"2eca75444456dbe2\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/routing.js\":\"e13d2d57b44a4693\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/safeMode.js\":\"f410f95291704c73\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/scheduleIdle.js\":\"ac7892bcca82dbe9\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/screenWakeLock.js\":\"b740f98618c6a0fb\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/selection.js\":\"33bdf89d61fc225b\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/softKeyboardGrab.js\":\"2784ffbc908317c3\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/startupTimeline.js\":\"9d28819792ddcd16\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/state.js\":\"f4206c9c037d8b13\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/string.js\":\"a42798b27cc1d524\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/surfaceZoom.js\":\"83c86f1bd799279e\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/time.js\":\"a114030079ba2b9d\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/toast.js\":\"76de8ddefe69b7ff\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/toggleStore.js\":\"6689b8bf877ff4f3\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/untilStopped.js\":\"11183830e5f42821\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/userActivity.js\":\"a092f62583099cad\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/viewTransition.js\":\"05c1c7fc81fe197f\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/viewport.js\":\"888886185f30508d\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/webLock.js\":\"a5461cc7d42ac9d3\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/workspaceRecovery.js\":\"86c3973e2ad6e87e\",\"/knowledge-medium/pr-preview/pr-1950/src/utils/workspaceSnapshotStore.js\":\"95ac8d2f0a707c15\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-compiler-runtime.js\":\"000c6d710fb18f82\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-dom-client.js\":\"eb6764e234ec6025\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-dom-server-edge.js\":\"fc1e0cf57f207bd0\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-dom-server.js\":\"b913ee7d91a56b80\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-dom-static-edge.js\":\"37954376d6b539f6\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-dom-static.js\":\"f8c5cc786182232a\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-dom-test-utils.js\":\"bed81a17cae69bc9\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-dom.js\":\"97a10fa52de0ff22\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react-jsx-runtime.js\":\"64fd9eb61c8f140b\",\"/knowledge-medium/pr-preview/pr-1950/src/vendor/react.js\":\"6c9029bb7fc3b4ec\",\"/knowledge-medium/pr-preview/pr-1950/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1950/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1950/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

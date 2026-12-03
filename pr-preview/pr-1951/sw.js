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
		buildId: "3f9d088d3ed6-6c515d2e",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1951/\":\"a9b061a7324f2b36\",\"/knowledge-medium/pr-preview/pr-1951/index.html\":\"a9b061a7324f2b36\",\"/knowledge-medium/pr-preview/pr-1951/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1951/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1951/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1951/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1951/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1951/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1951/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1951/assets/FacadeVFS-Bnf8aDWI.js\":\"e51e9f1021369344\",\"/knowledge-medium/pr-preview/pr-1951/assets/OPFSCoopSyncVFS-Bo_3RN-q.js\":\"b2ae297a8cb04808\",\"/knowledge-medium/pr-preview/pr-1951/assets/OPFSWriteAheadVFS-BwtKiNf_.js\":\"83b04a7a762768cb\",\"/knowledge-medium/pr-preview/pr-1951/assets/wa-sqlite-CeGPtxGR.js\":\"b091371a6433acd5\",\"/knowledge-medium/pr-preview/pr-1951/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1951/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1951/assets/wa-sqlite-async-DPkmPZL3.js\":\"b3fcd91d58b5b3a1\",\"/knowledge-medium/pr-preview/pr-1951/assets/worker-U6dNl1Uv.js\":\"989110ed8333bff7\",\"/knowledge-medium/pr-preview/pr-1951/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1951/chunks/app-BcZvl7Ox.js\":\"9e31a6f0f15234bc\",\"/knowledge-medium/pr-preview/pr-1951/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1951/index.js\":\"c695bb3a26d7e81f\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1951/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1951/assets/AccessHandlePoolVFS-BxlmmLRC.js\":\"d14c624bcbea8447\",\"/knowledge-medium/pr-preview/pr-1951/assets/IDBBatchAtomicVFS-B8nxiRck.js\":\"c293241696d18520\",\"/knowledge-medium/pr-preview/pr-1951/assets/MemoryVFS-DVaGYp7L.js\":\"4f97b2a7dbf746fc\",\"/knowledge-medium/pr-preview/pr-1951/assets/SimpleOpfsFileSystem-D8LmW_Af.js\":\"734373630f42c868\",\"/knowledge-medium/pr-preview/pr-1951/assets/mc-wa-sqlite-BYV_fEM4.js\":\"f60fc67887f1f58a\",\"/knowledge-medium/pr-preview/pr-1951/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1951/assets/mc-wa-sqlite-async-D9zxyheB.js\":\"c9c2ff85a4c9c04f\",\"/knowledge-medium/pr-preview/pr-1951/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1951/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1951/chunks/AccessHandlePoolVFS-Bn79noyA.js\":\"46f4e92609a2f673\",\"/knowledge-medium/pr-preview/pr-1951/chunks/FacadeVFS-C_7ogCha.js\":\"85d67455fb5cd425\",\"/knowledge-medium/pr-preview/pr-1951/chunks/IDBBatchAtomicVFS-Bnw0t4RP.js\":\"de55f151ecfa0194\",\"/knowledge-medium/pr-preview/pr-1951/chunks/MemoryVFS-CMfEkbQP.js\":\"7fe5fe23a3ca1f01\",\"/knowledge-medium/pr-preview/pr-1951/chunks/OPFSCoopSyncVFS-Bkh_sG8C.js\":\"50aff538a22ad749\",\"/knowledge-medium/pr-preview/pr-1951/chunks/OPFSWriteAheadVFS-CjTy_Vvq.js\":\"a74e08f9ea470dde\",\"/knowledge-medium/pr-preview/pr-1951/chunks/Preview-BHUw7e6l.js\":\"721323c7c7e48df9\",\"/knowledge-medium/pr-preview/pr-1951/chunks/SimpleOpfsFileSystem-DHNpRsS1.js\":\"b9bf5fb55aec7908\",\"/knowledge-medium/pr-preview/pr-1951/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1951/chunks/card-C_gfdfmV.js\":\"8320d65e4b338c31\",\"/knowledge-medium/pr-preview/pr-1951/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1951/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1951/chunks/dist-BisKXqtk.js\":\"c650e42b6300266c\",\"/knowledge-medium/pr-preview/pr-1951/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1951/chunks/freezeExtensionImports-Drx42je5.js\":\"7d92bae273a99b39\",\"/knowledge-medium/pr-preview/pr-1951/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1951/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1951/chunks/mc-wa-sqlite-C8lx--_3.js\":\"e11a8958dea2ae30\",\"/knowledge-medium/pr-preview/pr-1951/chunks/mc-wa-sqlite-async-CBxdMHOZ.js\":\"86c5ed361b0e62eb\",\"/knowledge-medium/pr-preview/pr-1951/chunks/react-BV5KKRpH.js\":\"c5574d546180d184\",\"/knowledge-medium/pr-preview/pr-1951/chunks/react-B_so2T1L.js\":\"2a7c7db6339c283f\",\"/knowledge-medium/pr-preview/pr-1951/chunks/react-D5YNHC2Z.js\":\"15689dbe40d8e717\",\"/knowledge-medium/pr-preview/pr-1951/chunks/react-DBzOPFLu.js\":\"2c4b8abb24e352f3\",\"/knowledge-medium/pr-preview/pr-1951/chunks/react-DDwmXmsd.js\":\"bd4593ba50e75db0\",\"/knowledge-medium/pr-preview/pr-1951/chunks/react-DKP7a72s.js\":\"ac6f1cb0706f66f8\",\"/knowledge-medium/pr-preview/pr-1951/chunks/react-PBjFqdPB.js\":\"bdcb01e1cb6c2179\",\"/knowledge-medium/pr-preview/pr-1951/chunks/react-_UYhc2qi.js\":\"fbb2d71ac6fe18f4\",\"/knowledge-medium/pr-preview/pr-1951/chunks/react-dom-server-legacy.browser.production-DjHh1JR1.js\":\"2b39048550568f9e\",\"/knowledge-medium/pr-preview/pr-1951/chunks/react-dom-server.browser.production-Z85Xd549.js\":\"990d1333f4948d51\",\"/knowledge-medium/pr-preview/pr-1951/chunks/react-dom-server.edge.production-DPMIkms0.js\":\"a38a846e07fee65d\",\"/knowledge-medium/pr-preview/pr-1951/chunks/server.browser-DaU7OxCy.js\":\"870af003edcb3aca\",\"/knowledge-medium/pr-preview/pr-1951/chunks/textarea-BnVqY76Y.js\":\"cd695ff60dc4c26b\",\"/knowledge-medium/pr-preview/pr-1951/chunks/ui-BvzW3Nu5.js\":\"201228b1e9a3a3fb\",\"/knowledge-medium/pr-preview/pr-1951/chunks/wa-sqlite-Bj9NLAmL.js\":\"a90005958a7b7f34\",\"/knowledge-medium/pr-preview/pr-1951/chunks/wa-sqlite-async-BmKN91Pq.js\":\"ec3ed7b31bdcf35b\",\"/knowledge-medium/pr-preview/pr-1951/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1951/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1951/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1951/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1951/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1951/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1951/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1951/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1951/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1951/src/App.js\":\"e0a8d9fcbff9c9b6\",\"/knowledge-medium/pr-preview/pr-1951/src/appUpdate.js\":\"e04a7ec2cd067481\",\"/knowledge-medium/pr-preview/pr-1951/src/appVersion.js\":\"3857c153cb96ff56\",\"/knowledge-medium/pr-preview/pr-1951/src/bootstrap/initialLayout.js\":\"d085dcbef77040ab\",\"/knowledge-medium/pr-preview/pr-1951/src/bootstrap/openWorkspaceData.js\":\"7c639421125167b5\",\"/knowledge-medium/pr-preview/pr-1951/src/bootstrap/resolveWorkspace.js\":\"cd266da36f4d5ed3\",\"/knowledge-medium/pr-preview/pr-1951/src/bootstrap/workspaceBootstrap.js\":\"0e05e1ae4e940294\",\"/knowledge-medium/pr-preview/pr-1951/src/components/BlockComponent.js\":\"1244a7816c4bff2e\",\"/knowledge-medium/pr-preview/pr-1951/src/components/BlockCrumbs.js\":\"cc54140b039f0db7\",\"/knowledge-medium/pr-preview/pr-1951/src/components/BlockEditor.js\":\"9f97b7ec1e8ae3eb\",\"/knowledge-medium/pr-preview/pr-1951/src/components/BlockLoadingPlaceholder.js\":\"d7afab0976a3ee5c\",\"/knowledge-medium/pr-preview/pr-1951/src/components/BlockProperties.js\":\"afef67d3d5f4b358\",\"/knowledge-medium/pr-preview/pr-1951/src/components/BlockSearchPicker.js\":\"c8da8dd0dbafb9ca\",\"/knowledge-medium/pr-preview/pr-1951/src/components/ConfirmBulkDeleteDialog.js\":\"c78b1447fd1a22af\",\"/knowledge-medium/pr-preview/pr-1951/src/components/DividerHandle.js\":\"8d0a0e89ea64b455\",\"/knowledge-medium/pr-preview/pr-1951/src/components/DraftEditor.js\":\"b646c264bc932e9f\",\"/knowledge-medium/pr-preview/pr-1951/src/components/GutterPill.js\":\"84a1acf30246ba0e\",\"/knowledge-medium/pr-preview/pr-1951/src/components/Header.js\":\"2e1d1447b5a06e91\",\"/knowledge-medium/pr-preview/pr-1951/src/components/LazyBlockComponent.js\":\"20dc4d2c9532b747\",\"/knowledge-medium/pr-preview/pr-1951/src/components/Login.js\":\"7f51770e2d7870c7\",\"/knowledge-medium/pr-preview/pr-1951/src/components/ZoomableSurface.js\":\"f69610c7fcca575b\",\"/knowledge-medium/pr-preview/pr-1951/src/components/editModeKeepalive.js\":\"834c85bb9d0d4d99\",\"/knowledge-medium/pr-preview/pr-1951/src/components/propertyDisplay/PropertyDisplayScope.js\":\"9d4d5ed6a92ea0d6\",\"/knowledge-medium/pr-preview/pr-1951/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"14372c452cdda8ac\",\"/knowledge-medium/pr-preview/pr-1951/src/components/propertyEditors/RefPropertyEditor.js\":\"c6efbdb9d655d3c2\",\"/knowledge-medium/pr-preview/pr-1951/src/components/propertyEditors/RefTargetTypePicker.js\":\"0fcbbc3ee11ecc0b\",\"/knowledge-medium/pr-preview/pr-1951/src/components/propertyEditors/SelectPropertyEditor.js\":\"9cd8bbb9db2057f7\",\"/knowledge-medium/pr-preview/pr-1951/src/components/propertyEditors/TypesPropertyEditor.js\":\"731d351e05b1d10f\",\"/knowledge-medium/pr-preview/pr-1951/src/components/propertyEditors/defaults.js\":\"9588c65a115bd052\",\"/knowledge-medium/pr-preview/pr-1951/src/components/propertyEditors/kernelValuePresets.js\":\"45cdc151c5777af3\",\"/knowledge-medium/pr-preview/pr-1951/src/components/propertyEditors/selectablePresets.js\":\"260f08d9d6fdaa9d\",\"/knowledge-medium/pr-preview/pr-1951/src/components/propertyEditors/typesPropertyUi.js\":\"028c3bc4556ecac2\",\"/knowledge-medium/pr-preview/pr-1951/src/components/propertyPanel/AddPropertyForm.js\":\"6cc1e718ef3bb90f\",\"/knowledge-medium/pr-preview/pr-1951/src/components/propertyPanel/PropertyPicker.js\":\"6c512525ad07810a\",\"/knowledge-medium/pr-preview/pr-1951/src/components/propertyPanel/PropertyRow.js\":\"b6cef3ff1a0c8937\",\"/knowledge-medium/pr-preview/pr-1951/src/components/propertyPanel/Rows.js\":\"31503afeddc00555\",\"/knowledge-medium/pr-preview/pr-1951/src/components/propertyPanel/actions.js\":\"8a042ed4d5f1c8c7\",\"/knowledge-medium/pr-preview/pr-1951/src/components/propertyPanel/declarationOnly.js\":\"4728d03bcee37b5b\",\"/knowledge-medium/pr-preview/pr-1951/src/components/propertyPanel/layout.js\":\"10ee3b2602a521d8\",\"/knowledge-medium/pr-preview/pr-1951/src/components/propertyPanel/model.js\":\"a5d8a90ef35edadb\",\"/knowledge-medium/pr-preview/pr-1951/src/components/propertyPanel/shapeUi.js\":\"460ed435853fa335\",\"/knowledge-medium/pr-preview/pr-1951/src/components/propertyPanel/shapes.js\":\"6010c1c3f46d8e3b\",\"/knowledge-medium/pr-preview/pr-1951/src/components/propertyPanel/usePropertyEditingActivation.js\":\"27badab825ef6be4\",\"/knowledge-medium/pr-preview/pr-1951/src/components/propertyPanel/visibility.js\":\"90cd8bdcee5acd1d\",\"/knowledge-medium/pr-preview/pr-1951/src/components/propertyPanelSections.js\":\"6236c35074e9bd70\",\"/knowledge-medium/pr-preview/pr-1951/src/components/references/BlockEmbed.js\":\"a9995f7899d4b0ba\",\"/knowledge-medium/pr-preview/pr-1951/src/components/references/BlockLink.js\":\"936605a8866eba54\",\"/knowledge-medium/pr-preview/pr-1951/src/components/references/BlockRef.js\":\"820c1c0e4fbbbbe7\",\"/knowledge-medium/pr-preview/pr-1951/src/components/references/CompactReferenceLink.js\":\"1a93a9d7bcfdf1bc\",\"/knowledge-medium/pr-preview/pr-1951/src/components/references/ReferenceLink.js\":\"87def4730e92d684\",\"/knowledge-medium/pr-preview/pr-1951/src/components/references/cycleGuard.js\":\"e6c361566c107a7f\",\"/knowledge-medium/pr-preview/pr-1951/src/components/references/cycleGuardContext.js\":\"d5420970c34ea643\",\"/knowledge-medium/pr-preview/pr-1951/src/components/references/linkInteraction.js\":\"11442be1ab3706e7\",\"/knowledge-medium/pr-preview/pr-1951/src/components/references/referenceLayout.js\":\"7ffd3799628a543c\",\"/knowledge-medium/pr-preview/pr-1951/src/components/references/useBlockRefAncestors.js\":\"783b4932d6974288\",\"/knowledge-medium/pr-preview/pr-1951/src/components/renderer/BlockGutter.js\":\"11c27d1325167661\",\"/knowledge-medium/pr-preview/pr-1951/src/components/renderer/BlockInfoDialog.js\":\"9160d8b9d681349e\",\"/knowledge-medium/pr-preview/pr-1951/src/components/renderer/BlockReadText.js\":\"8ea8f1b57a343831\",\"/knowledge-medium/pr-preview/pr-1951/src/components/renderer/BlockTypeBlockRenderer.js\":\"665b061b6d518b87\",\"/knowledge-medium/pr-preview/pr-1951/src/components/renderer/BulletHoverCard.js\":\"5e759cc8b3849a49\",\"/knowledge-medium/pr-preview/pr-1951/src/components/renderer/CodeMirrorContentRenderer.js\":\"af1df23a4cef1a47\",\"/knowledge-medium/pr-preview/pr-1951/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"e645ed273d796e2f\",\"/knowledge-medium/pr-preview/pr-1951/src/components/renderer/ColumnResizeHandles.js\":\"4f873e38c1f3e9ae\",\"/knowledge-medium/pr-preview/pr-1951/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"cf60fdd4827f9336\",\"/knowledge-medium/pr-preview/pr-1951/src/components/renderer/DefaultBlockRenderer.js\":\"dd85672989bb7c58\",\"/knowledge-medium/pr-preview/pr-1951/src/components/renderer/LayoutRenderer.js\":\"04530a740dfb4da4\",\"/knowledge-medium/pr-preview/pr-1951/src/components/renderer/MarkdownContentRenderer.js\":\"26f0eb536814898e\",\"/knowledge-medium/pr-preview/pr-1951/src/components/renderer/MissingDataRenderer.js\":\"fc9ef139c86d5861\",\"/knowledge-medium/pr-preview/pr-1951/src/components/renderer/PanelRenderer.js\":\"4aab4a40bca0d738\",\"/knowledge-medium/pr-preview/pr-1951/src/components/renderer/PropertySchemaBlockRenderer.js\":\"85467639eb34767c\",\"/knowledge-medium/pr-preview/pr-1951/src/components/renderer/TopLevelRenderer.js\":\"99ba9d2b6f1538a7\",\"/knowledge-medium/pr-preview/pr-1951/src/components/renderer/blockGutterMode.js\":\"513dcc9dda820be6\",\"/knowledge-medium/pr-preview/pr-1951/src/components/renderer/blockTitleText.js\":\"08339505f1ac9026\",\"/knowledge-medium/pr-preview/pr-1951/src/components/renderer/fieldCreationKeydown.js\":\"e86ac89f43fb05dc\",\"/knowledge-medium/pr-preview/pr-1951/src/components/renderer/layoutRootContext.js\":\"eba73661592992f2\",\"/knowledge-medium/pr-preview/pr-1951/src/components/typeChip/TypeChip.js\":\"210dd6d3af5d3414\",\"/knowledge-medium/pr-preview/pr-1951/src/components/typeChip/chipStyle.js\":\"1d0f00ceb7928fee\",\"/knowledge-medium/pr-preview/pr-1951/src/components/ui/anchored-floating.js\":\"c77689fadfa1dee9\",\"/knowledge-medium/pr-preview/pr-1951/src/components/ui/button.js\":\"977ac7705d36d8e6\",\"/knowledge-medium/pr-preview/pr-1951/src/components/ui/card.js\":\"759056ae5220556d\",\"/knowledge-medium/pr-preview/pr-1951/src/components/ui/checkbox.js\":\"b23a72f947b499c2\",\"/knowledge-medium/pr-preview/pr-1951/src/components/ui/collapsible.js\":\"943d03671e4129a8\",\"/knowledge-medium/pr-preview/pr-1951/src/components/ui/command.js\":\"69978f79cba70ff7\",\"/knowledge-medium/pr-preview/pr-1951/src/components/ui/context-menu.js\":\"28d03289d1eadbe0\",\"/knowledge-medium/pr-preview/pr-1951/src/components/ui/dialog.js\":\"0ded456994a94190\",\"/knowledge-medium/pr-preview/pr-1951/src/components/ui/dropdown-menu.js\":\"611b6dd52eac722b\",\"/knowledge-medium/pr-preview/pr-1951/src/components/ui/floating-listbox.js\":\"efd9f273e8d46999\",\"/knowledge-medium/pr-preview/pr-1951/src/components/ui/index.js\":\"daf9577826ac5797\",\"/knowledge-medium/pr-preview/pr-1951/src/components/ui/input.js\":\"23ce1629283d6303\",\"/knowledge-medium/pr-preview/pr-1951/src/components/ui/kbd.js\":\"0b6b10d1514ad1cc\",\"/knowledge-medium/pr-preview/pr-1951/src/components/ui/label.js\":\"597a008a73aa7376\",\"/knowledge-medium/pr-preview/pr-1951/src/components/ui/textarea.js\":\"317d2c4702fd5f69\",\"/knowledge-medium/pr-preview/pr-1951/src/components/useEditModeYieldKeepalive.js\":\"53bcf414edddfc6a\",\"/knowledge-medium/pr-preview/pr-1951/src/components/util/BootFallback.js\":\"201e948df0c2593d\",\"/knowledge-medium/pr-preview/pr-1951/src/components/util/FocusedRowLazyMount.js\":\"22d789a7be75283f\",\"/knowledge-medium/pr-preview/pr-1951/src/components/util/LazyViewportMount.js\":\"f4a1403b0a14c8bd\",\"/knowledge-medium/pr-preview/pr-1951/src/components/util/LocalDbCorruptionFallback.js\":\"6696911ac793d953\",\"/knowledge-medium/pr-preview/pr-1951/src/components/util/error.js\":\"70a3fa8d7d8ebae7\",\"/knowledge-medium/pr-preview/pr-1951/src/components/util/lazyMountRegistry.js\":\"15d78758c9742b34\",\"/knowledge-medium/pr-preview/pr-1951/src/components/util/suspense.js\":\"126207eec89188a1\",\"/knowledge-medium/pr-preview/pr-1951/src/components/workspace/CreateWorkspaceDialog.js\":\"44acd4765bc9cb4d\",\"/knowledge-medium/pr-preview/pr-1951/src/components/workspace/PendingInvitations.js\":\"e1e3a7946a489e98\",\"/knowledge-medium/pr-preview/pr-1951/src/components/workspace/SyncProgress.js\":\"68c5f26bed3987d4\",\"/knowledge-medium/pr-preview/pr-1951/src/components/workspace/UnlockProgress.js\":\"6bf53cb0af7beac9\",\"/knowledge-medium/pr-preview/pr-1951/src/components/workspace/WorkspaceKeyGate.js\":\"5fe017e37b94913a\",\"/knowledge-medium/pr-preview/pr-1951/src/components/workspace/WorkspaceSettingsDialog.js\":\"30c9df4d8d4cf7d7\",\"/knowledge-medium/pr-preview/pr-1951/src/components/workspace/WorkspaceSwitcher.js\":\"84216349e4ba5256\",\"/knowledge-medium/pr-preview/pr-1951/src/components/workspace/WorkspaceSyncGate.js\":\"23f533bc6d1c8c2b\",\"/knowledge-medium/pr-preview/pr-1951/src/components/workspace/conversion/ConversionFlow.js\":\"d229c87dca0c0127\",\"/knowledge-medium/pr-preview/pr-1951/src/components/workspace/conversion/ConversionFlowHost.js\":\"c10e97be016e2e66\",\"/knowledge-medium/pr-preview/pr-1951/src/components/workspace/conversion/EncryptionSection.js\":\"9b70ebe33377d181\",\"/knowledge-medium/pr-preview/pr-1951/src/components/workspace/conversion/attachmentPrompts.js\":\"b43949ec2aeb4772\",\"/knowledge-medium/pr-preview/pr-1951/src/components/workspace/conversion/bundleFolderPrompts.js\":\"a92a90a17c0dc868\",\"/knowledge-medium/pr-preview/pr-1951/src/components/workspace/conversion/conversionFlowDeps.js\":\"4b7aff5aca7912fe\",\"/knowledge-medium/pr-preview/pr-1951/src/components/workspace/conversion/conversionFlowStore.js\":\"a93c36e9df2a5201\",\"/knowledge-medium/pr-preview/pr-1951/src/components/workspace/conversion/flowUi.js\":\"456e6a6f8ae0f9b2\",\"/knowledge-medium/pr-preview/pr-1951/src/components/workspace/conversion/useConversionRun.js\":\"2d291d15976ad8c6\",\"/knowledge-medium/pr-preview/pr-1951/src/components/workspace/keyUi.js\":\"df7b54e6ecedb18f\",\"/knowledge-medium/pr-preview/pr-1951/src/components/workspace/useCloseOnKeyLoss.js\":\"251570f4d21ac698\",\"/knowledge-medium/pr-preview/pr-1951/src/components/workspace/useCloseOnServerE2ee.js\":\"b4d9a4a78326738b\",\"/knowledge-medium/pr-preview/pr-1951/src/components/workspace/workspaceUnlocked.js\":\"301bc17c478b8c65\",\"/knowledge-medium/pr-preview/pr-1951/src/context/backgroundSubtree.js\":\"feb376787039d921\",\"/knowledge-medium/pr-preview/pr-1951/src/context/block.js\":\"7caf40b67f831f6d\",\"/knowledge-medium/pr-preview/pr-1951/src/context/layoutWsContext.js\":\"335cad12ffe5db31\",\"/knowledge-medium/pr-preview/pr-1951/src/context/propertyDisplay.js\":\"3bb626efcd0b8f40\",\"/knowledge-medium/pr-preview/pr-1951/src/context/repo.js\":\"7834debd411e24b9\",\"/knowledge-medium/pr-preview/pr-1951/src/data/aliasClaim.js\":\"7d91eb079546a1c7\",\"/knowledge-medium/pr-preview/pr-1951/src/data/aliasSeatNamespace.js\":\"0821e0c7a52e86d2\",\"/knowledge-medium/pr-preview/pr-1951/src/data/api/blockData.js\":\"edcb5a8a455e1ed5\",\"/knowledge-medium/pr-preview/pr-1951/src/data/api/blockType.js\":\"3fee111690cb5cbc\",\"/knowledge-medium/pr-preview/pr-1951/src/data/api/changeScope.js\":\"bab27b18a7a17baf\",\"/knowledge-medium/pr-preview/pr-1951/src/data/api/codecs.js\":\"1b29877d7d22afdf\",\"/knowledge-medium/pr-preview/pr-1951/src/data/api/derivedData.js\":\"dd4a2d113792446c\",\"/knowledge-medium/pr-preview/pr-1951/src/data/api/errors.js\":\"9d6b9522fc0d5f10\",\"/knowledge-medium/pr-preview/pr-1951/src/data/api/events.js\":\"14c58aa592bd6e06\",\"/knowledge-medium/pr-preview/pr-1951/src/data/api/handle.js\":\"5cd7d4aa71745d8f\",\"/knowledge-medium/pr-preview/pr-1951/src/data/api/index.js\":\"2ae9b37cec3be16e\",\"/knowledge-medium/pr-preview/pr-1951/src/data/api/mutator.js\":\"8c241eb3f46df337\",\"/knowledge-medium/pr-preview/pr-1951/src/data/api/processor.js\":\"5e66f730f7bdf2dd\",\"/knowledge-medium/pr-preview/pr-1951/src/data/api/propertySchema.js\":\"7425d1b32ba15018\",\"/knowledge-medium/pr-preview/pr-1951/src/data/api/query.js\":\"baa5d2e081120612\",\"/knowledge-medium/pr-preview/pr-1951/src/data/api/sameTxProcessor.js\":\"ff86645365c5a7b5\",\"/knowledge-medium/pr-preview/pr-1951/src/data/api/schema.js\":\"5cd7d4aa71745d8f\",\"/knowledge-medium/pr-preview/pr-1951/src/data/api/tx.js\":\"5cd7d4aa71745d8f\",\"/knowledge-medium/pr-preview/pr-1951/src/data/api/typedBlockQuery.js\":\"7324c752db0ebdab\",\"/knowledge-medium/pr-preview/pr-1951/src/data/api/user.js\":\"2cbf23119d3b2a62\",\"/knowledge-medium/pr-preview/pr-1951/src/data/api/valuePresetCore.js\":\"e1b1020735f8814a\",\"/knowledge-medium/pr-preview/pr-1951/src/data/api/valuePresets.js\":\"00f978dc055b069a\",\"/knowledge-medium/pr-preview/pr-1951/src/data/attachmentCleanerIOVerb.js\":\"db944289ec112dbb\",\"/knowledge-medium/pr-preview/pr-1951/src/data/block.js\":\"58a242f6ffaca7d8\",\"/knowledge-medium/pr-preview/pr-1951/src/data/blockCache.js\":\"4be2b593b8eef606\",\"/knowledge-medium/pr-preview/pr-1951/src/data/blockId.js\":\"dd5aa7a2adde3aa9\",\"/knowledge-medium/pr-preview/pr-1951/src/data/blockLiveness.js\":\"342d09ab3928c3fd\",\"/knowledge-medium/pr-preview/pr-1951/src/data/blockMerge.js\":\"bfcfecd5d7de527e\",\"/knowledge-medium/pr-preview/pr-1951/src/data/blockSchema.js\":\"5f146e71f574c7ef\",\"/knowledge-medium/pr-preview/pr-1951/src/data/blockTypeLookup.js\":\"67d5a0b66d2d1614\",\"/knowledge-medium/pr-preview/pr-1951/src/data/blockTypes.js\":\"944dc4798b89ec17\",\"/knowledge-medium/pr-preview/pr-1951/src/data/childrenView.js\":\"84ce04ae86f0a011\",\"/knowledge-medium/pr-preview/pr-1951/src/data/clientContext.js\":\"a29ef18e7242d623\",\"/knowledge-medium/pr-preview/pr-1951/src/data/dbFileSiblings.js\":\"ed68281b5e7f8b28\",\"/knowledge-medium/pr-preview/pr-1951/src/data/definitionSeeds.js\":\"caede66fc5cee9af\",\"/knowledge-medium/pr-preview/pr-1951/src/data/derivedIds.js\":\"e06c6c4758777b4b\",\"/knowledge-medium/pr-preview/pr-1951/src/data/drawnSubtree.js\":\"bec7e86ee20a708c\",\"/knowledge-medium/pr-preview/pr-1951/src/data/facetBridge.js\":\"6e3d5bb1261c9536\",\"/knowledge-medium/pr-preview/pr-1951/src/data/facets.js\":\"9424134e924a7cad\",\"/knowledge-medium/pr-preview/pr-1951/src/data/globalState.js\":\"f5484a83eaaea01f\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/aliasClaimRederiveProcessor.js\":\"7af1a01ad6e6427e\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/ancestorBatch.js\":\"395df34dab130b32\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/blockTypeTypeifyProcessor.js\":\"72af9ed8a9dae6aa\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/clientSchema.js\":\"ff55baa18b003007\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/commitPipeline.js\":\"95bd315cff92af1a\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/devAssertions.js\":\"02b57f9f3e83651f\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/firstSync.js\":\"db703271463cf8b5\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/freshInitialLoad.js\":\"f813b2aec8ef15cf\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/graphBackfillClaim.js\":\"d112b1c9c2e3d4f3\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/handleStore.js\":\"ff3b8d9d838128c3\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/idleMarkerJobs.js\":\"8a834da28aa2acad\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/initialDownload.js\":\"6110199aa058cf89\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/initializeClientDatabase.js\":\"ed0878d301fbff49\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/jsonCanonical.js\":\"83c1c532fa7fdf3c\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/kernelInvalidation.js\":\"fadbad393dfa2bb6\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/kernelProcessors.js\":\"3d8dbd135a541158\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/kernelQueries.js\":\"7f498664d3e572a6\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/mergeTypeMembershipProcessor.js\":\"1dc6026e397bcb83\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/normalizeReferencesProcessor.js\":\"858c06068b811792\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/poolInstrumentation.js\":\"2f157b35adbe6505\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/processorRunner.js\":\"9b720d470c34e40e\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/propertyCellBackfill.js\":\"038cdb33a9e1d9a9\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/propertyChildMint.js\":\"73d01396ba882e5b\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/propertyChildrenProcessor.js\":\"6363f503db113a9b\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/propertyDefinitionChangeProcessor.js\":\"d85b964882ad4d2d\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/propertyDefinitionSynthesis.js\":\"d6ded7a3e854719a\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/propertyKeyScan.js\":\"65f3a935703d6c29\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/propertySchemaResolution.js\":\"1ac0c941cc8aab40\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/propertyValueEdits.js\":\"04a228b964d4c62e\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/raiseProtocol.js\":\"8af82ca34cee3dbf\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/readBatch.js\":\"1ee4cc907466ab53\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/readerCatchUp.js\":\"4c6b832ab14ef73e\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/refProjection.js\":\"1629aee0a64d4407\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/referenceTargetLookups.js\":\"e74cc0e513e82a76\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/referenceTargetProcessor.js\":\"0f3a1bc80ebc73fa\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/replayMerge.js\":\"4b064bef4b8be6f2\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/sqlBinds.js\":\"215e89d60a8dd633\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"1862b496fcafbe20\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/syncObserver/arrivalProcessors.js\":\"0db49d5d24216ec6\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/syncObserver/invalidate.js\":\"64f074e7cdd47044\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/syncObserver/materialize.js\":\"b165a05b76bf66b4\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/syncObserver/observer.js\":\"744fb0f35544db9f\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/syncObserver/reconcile.js\":\"aaf2d70960989dbc\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/timingMetrics.js\":\"4cca71a2bca22c40\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/treeQueries.js\":\"1c96931f513075b7\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/txEngine.js\":\"97581a6d204214dc\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/txSnapshots.js\":\"dab7be11258593f7\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/typedBlockQuery.js\":\"3a0272620eae9d68\",\"/knowledge-medium/pr-preview/pr-1951/src/data/internals/undoManager.js\":\"ec324a20819fe4f1\",\"/knowledge-medium/pr-preview/pr-1951/src/data/invalidation.js\":\"8236e3ba483dad30\",\"/knowledge-medium/pr-preview/pr-1951/src/data/kernelDataExtension.js\":\"a3198996b5429509\",\"/knowledge-medium/pr-preview/pr-1951/src/data/kernelPage.js\":\"a26a7cbf72543e3d\",\"/knowledge-medium/pr-preview/pr-1951/src/data/kernelValuePresetCores.js\":\"1dd4450113317a27\",\"/knowledge-medium/pr-preview/pr-1951/src/data/localDbCorruptionSignal.js\":\"507c3bf27e45d765\",\"/knowledge-medium/pr-preview/pr-1951/src/data/localDbStorage.js\":\"d12c8d62fc9e353e\",\"/knowledge-medium/pr-preview/pr-1951/src/data/localDbVfs.js\":\"6c070d4c322fd5ca\",\"/knowledge-medium/pr-preview/pr-1951/src/data/localSchema.js\":\"fd28aa78b2c51bd5\",\"/knowledge-medium/pr-preview/pr-1951/src/data/maintenance.js\":\"6e670722fa42b2ff\",\"/knowledge-medium/pr-preview/pr-1951/src/data/mergeProperties.js\":\"6dd4c2bb839d34eb\",\"/knowledge-medium/pr-preview/pr-1951/src/data/metricsConsoleHook.js\":\"f5926e228bca9680\",\"/knowledge-medium/pr-preview/pr-1951/src/data/migrationsPage.js\":\"c7a451ff551836ea\",\"/knowledge-medium/pr-preview/pr-1951/src/data/mutators.js\":\"d084945ebd58c175\",\"/knowledge-medium/pr-preview/pr-1951/src/data/orderKey.js\":\"2afd24395053381d\",\"/knowledge-medium/pr-preview/pr-1951/src/data/orderKeyPlacement.js\":\"6bb80a54911956c1\",\"/knowledge-medium/pr-preview/pr-1951/src/data/outlineSurface.js\":\"6aaad2c831aa347f\",\"/knowledge-medium/pr-preview/pr-1951/src/data/pageCacheBudget.js\":\"22762854266222dd\",\"/knowledge-medium/pr-preview/pr-1951/src/data/pendingEditorContent.js\":\"764302740beb5409\",\"/knowledge-medium/pr-preview/pr-1951/src/data/pendingUploadsSql.js\":\"b1eb94942951ee16\",\"/knowledge-medium/pr-preview/pr-1951/src/data/pluginStateExtensions.js\":\"ef810087ae9eaecd\",\"/knowledge-medium/pr-preview/pr-1951/src/data/powerSyncLogger.js\":\"f328252ed2e6cd0a\",\"/knowledge-medium/pr-preview/pr-1951/src/data/projectorRuntime.js\":\"322a66ca291abd3b\",\"/knowledge-medium/pr-preview/pr-1951/src/data/properties.js\":\"b553aeef55b24d07\",\"/knowledge-medium/pr-preview/pr-1951/src/data/propertiesPage.js\":\"1eaf55f06c4a0bc5\",\"/knowledge-medium/pr-preview/pr-1951/src/data/propertyChildren.js\":\"30bee34193b0e8ef\",\"/knowledge-medium/pr-preview/pr-1951/src/data/propertyDefinitionFanout.js\":\"ee1f7363d57eee7e\",\"/knowledge-medium/pr-preview/pr-1951/src/data/propertyDefinitionMetadata.js\":\"93e3c9eec0ea73e5\",\"/knowledge-medium/pr-preview/pr-1951/src/data/propertyDefinitionRegistry.js\":\"156a8b8c58102f5d\",\"/knowledge-medium/pr-preview/pr-1951/src/data/propertyDisplayMode.js\":\"8b615b0b2f5d6265\",\"/knowledge-medium/pr-preview/pr-1951/src/data/propertyRowCreation.js\":\"781175b9f036a6dc\",\"/knowledge-medium/pr-preview/pr-1951/src/data/propertySchemaCreation.js\":\"34b01e67091a5bbc\",\"/knowledge-medium/pr-preview/pr-1951/src/data/propertySeeds.js\":\"8fbf9db23ad4ca8e\",\"/knowledge-medium/pr-preview/pr-1951/src/data/recentsPage.js\":\"8d82f975a88e63f0\",\"/knowledge-medium/pr-preview/pr-1951/src/data/refTargetComparableProperty.js\":\"38d252967738f11d\",\"/knowledge-medium/pr-preview/pr-1951/src/data/referenceBlock.js\":\"b271232f242e0ec8\",\"/knowledge-medium/pr-preview/pr-1951/src/data/rejectedUploads.js\":\"001f50a3b5320ee1\",\"/knowledge-medium/pr-preview/pr-1951/src/data/releasePowerSyncConnection.js\":\"cc8acdc800515707\",\"/knowledge-medium/pr-preview/pr-1951/src/data/repo.js\":\"6e284f0ac1ee6d50\",\"/knowledge-medium/pr-preview/pr-1951/src/data/repoProvider.js\":\"b90f2d61e7b683ab\",\"/knowledge-medium/pr-preview/pr-1951/src/data/rowProperty.js\":\"68ff440143c97ca3\",\"/knowledge-medium/pr-preview/pr-1951/src/data/searchFilter.js\":\"806ee53b8cfaec2f\",\"/knowledge-medium/pr-preview/pr-1951/src/data/seedIdentityLedger.js\":\"e2dbba14cce616af\",\"/knowledge-medium/pr-preview/pr-1951/src/data/stateBlocks.js\":\"2cc5a87f3baba7b5\",\"/knowledge-medium/pr-preview/pr-1951/src/data/structuralEditPolicy.js\":\"45e3d2f5f8595e9d\",\"/knowledge-medium/pr-preview/pr-1951/src/data/structuralInsert.js\":\"1f60814f7e85238e\",\"/knowledge-medium/pr-preview/pr-1951/src/data/subtreeDelete.js\":\"ff29059f7f424072\",\"/knowledge-medium/pr-preview/pr-1951/src/data/syncStreamLock.js\":\"fd06e4a00579ec42\",\"/knowledge-medium/pr-preview/pr-1951/src/data/syncedTableSqlRecognizer.js\":\"b0c83ac3d5503423\",\"/knowledge-medium/pr-preview/pr-1951/src/data/syncedTableWriteGuard.js\":\"020c4c4fc8d08196\",\"/knowledge-medium/pr-preview/pr-1951/src/data/targets.js\":\"5d16d5c68dbf955c\",\"/knowledge-medium/pr-preview/pr-1951/src/data/typeColors.js\":\"d656b69bd2617c6c\",\"/knowledge-medium/pr-preview/pr-1951/src/data/typeDefinitionMetadata.js\":\"e8ec0a4c26609610\",\"/knowledge-medium/pr-preview/pr-1951/src/data/typeDefinitionRegistry.js\":\"d68ab46149102be7\",\"/knowledge-medium/pr-preview/pr-1951/src/data/typeExtraction.js\":\"4ecd525065b36cd1\",\"/knowledge-medium/pr-preview/pr-1951/src/data/typeInitialValues.js\":\"47b10a15bf88e9a4\",\"/knowledge-medium/pr-preview/pr-1951/src/data/typePropertyGroups.js\":\"3b633a6b7fa96e5e\",\"/knowledge-medium/pr-preview/pr-1951/src/data/typeSeeds.js\":\"bbee7855328d4849\",\"/knowledge-medium/pr-preview/pr-1951/src/data/typeTagger.js\":\"c8c3b138efca5433\",\"/knowledge-medium/pr-preview/pr-1951/src/data/typedRecords.js\":\"8af75e9f9eededab\",\"/knowledge-medium/pr-preview/pr-1951/src/data/typesPage.js\":\"7e77c473bb09c849\",\"/knowledge-medium/pr-preview/pr-1951/src/data/userPrefs.js\":\"fa8359d18c2d218a\",\"/knowledge-medium/pr-preview/pr-1951/src/data/userSchemasService.js\":\"3449ba3879db3992\",\"/knowledge-medium/pr-preview/pr-1951/src/data/userTypesService.js\":\"0864bffbac575f07\",\"/knowledge-medium/pr-preview/pr-1951/src/data/valuePresetRegistry.js\":\"94c30a20d0fa9e65\",\"/knowledge-medium/pr-preview/pr-1951/src/data/visibleChildren.js\":\"debe4f32b76ec072\",\"/knowledge-medium/pr-preview/pr-1951/src/data/workspaceConversion.js\":\"c2e9dbab91393388\",\"/knowledge-medium/pr-preview/pr-1951/src/data/workspaceFirstSync.js\":\"6c614f951796885f\",\"/knowledge-medium/pr-preview/pr-1951/src/data/workspaceIdNamespace.js\":\"86d36d0f9e4329ee\",\"/knowledge-medium/pr-preview/pr-1951/src/data/workspaceSchema.js\":\"5a677ac71d8c3320\",\"/knowledge-medium/pr-preview/pr-1951/src/data/workspaces.js\":\"5695f3a1ca9dc928\",\"/knowledge-medium/pr-preview/pr-1951/src/data/writeAheadLog.js\":\"5906e3f9db13d35c\",\"/knowledge-medium/pr-preview/pr-1951/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1951/src/editor/BlockPasteShellDecorator.js\":\"31296af5d5dba512\",\"/knowledge-medium/pr-preview/pr-1951/src/editor/atTrigger.js\":\"45ec4c2d056e347e\",\"/knowledge-medium/pr-preview/pr-1951/src/editor/autocomplete.js\":\"27683af32f91c688\",\"/knowledge-medium/pr-preview/pr-1951/src/editor/codeMirrorExtensions.js\":\"31d44e1731fd144b\",\"/knowledge-medium/pr-preview/pr-1951/src/editor/contentFlush.js\":\"cb59a49d8be1055f\",\"/knowledge-medium/pr-preview/pr-1951/src/editor/defaultInteractions.js\":\"4bdaf79a7c641fdd\",\"/knowledge-medium/pr-preview/pr-1951/src/editor/editSettleSignal.js\":\"6b3024d339e39a5c\",\"/knowledge-medium/pr-preview/pr-1951/src/editor/insertImage.js\":\"0402b9be1ab437b8\",\"/knowledge-medium/pr-preview/pr-1951/src/editor/referenceCompletionRange.js\":\"d693a8f0c807bd96\",\"/knowledge-medium/pr-preview/pr-1951/src/editor/referenceTargetTypes.js\":\"f2b6790352f0268f\",\"/knowledge-medium/pr-preview/pr-1951/src/editor/syntaxContext.js\":\"02164db6fb15fe6d\",\"/knowledge-medium/pr-preview/pr-1951/src/editor/triggerMatch.js\":\"2198f4477a543295\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/AppRuntimeProvider.js\":\"990307ccfa3f9b0c\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/BlockFocusShellDecorator.js\":\"2f136879571a7e60\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/ExtensionRenderBoundary.js\":\"491466c49a8ef74a\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/PanelContentRecovery.js\":\"0f95a5b03fd94efb\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/apiCatalog.js\":\"2e5b07dac1b0a054\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/appRuntimeController.js\":\"b4c431ebdf42ebe5\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/approveExtensionHere.js\":\"72c2a3264779d99a\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/armedCutAppMount.js\":\"e0eabdfb5fa8edad\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/batchableKeyedStore.js\":\"8c9ce09e26da1e6f\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/blockInteraction.js\":\"6ce8973377ce8316\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/blockSelectionAction.js\":\"07ccabe366c00a74\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/buildApprovalRecord.js\":\"b9fcdec34dd8c662\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/compileExtensionModule.js\":\"beb39ebafbdb2f1a\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/compiledModuleCache.js\":\"fc042027b5d40dc9\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/continuousGestures.js\":\"119360c38df8342c\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/core.js\":\"77b805cbdf7f7355\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/defaultRenderers.js\":\"c6a7bb3a3df2a5de\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/definitionFanoutAppMount.js\":\"2ccbbf397fd946ff\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/dialogAppMount.js\":\"de35b3f17b6fddfe\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/dynamicExtensionSeeds.js\":\"5d68e1fb9d9ecc0d\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/dynamicExtensions.js\":\"59ced94523475f90\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/exampleExtensions.js\":\"bbd2764b2443d253\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/extensionApprovalStatus.js\":\"41d237f836d3f904\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/extensionImportPolicy.js\":\"778ea426fd8abcf7\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/extensionLoadErrorToast.js\":\"98cef674f98935c7\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/extensionLoadErrors.js\":\"bf96890f3c35eb50\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/extensionLookup.js\":\"683fbbed657dba69\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/extensionToggles.js\":\"ed60b04f83d349cc\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/extensionUtilitiesCss.js\":\"67bf093f66a23732\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/kernelPageDeletionGuard.js\":\"e8bd2f47743c0a01\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/liveRuntime.js\":\"8c50692217d5a7b8\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/normalizeExtensionSource.js\":\"55fb5e5d8fd3ce00\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/openExtensionsSettings.js\":\"3b63038043fe4310\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/overridesCache.js\":\"58304bb06b41706e\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/pluginIds.js\":\"9f01da9c5fdebe7b\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/processorRejectionToast.js\":\"0f9c824c45c3839a\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/runtimeActions.js\":\"9631c76524462347\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/runtimeContext.js\":\"8bc523bf600aa9da\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/staticAppExtensions.js\":\"6214b3467d716956\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/staticDataExtensions.js\":\"582771ecfce2891c\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/toastAppMount.js\":\"ebdb8d2679dc5d04\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/transpileExtension.js\":\"27e7aa9f00f05d36\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/useOverrides.js\":\"381d36185b2d1dac\",\"/knowledge-medium/pr-preview/pr-1951/src/extensions/useShortcutSurfaceActivations.js\":\"745ba6125d2037d7\",\"/knowledge-medium/pr-preview/pr-1951/src/facets/discoverToggleTree.js\":\"179c6f183eaa0e36\",\"/knowledge-medium/pr-preview/pr-1951/src/facets/facet.js\":\"62d3e1ac215e8bc2\",\"/knowledge-medium/pr-preview/pr-1951/src/facets/resolveAppRuntime.js\":\"69b17b93a9cf218c\",\"/knowledge-medium/pr-preview/pr-1951/src/facets/runtimeEvents.js\":\"a4f330086e0d802b\",\"/knowledge-medium/pr-preview/pr-1951/src/facets/togglable.js\":\"d70180239f633b42\",\"/knowledge-medium/pr-preview/pr-1951/src/facets/variantFacet.js\":\"6a3e1cdc128f06f8\",\"/knowledge-medium/pr-preview/pr-1951/src/facets/verbFacet.js\":\"d4cc93962a5278c1\",\"/knowledge-medium/pr-preview/pr-1951/src/hooks/block.js\":\"8933d16dc1fe6a52\",\"/knowledge-medium/pr-preview/pr-1951/src/hooks/focusedChild.js\":\"bb9b52f9a6dad352\",\"/knowledge-medium/pr-preview/pr-1951/src/hooks/propertySchemas.js\":\"485b284ab4fb64d8\",\"/knowledge-medium/pr-preview/pr-1951/src/hooks/typeRegistry.js\":\"67706607801a6377\",\"/knowledge-medium/pr-preview/pr-1951/src/hooks/useAncestorCrumbs.js\":\"963bcf2735bc7c59\",\"/knowledge-medium/pr-preview/pr-1951/src/hooks/useAutocompleteListbox.js\":\"4ebac62701e99727\",\"/knowledge-medium/pr-preview/pr-1951/src/hooks/useDebouncedSearch.js\":\"c08fd960339f46e9\",\"/knowledge-medium/pr-preview/pr-1951/src/hooks/useDebouncedValue.js\":\"fbceec216123e87f\",\"/knowledge-medium/pr-preview/pr-1951/src/hooks/useFacetValue.js\":\"a88da88042d71d81\",\"/knowledge-medium/pr-preview/pr-1951/src/hooks/useIsFocalRender.js\":\"ca0a086e32f0f324\",\"/knowledge-medium/pr-preview/pr-1951/src/hooks/useIsReadOnly.js\":\"125f8ab6edda93d4\",\"/knowledge-medium/pr-preview/pr-1951/src/hooks/useMaterializeBacklog.js\":\"bad203e6df625bb2\",\"/knowledge-medium/pr-preview/pr-1951/src/hooks/useMinuteClock.js\":\"631c4fea79d59f3e\",\"/knowledge-medium/pr-preview/pr-1951/src/hooks/usePanelLayoutProjection.js\":\"4681b7d1a69a1ff8\",\"/knowledge-medium/pr-preview/pr-1951/src/hooks/usePendingInvitations.js\":\"4ae5696d69383578\",\"/knowledge-medium/pr-preview/pr-1951/src/hooks/useRendererRegistry.js\":\"bc5721c62738fc4f\",\"/knowledge-medium/pr-preview/pr-1951/src/hooks/useRetainedFieldRows.js\":\"0512fecdf866c9d6\",\"/knowledge-medium/pr-preview/pr-1951/src/hooks/useWorkspaces.js\":\"6bce9994ad9ed69d\",\"/knowledge-medium/pr-preview/pr-1951/src/lib/utils.js\":\"c766032d0011bb3b\",\"/knowledge-medium/pr-preview/pr-1951/src/main.js\":\"a0b09bc6f391d964\",\"/knowledge-medium/pr-preview/pr-1951/src/markdown/MarkdownImage.js\":\"fbf222739f80b049\",\"/knowledge-medium/pr-preview/pr-1951/src/markdown/blockSeparators.js\":\"6912f5d4a57a25e7\",\"/knowledge-medium/pr-preview/pr-1951/src/markdown/context.js\":\"17d38d11f8ff308d\",\"/knowledge-medium/pr-preview/pr-1951/src/markdown/defaultMarkdownExtension.js\":\"48e1e71b49aad0f9\",\"/knowledge-medium/pr-preview/pr-1951/src/markdown/extensions.js\":\"a2be4714a50f5238\",\"/knowledge-medium/pr-preview/pr-1951/src/markdown/renderMarkdownHtml.js\":\"ab98340e513796a8\",\"/knowledge-medium/pr-preview/pr-1951/src/minimal-editor.js\":\"f242f510f4f90fcc\",\"/knowledge-medium/pr-preview/pr-1951/src/paste/armedCut.js\":\"9dcc01078e2cf60f\",\"/knowledge-medium/pr-preview/pr-1951/src/paste/captureMediaVerb.js\":\"8e34e321d092d473\",\"/knowledge-medium/pr-preview/pr-1951/src/paste/clipboard.js\":\"86865f0a60d9e010\",\"/knowledge-medium/pr-preview/pr-1951/src/paste/decision.js\":\"e5ba1c18b1e47b1b\",\"/knowledge-medium/pr-preview/pr-1951/src/paste/operations.js\":\"2d05de444ba7989a\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/account-header/AccountHeaderItem.js\":\"b9a8ff839235d008\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/account-header/index.js\":\"205dfaf69c267639\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"bf05afc9892b006c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-dispatch-companion/askAgent.js\":\"a99e7b14e5cd6518\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-dispatch-companion/askedStore.js\":\"63eefee58047d05a\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"71b22faab28dabe7\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-dispatch-companion/chipState.js\":\"37edd5ea75b00a0c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-dispatch-companion/dataExtension.js\":\"29288164d1f9674b\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-dispatch-companion/index.js\":\"4fb52587bda4284f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"ef2190a7a7f68763\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-dispatch-companion/retryAgent.js\":\"66c9668d4babde54\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-dispatch-companion/schema.js\":\"40710bd221adda8c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/AgentTokensDialog.js\":\"5ebff127c8f9dddd\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/BridgePairingDialog.js\":\"e7435d4a2a59c27d\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/addMedia.js\":\"b3d75014bffc8200\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/agentViews/backlinks.js\":\"47833c3987272bd9\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/agentViews/block.js\":\"80df2288207ac3b7\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/agentViews/context.js\":\"be034ec05028df6b\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/agentViews/displayIds.js\":\"0a6e97b99b8372aa\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/agentViews/index.js\":\"2cf0ac320fccd5d2\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/agentViews/outline.js\":\"e0f28d7e83a99372\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/agentViews/properties.js\":\"4f09539fd7e8c922\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/agentViews/refs.js\":\"9b49bd75f86e8f44\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"13d3df6f12ce8f5f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/agentViews/search.js\":\"fa4b07532cabd80c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/agentViews/shared.js\":\"cdfa87c4ee30f6ac\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"3b0f077e88d6b7aa\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/agentViews/text.js\":\"44acd47c79c4c6c5\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/agentWrites.js\":\"f326de754dc70ad0\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/authoringCatalog.js\":\"3f5b3d141317c87b\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/blockRefTargets.js\":\"b9e5ce813fbcaa6a\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/bridge.js\":\"d1f5c1a7dbed19b2\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/bridgeLoop.js\":\"53ab9fe0ab38e8a7\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/changeHistory.js\":\"80ba3fcfcf388e46\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/commands.js\":\"2648432e2a229920\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/commentsCommands.js\":\"c07e2c7c3b49d5d2\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/dataExtension.js\":\"f00ea5ea1e6d12f6\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/dataModelGuide.js\":\"706426f1af9af7e1\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/dayPropertyInputs.js\":\"c2140b9545ffe11b\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/describeRuntime.js\":\"4aa594d9e92aa2ff\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/extensionLint.js\":\"c1fc7b3bbf4ce3b0\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/grainAudit.js\":\"8e32b02f1c7039db\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/healthCommand.js\":\"b92954112356d687\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/index.js\":\"f7b4ff1e3f6dbb29\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/presetIdentity.js\":\"ca69d175284d6065\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"9faac5a79de10981\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/readMedia.js\":\"7e872abad141c276\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/schema.js\":\"95e626a04b2732c7\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/serialization.js\":\"e031c17c7ee1eddc\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/targets.js\":\"7b80459c5c1812af\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/tokens.js\":\"bfa9afb26c29c2ad\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/watchEvents.js\":\"9bdb34085dc6485e\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/workspaceGuard.js\":\"04231dd3f75e7855\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/agent-runtime/writeCommands.js\":\"2716147b32490493\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/alias/AliasCollisionToast.js\":\"61c13e24985a2aaf\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/alias/DuplicateNameBanner.js\":\"156f98e17424ce77\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/alias/collisionMerge.js\":\"9c248634819f26a9\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/alias/dataExtension.js\":\"6caf0142159c8116\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/alias/index.js\":\"750623ef7e5eed83\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/alias/mergeCollisionAction.js\":\"bc8565b312cb3421\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/alias/pageStyling.js\":\"457a34231d8a709e\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/alias/rejectionToast.js\":\"c64651c9a600ea38\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/alias/syncProcessor.js\":\"087bdb03a7eea5e6\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/actions.js\":\"14c61805a521c916\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/addComment.js\":\"0505b1e893f849f8\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/anchor.js\":\"6e1fa9eb2532b554\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/anchorState.js\":\"9593c4773c09c04c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/commentCard.js\":\"52c2a6c0277c9c11\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/commentLinks.js\":\"6c895904fdbf61bd\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/commentMoveActions.js\":\"6cc1692f01b987bf\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/commentTargetPicker.js\":\"ae9b024730e0182f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/confirmThreadDeletion.js\":\"23b8c5b95f9ce2f6\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/container.js\":\"65fac9f0bf579d1c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/dataExtension.js\":\"d705bdeafc05afec\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/deleteComment.js\":\"cd04ca6a5af7a385\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/highlights.js\":\"d166fb0c8c649830\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/index.js\":\"a0c1b0dcc028ce0a\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/linkedCommentsPill.js\":\"5e003afa0f693dfa\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/margin.js\":\"c88d1c8b970e30ca\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/marginAnchorLinks.js\":\"daaf501ddcc2c692\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/marginSchema.js\":\"975b610b1bcd0803\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/newComment.js\":\"1f447ae7c3c20faf\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/placement.js\":\"5d3d2d482ea3c7d6\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/queries.js\":\"dfbac40b15e6eb3b\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/quotePosition.js\":\"90335fbbbf936050\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/quotedIn.js\":\"cb90564b434c774d\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/quotedRange.js\":\"6f95a34214c5cd9a\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/rangeRefs.js\":\"c61ed0664cfaf9d5\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/readHighlights.js\":\"e4ada45ede5f0b18\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/readSelection.js\":\"f1f1b9ec6da9f3bc\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/readSelectionUi.js\":\"dc851c4634e66abd\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/reanchor.js\":\"7b02b47c845f1a57\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/schema.js\":\"2c5be12ddb2fc5df\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/scope.js\":\"305674be39eaf94d\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/scopeThreads.js\":\"198d28ceea51ca7f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/splitRetarget.js\":\"2e4173fa03fea43b\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/suggestionCard.js\":\"a93f34bc68b92712\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/suggestions.js\":\"40a2ad2166344f5e\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/summaries.js\":\"5f523e1a2d79e082\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/summaryBatch.js\":\"88bd89faafa9c7c4\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/surface.js\":\"9f35526dcc0e2d6f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/threadNavigation.js\":\"3b1bd6470683a31f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/threads.js\":\"ed5b74ca417a7664\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/ui.js\":\"6d3dffeb88108897\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/annotations/uiStore.js\":\"bd431cae273d0da4\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/app-intents/appIntents.js\":\"11aaa8b0faeb9679\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/app-intents/index.js\":\"78308b8b6ed97a69\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/app-update-prompt/index.js\":\"7c424d4321a6908d\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/app-update-prompt/status.js\":\"d024d7b69e618d41\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"078eb4c53695d2b3\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/MediaBlockRenderer.js\":\"d86f115c134221c0\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/MediaDownLaneReplicator.js\":\"b51683ccbe90cc75\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/MediaUploadReconciler.js\":\"28e17c50df283a25\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/assetDownLane.js\":\"51396f8315d1fa0c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/assetResolver.js\":\"313d569468a687e2\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/assetUpload.js\":\"13bf100bd1c9976c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/attachmentCleanerIO.js\":\"70cdba257ec1b8bf\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/audit/supabaseAuditIO.js\":\"c7b0c0292971cd52\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/blobStore.js\":\"e74caf29fc0a55bb\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/browserMedia.js\":\"1d7fd8107e0b1090\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/byteStore.js\":\"9f8bb8da45342a24\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/cleanerIO.js\":\"71d8c69f016c463e\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/cleanupAttachments.js\":\"cc2a9981d0bf486c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/dataExtension.js\":\"9ef9491b1eb1d615\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/downLane.js\":\"bc8c99745bc8715c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/index.js\":\"97b4ef9219ed1076\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/insertImageContribution.js\":\"2d11f12e2f8b576b\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/laneArming.js\":\"0171cdd958eab86f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/laneLock.js\":\"df59beda849fd0bc\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/mediaBlock.js\":\"498f6630ccd9d477\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/mediaCapture.js\":\"6642e19f4a0cea4b\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/mediaLanes.js\":\"4192a4d80581a7ec\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/mediaViewers.js\":\"ac18717daea568bf\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/mediaViewersFacet.js\":\"d13398ab4c9c20ae\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/pasteCapture.js\":\"a386c6c49510fef2\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/resolver.js\":\"3302bd20be41a243\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/retryUploadsAction.js\":\"613e4185f87b9d51\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/storagePaths.js\":\"0fb98dd96fafaeb8\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/uploadDrain.js\":\"4a5d27868817c3ad\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/uploadLaneStatus.js\":\"fa82079e7d8c65a0\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/uploadReconcile.js\":\"d14cedefc45a5596\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/uploadRecovery.js\":\"d627a1c507fac962\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/uploadStore.js\":\"1176242c7393d85a\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/attachments/useAssetObjectUrl.js\":\"1e589d9df9e7e0b1\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"16436fe63a3ab465\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks-view/BacklinksViewSection.js\":\"a4d9f235bad850ab\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks-view/facet.js\":\"999e842bb6763799\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks-view/index.js\":\"d4f7d060acdf375e\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks-view/prop.js\":\"5aef6be38b6fee0a\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks/BacklinkFilters.js\":\"23e0ca1d8bb0706b\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"29adc8f575e5253f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks/BlockEntry.js\":\"a5f5efb427632af9\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks/LinkedReferences.js\":\"0d16c74cae8f923e\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"ba6b12f8e499e5eb\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks/dailyNoteDefaults.js\":\"d5051afa23e3bb8c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks/dataExtension.js\":\"5ed29326c6c35cfc\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks/edgeExclusions.js\":\"27ecefe318898dd9\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks/filterProperty.js\":\"3b7aaaf3f8ce6ded\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks/index.js\":\"1a1f762acabafd04\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"94c58c937d6cf6f3\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks/inline-counts/applies.js\":\"a4a7f9a353ad02e7\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks/inline-counts/countQuery.js\":\"4e9c5785d0b8b658\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks/inline-counts/expansionStore.js\":\"dc4c91cb59f40aac\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks/inline-counts/index.js\":\"662899a0f2076377\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"75567afd6865f585\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks/presentationInvalidation.js\":\"5138f1776eee825a\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks/propertyEditorOverride.js\":\"ff90dc121401c275\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks/propertyFilter.js\":\"549cf53f37d72246\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks/query.js\":\"2880a556bca1ed01\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks/resolveFilter.js\":\"3ca586c74c76500c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks/sourceBatch.js\":\"edb6cdc79e91050a\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks/sources.js\":\"a9f5c0c5704b4d96\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks/useBacklinks.js\":\"356d8bd0f849f2c0\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"555d83c6e21ac029\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/birthday/BirthdayCelebration.js\":\"43f5c3df4cf93c36\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/birthday/BirthdayOverlay.js\":\"f8204474e239350e\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/birthday/gate.js\":\"31fe16164617be73\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/birthday/index.js\":\"a31f32075606dde9\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/birthday/wolfTheme.js\":\"f32f7e1aaffea9c4\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/block-drag/BlockDragLayer.js\":\"898cacf478578fc8\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/block-drag/dragController.js\":\"542fcc47cc45949e\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/block-drag/dropTarget.js\":\"91d375be6fba0a64\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/block-drag/index.js\":\"83053134407edfcd\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/block-drag/projection.js\":\"120a6a2395c0dd4c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/block-info/BlockMetaCard.js\":\"5cd7def62b74b8d4\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/block-info/index.js\":\"e89263df69b2d9aa\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/block-tagging/AddTagDialog.js\":\"713b9c8101941f4b\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"4de87959f0e6cedd\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/block-tagging/TagNameIssueHint.js\":\"18365cdc789b1b80\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/block-tagging/addTagAction.js\":\"91ab6ae4c9fdcfcd\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/block-tagging/appendTag.js\":\"47ec87cc8ae228b2\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/block-tagging/config.js\":\"e73e53f42eee2b89\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/block-tagging/dataExtension.js\":\"9b587e6280f934eb\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/block-tagging/index.js\":\"c330a6b06d828409\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/block-tagging/propertyEditorOverride.js\":\"cfcb71dff53afb23\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/breadcrumbs/BreadcrumbList.js\":\"9d6b9aa1509c3540\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"fb85729ec9fb8ee5\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/breadcrumbs/Breadcrumbs.js\":\"9856264616e8f669\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"76ce76df6fa6aaa6\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"797cd2df51f84d53\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/breadcrumbs/index.js\":\"cc65aedd10dad3b5\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"401d64a56ca92ab0\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/character-counter/CharacterCountItem.js\":\"e4a08c8bd72c1aa6\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/character-counter/ProfilePropertyEditor.js\":\"b1768ce2e09efec7\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/character-counter/actions.js\":\"47ee04185210c796\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/character-counter/blockType.js\":\"dbba75c98491d8f1\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/character-counter/charCount.js\":\"215cbd2b0dfe2c0b\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/character-counter/dataExtension.js\":\"3d72bce855ce9c7b\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/character-counter/index.js\":\"3a8ea2b26a49c947\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/character-counter/profiles.js\":\"76f72f508f6375b7\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/character-counter/properties.js\":\"633335d84ea4e4e8\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/character-counter/subtree.js\":\"09d12f135b51d0c0\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/character-counter/textCounts.js\":\"7d3b1e32188a6872\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/colemak-keybindings/index.js\":\"e23088f9caab6aa9\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/command-palette/CommandPalette.js\":\"44ec60c005e97dca\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/command-palette/HeaderItem.js\":\"a388562f05d85c1d\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/command-palette/context.js\":\"703ead6a98e67170\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/command-palette/index.js\":\"c9ba56595f110b24\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/command-palette/selection.js\":\"c62280a448f85422\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/command-palette/toggleStore.js\":\"5d655b5b32b508a0\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/command-palette/useCommandPaletteActions.js\":\"9c60588995459517\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/contributors/ContributorBadges.js\":\"0f1a714ee4f875fe\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/contributors/ProfilePicture.js\":\"1b20c2e161ef6399\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/contributors/author.js\":\"81c997ad36c70f8f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/contributors/codeMirrorExtensions.js\":\"df13207367d49962\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/contributors/dataExtension.js\":\"0dc0e53d1ea06c47\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/contributors/index.js\":\"72be6db7a4e787cf\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/contributors/mentionAutocomplete.js\":\"c518fdafd5cc8bab\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/contributors/processor.js\":\"04966f9190219977\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/contributors/profiles.js\":\"a26ee357bcc5e0af\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/contributors/queries.js\":\"6a5d1f30764a1d00\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/contributors/schema.js\":\"2add0de9ef154422\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/contributors/useCommentAuthor.js\":\"41806ebe29eb2429\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"c561508475b3affb\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/cursor-follows-scroll/followOrigin.js\":\"d619fd6d5dec7ee8\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/cursor-follows-scroll/index.js\":\"daa922b96a0864a1\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"02ecab3ec95f73c2\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"d91841da6c78616d\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/CalendarGrid.js\":\"9597f5feaa31d66a\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/DailyNotePicker.js\":\"c6611dbd21450466\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"e614e9804df14b99\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/DateNavDecorator.js\":\"4985f2bb0250f21f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/DateScrubOverlay.js\":\"468189ff03216c4f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/DayPropertyControl.js\":\"65aa66d19e1f4a6d\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/DayValueReferenceControl.js\":\"92d8ab04328ec09a\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/HeaderItem.js\":\"24d90b0fb5c9220e\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/ReschedulePicker.js\":\"b40e504708a43683\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/SpreadDatesDialog.js\":\"02e0d5ce403e7e40\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/actions.js\":\"acafc7c0fb0b10f6\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/blockDateAdapter.js\":\"e5f978e3105c6d26\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/calendar.js\":\"e77abfc34317ea5d\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/dailyNotes.js\":\"3238c11c464caf1c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/dataExtension.js\":\"9d152c96eb0ce7cd\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/dateScrubActions.js\":\"5bb4639ceba84f26\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/dateScrubGesture.js\":\"039cbe5b625bba5e\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/dateScrubGestureActions.js\":\"f2ebbc16806e17c1\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/dateScrubRecognizer.js\":\"3c0c5feecd2fbf60\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/dayProperty.js\":\"254b1201b96cb847\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"607943bb4767ff7b\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/deletionGuard.js\":\"47edd1283b50c855\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/dueQuery.js\":\"75d8e048c96eb2e1\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/index.js\":\"995cab597e8b32ae\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/landing.js\":\"e2c93a3c2e6cbce9\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/localSchema.js\":\"d27584f5f42d02f2\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/referenceDateAdapter.js\":\"180f5049324225d8\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/rescheduleAction.js\":\"ce7b6db2f9c70439\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/schema.js\":\"12a70a96144e7871\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/spreadBlockDates.js\":\"2c0bfe82f1608cba\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/spreadDatesAction.js\":\"dff4ac18559827c5\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/today.js\":\"b9446db2c259b1c1\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"71a3803f1960709b\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"5529e3c4f7824f61\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/data-integrity/audit.js\":\"da77f0dd68c787a9\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/data-integrity/auditAction.js\":\"0c987fc4525c5f57\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/data-integrity/auditRanges.js\":\"9674920e28eb031e\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/data-integrity/diagnosticsSource.js\":\"4f2a8411ee054ab5\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/data-integrity/divergenceScan.js\":\"bc937559fe37de03\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/data-integrity/index.js\":\"157592941f0d9197\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/data-integrity/propertyChildrenChecks.js\":\"b893f231e105a596\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/data-integrity/referencesMirror.js\":\"7fc07768b39b182a\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/data-integrity/rowJson.js\":\"45b8f36e8e2a52ef\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/data-integrity/schedule.js\":\"630f2913fd9e2fc0\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/data-integrity/store.js\":\"18393daf9c2f77f0\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/db-maintenance/action.js\":\"69779a8472566a31\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/db-maintenance/index.js\":\"524a769fa9e9a1f0\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/db-maintenance/plugin.js\":\"a5022959f971ac26\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"314ce01e9c5aae7f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/db-mirror/actions.js\":\"8af1b88ef23a392f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/db-mirror/changeMarker.js\":\"0a3bdfbbc027ad8c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/db-mirror/diagnostics.js\":\"4e2cef1fa774b3fb\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/db-mirror/fileSystemAccess.js\":\"a2bf0a8e2b42065f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/db-mirror/filenames.js\":\"955ec79bb2ade66d\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/db-mirror/index.js\":\"c11dca9745ee6ee4\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/db-mirror/mirror.js\":\"d0b2c11cdcd6ff57\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/db-mirror/runLock.js\":\"2292e06186289d56\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/db-mirror/runtimeHealth.js\":\"3766f666539efe9a\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/db-mirror/schedule.js\":\"c4a7c3a2c74304cb\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/db-mirror/store.js\":\"cea89d69a0f64017\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/default-themes/index.js\":\"138f62cfd1cb4c47\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/default-themes/themes.js\":\"ed82bd64c65fac88\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/diagnostics/facet.js\":\"35e66d79daca1886\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/diagnostics/useDiagnostics.js\":\"2b020d19cce1cf3d\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/extension-prompts/dismissals.js\":\"15f4b9e3260f494d\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/extension-prompts/index.js\":\"ff276284417ae9c2\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/extension-prompts/status.js\":\"725a3c0c06562f6b\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/extension-prompts/store.js\":\"dd905d9005fee28c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"88794f47232a065a\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/extensions-settings/ExtensionsSettings.js\":\"bae956758043d776\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/extensions-settings/actions.js\":\"971e3ad710eb0ad4\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/extensions-settings/config.js\":\"70615864f97f2997\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/extensions-settings/dataExtension.js\":\"498b4b809e5bb79e\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/extensions-settings/effect.js\":\"f684173ea27c19f1\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/extensions-settings/index.js\":\"756bca788a5b6ee1\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/extensions-settings/propertyEditorOverride.js\":\"414ae32c11908e71\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/extensions-settings/useToggleTree.js\":\"3c94e2aaa756a393\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/extract-type/ExtractTypeDialog.js\":\"f70eff1c1730f79f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"c947c7978947dfa9\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/extract-type/PropertyShapePicker.js\":\"1c22a05bf3a28db4\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/extract-type/action.js\":\"a2d5386b91fff207\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/extract-type/index.js\":\"08e5e35345ec9daa\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/find-replace/FindReplaceDialog.js\":\"50295c56b77bb6f7\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/find-replace/HeaderItem.js\":\"8d8395c27016cb2c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/find-replace/dataExtension.js\":\"2841f829869f6779\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/find-replace/index.js\":\"28dc3ef5ae9c4266\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/find-replace/search.js\":\"c461fb939c2886d8\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/find-replace/toggleStore.js\":\"a854103b25a9f583\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/geo/LocationPropertyEditor.js\":\"58d2bba37814f7f8\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/geo/MapView.js\":\"7f906bd373d50a05\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/geo/blockTypes.js\":\"98846f8cae950885\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/geo/codeMirrorExtensions.js\":\"00a0abd90b1d8110\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/geo/createOrFindPlace.js\":\"111f7c5b7ddcfd61\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/geo/currentLocation.js\":\"49d3561a18789973\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/geo/dataExtension.js\":\"25865630abbe8fcb\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/geo/geoContentDecorator.js\":\"d183bb3a2a3039db\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/geo/googlePlacesClient.js\":\"0fc8cff1ea8541dd\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/geo/index.js\":\"8fbef38ff6b6e53c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/geo/locationsPage.js\":\"a4f2dcb19798ef52\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/geo/mapViewport.js\":\"c0517a5e8bce489e\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/geo/pickCurrentLocation.js\":\"0eada44edaac21f2\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/geo/placeAutocomplete.js\":\"5bbae21415881ca4\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/geo/placeNameCollision.js\":\"8c84ea873d593947\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/geo/properties.js\":\"7b418590b7a25226\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/geo/propertyEditorOverrides.js\":\"b85b61d8c5a10cf9\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/geo/query.js\":\"5c69f059428b873f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/geo/usePlaceSearch.js\":\"834cbe6d555b62c4\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"6e1abe3fdc394081\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"505914222805effa\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"8c7d25796b068687\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/grouped-backlinks/config.js\":\"145c6b3e35f6fe3d\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/grouped-backlinks/dataExtension.js\":\"e37ebbfcfa9df577\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/grouped-backlinks/facet.js\":\"7f403cad37cd45de\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/grouped-backlinks/grouping.js\":\"8e5ba48e55392cf1\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/grouped-backlinks/index.js\":\"fdbfcd0cec7e3415\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"e740e465bb969b24\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/grouped-backlinks/query.js\":\"a1d5a77e5057ea5b\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/grouped-backlinks/resolveConfig.js\":\"328f961d14e5bd6e\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"b6219736a920ed14\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"e8978cd1b84d4ee4\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/html-document/HtmlDocumentContent.js\":\"c6898d924a39c21c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/html-document/HtmlFrame.js\":\"72d8b4d9eb68ae3e\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/html-document/actions.js\":\"31a4b938c498880a\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/html-document/blockType.js\":\"8cfdede58251609f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/html-document/confirmRunScripts.js\":\"58d263d41d815db6\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/html-document/dataExtension.js\":\"d30ed25d485d7885\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/html-document/frameAnnotations.js\":\"8ed8f04d3c7bdd93\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/html-document/frameDocument.js\":\"d32a13fbd7db1466\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/html-document/frameTheme.js\":\"c86b29ac95dd6fbe\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/html-document/index.js\":\"983ae294c38ec889\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/html-document/scriptConsent.js\":\"829a44266aa6fb2c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/html-document/sourceMap.js\":\"578aa504d62a3935\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/html-document/useDocumentScripts.js\":\"0a57d4ec2f0b1318\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/interaction-metrics/index.js\":\"7cc33e43571f89a4\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/interaction-metrics/record.js\":\"01e053670220dc76\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/interaction-metrics/recordStore.js\":\"6e85685b7c1b8a1f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/interaction-metrics/responsiveness.js\":\"8726b29c8ee50e6d\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/interaction-metrics/schedule.js\":\"3dbce8a89e35b2e3\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/interaction-metrics/sessionContext.js\":\"91264b5d9885a536\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"4f69b41bc46ecc6a\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"dce4e069c2f60f2c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/keybindings-settings/actions.js\":\"2a4538a7ca7f31bb\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/keybindings-settings/config.js\":\"a422721ff0ee1810\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/keybindings-settings/dataExtension.js\":\"bb3e5939f30a2e95\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/keybindings-settings/effect.js\":\"b27f36b0e5d771aa\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/keybindings-settings/index.js\":\"8c8f849ff0c478a1\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/keybindings-settings/keyCapture.js\":\"79ff04924e5d35ec\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/keybindings-settings/overrideStore.js\":\"d87d2456e276fd67\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"49a0ed89ba53b71f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/left-sidebar/HeaderItem.js\":\"71bc6657728cf9f7\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/left-sidebar/LeftSidebar.js\":\"96f3b366a0f9f296\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/left-sidebar/actions.js\":\"a8079156b86345cc\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/left-sidebar/facet.js\":\"b38403a9ca0038c1\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/left-sidebar/index.js\":\"6e2c914ce888fb48\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/left-sidebar/shortcuts.js\":\"adb685e45406add1\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/left-sidebar/toggleStore.js\":\"93724ac9b8e3568a\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/merge-blocks/MergePicker.js\":\"5fc1a6d1e575a3ee\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/merge-blocks/index.js\":\"f6ca7bbe7dfa01c5\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/merge-blocks/mergeAction.js\":\"50e239afabd8de14\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/merge-blocks/strategy.js\":\"118480bfa11f1247\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/mobile-bottom-nav/Button.js\":\"5a46f17ad9bc964c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"fd3e447cb9e0f26c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/mobile-bottom-nav/defaultItems.js\":\"6e4d215032109164\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/mobile-bottom-nav/facet.js\":\"e411a4c0977e39a9\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/mobile-bottom-nav/index.js\":\"00aeaab04a5496ca\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"67d249c747c8402b\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/mobile-keyboard-toolbar/actions.js\":\"99e8809b3e7069a9\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"7ad025428fdb42cf\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/mobile-keyboard-toolbar/facet.js\":\"d6fcde16e9a2a4a8\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/mobile-keyboard-toolbar/index.js\":\"e50ed8ce3e86c470\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/move-blocks/MoveDestinationPicker.js\":\"4e2161ebf52c0ebb\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/move-blocks/blockSubtreeMembership.js\":\"b8b4858b6e4d6389\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/move-blocks/contextMenuItem.js\":\"955b90abb7c45c9b\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/move-blocks/index.js\":\"f3ee31bc46682299\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/move-blocks/moveAction.js\":\"bec1765ab0f9902c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/move-blocks/moveBlocks.js\":\"7aada87d57ed0dcf\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/move-blocks/selectionAfterMove.js\":\"c5858299a70a7dc6\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/onboarding/TutorialBanner.js\":\"ff06201d6708f218\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/onboarding/action.js\":\"280d187f99181286\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/onboarding/bannerDismissal.js\":\"8453f403ee7efc26\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/onboarding/documents/cheatSheet.js\":\"375b1f9726e4bccf\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/onboarding/index.js\":\"9e9405d9cab38eae\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/onboarding/keys.js\":\"ace835a707aef878\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/onboarding/landing.js\":\"0dc598006a653564\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/onboarding/outline.js\":\"d4288bc75eb819f1\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/onboarding/seed.js\":\"11bce7e071b0534d\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/perf-monitor/PerfTrendDialog.js\":\"4696b9421d2acefa\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/perf-monitor/analyze.js\":\"effdee326e210439\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/perf-monitor/diagnosticsSource.js\":\"b19e952f4bd0b0d4\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/perf-monitor/index.js\":\"b256bc19a4d9a648\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/perf-monitor/load.js\":\"6f3f7ce8f963b66e\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/perf-monitor/monitorRun.js\":\"ff0b5b9324cc64b8\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/perf-monitor/schedule.js\":\"31610515794dabcf\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/perf-monitor/series.js\":\"9242e019612204fa\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/perf-monitor/store.js\":\"3f974324501a6305\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/perf-monitor/trendAction.js\":\"e41b94589e2e7ee1\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/perf-monitor/verdict.js\":\"0c2e137534c803c6\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/plain-outliner/clickToEditAction.js\":\"ea59fe34b32cb987\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/plain-outliner/index.js\":\"af0544e5ff0d2b9f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/plain-outliner/interactions.js\":\"b640103f38a84705\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"0781b48bde698a21\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/properties-migration/MigrationGate.js\":\"08519bff864c9c86\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/properties-migration/MigrationGateDialog.js\":\"b4c27f2c0844d3e9\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/properties-migration/action.js\":\"fb1279798d07c580\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/properties-migration/index.js\":\"6d66b0a4877217ee\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/properties-migration/localRunMessage.js\":\"f2166e7fb26891cd\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/properties-migration/plugin.js\":\"ea2e6c1a7908fb34\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/properties-migration/progressReport.js\":\"ced659a2c0fd6716\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/properties-migration/sweepProgress.js\":\"5425c47349ce1624\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/property-rows/FieldRowRenderer.js\":\"5643481fceb86d3f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/property-rows/ValueRowRenderer.js\":\"e7108ab88ff652bb\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/property-rows/actions.js\":\"70bb33cda199c5bd\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/property-rows/autocomplete.js\":\"a668ebad87251d12\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/property-rows/fieldRow.js\":\"d32daaa4ceeeab24\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/property-rows/index.js\":\"9360117b1275be9f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/property-rows/referenceWarning.js\":\"81275ff356b3c769\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/property-rows/valueAutocomplete.js\":\"4c63f0781d325956\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/property-rows/valueSchema.js\":\"cf82a9ea6a1da5fe\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/quick-find/HeaderItem.js\":\"25a6f1654464ca3a\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/quick-find/QuickFind.js\":\"b097779caf805440\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/quick-find/index.js\":\"35b25af275a57464\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/quick-find/recents.js\":\"bdcf91a339d8c975\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/quick-find/resultItems.js\":\"952b474158199534\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/quick-find/selection.js\":\"11b7b80911566f21\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/quick-find/toggleStore.js\":\"c868ea7e26604367\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/recents/HeaderItem.js\":\"fec2714815459744\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/recents/RecentsPageBlockRenderer.js\":\"a5d86d854ec1cf75\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/recents/grouping.js\":\"044b3d486c9ddb08\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/recents/index.js\":\"01fff6c7cb71ddd0\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/recents/target.js\":\"c58c8a583dfc77e7\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/references/codeMirrorExtensions.js\":\"c29a591455c10436\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/references/contentPrefill.js\":\"9ccc3c3b2e805371\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/references/dataExtension.js\":\"acc94f2cf85a1802\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/references/index.js\":\"7004f2743f00aa4d\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"a33e58a525e83615\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/references/invalidation.js\":\"3ade3ce0519a21d0\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/references/localSchema.js\":\"2f1b5ba873e5c89c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/references/markdown/blockrefs/index.js\":\"87af09cf8f95fd7e\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"8577f07407466cad\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/references/markdown/index.js\":\"514aca03d077c108\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/references/markdown/referenceNode.js\":\"babc0f60024d373e\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/references/markdown/remark-reference-occurrences.js\":\"8606bd84a42e1871\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"27a23399607a07f3\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/references/markdown/wikilinks/index.js\":\"5b7a8e7c0a7cfd2e\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"de32e6055b085b92\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"a1b7b9fa4a45e50f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/references/mergeRetargetProcessor.js\":\"d87028eae5c6253e\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/references/parseFence.js\":\"2adbbf7df04b257c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/references/referenceParser.js\":\"79b3477c21846c82\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/references/referenceProjection.js\":\"4e600b260e4d0a0c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/references/referencesProcessor.js\":\"dfcf4983cc50ab10\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/references/renameProcessor.js\":\"ec3416002d36fae5\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/references/spanReplacement.js\":\"5377f8e5614b57df\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/rich-paste/htmlToOutline.js\":\"81ee3aa4dce78318\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/rich-paste/index.js\":\"3c054238b881abad\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/rich-paste/normalizeClipboardDom.js\":\"a14fb11f43810245\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/rich-paste/pasteDecision.js\":\"af7a36fb2c3f1202\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/roam-import/action.js\":\"a241b3af59349cdc\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/roam-import/blockIds.js\":\"a9ce8294745fb087\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/roam-import/content.js\":\"9fee70f1a2258c91\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/roam-import/effect.js\":\"526d9050bac9d7bc\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/roam-import/ids.js\":\"00b3f5aedda5a03a\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/roam-import/import.js\":\"6a96e38ad6a5a48f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/roam-import/index.js\":\"4d346a662e227df4\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/roam-import/plan.js\":\"30d08e75639f9c67\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/roam-import/plugin.js\":\"576eba7491384871\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/roam-import/promotion.js\":\"7cea5ffadd76eacb\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/roam-import/properties.js\":\"c4a8a424618749e7\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/roam-import/references.js\":\"f7cab0c877b8ab85\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/roam-import/report.js\":\"316dac691f690a53\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/roam-import/roamMemo.js\":\"50ab724c3c2d244f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/roam-import/runtime.js\":\"654996d0bb50ef4c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/roam-import/schemaReconciliation.js\":\"88e8c128209389c7\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/roam-import/srsMarkers.js\":\"01ce88f68da807f6\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/roam-import/todo.js\":\"767cd8ffa12f63f8\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/roam-import/typeCandidates.js\":\"4b1315239b8864d9\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/roam-import/types.js\":\"bf1a6eb6e8132638\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/search-health/index.js\":\"3a03be2f2ea88da9\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/search-health/store.js\":\"73b1f9d6c4358b30\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/shortcut-help/HeaderItem.js\":\"85a2f4c0224a0947\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"40d55a68e5337585\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/shortcut-help/index.js\":\"9ae342de0d5a3303\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/shortcut-help/model.js\":\"dbb07f8d8efa49f9\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/shortcut-help/toggleStore.js\":\"ede46a4eb5826613\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/shortcut-help/useKeyInspector.js\":\"5b4d80fed6a7b4b5\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"3c3d9b1279075f7a\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/spatial-navigation/ShellDecorator.js\":\"a119c23e4de35ba3\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/spatial-navigation/actions.js\":\"66734af9839403c0\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/spatial-navigation/exclusionsFacet.js\":\"72ae423edcfa4b4d\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/spatial-navigation/index.js\":\"bdaf9ab56bcddbee\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/spatial-navigation/shell.js\":\"a627be9edeeb82d2\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/spatial-navigation/surface.js\":\"951a884dc28c969b\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/spatial-navigation/walker.js\":\"a7557d89da27638c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/srs-rescheduling/RescheduleToast.js\":\"1241168ba0e6a2da\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/srs-rescheduling/dataExtension.js\":\"b904bf5937fc82f4\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/srs-rescheduling/index.js\":\"dabe2878983ede60\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/srs-rescheduling/indicator.js\":\"9f29eb646585ee6b\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/srs-rescheduling/moveSrsState.js\":\"e6cdfb9cfe8ce864\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"ec12780fd5c0e11c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/srs-rescheduling/scheduler.js\":\"133b4f77e49dedba\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/srs-rescheduling/schema.js\":\"f858cec03b71709d\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"fb794c2f2de2f633\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/srs-rescheduling/srsClipboard.js\":\"aa27b0f24a9353e7\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"14c4ef698bca5b8c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/srs-review/DailyNoteReviewHint.js\":\"13182aabc40f1e2b\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/srs-review/DeckPicker.js\":\"99550275493233c3\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/srs-review/ReviewControls.js\":\"cb8b4d50e65a06e7\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/srs-review/ReviewDeckRenderer.js\":\"ca1e73fa8b68d883\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/srs-review/ReviewSession.js\":\"b6a838a1dd457020\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/srs-review/actions.js\":\"22eef852b22f0c0b\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/srs-review/archive.js\":\"2adbf42081712ce4\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/srs-review/dataExtension.js\":\"787353b68e993c85\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/srs-review/deck.js\":\"1da22e49815d1aa5\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/srs-review/dueQuery.js\":\"53b1d6e22f332218\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/srs-review/gradeDecision.js\":\"696b6458ba7b3fbe\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/srs-review/index.js\":\"8e42a47c8ca6c3ba\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/srs-review/keyHints.js\":\"b0649a911b7640ce\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/srs-review/reviewCardLayout.js\":\"390f517f8f86b9e4\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/srs-review/reviewProgress.js\":\"d5862e8c2c5c4129\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/srs-review/schema.js\":\"b5c95fcba5fd491f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/srs-review/useDueCards.js\":\"007f895f818fe23c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/startup-metrics/index.js\":\"aa808d127943251a\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/startup-metrics/record.js\":\"60503b8b9f476e67\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/storage-persistence/index.js\":\"b4a1feeb3dc34b9e\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/storage-persistence/persistenceStatus.js\":\"6c39cef51590877a\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/storage-persistence/requestAction.js\":\"66bffb082696fc3b\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/supertags/TypeChipsDecorator.js\":\"fa3c64b5a4f3729d\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/supertags/codeMirrorExtensions.js\":\"3fbaf783baf6d5c0\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/supertags/index.js\":\"a3e9544ded287d4c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/supertags/typeAutocomplete.js\":\"ec5568a4a633c1a0\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"dfd5070680713184\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/swipe-quick-actions/actions.js\":\"31c7c50aba0e36c8\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/swipe-quick-actions/anchor.js\":\"7b12ace0e2033d90\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/swipe-quick-actions/events.js\":\"4b379095691c8330\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/swipe-quick-actions/gestureActions.js\":\"15245d5de4830c6b\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/swipe-quick-actions/index.js\":\"c289fc0cbb6ac164\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"292ce7785dadb279\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/sync-metrics/collect.js\":\"1a578b57c04cb9ec\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/sync-metrics/index.js\":\"be7c6af7cbb404cc\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/sync-metrics/record.js\":\"6b31b713355ac46c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/system-status/RejectionDialog.js\":\"743e8329935707b9\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/system-status/SystemStatusHeaderItem.js\":\"7b0d3fe566ba3190\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/system-status/index.js\":\"430d73c7f5b5ea34\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/system-status/model.js\":\"82331f3cac7ccbfb\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/system-status/queueCounts.js\":\"53aa9c21baec172e\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/system-status/rejectedHelpers.js\":\"4f2a45c11643e911\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/system-status/rematerializeAction.js\":\"043c29f9ec3e0087\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/system-status/useHysteresis.js\":\"94b3e53c9108e965\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/tables/ColumnHeaders.js\":\"81f343de317a4a19\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/tables/QueryUi.js\":\"25dd7f9954b467f7\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/tables/TableLayout.js\":\"f0db8103ffcce1c2\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/tables/actions.js\":\"a659c8374d6561d2\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/tables/cellEdits.js\":\"223861e53ea1b511\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/tables/childrenViews.js\":\"4660df8fc0ae4986\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/tables/columns.js\":\"191783382e2bef72\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/tables/controller.js\":\"33cb4da11f6bc836\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/tables/convert.js\":\"5c58ce3ec4360643\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/tables/dataExtension.js\":\"2c7c32542d7d49ba\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/tables/index.js\":\"37ff2240eb413426\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/tables/keys.js\":\"895d86b7a15a637e\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/tables/model.js\":\"b28560729dd7e39f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/tables/query/QueryText.js\":\"c3c418e615cbcd4a\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/tables/query/backfill.js\":\"74dec1857327fd33\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/tables/query/completion.js\":\"e2009e9ca0a1a8b2\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/tables/query/format.js\":\"0656b36294b71ecf\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/tables/query/parse.js\":\"14ccef82ae1176b8\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/tables/query/queryValue.js\":\"3d1730b34cc2875d\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/tables/query/registrations.js\":\"650e409c4669dc96\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/tables/query/source.js\":\"c6558dc0a13af174\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/tables/registry.js\":\"c8d4382a40bff716\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/tables/rowGutter.js\":\"e70cca670cf33bed\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/tables/rowVerbs.js\":\"5e29dacd0df38917\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/tables/schema.js\":\"137ab400bcd04d6a\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/tables/sort.js\":\"be60ce1ae1e2ed0e\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/theme-toggle/effect.js\":\"e57347b8326a18be\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/theme-toggle/index.js\":\"2ba2c658c44fcbb4\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/theme-toggle/theme.js\":\"3c890194cb96252a\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/todo/actions.js\":\"7dc36b76dc0c0292\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/todo/dataExtension.js\":\"4c58692d6c156da5\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/todo/index.js\":\"dfa98f602d6241bf\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/todo/schema.js\":\"56378acd421e7d47\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/touch-selection/TouchSelectionLayer.js\":\"d56414961188a14e\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/touch-selection/actions.js\":\"d2ee664346cb81d2\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/touch-selection/defaultItems.js\":\"7ba21709b29a6aae\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/touch-selection/facet.js\":\"94f6d1376306d3e9\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/touch-selection/holdRecognizer.js\":\"afaa7aa5095a9f2c\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/touch-selection/index.js\":\"fa7efb24aa6ba937\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/update-indicator/UpdateIndicator.js\":\"298adc4e8c4c811f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/update-indicator/index.js\":\"7780cf35c7ff147e\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/update-indicator/loadTimes.js\":\"e336cb4ccc8a9ab3\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/video-player/VideoNotesRenderer.js\":\"e9eb6691e8d9af37\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/video-player/VideoPlayerRenderer.js\":\"7ff05a3a528e8293\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/video-player/VideoTimeStamp.js\":\"55666fd6ca7e7c50\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/video-player/actions.js\":\"4b750f49e16a36aa\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/video-player/index.js\":\"ab53c870895652f4\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/video-player/markdown.js\":\"e304c183bb67935f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/video-player/notes.js\":\"0b3a43af287e34ac\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/video-player/registry.js\":\"935290ac31c15877\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/video-player/remark-timestamps.js\":\"5d21d5ead1b4466b\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/video-player/view.js\":\"a32388b1045971c3\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/vim-link-hints/LinkHints.js\":\"245b21cb5498feb5\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/vim-link-hints/index.js\":\"dcce57f2d4c90ff0\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/vim-link-hints/model.js\":\"3d71c18be153e21f\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/vim-link-hints/settings.js\":\"d248376332747475\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/vim-normal-mode/actions.js\":\"961df3051eab7a62\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/vim-normal-mode/index.js\":\"1abf4abaed7481db\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/vim-normal-mode/interactions.js\":\"8b0573df0050e3bd\",\"/knowledge-medium/pr-preview/pr-1951/src/plugins/workspace-header/index.js\":\"d78e6329916312c4\",\"/knowledge-medium/pr-preview/pr-1951/src/registerServiceWorker.js\":\"93ac754d33bf1e82\",\"/knowledge-medium/pr-preview/pr-1951/src/requestPersistentStorage.js\":\"081d0a9acc11c208\",\"/knowledge-medium/pr-preview/pr-1951/src/services/authRequestDeadline.js\":\"8abc0c2c3ef0c573\",\"/knowledge-medium/pr-preview/pr-1951/src/services/authStorage.js\":\"58ccd3d5dad4f270\",\"/knowledge-medium/pr-preview/pr-1951/src/services/powersync.js\":\"5d2ce55bae0ba269\",\"/knowledge-medium/pr-preview/pr-1951/src/services/supabase.js\":\"be025e577ed29af6\",\"/knowledge-medium/pr-preview/pr-1951/src/services/uploadErrorClassifier.js\":\"297338a9a4d306f7\",\"/knowledge-medium/pr-preview/pr-1951/src/shortcuts/ActiveContexts.js\":\"747c63fa87ac5212\",\"/knowledge-medium/pr-preview/pr-1951/src/shortcuts/HotkeyReconciler.js\":\"d612ca49b504b1e5\",\"/knowledge-medium/pr-preview/pr-1951/src/shortcuts/WipeLocalDataDialog.js\":\"31261d3ce27cf8bb\",\"/knowledge-medium/pr-preview/pr-1951/src/shortcuts/actionDispatch.js\":\"f0d84d57dc5092f8\",\"/knowledge-medium/pr-preview/pr-1951/src/shortcuts/actionKeyHints.js\":\"3b78a9f2f2343ea3\",\"/knowledge-medium/pr-preview/pr-1951/src/shortcuts/actionRefItems.js\":\"ae16abaf198f4526\",\"/knowledge-medium/pr-preview/pr-1951/src/shortcuts/applyKeybindingOverrides.js\":\"36e13fadf3c4ae75\",\"/knowledge-medium/pr-preview/pr-1951/src/shortcuts/blockActions.js\":\"69b0f9ef052b13bc\",\"/knowledge-medium/pr-preview/pr-1951/src/shortcuts/blockMergeGesture.js\":\"bb3bde402d793fc6\",\"/knowledge-medium/pr-preview/pr-1951/src/shortcuts/canonicalizeChord.js\":\"56f5b29deacf9a69\",\"/knowledge-medium/pr-preview/pr-1951/src/shortcuts/defaultContexts.js\":\"58e926c912c77dfd\",\"/knowledge-medium/pr-preview/pr-1951/src/shortcuts/defaultShortcuts.js\":\"a53c44df45a4871e\",\"/knowledge-medium/pr-preview/pr-1951/src/shortcuts/effectiveActions.js\":\"06bafa897d3a938d\",\"/knowledge-medium/pr-preview/pr-1951/src/shortcuts/formatChord.js\":\"6c8a473f87bdc4db\",\"/knowledge-medium/pr-preview/pr-1951/src/shortcuts/gestureAction.js\":\"16f93a3ff973640d\",\"/knowledge-medium/pr-preview/pr-1951/src/shortcuts/gestureBinding.js\":\"b508ce381087ba11\",\"/knowledge-medium/pr-preview/pr-1951/src/shortcuts/holdRegistry.js\":\"a989ed6aaf049f02\",\"/knowledge-medium/pr-preview/pr-1951/src/shortcuts/keybindingConflicts.js\":\"90ed614c385c3cf6\",\"/knowledge-medium/pr-preview/pr-1951/src/shortcuts/keybindingOverrides.js\":\"390af5a91f0e7196\",\"/knowledge-medium/pr-preview/pr-1951/src/shortcuts/pointerAction.js\":\"eb31e7d8bb9686ae\",\"/knowledge-medium/pr-preview/pr-1951/src/shortcuts/resolve.js\":\"39001b7e95f046f8\",\"/knowledge-medium/pr-preview/pr-1951/src/shortcuts/runAction.js\":\"47ca5227c8ec4d72\",\"/knowledge-medium/pr-preview/pr-1951/src/shortcuts/sequenceMatcher.js\":\"625e9fc5d289ccbd\",\"/knowledge-medium/pr-preview/pr-1951/src/shortcuts/types.js\":\"69be618b2316f43c\",\"/knowledge-medium/pr-preview/pr-1951/src/shortcuts/useActionContext.js\":\"4b3ad282084e59de\",\"/knowledge-medium/pr-preview/pr-1951/src/shortcuts/useActionDiscovery.js\":\"c8f705c1c34f5766\",\"/knowledge-medium/pr-preview/pr-1951/src/shortcuts/utils.js\":\"0cb0c92ed400e7ce\",\"/knowledge-medium/pr-preview/pr-1951/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1951/src/sw/bootStore.js\":\"4ea62a7ca0114ba3\",\"/knowledge-medium/pr-preview/pr-1951/src/sw/previewDatabases.js\":\"23d8eddc5565800e\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/byteTransform.js\":\"3c8abe7dbdd8bccd\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/conversion/attachmentCleaner.js\":\"0ac15aaba65c7669\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/conversion/bundle/attachmentParts.js\":\"2039210196e5b02f\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/conversion/bundle/bundleParts.js\":\"30324e43db6851e1\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/conversion/bundle/bundleRecord.js\":\"df14127731d53e88\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/conversion/bundle/manifest.js\":\"6ccb0d327fc992f7\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/conversion/bundle/takeBundle.js\":\"ecd9a221ab047420\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/conversion/bundle/verifyBundle.js\":\"ecd5f4232a0082c7\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/conversion/cleaningStage.js\":\"e3f4a3db4cdca54f\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/conversion/conversionKey.js\":\"34a7664cb4b2aace\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/conversion/conversionServer.js\":\"0f57a9a80ed86efd\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/conversion/flip.js\":\"1fd4c62dcbf6fe44\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/conversion/flipAttempts.js\":\"782aed4d7c32ced2\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/conversion/pages.js\":\"f22a8ba49dd4694a\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/conversion/preflight.js\":\"28542e76fa4a335a\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/conversion/reseal.js\":\"e60b0f7ea8834dc0\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/conversion/runConversion.js\":\"66d9356db628a0dd\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/conversion/runLock.js\":\"d8557b891191cf1d\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/conversion/sealing.js\":\"26a78617cdb79a11\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/conversion/sealingStage.js\":\"054b8c77bcb3f3c1\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/conversion/stage.js\":\"71ec7f8223c4dc9f\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/conversion/verifyReseal.js\":\"37f30e75f7bff355\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/crypto/aad.js\":\"118327bfe0a3afd8\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/crypto/aead.js\":\"447645504fd4079d\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/crypto/base32.js\":\"3e58bbaa2cb189af\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/crypto/base64url.js\":\"a703d975a92892dd\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/crypto/binaryEnvelope.js\":\"cdef733ae8f634da\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/crypto/byteAead.js\":\"313e3090f1872023\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/crypto/canary.js\":\"ee07f811c221c3b3\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/crypto/contentHash.js\":\"8e8d321e1f4ff440\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/crypto/contentKey.js\":\"7c36f4390e2665a2\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/crypto/derivedIdNamespace.js\":\"f777d478e81a00c7\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/crypto/envelope.js\":\"b39a421ca96521fd\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/crypto/hex.js\":\"dbbcd923f623d463\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/crypto/sha256Hex.js\":\"5b074117c9d25100\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/crypto/workspaceKey.js\":\"aa14728f50a905b9\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/keys/conversionState.js\":\"afd9882b4b843956\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/keys/flows/createEncryptedWorkspace.js\":\"ef630095c8293a77\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/keys/flows/pastedKey.js\":\"d12529a1e5f550d6\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"97bf3d40c6aacd8f\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/keys/flows/upgradeWorkspacePin.js\":\"e666e3bc40a291b3\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/keys/keyStore.js\":\"9188d3cf17e383b2\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/keys/mintWorkspaceKey.js\":\"81aec0ad384bc0f7\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/keys/modePin.js\":\"bd23bdd27d6acd41\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/keys/openWorkspaceKeys.js\":\"26750d7fbe39392b\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/keys/resolveWorkspaceEntry.js\":\"ed79dc02fb3ecc8f\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/keys/resolver.js\":\"174e9dccf00d68e2\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/keys/workspaceAccess.js\":\"b78744d8169e498d\",\"/knowledge-medium/pr-preview/pr-1951/src/sync/transform.js\":\"8365401a1951a6c4\",\"/knowledge-medium/pr-preview/pr-1951/src/themeBootDefaults.js\":\"d2da828fd91f9651\",\"/knowledge-medium/pr-preview/pr-1951/src/types.js\":\"a41e4fcaba79f7ad\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/ClientLocalSettings.js\":\"08b40d3fda44dc0e\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/abortableSleep.js\":\"ac2dc3ede7f9830c\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/array.js\":\"f43ae018a4573b20\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/backlinkAutocomplete.js\":\"51f1e6cc86e6d0f6\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/blockCrumbs.js\":\"209fe481cdd3cdb7\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/blockrefAutocomplete.js\":\"522e90f37807cc10\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/cadencedIdleJob.js\":\"3acbc293deaf4ed2\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/callbackSet.js\":\"c3730138fdab71d5\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/clientId.js\":\"9b97b34543baeaff\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/codemirror.js\":\"0732329bd305d8e6\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/codemirrorCompletion.js\":\"e8a9c14009d8dfc0\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/copy.js\":\"17c1cfd46ecf4f5f\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/dailyPage.js\":\"dc999c8ea7fa5e9b\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/dbForensics.js\":\"a138bf72399b6420\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/dbForensicsHooks.js\":\"29ea2d75e640c2a8\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/deleteBlockThroughUi.js\":\"a0cfd853a9439033\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/dialogs.js\":\"0878d7323bc6db32\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/dom.js\":\"d4eed6ef6b8b00c9\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/downloadBlob.js\":\"04ed7fb4ca6bd2bd\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/drawnWalk.js\":\"b319655f294c122a\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/exportSqliteDb.js\":\"d2bbc5509df3b765\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/fileSystemAccess.js\":\"7266f907d82e7f92\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/flipSlide.js\":\"ad3dde0be8b70628\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/fnv1a.js\":\"e789302c73d77104\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/formatBytes.js\":\"971900f0e16ce61c\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/fuzzyRank.js\":\"436e61acf62c6271\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/idbKeyedStore.js\":\"1f074d54b8b032b8\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/idleCallbackPolyfill.js\":\"a17ca4061130bf4a\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/keyboardAwareScroll.js\":\"5c4ab21bc93aab69\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/keyboardViewport.js\":\"eb0e565dce3ffe1d\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/lastWorkspace.js\":\"04d9aff972c222e8\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/layoutColumns.js\":\"e872f53017eb31a0\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/layoutSessionDom.js\":\"d6845b436932dc02\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/layoutSessionId.js\":\"018fb9cf597db077\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/linkClickGestures.js\":\"efbe19d1cb9d6b89\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/linkTargetAutocomplete.js\":\"6addbbe9f4943bae\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/localDbCorruption.js\":\"bbf0ce6b3da694c5\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/localDbRecovery.js\":\"87bcfdb29cef24c9\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/markdownParser.js\":\"5b5f256bf552aacd\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/memoize.js\":\"9930fb2bffd9a5dc\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/nameFieldCommit.js\":\"01a2a54e8607d5ad\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/nameList.js\":\"5fa08a5171c02337\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/navigation.js\":\"f5c91fb126fd9c16\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/omnilinerNamespace.js\":\"3b679039c740ab67\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/opfsPageScan.js\":\"7dd4ae333a2eebad\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/panelClearance.js\":\"657bbd8279c93fea\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/panelHistory.js\":\"653cb7d149b750c9\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/panelLanes.js\":\"e68c9b73161da10f\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/panelLayoutProjection.js\":\"7733e2abe5671b8a\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/panelScrollAnchor.js\":\"2e10f856d9def552\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/panelUrlFlags.js\":\"659e90fc8dd5da3f\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/platform.js\":\"c0d27463625e6a34\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/pluralize.js\":\"635e2e29eb344a90\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/propertyCreation.js\":\"bc8d60c27da8b818\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/propertyNavigation.js\":\"229bc859f90bd933\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/propertyValueContext.js\":\"3175f9bb70a162a5\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/react.js\":\"537632075e87f3ca\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/relativeDate.js\":\"be79c4e5847fc179\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/relativeTime.js\":\"2a37607109491275\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/renderScope.js\":\"0ae3e235053b2769\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/resolvedThenable.js\":\"fb39d3a93672c1ef\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/routing.js\":\"b44fc50a2667067d\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/safeMode.js\":\"266dc6f9afa13fd0\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/scheduleIdle.js\":\"64cc02036c7abe50\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/screenWakeLock.js\":\"3b6c96684fb1c018\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/selection.js\":\"335eba7922938ae9\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/softKeyboardGrab.js\":\"1c20547228eec25e\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/startupTimeline.js\":\"4e904eeb116f9f32\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/state.js\":\"5b94f75a905a116c\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/string.js\":\"9f92fee4e3c914f2\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/surfaceZoom.js\":\"be606a3e8d835389\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/time.js\":\"8dfc47ef09059d45\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/toast.js\":\"508ac9a90c90e94d\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/toggleStore.js\":\"ae039da3da7ec806\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/untilStopped.js\":\"5adcfa5ef3047409\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/userActivity.js\":\"a2e082f7ffc2b621\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/viewTransition.js\":\"fcb7121b34783746\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/viewport.js\":\"6652b51b94ec454a\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/webLock.js\":\"b1a8223365c7b05a\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/workspaceRecovery.js\":\"e6dfef0746e85191\",\"/knowledge-medium/pr-preview/pr-1951/src/utils/workspaceSnapshotStore.js\":\"92af455caab68fb1\",\"/knowledge-medium/pr-preview/pr-1951/src/vendor/react-compiler-runtime.js\":\"d6e1968a77cdce72\",\"/knowledge-medium/pr-preview/pr-1951/src/vendor/react-dom-client.js\":\"cad96c50472c686b\",\"/knowledge-medium/pr-preview/pr-1951/src/vendor/react-dom-server-edge.js\":\"b6e059c2f3e850c1\",\"/knowledge-medium/pr-preview/pr-1951/src/vendor/react-dom-server.js\":\"54715333c6551084\",\"/knowledge-medium/pr-preview/pr-1951/src/vendor/react-dom-static-edge.js\":\"d53a77bd10231f66\",\"/knowledge-medium/pr-preview/pr-1951/src/vendor/react-dom-static.js\":\"5089f8317a5fdf95\",\"/knowledge-medium/pr-preview/pr-1951/src/vendor/react-dom-test-utils.js\":\"789e9aaecc0295b9\",\"/knowledge-medium/pr-preview/pr-1951/src/vendor/react-dom.js\":\"6fd404c38b6e51eb\",\"/knowledge-medium/pr-preview/pr-1951/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1951/src/vendor/react-jsx-runtime.js\":\"453fb138e40f3915\",\"/knowledge-medium/pr-preview/pr-1951/src/vendor/react.js\":\"d0b39122b57a2694\",\"/knowledge-medium/pr-preview/pr-1951/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1951/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1951/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

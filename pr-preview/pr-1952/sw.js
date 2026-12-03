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
		buildId: "90a88dfd1cde-e008fd03",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1952/\":\"ffec096a8e0aab96\",\"/knowledge-medium/pr-preview/pr-1952/index.html\":\"ffec096a8e0aab96\",\"/knowledge-medium/pr-preview/pr-1952/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1952/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1952/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1952/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1952/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1952/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1952/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1952/assets/FacadeVFS-De2DkE3q.js\":\"eb957c12d90d4f00\",\"/knowledge-medium/pr-preview/pr-1952/assets/OPFSCoopSyncVFS-B-Ma7hwQ.js\":\"5b0cd7b35a38b7ce\",\"/knowledge-medium/pr-preview/pr-1952/assets/OPFSWriteAheadVFS-BTGzC8xC.js\":\"995ee01e751f3612\",\"/knowledge-medium/pr-preview/pr-1952/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1952/assets/wa-sqlite-DnsHc2IH.js\":\"e17e056705259415\",\"/knowledge-medium/pr-preview/pr-1952/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1952/assets/wa-sqlite-async-Dy2Z66p6.js\":\"6b4fbe1e4737e578\",\"/knowledge-medium/pr-preview/pr-1952/assets/worker-BOGF-oMQ.js\":\"58446ef76dbc4345\",\"/knowledge-medium/pr-preview/pr-1952/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1952/chunks/app-DzUlFFXC.js\":\"a74c031b08d2aacb\",\"/knowledge-medium/pr-preview/pr-1952/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1952/index.js\":\"e4e540c2c1d65bc2\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1952/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1952/assets/AccessHandlePoolVFS-CjIvVF6z.js\":\"50329e011f728b96\",\"/knowledge-medium/pr-preview/pr-1952/assets/IDBBatchAtomicVFS-D2zjeGWV.js\":\"73adb78f554a50d4\",\"/knowledge-medium/pr-preview/pr-1952/assets/MemoryVFS-ubrjsq8i.js\":\"b11d3bc98e0a9877\",\"/knowledge-medium/pr-preview/pr-1952/assets/SimpleOpfsFileSystem-CD9NP3oD.js\":\"c1d9dcf4e79fe03e\",\"/knowledge-medium/pr-preview/pr-1952/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1952/assets/mc-wa-sqlite-Dsw8QSLa.js\":\"eaf8721e594fa3c3\",\"/knowledge-medium/pr-preview/pr-1952/assets/mc-wa-sqlite-async-AA6g1eKp.js\":\"7681cd55ff1927db\",\"/knowledge-medium/pr-preview/pr-1952/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1952/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1952/chunks/AccessHandlePoolVFS-C-7l3YKW.js\":\"12be4bc0e3ab2604\",\"/knowledge-medium/pr-preview/pr-1952/chunks/FacadeVFS-BIDJ0vh0.js\":\"30f2e646c560b585\",\"/knowledge-medium/pr-preview/pr-1952/chunks/IDBBatchAtomicVFS-CZHApVOJ.js\":\"d686cb9e491eda6b\",\"/knowledge-medium/pr-preview/pr-1952/chunks/MemoryVFS-CvCIOqgG.js\":\"c03ed52469c269e1\",\"/knowledge-medium/pr-preview/pr-1952/chunks/OPFSCoopSyncVFS-Cfez1xg8.js\":\"e63801ce8d646ae7\",\"/knowledge-medium/pr-preview/pr-1952/chunks/OPFSWriteAheadVFS-lL5cjkew.js\":\"a639a3699591c145\",\"/knowledge-medium/pr-preview/pr-1952/chunks/Preview-CDfCj1r3.js\":\"06ddd0d8138183d7\",\"/knowledge-medium/pr-preview/pr-1952/chunks/SimpleOpfsFileSystem-pzG68jxz.js\":\"386ddd9839e22c9c\",\"/knowledge-medium/pr-preview/pr-1952/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1952/chunks/card-Bxt61-1D.js\":\"13cd5a717bb164c0\",\"/knowledge-medium/pr-preview/pr-1952/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1952/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1952/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1952/chunks/dist-CQ7S2kqk.js\":\"17154be9d20b4d16\",\"/knowledge-medium/pr-preview/pr-1952/chunks/freezeExtensionImports-wBvHWRS4.js\":\"632f2b06c23be1fe\",\"/knowledge-medium/pr-preview/pr-1952/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1952/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1952/chunks/mc-wa-sqlite-AknCT1HT.js\":\"ba29883d0a816519\",\"/knowledge-medium/pr-preview/pr-1952/chunks/mc-wa-sqlite-async-9lDNAqQS.js\":\"f4116abc5365569d\",\"/knowledge-medium/pr-preview/pr-1952/chunks/react-BUxMxwJe.js\":\"7f59c6c9a7b3044b\",\"/knowledge-medium/pr-preview/pr-1952/chunks/react-BjfOywUG.js\":\"8d5cd8026c99030f\",\"/knowledge-medium/pr-preview/pr-1952/chunks/react-CpYr_OeW.js\":\"bb1b7fa1b4bda0e2\",\"/knowledge-medium/pr-preview/pr-1952/chunks/react-DCqxj0wV.js\":\"976ca0589d45bde5\",\"/knowledge-medium/pr-preview/pr-1952/chunks/react-DcYAPLgX.js\":\"4617f8d1caec5cd8\",\"/knowledge-medium/pr-preview/pr-1952/chunks/react-Ndb0LVVz.js\":\"81b96bc1fe64126d\",\"/knowledge-medium/pr-preview/pr-1952/chunks/react-Y0mUZxyJ.js\":\"2b53b321c6800635\",\"/knowledge-medium/pr-preview/pr-1952/chunks/react-dom-server-legacy.browser.production-EZx-Cwl2.js\":\"7ac7c771d8e6b721\",\"/knowledge-medium/pr-preview/pr-1952/chunks/react-dom-server.browser.production-BbNyCskq.js\":\"9f54ed252d79a7b6\",\"/knowledge-medium/pr-preview/pr-1952/chunks/react-dom-server.edge.production-DZXKBZhw.js\":\"a0a9a9d51eb0381f\",\"/knowledge-medium/pr-preview/pr-1952/chunks/react-xXA_AbpS.js\":\"da35ec7ea76b02ea\",\"/knowledge-medium/pr-preview/pr-1952/chunks/server.browser-C9Fsq48y.js\":\"d4a882b687d8b983\",\"/knowledge-medium/pr-preview/pr-1952/chunks/textarea-CpesZsDM.js\":\"1af857b06cdee4ed\",\"/knowledge-medium/pr-preview/pr-1952/chunks/ui-CJrq0UjS.js\":\"758c885d6337fe2d\",\"/knowledge-medium/pr-preview/pr-1952/chunks/wa-sqlite-DwCDvITT.js\":\"4c7dde0ebff55636\",\"/knowledge-medium/pr-preview/pr-1952/chunks/wa-sqlite-async-DTMDKWlg.js\":\"2c69f6c6a6d9a012\",\"/knowledge-medium/pr-preview/pr-1952/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1952/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1952/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1952/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1952/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1952/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1952/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1952/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1952/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1952/src/App.js\":\"085fc3fd87abc6e9\",\"/knowledge-medium/pr-preview/pr-1952/src/appUpdate.js\":\"662ccc72bd43c010\",\"/knowledge-medium/pr-preview/pr-1952/src/appVersion.js\":\"646b9b3835cdb71c\",\"/knowledge-medium/pr-preview/pr-1952/src/bootstrap/initialLayout.js\":\"6b226b6b4c1fb620\",\"/knowledge-medium/pr-preview/pr-1952/src/bootstrap/openWorkspaceData.js\":\"290620e990fdbc9b\",\"/knowledge-medium/pr-preview/pr-1952/src/bootstrap/resolveWorkspace.js\":\"db98b6a7550a6d74\",\"/knowledge-medium/pr-preview/pr-1952/src/bootstrap/workspaceBootstrap.js\":\"abe7fae60c4c1e57\",\"/knowledge-medium/pr-preview/pr-1952/src/components/BlockComponent.js\":\"bfb7e3a67d1a6077\",\"/knowledge-medium/pr-preview/pr-1952/src/components/BlockCrumbs.js\":\"154453a8a3a2b3b9\",\"/knowledge-medium/pr-preview/pr-1952/src/components/BlockEditor.js\":\"38134d1e8f29a56f\",\"/knowledge-medium/pr-preview/pr-1952/src/components/BlockLoadingPlaceholder.js\":\"9d80cf51a07554aa\",\"/knowledge-medium/pr-preview/pr-1952/src/components/BlockProperties.js\":\"997241aebb1e4105\",\"/knowledge-medium/pr-preview/pr-1952/src/components/BlockSearchPicker.js\":\"e54a42ff766e827b\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ConfirmBulkDeleteDialog.js\":\"ae39561d887f8593\",\"/knowledge-medium/pr-preview/pr-1952/src/components/DividerHandle.js\":\"8aff55733be83ab3\",\"/knowledge-medium/pr-preview/pr-1952/src/components/DraftEditor.js\":\"8f733c77c90f8406\",\"/knowledge-medium/pr-preview/pr-1952/src/components/GutterPill.js\":\"7b7cf972a8d40882\",\"/knowledge-medium/pr-preview/pr-1952/src/components/Header.js\":\"fb6baf9b60fe4cd0\",\"/knowledge-medium/pr-preview/pr-1952/src/components/LazyBlockComponent.js\":\"dc41ecf1538de6e8\",\"/knowledge-medium/pr-preview/pr-1952/src/components/Login.js\":\"e8fe451c25bdfe8c\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ZoomableSurface.js\":\"d175043cc4a18772\",\"/knowledge-medium/pr-preview/pr-1952/src/components/editModeKeepalive.js\":\"bb57d0e2bf147e9b\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyDisplay/PropertyDisplayScope.js\":\"4274fed13e5c9e7f\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"4229ecde35407daf\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyEditors/RefPropertyEditor.js\":\"1c74016b1729b0ad\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyEditors/RefTargetTypePicker.js\":\"a7a4f71c493a5758\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyEditors/SelectPropertyEditor.js\":\"c45551283ca60e48\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyEditors/TypesPropertyEditor.js\":\"4c0a21d5c978552d\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyEditors/defaults.js\":\"cac97ac4ee8ebf60\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyEditors/kernelValuePresets.js\":\"36125e24e93c63fb\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyEditors/selectablePresets.js\":\"8f5cfb0072d04621\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyEditors/typesPropertyUi.js\":\"ae699bb26286b557\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyPanel/AddPropertyForm.js\":\"a09113edf24b59a8\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyPanel/PropertyPicker.js\":\"ef4b2aebb8e92711\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyPanel/PropertyRow.js\":\"e2942a1c89083ea0\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyPanel/Rows.js\":\"4d8866392cf72c29\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyPanel/actions.js\":\"9e346699ec72e0ab\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyPanel/declarationOnly.js\":\"5adb6dc86a8fe342\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyPanel/layout.js\":\"e600350878c8b4c7\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyPanel/model.js\":\"bf72bb9aa51e67ec\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyPanel/shapeUi.js\":\"112b389feeda31a8\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyPanel/shapes.js\":\"20f09523da0d414e\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyPanel/usePropertyEditingActivation.js\":\"22fc0c19dcd7737d\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyPanel/visibility.js\":\"c1b0949e63adf05f\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyPanelSections.js\":\"7bf569b86305b439\",\"/knowledge-medium/pr-preview/pr-1952/src/components/references/BlockEmbed.js\":\"36572bdc28139fb3\",\"/knowledge-medium/pr-preview/pr-1952/src/components/references/BlockLink.js\":\"5c97f41aec2a40ca\",\"/knowledge-medium/pr-preview/pr-1952/src/components/references/BlockRef.js\":\"493313b78ad20722\",\"/knowledge-medium/pr-preview/pr-1952/src/components/references/CompactReferenceLink.js\":\"664f73f6fea34595\",\"/knowledge-medium/pr-preview/pr-1952/src/components/references/ReferenceLink.js\":\"b087f57c6900bbcf\",\"/knowledge-medium/pr-preview/pr-1952/src/components/references/cycleGuard.js\":\"18824685bee9dfa1\",\"/knowledge-medium/pr-preview/pr-1952/src/components/references/cycleGuardContext.js\":\"167cd782858b28d7\",\"/knowledge-medium/pr-preview/pr-1952/src/components/references/linkInteraction.js\":\"b8b73156ab4229b8\",\"/knowledge-medium/pr-preview/pr-1952/src/components/references/referenceLayout.js\":\"959c58bc0d1dc474\",\"/knowledge-medium/pr-preview/pr-1952/src/components/references/useBlockRefAncestors.js\":\"b4f08ae38efb52b1\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/BlockGutter.js\":\"18158fc4938da759\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/BlockInfoDialog.js\":\"582331ec17df36db\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/BlockReadText.js\":\"89a327bbb9e64748\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/BlockTypeBlockRenderer.js\":\"d97efdb764a0410c\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/BulletHoverCard.js\":\"62190e8464d947ff\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/CodeMirrorContentRenderer.js\":\"989072174757a246\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"d1dda2d8d5b9b26f\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/ColumnResizeHandles.js\":\"2a85c9f01826386c\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"c6f584a057222fe0\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/DefaultBlockRenderer.js\":\"dc503416f9e2739d\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/LayoutRenderer.js\":\"ae8ad17723dc9259\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/MarkdownContentRenderer.js\":\"ef06b23e8bf1fb69\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/MissingDataRenderer.js\":\"60bd3beb3e34805e\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/PanelRenderer.js\":\"4a2bbc52a6d64358\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/PropertySchemaBlockRenderer.js\":\"3548eaafd0654d4c\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/TopLevelRenderer.js\":\"498adfe610ff5164\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/blockGutterMode.js\":\"82c58dd2308631c4\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/blockTitleText.js\":\"a48d96121c6f714c\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/fieldCreationKeydown.js\":\"2548cc8db5c72511\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/layoutRootContext.js\":\"ce1b61d2c8aa12be\",\"/knowledge-medium/pr-preview/pr-1952/src/components/typeChip/TypeChip.js\":\"8bb4fcec597898de\",\"/knowledge-medium/pr-preview/pr-1952/src/components/typeChip/chipStyle.js\":\"8c64fd6ca5310d85\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/anchored-floating.js\":\"efba3327c9698e7b\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/button.js\":\"ef17bcd570dae7ad\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/card.js\":\"5f9eb871945b0c58\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/checkbox.js\":\"51e6c72226207076\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/collapsible.js\":\"3a573e2fac1ea4b5\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/command.js\":\"2b2e9d7e7f982317\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/context-menu.js\":\"88bcaa0b7c1557d1\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/dialog.js\":\"b354cd0dfe9210bd\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/dropdown-menu.js\":\"749816f3d71168fe\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/floating-listbox.js\":\"f05acee3538f1f01\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/index.js\":\"9c344a1d666536dd\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/input.js\":\"f25550278cc2d2fd\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/kbd.js\":\"ebf1ba89326cee93\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/label.js\":\"e4d7e9787cd713ec\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/textarea.js\":\"116ca058026274a7\",\"/knowledge-medium/pr-preview/pr-1952/src/components/useEditModeYieldKeepalive.js\":\"05c9345ce5525699\",\"/knowledge-medium/pr-preview/pr-1952/src/components/util/BootFallback.js\":\"3a80b9e5ef512b0e\",\"/knowledge-medium/pr-preview/pr-1952/src/components/util/FocusedRowLazyMount.js\":\"957e70cbcc27ceb2\",\"/knowledge-medium/pr-preview/pr-1952/src/components/util/LazyViewportMount.js\":\"fc4443b7a0c7e530\",\"/knowledge-medium/pr-preview/pr-1952/src/components/util/LocalDbCorruptionFallback.js\":\"a7a2bc3169867453\",\"/knowledge-medium/pr-preview/pr-1952/src/components/util/error.js\":\"5f477f2b9f7607e9\",\"/knowledge-medium/pr-preview/pr-1952/src/components/util/lazyMountRegistry.js\":\"e7db93bf8df5acca\",\"/knowledge-medium/pr-preview/pr-1952/src/components/util/suspense.js\":\"de33fdf96ad6e23d\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/CreateWorkspaceDialog.js\":\"8fc345191cfafa61\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/PendingInvitations.js\":\"cf2d04e65a929f9b\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/SyncProgress.js\":\"1a817676b9252dae\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/UnlockProgress.js\":\"82006258df390040\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/WorkspaceKeyGate.js\":\"ecef8f356950d3f1\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/WorkspaceSettingsDialog.js\":\"ebbb4aba568228f0\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/WorkspaceSwitcher.js\":\"ba71a6432cef1caf\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/WorkspaceSyncGate.js\":\"f47b56973fcacc6e\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/conversion/ConversionFlow.js\":\"ed53a713befda0f0\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/conversion/ConversionFlowHost.js\":\"da1f8d89475e7600\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/conversion/EncryptionSection.js\":\"349c7ebce598b612\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/conversion/attachmentPrompts.js\":\"cdd3700dc9ea0b89\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/conversion/bundleFolderPrompts.js\":\"37d26027efe0b41c\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/conversion/conversionFlowDeps.js\":\"80754073afadfa3e\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/conversion/conversionFlowStore.js\":\"f53268ed889b1344\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/conversion/flowUi.js\":\"44a5eb0dc2dbb8be\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/conversion/useConversionRun.js\":\"2cb308d888283d61\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/keyUi.js\":\"971db783c384cf5f\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/useCloseOnKeyLoss.js\":\"f95b43f1f9012f16\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/useCloseOnServerE2ee.js\":\"b6198bc407800234\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/workspaceUnlocked.js\":\"50f1cc6e8d8d3168\",\"/knowledge-medium/pr-preview/pr-1952/src/context/backgroundSubtree.js\":\"de0ee6d333e88453\",\"/knowledge-medium/pr-preview/pr-1952/src/context/block.js\":\"e02d75ba6b58f0be\",\"/knowledge-medium/pr-preview/pr-1952/src/context/layoutWsContext.js\":\"7ccd860f05a8ab90\",\"/knowledge-medium/pr-preview/pr-1952/src/context/propertyDisplay.js\":\"85481dfcb2155fe0\",\"/knowledge-medium/pr-preview/pr-1952/src/context/repo.js\":\"2affb9424c55a293\",\"/knowledge-medium/pr-preview/pr-1952/src/data/aliasClaim.js\":\"6ddefdf7f72592e3\",\"/knowledge-medium/pr-preview/pr-1952/src/data/aliasSeatNamespace.js\":\"a53ab04ac7b0e802\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/blockData.js\":\"3bb6732d838e9497\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/blockType.js\":\"aeb9cbaecc4374b7\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/changeScope.js\":\"dd2a9d73f8c0f3d7\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/codecs.js\":\"33460a3a82e8d699\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/derivedData.js\":\"2c9c57feb38c697f\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/errors.js\":\"fb60b7c798b1e6dd\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/events.js\":\"a9518b58c43e613c\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/handle.js\":\"00f8b0df6f256e16\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/index.js\":\"6e561b2e3ea5283c\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/mutator.js\":\"6a4979ec99ad5cd5\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/processor.js\":\"2e5533955c877166\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/propertySchema.js\":\"855b7c168abb193a\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/query.js\":\"4b4629bbb31cc980\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/sameTxProcessor.js\":\"098e261adc5d0cee\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/schema.js\":\"00f8b0df6f256e16\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/tx.js\":\"00f8b0df6f256e16\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/typedBlockQuery.js\":\"d8e425bf75840f53\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/user.js\":\"e4154ad1fd25ce97\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/valuePresetCore.js\":\"3a2510a54ca0353c\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/valuePresets.js\":\"39fc7b6868d3ac54\",\"/knowledge-medium/pr-preview/pr-1952/src/data/attachmentCleanerIOVerb.js\":\"a574a49d5b983740\",\"/knowledge-medium/pr-preview/pr-1952/src/data/block.js\":\"64475a2cc84cc644\",\"/knowledge-medium/pr-preview/pr-1952/src/data/blockCache.js\":\"a79e1f7050711432\",\"/knowledge-medium/pr-preview/pr-1952/src/data/blockId.js\":\"d2adba0e56c3b472\",\"/knowledge-medium/pr-preview/pr-1952/src/data/blockLiveness.js\":\"4e25d41eed735136\",\"/knowledge-medium/pr-preview/pr-1952/src/data/blockMerge.js\":\"12685b74692ce9ec\",\"/knowledge-medium/pr-preview/pr-1952/src/data/blockSchema.js\":\"2b82b1cb9e7cbc58\",\"/knowledge-medium/pr-preview/pr-1952/src/data/blockTypeLookup.js\":\"3723b9d80ea150ec\",\"/knowledge-medium/pr-preview/pr-1952/src/data/blockTypes.js\":\"049330c727f5334c\",\"/knowledge-medium/pr-preview/pr-1952/src/data/childrenView.js\":\"ae98f264e9d689dd\",\"/knowledge-medium/pr-preview/pr-1952/src/data/clientContext.js\":\"b28df589d8e03df0\",\"/knowledge-medium/pr-preview/pr-1952/src/data/dbFileSiblings.js\":\"9c5faed64c862b1e\",\"/knowledge-medium/pr-preview/pr-1952/src/data/definitionSeeds.js\":\"03dd37b9967edf9e\",\"/knowledge-medium/pr-preview/pr-1952/src/data/derivedIds.js\":\"e42bcf3151af94e5\",\"/knowledge-medium/pr-preview/pr-1952/src/data/drawnSubtree.js\":\"4149472f3964330b\",\"/knowledge-medium/pr-preview/pr-1952/src/data/facetBridge.js\":\"619c496588b728af\",\"/knowledge-medium/pr-preview/pr-1952/src/data/facets.js\":\"2dec3ae1a068dc60\",\"/knowledge-medium/pr-preview/pr-1952/src/data/globalState.js\":\"d11c8f7f2dedaf3c\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/aliasClaimRederiveProcessor.js\":\"9394363c2fe4ee82\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/ancestorBatch.js\":\"04e9e879a2481b96\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/blockTypeTypeifyProcessor.js\":\"249576494a64136c\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/clientSchema.js\":\"74444672163d4b9d\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/commitPipeline.js\":\"bcf94b3cd6f19117\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/devAssertions.js\":\"1a296e7d11e940bc\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/firstSync.js\":\"2fb667e7abdc3e49\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/freshInitialLoad.js\":\"251ddf23923a2158\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/graphBackfillClaim.js\":\"3ee67c963decae40\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/handleStore.js\":\"54300f2b08662d88\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/idleMarkerJobs.js\":\"49833a796c967bc3\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/initialDownload.js\":\"89df6efff4d1b132\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/initializeClientDatabase.js\":\"12619b29467b5193\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/jsonCanonical.js\":\"01c255684ab252e8\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/kernelInvalidation.js\":\"3ce7ddc48dadb0f0\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/kernelProcessors.js\":\"cd6c993ac7c53dae\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/kernelQueries.js\":\"6dd6e7136944bdf3\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/mergeTypeMembershipProcessor.js\":\"07c266c23d41c087\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/normalizeReferencesProcessor.js\":\"bea38840fe77f6f8\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/poolInstrumentation.js\":\"d5d5169dbe826cef\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/processorRunner.js\":\"48fd872c2d7942cc\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/propertyCellBackfill.js\":\"4107ef57d0053f75\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/propertyChildMint.js\":\"c9bb21317f7a12df\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/propertyChildrenProcessor.js\":\"e52a6bafda711f5a\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/propertyDefinitionChangeProcessor.js\":\"e0e8c2ba8f1c3a20\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/propertyDefinitionSynthesis.js\":\"b5118495ab62f5c7\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/propertyKeyScan.js\":\"26aa558725de9aec\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/propertySchemaResolution.js\":\"79329d0592bbb0ef\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/propertyValueEdits.js\":\"dd06e5aa690962ab\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/raiseProtocol.js\":\"4c7ff58c2b8b7e1c\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/readBatch.js\":\"8e03cd65fa679ff0\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/readerCatchUp.js\":\"ed3e1244f651e632\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/refProjection.js\":\"faa838b2475c8d3c\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/referenceTargetLookups.js\":\"a70bc0be1c686937\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/referenceTargetProcessor.js\":\"37438cd1e57c2314\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/replayMerge.js\":\"bdd4f8cb344c1966\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/sqlBinds.js\":\"0d5a6e3749602800\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"ef2d831d4cc22f1f\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/syncObserver/arrivalProcessors.js\":\"999a94d73d79a74b\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/syncObserver/invalidate.js\":\"ca43d3869de2564f\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/syncObserver/materialize.js\":\"af88b8aab31ced08\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/syncObserver/observer.js\":\"bd29fae2c8dfbb42\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/syncObserver/reconcile.js\":\"a2dcfb6434402e41\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/timingMetrics.js\":\"9ae26256f90db350\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/treeQueries.js\":\"a0ff76df3249d446\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/txEngine.js\":\"6020f45290816604\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/txSnapshots.js\":\"acbc7fa04810b574\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/typedBlockQuery.js\":\"c86177901ab09d7d\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/undoManager.js\":\"5f0aea68a80c5ba0\",\"/knowledge-medium/pr-preview/pr-1952/src/data/invalidation.js\":\"169c60e002a668dd\",\"/knowledge-medium/pr-preview/pr-1952/src/data/kernelDataExtension.js\":\"cd884619ee8d32ca\",\"/knowledge-medium/pr-preview/pr-1952/src/data/kernelPage.js\":\"277b9d2764aae84d\",\"/knowledge-medium/pr-preview/pr-1952/src/data/kernelValuePresetCores.js\":\"3d51cce5388fbd50\",\"/knowledge-medium/pr-preview/pr-1952/src/data/localDbCorruptionSignal.js\":\"af6a1da0c5fa834d\",\"/knowledge-medium/pr-preview/pr-1952/src/data/localDbStorage.js\":\"ee16369336c2f6cd\",\"/knowledge-medium/pr-preview/pr-1952/src/data/localDbVfs.js\":\"22dfbade6bccb8ac\",\"/knowledge-medium/pr-preview/pr-1952/src/data/localSchema.js\":\"8d139765d5984a43\",\"/knowledge-medium/pr-preview/pr-1952/src/data/maintenance.js\":\"61c2419962077782\",\"/knowledge-medium/pr-preview/pr-1952/src/data/mergeProperties.js\":\"6f262cf8a5640e77\",\"/knowledge-medium/pr-preview/pr-1952/src/data/metricsConsoleHook.js\":\"a41f87d3b8bc3f7c\",\"/knowledge-medium/pr-preview/pr-1952/src/data/migrationsPage.js\":\"37916ec6003b0476\",\"/knowledge-medium/pr-preview/pr-1952/src/data/mutators.js\":\"cce866b7e06ccb2a\",\"/knowledge-medium/pr-preview/pr-1952/src/data/orderKey.js\":\"4922ab4648cbc4b8\",\"/knowledge-medium/pr-preview/pr-1952/src/data/orderKeyPlacement.js\":\"6ba3cef784decb9a\",\"/knowledge-medium/pr-preview/pr-1952/src/data/outlineSurface.js\":\"aeedebb8fb7fa158\",\"/knowledge-medium/pr-preview/pr-1952/src/data/pendingEditorContent.js\":\"d23e674f5066432d\",\"/knowledge-medium/pr-preview/pr-1952/src/data/pendingUploadsSql.js\":\"27961e8f7a5d61c4\",\"/knowledge-medium/pr-preview/pr-1952/src/data/pluginStateExtensions.js\":\"d9459e5743d92f44\",\"/knowledge-medium/pr-preview/pr-1952/src/data/powerSyncLogger.js\":\"b7529812b7d486b1\",\"/knowledge-medium/pr-preview/pr-1952/src/data/projectorRuntime.js\":\"dae075ebff32317c\",\"/knowledge-medium/pr-preview/pr-1952/src/data/properties.js\":\"39f79f4c173308c4\",\"/knowledge-medium/pr-preview/pr-1952/src/data/propertiesPage.js\":\"9c5c964e20f55a74\",\"/knowledge-medium/pr-preview/pr-1952/src/data/propertyChildren.js\":\"facac96111f629ad\",\"/knowledge-medium/pr-preview/pr-1952/src/data/propertyDefinitionFanout.js\":\"7b95c25d1dcba07f\",\"/knowledge-medium/pr-preview/pr-1952/src/data/propertyDefinitionMetadata.js\":\"08137a7001b3e1b3\",\"/knowledge-medium/pr-preview/pr-1952/src/data/propertyDefinitionRegistry.js\":\"f6673f4621377176\",\"/knowledge-medium/pr-preview/pr-1952/src/data/propertyDisplayMode.js\":\"737098b4cc815582\",\"/knowledge-medium/pr-preview/pr-1952/src/data/propertyRowCreation.js\":\"07216619a1814931\",\"/knowledge-medium/pr-preview/pr-1952/src/data/propertySchemaCreation.js\":\"14f954898fbffb0e\",\"/knowledge-medium/pr-preview/pr-1952/src/data/propertySeeds.js\":\"a0e9328003832238\",\"/knowledge-medium/pr-preview/pr-1952/src/data/recentsPage.js\":\"fe4cd2cd718aaa40\",\"/knowledge-medium/pr-preview/pr-1952/src/data/refTargetComparableProperty.js\":\"81b7e2e4bbb21ca5\",\"/knowledge-medium/pr-preview/pr-1952/src/data/referenceBlock.js\":\"47dc0644a1bbe0a3\",\"/knowledge-medium/pr-preview/pr-1952/src/data/rejectedUploads.js\":\"831193e230329397\",\"/knowledge-medium/pr-preview/pr-1952/src/data/releasePowerSyncConnection.js\":\"ce8cca4e02f6b387\",\"/knowledge-medium/pr-preview/pr-1952/src/data/repo.js\":\"18d8b0be36a506e7\",\"/knowledge-medium/pr-preview/pr-1952/src/data/repoProvider.js\":\"777c4b06e082487e\",\"/knowledge-medium/pr-preview/pr-1952/src/data/rowProperty.js\":\"754a5b0767252e13\",\"/knowledge-medium/pr-preview/pr-1952/src/data/searchFilter.js\":\"a3a4b8384cc11f30\",\"/knowledge-medium/pr-preview/pr-1952/src/data/seedIdentityLedger.js\":\"65e2bc515e45e3bf\",\"/knowledge-medium/pr-preview/pr-1952/src/data/stateBlocks.js\":\"3d243a3c83b2e2b4\",\"/knowledge-medium/pr-preview/pr-1952/src/data/structuralEditPolicy.js\":\"4482aa4b61cbe056\",\"/knowledge-medium/pr-preview/pr-1952/src/data/structuralInsert.js\":\"9760982d9b79c40a\",\"/knowledge-medium/pr-preview/pr-1952/src/data/subtreeDelete.js\":\"72edba7dd4953345\",\"/knowledge-medium/pr-preview/pr-1952/src/data/syncStreamLock.js\":\"ccf653a395f3ce11\",\"/knowledge-medium/pr-preview/pr-1952/src/data/syncedTableSqlRecognizer.js\":\"25cf1637b9cae99f\",\"/knowledge-medium/pr-preview/pr-1952/src/data/syncedTableWriteGuard.js\":\"16b3cb07180bad0f\",\"/knowledge-medium/pr-preview/pr-1952/src/data/targets.js\":\"7fd8563cf8eaf6ac\",\"/knowledge-medium/pr-preview/pr-1952/src/data/typeColors.js\":\"8682f4b960bbe056\",\"/knowledge-medium/pr-preview/pr-1952/src/data/typeDefinitionMetadata.js\":\"5cf283fda3bb8358\",\"/knowledge-medium/pr-preview/pr-1952/src/data/typeDefinitionRegistry.js\":\"90fffdba02303f9b\",\"/knowledge-medium/pr-preview/pr-1952/src/data/typeExtraction.js\":\"261478cb1d585be4\",\"/knowledge-medium/pr-preview/pr-1952/src/data/typeInitialValues.js\":\"d020125243c6ce7a\",\"/knowledge-medium/pr-preview/pr-1952/src/data/typePropertyGroups.js\":\"e5cad8cccfbb47b6\",\"/knowledge-medium/pr-preview/pr-1952/src/data/typeSeeds.js\":\"b71b28e3aeecd5da\",\"/knowledge-medium/pr-preview/pr-1952/src/data/typeTagger.js\":\"5d7d06aad857c704\",\"/knowledge-medium/pr-preview/pr-1952/src/data/typedRecords.js\":\"52796a7e0e2bb281\",\"/knowledge-medium/pr-preview/pr-1952/src/data/typesPage.js\":\"e6159f8dd39fa642\",\"/knowledge-medium/pr-preview/pr-1952/src/data/userPrefs.js\":\"30babdd681362dbd\",\"/knowledge-medium/pr-preview/pr-1952/src/data/userSchemasService.js\":\"dcbe13229b5ab182\",\"/knowledge-medium/pr-preview/pr-1952/src/data/userTypesService.js\":\"2ccf385cb482c9ec\",\"/knowledge-medium/pr-preview/pr-1952/src/data/valuePresetRegistry.js\":\"597539ee28200121\",\"/knowledge-medium/pr-preview/pr-1952/src/data/visibleChildren.js\":\"9167c3eb3d1ed8a8\",\"/knowledge-medium/pr-preview/pr-1952/src/data/workspaceConversion.js\":\"6d7efd399c6c96af\",\"/knowledge-medium/pr-preview/pr-1952/src/data/workspaceFirstSync.js\":\"fcd3048b81cb277a\",\"/knowledge-medium/pr-preview/pr-1952/src/data/workspaceIdNamespace.js\":\"8e19db790d19e8c5\",\"/knowledge-medium/pr-preview/pr-1952/src/data/workspaceSchema.js\":\"982c73e82aea41bc\",\"/knowledge-medium/pr-preview/pr-1952/src/data/workspaces.js\":\"aa3aff64338a78c2\",\"/knowledge-medium/pr-preview/pr-1952/src/data/writeAheadLog.js\":\"0a161887b968721e\",\"/knowledge-medium/pr-preview/pr-1952/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1952/src/editor/BlockPasteShellDecorator.js\":\"9bc252919b335894\",\"/knowledge-medium/pr-preview/pr-1952/src/editor/atTrigger.js\":\"3aea4ea19a065ed2\",\"/knowledge-medium/pr-preview/pr-1952/src/editor/autocomplete.js\":\"c87d7e838d9d725f\",\"/knowledge-medium/pr-preview/pr-1952/src/editor/codeMirrorExtensions.js\":\"6e5c11f45185f33b\",\"/knowledge-medium/pr-preview/pr-1952/src/editor/contentFlush.js\":\"3cab27ef98bef6ea\",\"/knowledge-medium/pr-preview/pr-1952/src/editor/defaultInteractions.js\":\"65ef45221eb2cf2a\",\"/knowledge-medium/pr-preview/pr-1952/src/editor/editSettleSignal.js\":\"eeed8cc6181a61da\",\"/knowledge-medium/pr-preview/pr-1952/src/editor/insertImage.js\":\"212b2573fa2cc447\",\"/knowledge-medium/pr-preview/pr-1952/src/editor/referenceCompletionRange.js\":\"3e799fca14bca08d\",\"/knowledge-medium/pr-preview/pr-1952/src/editor/referenceTargetTypes.js\":\"fa70bc39f924e4b8\",\"/knowledge-medium/pr-preview/pr-1952/src/editor/syntaxContext.js\":\"739bc831b0cfdccc\",\"/knowledge-medium/pr-preview/pr-1952/src/editor/triggerMatch.js\":\"44ea62561839fc27\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/AppRuntimeProvider.js\":\"b92e4db998468f9c\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/BlockFocusShellDecorator.js\":\"2fbeccdd06d778be\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/ExtensionRenderBoundary.js\":\"a332911e86ba24ce\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/PanelContentRecovery.js\":\"c6dfea6a20ae2ba5\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/apiCatalog.js\":\"accfb48fab6aa78b\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/appRuntimeController.js\":\"5141e78314293013\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/approveExtensionHere.js\":\"24e34f6e0451ab8a\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/armedCutAppMount.js\":\"122ead2498f98b5d\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/batchableKeyedStore.js\":\"8e683e75dd93b9da\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/blockInteraction.js\":\"57ea7c7869e3cd20\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/blockSelectionAction.js\":\"4e187cbbc8780918\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/buildApprovalRecord.js\":\"1559edf23f3f0972\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/compileExtensionModule.js\":\"724275c7479e3b25\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/compiledModuleCache.js\":\"0740ac4197022d77\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/continuousGestures.js\":\"e0d895f286a75106\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/core.js\":\"29350ade579a82e4\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/defaultRenderers.js\":\"dfce0bb72de1aee0\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/definitionFanoutAppMount.js\":\"3494cabfc7b8331f\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/dialogAppMount.js\":\"8a64246634739688\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/dynamicExtensionSeeds.js\":\"bf9a803fc831c852\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/dynamicExtensions.js\":\"8bd15497da4b82a5\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/exampleExtensions.js\":\"8271176d47db1d39\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/extensionApprovalStatus.js\":\"79c8fe2a44b3ace1\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/extensionImportPolicy.js\":\"c7c65b375855f998\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/extensionLoadErrorToast.js\":\"5d4bef4002b28c75\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/extensionLoadErrors.js\":\"614bc000167dae96\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/extensionLookup.js\":\"5152cf0e0f7f0d24\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/extensionToggles.js\":\"5288710dc78fb87c\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/extensionUtilitiesCss.js\":\"c7838d1771624cc5\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/kernelPageDeletionGuard.js\":\"a29f133397c6a111\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/liveRuntime.js\":\"dde9a491e69559f9\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/normalizeExtensionSource.js\":\"5a7aae46f3a6a4ff\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/openExtensionsSettings.js\":\"ad2299a65adef581\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/overridesCache.js\":\"135c6ee88bf8dcea\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/pluginIds.js\":\"cd32c48c1581d4ec\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/processorRejectionToast.js\":\"3ccda9adbf860fe9\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/runtimeActions.js\":\"02dc84a0466059c5\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/runtimeContext.js\":\"fd50020a0bcef362\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/staticAppExtensions.js\":\"0d5830443855e220\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/staticDataExtensions.js\":\"862c882b3afe869b\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/toastAppMount.js\":\"aac8114ad6427252\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/transpileExtension.js\":\"38f3c14a48f98063\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/useOverrides.js\":\"8131e59215995a36\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/useShortcutSurfaceActivations.js\":\"a5b89122546a90f5\",\"/knowledge-medium/pr-preview/pr-1952/src/facets/discoverToggleTree.js\":\"6ccd02e0a8521a80\",\"/knowledge-medium/pr-preview/pr-1952/src/facets/facet.js\":\"96c214e3524fbe32\",\"/knowledge-medium/pr-preview/pr-1952/src/facets/resolveAppRuntime.js\":\"4b8c775e8e67bce6\",\"/knowledge-medium/pr-preview/pr-1952/src/facets/runtimeEvents.js\":\"2c61d28b26070aef\",\"/knowledge-medium/pr-preview/pr-1952/src/facets/togglable.js\":\"8b6ca825b57e57ef\",\"/knowledge-medium/pr-preview/pr-1952/src/facets/variantFacet.js\":\"ab6e292aeab3c5a8\",\"/knowledge-medium/pr-preview/pr-1952/src/facets/verbFacet.js\":\"bc8d32c3d81c44b8\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/block.js\":\"491a21a337358ca8\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/focusedChild.js\":\"6927f8145019fb92\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/propertySchemas.js\":\"59cd1ec79275d853\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/typeRegistry.js\":\"043d8bd84a4abefa\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/useAncestorCrumbs.js\":\"e01745c6fc7bc70e\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/useAutocompleteListbox.js\":\"0a655e52aad58d34\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/useDebouncedSearch.js\":\"366df63541c90863\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/useDebouncedValue.js\":\"5581e68bfc7b36d6\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/useFacetValue.js\":\"c987462a390c25ce\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/useIsFocalRender.js\":\"0366388edefd3bd0\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/useIsReadOnly.js\":\"2b00a4e5983726c1\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/useMaterializeBacklog.js\":\"a01efc2426c82b64\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/useMinuteClock.js\":\"025f2524c8ed5b0a\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/usePanelLayoutProjection.js\":\"0debbf743a17aad7\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/usePendingInvitations.js\":\"720a94dcc8bdaa31\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/useRendererRegistry.js\":\"8c427a1fd7b75a88\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/useRetainedFieldRows.js\":\"147416055834d9b4\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/useWorkspaces.js\":\"eee5f020dc7c5d00\",\"/knowledge-medium/pr-preview/pr-1952/src/lib/utils.js\":\"8a2b52d0ba3bc6af\",\"/knowledge-medium/pr-preview/pr-1952/src/main.js\":\"4d16f03509b1e8f3\",\"/knowledge-medium/pr-preview/pr-1952/src/markdown/MarkdownImage.js\":\"f84dae13933b35c2\",\"/knowledge-medium/pr-preview/pr-1952/src/markdown/blockSeparators.js\":\"fa334f46963cc453\",\"/knowledge-medium/pr-preview/pr-1952/src/markdown/context.js\":\"054237b18e18b801\",\"/knowledge-medium/pr-preview/pr-1952/src/markdown/defaultMarkdownExtension.js\":\"07cee54968b9577d\",\"/knowledge-medium/pr-preview/pr-1952/src/markdown/extensions.js\":\"e0f14936c306e526\",\"/knowledge-medium/pr-preview/pr-1952/src/markdown/renderMarkdownHtml.js\":\"ef3f2e00336af56b\",\"/knowledge-medium/pr-preview/pr-1952/src/minimal-editor.js\":\"5cd42d897a0795f3\",\"/knowledge-medium/pr-preview/pr-1952/src/paste/armedCut.js\":\"93baeda639fd13d1\",\"/knowledge-medium/pr-preview/pr-1952/src/paste/captureMediaVerb.js\":\"e4977a99f4a23bc2\",\"/knowledge-medium/pr-preview/pr-1952/src/paste/clipboard.js\":\"c30d282b6590a12e\",\"/knowledge-medium/pr-preview/pr-1952/src/paste/decision.js\":\"75528fcef54c1ab1\",\"/knowledge-medium/pr-preview/pr-1952/src/paste/operations.js\":\"0a2d3488f16aabde\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/account-header/AccountHeaderItem.js\":\"5c4c600c381caa06\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/account-header/index.js\":\"a8f22f199fe0a69e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"cb2d29bb105069f8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-dispatch-companion/askAgent.js\":\"a350adbe3c503fb1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-dispatch-companion/askedStore.js\":\"e95f6b10b1b650e6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"2873955124da037e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-dispatch-companion/chipState.js\":\"f6356fc759aadb73\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-dispatch-companion/dataExtension.js\":\"4a7d44129f7eb11d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-dispatch-companion/index.js\":\"c0842ebe6cf2d3eb\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"820c4d9d3f523554\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-dispatch-companion/retryAgent.js\":\"03cbfc5b7fd1f31d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-dispatch-companion/schema.js\":\"2b1b08b8b0dd7f4e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/AgentTokensDialog.js\":\"15b8ea52b85cd28d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/BridgePairingDialog.js\":\"a013f67a75d35ebf\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/addMedia.js\":\"42b4b942ffdc74aa\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/agentViews/backlinks.js\":\"6c2440ee87094942\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/agentViews/block.js\":\"0c58d2c2cfd3503b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/agentViews/context.js\":\"005e6b5c4b805dd3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/agentViews/displayIds.js\":\"eac6f66ed863a105\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/agentViews/index.js\":\"95942274f842dee1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/agentViews/outline.js\":\"257977a87f8e273c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/agentViews/properties.js\":\"e6a23892aecd90a5\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/agentViews/refs.js\":\"253dda9f493c2571\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"5d3017ed6dd07666\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/agentViews/search.js\":\"57fd89167adb4882\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/agentViews/shared.js\":\"a7d3e2390ee080a7\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"a5979ba8d070f4cb\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/agentViews/text.js\":\"7d2257f773df63bb\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/agentWrites.js\":\"539629f627855307\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/authoringCatalog.js\":\"1666702128f1e0a0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/blockRefTargets.js\":\"c0177c96d945bb79\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/bridge.js\":\"bbf5c8fd096b388f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/bridgeLoop.js\":\"9109aa56b1ae3f58\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/changeHistory.js\":\"20458b59159280a5\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/commands.js\":\"79886001fb82bed8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/commentsCommands.js\":\"8f5a2f26267b84dc\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/dataExtension.js\":\"98aa94d758491c09\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/dataModelGuide.js\":\"9d3f19b540573505\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/dayPropertyInputs.js\":\"86cb9003c08383cc\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/describeRuntime.js\":\"c0273ec19d07072d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/extensionLint.js\":\"5ea80e9b4206e9f0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/grainAudit.js\":\"bbb1bf47bd34368f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/healthCommand.js\":\"1d8e7a88d43e3717\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/index.js\":\"abe0273dcef1b2ca\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/presetIdentity.js\":\"3fc7a8ab83ceb69a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"0bf1ad638551f6e5\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/readMedia.js\":\"bf32c59fd6ee0f8f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/schema.js\":\"9c6119b83e21d189\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/serialization.js\":\"194bb5630a00e287\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/targets.js\":\"927604c05fe500b2\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/tokens.js\":\"77a040e3afa7753d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/watchEvents.js\":\"815f22e8a6ddde6f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/workspaceGuard.js\":\"2fefaeba7b3d3a2f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/writeCommands.js\":\"8104d0bec3930ced\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/alias/AliasCollisionToast.js\":\"327401f7d9bc60a3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/alias/DuplicateNameBanner.js\":\"b4e8b67fa6d085e7\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/alias/collisionMerge.js\":\"dcb22295cf803175\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/alias/dataExtension.js\":\"ced435cb20e156c4\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/alias/index.js\":\"96669f6c198b5665\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/alias/mergeCollisionAction.js\":\"c50ac76e82cbfa9d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/alias/pageStyling.js\":\"ca45687c41c924ed\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/alias/rejectionToast.js\":\"2a113145a9e3a3fc\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/alias/syncProcessor.js\":\"971a34302dc5c4f8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/actions.js\":\"c620a60866224d50\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/addComment.js\":\"8b34fa3d070b148f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/anchor.js\":\"16bd0e075095b8d8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/anchorState.js\":\"6dbd1a23f6e8de8e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/commentCard.js\":\"e94536e207293475\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/commentLinks.js\":\"322dfa57fe660199\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/commentMoveActions.js\":\"03a8282cd07ade94\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/commentTargetPicker.js\":\"2dd259d10d999bf8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/confirmThreadDeletion.js\":\"2f664264af665e58\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/container.js\":\"602dd6e651ad5585\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/dataExtension.js\":\"f8b9d7f6e8b03995\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/deleteComment.js\":\"caa7ca9ebe35081c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/highlights.js\":\"865b6546b3737a46\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/index.js\":\"0d3acb25faef748d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/linkedCommentsPill.js\":\"fe2b523200606e38\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/margin.js\":\"ff423b54ce5c1c3f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/marginAnchorLinks.js\":\"86f26cf8ccf0448b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/marginSchema.js\":\"105c15f616e775a2\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/newComment.js\":\"25eaf551e535393c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/placement.js\":\"d6fc73c5de71f024\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/queries.js\":\"ae03c2368c30091f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/quotePosition.js\":\"b39e0e709bfcd560\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/quotedIn.js\":\"1e3e8de37247943b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/quotedRange.js\":\"a8718ac5f6f1e2e7\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/rangeRefs.js\":\"3b8fb8a28963edfe\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/readHighlights.js\":\"4505e6f3d1217170\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/readSelection.js\":\"81eeb79c9d8c74ee\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/readSelectionUi.js\":\"ea0ded2f3eec55fa\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/reanchor.js\":\"861ff977b27e78e6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/schema.js\":\"f1dcc2ec88754f8e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/scope.js\":\"cd51f46ce9aea0a6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/scopeThreads.js\":\"0c6d788e31eb712d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/splitRetarget.js\":\"febc5f6d5182d035\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/suggestionCard.js\":\"76b71da896aaf59f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/suggestions.js\":\"981a4c6ceef59cbe\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/summaries.js\":\"b2dd668549d9e031\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/summaryBatch.js\":\"c9a8bb3ce4554821\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/surface.js\":\"005215a89b3f2c0e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/threadNavigation.js\":\"5b2fa4459caf2c2d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/threads.js\":\"4f215e882e199ea3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/ui.js\":\"5ed444afdddf1730\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/uiStore.js\":\"896739535535ffe0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/app-intents/appIntents.js\":\"891530bbb15f6949\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/app-intents/index.js\":\"9177cef5c0a5a74b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/app-update-prompt/index.js\":\"2f5d27a91cb99b30\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/app-update-prompt/status.js\":\"ffeb78f9e8f63de1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"466dcc01f73bb543\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/MediaBlockRenderer.js\":\"5c6f47a9a84588cd\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/MediaDownLaneReplicator.js\":\"2292ce3c4690c1c4\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/MediaUploadReconciler.js\":\"837894d7edf902fd\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/assetDownLane.js\":\"a642d3767e81299c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/assetResolver.js\":\"3a49d886a33051b2\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/assetUpload.js\":\"0c9aac68db520069\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/attachmentCleanerIO.js\":\"c7eb6d015d4336d0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/audit/supabaseAuditIO.js\":\"14c1c472db85c060\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/blobStore.js\":\"64bf976dd1d7f154\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/browserMedia.js\":\"6db9f35a5b61316e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/byteStore.js\":\"fc88f7d18b184e4f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/cleanerIO.js\":\"58cb7667c8164044\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/cleanupAttachments.js\":\"2ba264e79f2d9827\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/dataExtension.js\":\"58e8570c91ccbd7e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/downLane.js\":\"17ae2c812e2296ae\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/index.js\":\"7ae37821dbef880e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/insertImageContribution.js\":\"2691efd5bc731d56\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/laneArming.js\":\"5f5aabff5f3e7828\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/laneLock.js\":\"877aae1252385581\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/mediaBlock.js\":\"cd18e7a4654a712d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/mediaCapture.js\":\"39e2377124297c8c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/mediaLanes.js\":\"9007437aec96950f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/mediaViewers.js\":\"7b64fc35b21b0304\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/mediaViewersFacet.js\":\"990d9657dccbf96c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/pasteCapture.js\":\"77a03f0ec4aaf5df\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/resolver.js\":\"c96019062970ba98\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/retryUploadsAction.js\":\"248c3639fcc3df9c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/storagePaths.js\":\"1cc9480291f3f51f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/uploadDrain.js\":\"701465fecb7f40bd\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/uploadLaneStatus.js\":\"e83e636f9689d600\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/uploadReconcile.js\":\"f2ffdc8ed9b9eb62\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/uploadRecovery.js\":\"ec926a67b64b1db1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/uploadStore.js\":\"089d36c23d40d353\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/useAssetObjectUrl.js\":\"26eadea119c014de\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"edaf130d5b212d23\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks-view/BacklinksViewSection.js\":\"35c276b688e657af\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks-view/facet.js\":\"2110deff199b592c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks-view/index.js\":\"8fddadb5deb4b8bc\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks-view/prop.js\":\"f7cb1250c6c2532c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/BacklinkFilters.js\":\"2f63ed8689c2e58c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"4e0fc6a45725b658\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/BlockEntry.js\":\"1aa0c951e07b6b01\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/LinkedReferences.js\":\"b5fad111f859249f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"d3c74b0aa5680b87\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/dailyNoteDefaults.js\":\"6ad8857a6b5bbaaf\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/dataExtension.js\":\"3faa2d88da49d1b2\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/edgeExclusions.js\":\"5006be6f11793f86\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/filterProperty.js\":\"34628f7a543302c1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/index.js\":\"99951b388b33cb66\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"e3e2adcf5e62bd31\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/inline-counts/applies.js\":\"f050b0c17e31710e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/inline-counts/countQuery.js\":\"42361d568dbbd13b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/inline-counts/expansionStore.js\":\"3dcb80bbdaae87ed\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/inline-counts/index.js\":\"2ac9538859d82ea4\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"ede440b807576787\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/presentationInvalidation.js\":\"a6c9e2f0cf7d593e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/propertyEditorOverride.js\":\"c74e3886520a4f3f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/propertyFilter.js\":\"cf45ab903dba59b6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/query.js\":\"2fcc106176b7895c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/resolveFilter.js\":\"cd05a17ef736d46e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/sourceBatch.js\":\"988c8a5a75950a20\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/sources.js\":\"4e086b0f202cf2ec\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/useBacklinks.js\":\"471ef79e1ea7c9ba\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"eb575c1e89ea9b25\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/birthday/BirthdayCelebration.js\":\"8389adad1caf6c21\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/birthday/BirthdayOverlay.js\":\"de78caf87672c889\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/birthday/gate.js\":\"cd75f5b4ed9d6247\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/birthday/index.js\":\"823b0ee05e21ca2b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/birthday/wolfTheme.js\":\"bf623dbae53b1d4e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-drag/BlockDragLayer.js\":\"60eaeb5ef1a7b97a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-drag/dragController.js\":\"f99797b3f7a1ecca\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-drag/dropTarget.js\":\"bcae774803bbab4e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-drag/index.js\":\"426f974d6203cbbd\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-drag/projection.js\":\"1c0577344e625a08\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-info/BlockMetaCard.js\":\"06b86b7c2b71331d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-info/index.js\":\"e4a71c5892fb921b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-tagging/AddTagDialog.js\":\"e92d987bad5f662c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"fd69407562b29083\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-tagging/TagNameIssueHint.js\":\"5db2c139b0afb30f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-tagging/addTagAction.js\":\"9bc1bc14dc5c7dc2\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-tagging/appendTag.js\":\"2ec8b1dd3206d66f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-tagging/config.js\":\"a8626bbf229d3732\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-tagging/dataExtension.js\":\"1019e7b5ef53f4bf\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-tagging/index.js\":\"318d5c4c04cf7d28\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-tagging/propertyEditorOverride.js\":\"966fc6e92246aebf\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/breadcrumbs/BreadcrumbList.js\":\"46196c225bbc9d63\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"8a7bbdcddb5a6054\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/breadcrumbs/Breadcrumbs.js\":\"8b3b81498dff2e9c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"071f499b51d1da51\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"3d0820b9a705dac1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/breadcrumbs/index.js\":\"3b6ea3e684eca6a7\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"016fcdde5f79a942\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/character-counter/CharacterCountItem.js\":\"034dcde9e53f73e7\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/character-counter/ProfilePropertyEditor.js\":\"3fef83edf59640df\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/character-counter/actions.js\":\"367070ca94b25cdb\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/character-counter/blockType.js\":\"a1be8194082935b3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/character-counter/charCount.js\":\"e879865299213833\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/character-counter/dataExtension.js\":\"3870a42f072abe57\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/character-counter/index.js\":\"3f12029aade2cd88\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/character-counter/profiles.js\":\"d3a6754a67091f1d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/character-counter/properties.js\":\"0e415d690ff4e153\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/character-counter/subtree.js\":\"3df5ae02eedaf472\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/character-counter/textCounts.js\":\"4aae001249f183ef\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/colemak-keybindings/index.js\":\"4acdba0906b4c8d2\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/command-palette/CommandPalette.js\":\"e19078162ce8a6a3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/command-palette/HeaderItem.js\":\"d99ea9f57eb4ab3a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/command-palette/context.js\":\"ac3425dc2c441484\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/command-palette/index.js\":\"58c03265454746a6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/command-palette/selection.js\":\"d9707f82b7f2ac48\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/command-palette/toggleStore.js\":\"7c4fede123f9d3e0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/command-palette/useCommandPaletteActions.js\":\"100d40a13de9e560\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/contributors/ContributorBadges.js\":\"727ffaad7bd34d8f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/contributors/ProfilePicture.js\":\"f4a26e6a360c4490\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/contributors/author.js\":\"40201eb97c395bbd\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/contributors/codeMirrorExtensions.js\":\"b59dfc314fbfc487\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/contributors/dataExtension.js\":\"502a34d665e916cf\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/contributors/index.js\":\"a6ac23b01bc37acf\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/contributors/mentionAutocomplete.js\":\"1f491afe4df1ef18\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/contributors/processor.js\":\"2f8c9e976033db92\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/contributors/profiles.js\":\"86e2fd4b70fb7d49\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/contributors/queries.js\":\"d9c30da737d785a9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/contributors/schema.js\":\"e79a2993fc4209e3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/contributors/useCommentAuthor.js\":\"56ed19c6ce5357db\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"989b3dda9acbbd26\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/cursor-follows-scroll/followOrigin.js\":\"10bf4a5cb9b8deea\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/cursor-follows-scroll/index.js\":\"2cf4dfb73f9abc7d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"b7984eba2b3ed932\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"e16c15fd57c06bba\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/CalendarGrid.js\":\"3a5e793c31406607\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/DailyNotePicker.js\":\"d2d67e0906bad66c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"651a9a6be13e0960\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/DateNavDecorator.js\":\"692b7630c553a22f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/DateScrubOverlay.js\":\"20cd49ffa0fdf9b5\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/DayPropertyControl.js\":\"99618b5184c45835\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/DayValueReferenceControl.js\":\"a4380311dda73add\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/HeaderItem.js\":\"86a7d3281c3e62d5\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/ReschedulePicker.js\":\"b0e1000e33ddcab7\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/SpreadDatesDialog.js\":\"a5f61583d47c68b0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/actions.js\":\"c58dbfa8d6edfdc6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/blockDateAdapter.js\":\"30ae306e92c561c6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/calendar.js\":\"6e82158524306428\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/dailyNotes.js\":\"423c84bcf80bae3e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/dataExtension.js\":\"46a6667e9019075f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/dateScrubActions.js\":\"d278bd3866ea71ca\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/dateScrubGesture.js\":\"3466240a0ff0851c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/dateScrubGestureActions.js\":\"e481aa8402f04f67\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/dateScrubRecognizer.js\":\"11c9637329e1dd7d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/dayProperty.js\":\"bc04fdccfa984dc0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"3285a946f7f9a32e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/deletionGuard.js\":\"032b015a3b17db59\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/dueQuery.js\":\"8f4924fe318581f5\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/index.js\":\"5618c6338025eff2\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/landing.js\":\"99c4893bc6bb97e5\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/localSchema.js\":\"85cf6628a632281d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/referenceDateAdapter.js\":\"7dd85b2da1ac2b13\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/rescheduleAction.js\":\"1e431f9e5d2662a9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/schema.js\":\"08d887e2ff4de306\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/spreadBlockDates.js\":\"8df2688d2354c357\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/spreadDatesAction.js\":\"54439acbe924121a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/today.js\":\"c38f3595a9d452b9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"7c16947ca923fbb9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"79f042234b7dfe8f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/data-integrity/audit.js\":\"833e0b5758c1b766\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/data-integrity/auditAction.js\":\"5cebad8a089b21e8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/data-integrity/auditRanges.js\":\"3bfd294350e24f78\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/data-integrity/diagnosticsSource.js\":\"16a0f376db930c75\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/data-integrity/divergenceScan.js\":\"19f378f5ee779e3e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/data-integrity/index.js\":\"07ef1a886f558cc5\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/data-integrity/propertyChildrenChecks.js\":\"1ad17727cee38fba\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/data-integrity/referencesMirror.js\":\"25c94c53456293c6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/data-integrity/rowJson.js\":\"e713bbe00db55af0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/data-integrity/schedule.js\":\"7e1f8da3a7ad2ea2\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/data-integrity/store.js\":\"3a73eb3676f1020c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-maintenance/action.js\":\"28bc28d8387571e7\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-maintenance/index.js\":\"47e8f572eac8158b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-maintenance/plugin.js\":\"d3da9492ca7296cd\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"731292c51cd2b6db\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-mirror/actions.js\":\"fc2c01bca8c995a5\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-mirror/changeMarker.js\":\"15af0bd4bbabbaa6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-mirror/diagnostics.js\":\"faeb28185aa96b86\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-mirror/fileSystemAccess.js\":\"62223678466a76a5\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-mirror/filenames.js\":\"c6dd7725cb0d48f2\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-mirror/index.js\":\"137d2c7f5feb3437\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-mirror/mirror.js\":\"8a96956e6be5b0b6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-mirror/runLock.js\":\"ba16cbc6e672725e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-mirror/runtimeHealth.js\":\"a9db6c7443fdb90c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-mirror/schedule.js\":\"3953ed68a62c9002\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-mirror/store.js\":\"b47f654248872477\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/default-themes/index.js\":\"5cd7a257ca691942\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/default-themes/themes.js\":\"db7812c1b7e824e3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/diagnostics/facet.js\":\"471c2b097e29a7c7\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/diagnostics/useDiagnostics.js\":\"a8d12be4d5562cfb\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extension-prompts/dismissals.js\":\"832103422ad5b7ae\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extension-prompts/index.js\":\"ce62e13dce255364\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extension-prompts/status.js\":\"4c921e6f09207807\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extension-prompts/store.js\":\"228016793560c07b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"6040c109e99a91d8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extensions-settings/ExtensionsSettings.js\":\"7df15a85844bf1d5\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extensions-settings/actions.js\":\"c1c4943e3768fee7\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extensions-settings/config.js\":\"9d8a35ba6179cda6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extensions-settings/dataExtension.js\":\"3059d6bb2f7f568c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extensions-settings/effect.js\":\"ba586b28557b2d2e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extensions-settings/index.js\":\"52557e030a53e22f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extensions-settings/propertyEditorOverride.js\":\"2216bbd47a8a51d2\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extensions-settings/useToggleTree.js\":\"cddc9e644482fc42\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extract-type/ExtractTypeDialog.js\":\"f31c647b7967c36c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"00d49abd610b8c72\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extract-type/PropertyShapePicker.js\":\"be5ff31344a60c0b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extract-type/action.js\":\"6d5b2f88fb0ea25b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extract-type/index.js\":\"6bcb2148018d3b69\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/find-replace/FindReplaceDialog.js\":\"27aae4697a6a3ace\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/find-replace/HeaderItem.js\":\"7736ce6fde528771\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/find-replace/dataExtension.js\":\"401300f23417d211\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/find-replace/index.js\":\"cfa27b803f99cf35\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/find-replace/search.js\":\"3d7b6f87856b83b6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/find-replace/toggleStore.js\":\"043366ad0156f584\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/LocationPropertyEditor.js\":\"1039c470fe6e931a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/MapView.js\":\"4ed0fe15db4ef70c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/blockTypes.js\":\"d494ab23d19ccbd1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/codeMirrorExtensions.js\":\"793440733720b843\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/createOrFindPlace.js\":\"c9eb9e223517fc7e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/currentLocation.js\":\"9a79d26f9e57f4f9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/dataExtension.js\":\"bf66cb3d0ca86ac7\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/geoContentDecorator.js\":\"dc7332ec2bcef032\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/googlePlacesClient.js\":\"e6a2d83ce28218e4\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/index.js\":\"b982c01fdd7b222e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/locationsPage.js\":\"eeafebe6aeb1f014\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/mapViewport.js\":\"6837d4ca97f958cf\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/pickCurrentLocation.js\":\"de8f685205e3b222\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/placeAutocomplete.js\":\"5e1d978c7df2c03e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/placeNameCollision.js\":\"b3d7b4120c4d1f21\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/properties.js\":\"1f60e63ce2ad3298\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/propertyEditorOverrides.js\":\"7742d38c24c79174\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/query.js\":\"d26ffc6a1100a38e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/usePlaceSearch.js\":\"9a19c315a60d309e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"cec6f324a04d4244\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"21bafe7b47ffe9e2\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"19d7deb69a77447c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/grouped-backlinks/config.js\":\"8775b32f43e6f1fa\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/grouped-backlinks/dataExtension.js\":\"074ebdbdc45f72ca\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/grouped-backlinks/facet.js\":\"dfc3b4baa3410123\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/grouped-backlinks/grouping.js\":\"a19a578eedf7f753\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/grouped-backlinks/index.js\":\"1726e711c48a2a35\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"894a46467f365ca7\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/grouped-backlinks/query.js\":\"8f06cda6a2253498\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/grouped-backlinks/resolveConfig.js\":\"b603c514146ef0da\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"3243cbbcc2c92842\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"76be187a395e3021\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/html-document/HtmlDocumentContent.js\":\"118f31c96c82c8eb\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/html-document/HtmlFrame.js\":\"51e9fb5fe1b7b2d3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/html-document/actions.js\":\"f76afcf8db8145bb\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/html-document/blockType.js\":\"6eb67d1fb324287f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/html-document/confirmRunScripts.js\":\"dc11f0d6829521f1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/html-document/dataExtension.js\":\"75774412aed3ab0c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/html-document/frameAnnotations.js\":\"d612893ac9930a9a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/html-document/frameDocument.js\":\"5e5b535c0048ab0a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/html-document/frameTheme.js\":\"87390e63b1d7ec37\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/html-document/index.js\":\"ceb00797a1740893\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/html-document/scriptConsent.js\":\"1869758e70124ec1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/html-document/sourceMap.js\":\"126465339822a6d2\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/html-document/useDocumentScripts.js\":\"71d1c9392fb87b80\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/interaction-metrics/index.js\":\"3b0e13e3af7c70be\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/interaction-metrics/record.js\":\"5478647d49c914c7\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/interaction-metrics/recordStore.js\":\"283e114b28608283\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/interaction-metrics/responsiveness.js\":\"650ec9a87d7f5e40\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/interaction-metrics/schedule.js\":\"d6e6ec0c1c22dd96\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/interaction-metrics/sessionContext.js\":\"2eb2693307a30f5f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"ae72f77f01de633e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"cd764c4815409133\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/keybindings-settings/actions.js\":\"9251f3f5d4b63ab1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/keybindings-settings/config.js\":\"b28c523a9467a0c3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/keybindings-settings/dataExtension.js\":\"16ef3c7eee46a20a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/keybindings-settings/effect.js\":\"9b65c0323d25fc0d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/keybindings-settings/index.js\":\"39c981eb53639b14\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/keybindings-settings/keyCapture.js\":\"5096e367d56bdb15\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/keybindings-settings/overrideStore.js\":\"5b0ee7593cacd6c8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"1e74b7eea7d49c78\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/left-sidebar/HeaderItem.js\":\"4ae1927970ef5a37\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/left-sidebar/LeftSidebar.js\":\"f67f91886367845f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/left-sidebar/actions.js\":\"31770564bf1fd6a3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/left-sidebar/facet.js\":\"6ec627b0ed6e840f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/left-sidebar/index.js\":\"948bc36fe1a8d1af\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/left-sidebar/shortcuts.js\":\"06c0513582cfd0d7\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/left-sidebar/toggleStore.js\":\"d4c134bb29d376d3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/merge-blocks/MergePicker.js\":\"3c5d086f8929b012\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/merge-blocks/index.js\":\"0b4d0fcab77c1de3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/merge-blocks/mergeAction.js\":\"773e6312ba738cf6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/merge-blocks/strategy.js\":\"d79cc4350cef74cc\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/mobile-bottom-nav/Button.js\":\"069a6e1e19037250\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"365f60deebd95030\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/mobile-bottom-nav/defaultItems.js\":\"9203fa946e251abb\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/mobile-bottom-nav/facet.js\":\"569092c2c44c2545\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/mobile-bottom-nav/index.js\":\"da3c2ef8c4d7bcdb\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"d051adab382f30af\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/mobile-keyboard-toolbar/actions.js\":\"3cf5ece2ff2d81bb\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"8a8be42c8d7c953f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/mobile-keyboard-toolbar/facet.js\":\"86a8f7854a776dd0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/mobile-keyboard-toolbar/index.js\":\"787e9155998edaa9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/move-blocks/MoveDestinationPicker.js\":\"a8a28096487d1361\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/move-blocks/blockSubtreeMembership.js\":\"f7e0d212dedb92ff\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/move-blocks/contextMenuItem.js\":\"82fa50b2a644e109\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/move-blocks/index.js\":\"c8cdea4f2c5fae44\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/move-blocks/moveAction.js\":\"fde809f1326bc56b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/move-blocks/moveBlocks.js\":\"0ef0239448860c6c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/move-blocks/selectionAfterMove.js\":\"6391140b0dc19181\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/onboarding/TutorialBanner.js\":\"c07527a0573a8130\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/onboarding/action.js\":\"db06691e6ccd672c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/onboarding/bannerDismissal.js\":\"11a8ba06d8684f38\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/onboarding/documents/cheatSheet.js\":\"cf06659db76d7772\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/onboarding/index.js\":\"9fe2d0abc18a3ff8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/onboarding/keys.js\":\"dcbd5026110509e7\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/onboarding/landing.js\":\"0f7444d26b7392c3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/onboarding/outline.js\":\"a9a32a9233f0c092\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/onboarding/seed.js\":\"eeec4b9cb5145aa4\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/perf-monitor/PerfTrendDialog.js\":\"1f7093e9cb57d80e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/perf-monitor/analyze.js\":\"63ccad2efa8a93e5\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/perf-monitor/diagnosticsSource.js\":\"869da59397f51829\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/perf-monitor/index.js\":\"74c6d01572d8f616\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/perf-monitor/load.js\":\"e9a604654f748118\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/perf-monitor/monitorRun.js\":\"f2715d5166b74a97\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/perf-monitor/schedule.js\":\"bfb54b834b2b00f1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/perf-monitor/series.js\":\"d83209998e09b36a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/perf-monitor/store.js\":\"376f472e74dfd90c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/perf-monitor/trendAction.js\":\"725f21154191faeb\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/perf-monitor/verdict.js\":\"9dc63a5a36645c9b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/plain-outliner/clickToEditAction.js\":\"06cd2573728db5fd\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/plain-outliner/index.js\":\"449fc1ff06892a02\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/plain-outliner/interactions.js\":\"ad45ca36ef7c2077\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"e21a8ae6284a050e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/properties-migration/MigrationGate.js\":\"7ee5bb821626e6d8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/properties-migration/MigrationGateDialog.js\":\"17127f80762346e4\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/properties-migration/action.js\":\"d1dd7a0630df9c56\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/properties-migration/index.js\":\"d6ce468627769ad8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/properties-migration/localRunMessage.js\":\"0b69822050b6200a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/properties-migration/plugin.js\":\"8e57350213e10d87\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/properties-migration/progressReport.js\":\"b52f4b3bf6f6e0a3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/properties-migration/sweepProgress.js\":\"3eaa144f92f6c305\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/property-rows/FieldRowRenderer.js\":\"d12293c6cb390f00\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/property-rows/ValueRowRenderer.js\":\"097f0c9bbc3799b8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/property-rows/actions.js\":\"3bf5d4883fdb1881\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/property-rows/autocomplete.js\":\"1cb80d41f40060d9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/property-rows/fieldRow.js\":\"5e286b50071f5cd5\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/property-rows/index.js\":\"ec082856507a5f2e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/property-rows/referenceWarning.js\":\"4d880062b1ab86f0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/property-rows/valueAutocomplete.js\":\"bf364807597296bb\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/property-rows/valueSchema.js\":\"7a1463391d2570cd\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/quick-find/HeaderItem.js\":\"5d1dfc71d7b21ca4\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/quick-find/QuickFind.js\":\"f24df205341cca86\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/quick-find/index.js\":\"f9fd351700229bf3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/quick-find/recents.js\":\"aa3a3ba4c96bb1ed\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/quick-find/resultItems.js\":\"58eeca69d79f24c4\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/quick-find/selection.js\":\"70727a39e676139b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/quick-find/toggleStore.js\":\"5c3814abc4270842\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/recents/HeaderItem.js\":\"f01c8bf1dc4304aa\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/recents/RecentsPageBlockRenderer.js\":\"b0c2d9f2a77e9e54\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/recents/grouping.js\":\"f6dba6a92fa0e64e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/recents/index.js\":\"8ce13320db1406c2\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/recents/target.js\":\"9613a9d8e7c51953\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/codeMirrorExtensions.js\":\"c95a80e5312b93b9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/contentPrefill.js\":\"d1c856badb9a02da\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/dataExtension.js\":\"4e4d1fe7c75388e9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/index.js\":\"6b43177108697042\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"2f0c9d32b980111a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/invalidation.js\":\"a081364fb1521dfa\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/localSchema.js\":\"8bf3d51749ae4792\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/markdown/blockrefs/index.js\":\"8982e204a7e99707\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"c6546aeb85b37125\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/markdown/index.js\":\"bdc9adac93c9ebc7\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/markdown/referenceNode.js\":\"f069df54f62c8a5e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/markdown/remark-reference-occurrences.js\":\"8098526914b077e6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"42dbbc5f7a0938d3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/markdown/wikilinks/index.js\":\"44ab6b50cd873de3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"64f109c2016838ed\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"8b7ab2bd5471fe7e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/mergeRetargetProcessor.js\":\"fc144993a34e8cfb\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/parseFence.js\":\"36500c7c407648b3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/referenceParser.js\":\"790f7741e30edebb\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/referenceProjection.js\":\"a30db080b3f55713\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/referencesProcessor.js\":\"0e8a167d3603ba18\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/renameProcessor.js\":\"f99b95aeb599746e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/spanReplacement.js\":\"995b482fdd45dcf1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/rich-paste/htmlToOutline.js\":\"96155e7f436a721c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/rich-paste/index.js\":\"03d4ac807ddeb2ea\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/rich-paste/normalizeClipboardDom.js\":\"775978bef9ffd663\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/rich-paste/pasteDecision.js\":\"62594bac4283bd64\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/action.js\":\"57b6a94d9d742885\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/blockIds.js\":\"bfd322862fd77bb6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/content.js\":\"df2b2491b9cc559c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/effect.js\":\"bc5a995f84fe6fff\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/ids.js\":\"2d81f32cf2c14b60\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/import.js\":\"aa426c4416f4ac77\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/index.js\":\"c19c03328b0ba985\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/plan.js\":\"c64e6ef3a25bea09\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/plugin.js\":\"5f98bf8a2ba9deb8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/promotion.js\":\"858af09e0447943c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/properties.js\":\"6cfa05619638ed12\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/references.js\":\"c5699526b34bf0a6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/report.js\":\"446e9f7397a203c1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/roamMemo.js\":\"7283f866f568659e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/runtime.js\":\"ac218b510c936713\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/schemaReconciliation.js\":\"6a56ee3f5b4817d3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/srsMarkers.js\":\"9f7270790fb06725\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/todo.js\":\"4d422b3024155013\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/typeCandidates.js\":\"21c9189c40056007\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/types.js\":\"ddaa1998cdef2413\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/search-health/index.js\":\"85c56a2f6d768cf3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/search-health/store.js\":\"eb46ad1b1a34fb6c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/shortcut-help/HeaderItem.js\":\"15c1556ace87ca08\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"e2b9ea3989d6847d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/shortcut-help/index.js\":\"3526dafaf9a73721\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/shortcut-help/model.js\":\"e18f4ad3e2431815\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/shortcut-help/toggleStore.js\":\"48c7044f388cc16b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/shortcut-help/useKeyInspector.js\":\"de9d09ce514aca6a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"a57564327808dc6d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/spatial-navigation/ShellDecorator.js\":\"87c88211487cb0d3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/spatial-navigation/actions.js\":\"ba099689af4ebfd6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/spatial-navigation/exclusionsFacet.js\":\"235d21281d8aa2df\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/spatial-navigation/index.js\":\"8c685e87b4361572\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/spatial-navigation/shell.js\":\"befb0c033d7b5606\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/spatial-navigation/surface.js\":\"7f3fe0139caff747\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/spatial-navigation/walker.js\":\"9f61158115cb642d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-rescheduling/RescheduleToast.js\":\"29eadd73c46f9536\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-rescheduling/dataExtension.js\":\"ee1c7695bb3adb83\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-rescheduling/index.js\":\"f64f214f4ae2ea54\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-rescheduling/indicator.js\":\"5522f24bdee689e6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-rescheduling/moveSrsState.js\":\"d28a632f23a5a526\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"161c448676b32b0e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-rescheduling/scheduler.js\":\"1fbaa8c14a22431f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-rescheduling/schema.js\":\"7b32332ba639a8d9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"05f28674edf8cac4\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-rescheduling/srsClipboard.js\":\"064e3ef4ba6bfeff\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"eda3b9701b3be2e8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/DailyNoteReviewHint.js\":\"3a3a0c54ec466e5b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/DeckPicker.js\":\"b63091f6a9885e19\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/ReviewControls.js\":\"24c1bc1d93bf2986\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/ReviewDeckRenderer.js\":\"c051f82953c009be\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/ReviewSession.js\":\"22a4286707305e5c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/actions.js\":\"a2490d50e4be35a5\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/archive.js\":\"be95f1e94cc70406\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/dataExtension.js\":\"7487b6e28e3c4db9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/deck.js\":\"c6481ddb179472f4\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/dueQuery.js\":\"a7324bb5964e4265\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/gradeDecision.js\":\"fa528d2880c36921\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/index.js\":\"f3e0bb81558d4617\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/keyHints.js\":\"90ac54bb08d99550\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/reviewCardLayout.js\":\"524ee8e198ecb504\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/reviewProgress.js\":\"563058c3db3eeb52\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/schema.js\":\"4d6dfefb2b4cee65\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/useDueCards.js\":\"08f59cb16dd736d8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/startup-metrics/index.js\":\"1b18e22a52b80479\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/startup-metrics/record.js\":\"7fdf87b22fed7b84\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/storage-persistence/index.js\":\"610f885d7b417af3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/storage-persistence/persistenceStatus.js\":\"e76f8d2c3d33048a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/storage-persistence/requestAction.js\":\"d54942e16eb1cba1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/supertags/TypeChipsDecorator.js\":\"67a182039bfb7df9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/supertags/codeMirrorExtensions.js\":\"533f6bc94da1b98e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/supertags/index.js\":\"ebcac6bbfa0e86c1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/supertags/typeAutocomplete.js\":\"f756cc15b61e750c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"9c13fad4f465d126\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/swipe-quick-actions/actions.js\":\"d313656e5bd3cc94\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/swipe-quick-actions/anchor.js\":\"2ad1203777bb3619\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/swipe-quick-actions/events.js\":\"2546bbe5dd2cfa96\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/swipe-quick-actions/gestureActions.js\":\"b74c9d8e9ef946cb\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/swipe-quick-actions/index.js\":\"77dd243650bedd85\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"da3bde07ef9a3dbf\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/sync-metrics/collect.js\":\"b91e5747753db312\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/sync-metrics/index.js\":\"a7924757f687cbb6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/sync-metrics/record.js\":\"71ea8e476b86574e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/system-status/RejectionDialog.js\":\"3fdb839d8ddcbd36\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/system-status/SystemStatusHeaderItem.js\":\"022623de2c5a48c0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/system-status/index.js\":\"ad1e659c4e613422\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/system-status/model.js\":\"93f828a3502d5673\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/system-status/queueCounts.js\":\"4e3afc3484436f90\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/system-status/rejectedHelpers.js\":\"f009adc4782a2b55\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/system-status/rematerializeAction.js\":\"5730b1f6489c1fee\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/system-status/useHysteresis.js\":\"53acaa72c45ec8a3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/ColumnHeaders.js\":\"44afd0e2cd45cdef\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/QueryUi.js\":\"f695b44baa243525\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/TableLayout.js\":\"e2db9ce5863b69ac\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/actions.js\":\"e6c6d33bb055bab9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/cellEdits.js\":\"2d11a9b77e60b3fa\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/childrenViews.js\":\"f3c81ff3ee12e103\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/columns.js\":\"90a309f53af7335b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/controller.js\":\"00168b725afe40d5\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/convert.js\":\"68234bf69786a77d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/dataExtension.js\":\"0efea5e363c38972\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/index.js\":\"26ff08a58ecc3ff7\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/keys.js\":\"87f1c5afdc0acc22\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/model.js\":\"2d2cfd9ea4c1d248\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/query/QueryText.js\":\"3468a86faa3af098\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/query/backfill.js\":\"b6daa44de6a6eb3c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/query/completion.js\":\"191d079bbee4d158\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/query/format.js\":\"ed317bc487e80aec\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/query/parse.js\":\"cb732d478a22b4b5\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/query/queryValue.js\":\"778ee7a087680905\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/query/registrations.js\":\"b620732e1db2e659\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/query/source.js\":\"dc706b09ff1de52a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/registry.js\":\"1f4211408116c4dc\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/rowGutter.js\":\"d524db3fa2cf2695\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/rowVerbs.js\":\"690becf881d3c3b1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/schema.js\":\"9d3b4b6cdb2f563e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/sort.js\":\"b18622676023927a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/theme-toggle/effect.js\":\"215b9019a57661f8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/theme-toggle/index.js\":\"d513d0fb899b9809\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/theme-toggle/theme.js\":\"4e4278d917836a88\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/todo/actions.js\":\"d9aea612435bdf84\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/todo/dataExtension.js\":\"dba075f214e2181d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/todo/index.js\":\"78a31e76479fd072\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/todo/schema.js\":\"c114f136f7da7a4f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/touch-selection/TouchSelectionLayer.js\":\"77d4d3729caae59f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/touch-selection/actions.js\":\"ed916c49af7c668e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/touch-selection/defaultItems.js\":\"4b7adc0b95650432\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/touch-selection/facet.js\":\"4a69a02b604f6467\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/touch-selection/holdRecognizer.js\":\"9bd5174aa2a11634\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/touch-selection/index.js\":\"90220a23e2e59854\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/update-indicator/UpdateIndicator.js\":\"245e38a2946e9e02\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/update-indicator/index.js\":\"ca697da0ca9e6e2e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/update-indicator/loadTimes.js\":\"bfb5ecb19a9cf55b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/video-player/VideoNotesRenderer.js\":\"bd7aeaf3b284b2d0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/video-player/VideoPlayerRenderer.js\":\"fb6a53ac3ae1f361\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/video-player/VideoTimeStamp.js\":\"edf80d9927e13d2f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/video-player/actions.js\":\"06cb7b4bc38a83b0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/video-player/index.js\":\"5f4923d211f90e85\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/video-player/markdown.js\":\"9958416e972965f9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/video-player/notes.js\":\"131b144eb87d7d85\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/video-player/registry.js\":\"2ed4904f76649a56\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/video-player/remark-timestamps.js\":\"02a1dfd43623f2c8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/video-player/view.js\":\"7d310f3292a2c6f4\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/vim-link-hints/LinkHints.js\":\"6fddbd1cc58c213a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/vim-link-hints/index.js\":\"b4fae6f5e7df77e8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/vim-link-hints/model.js\":\"e502a444b5245d62\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/vim-link-hints/settings.js\":\"fc5ca9f3ac64d5a9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/vim-normal-mode/actions.js\":\"22704d7b26c29bbd\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/vim-normal-mode/index.js\":\"511f88d65740ae68\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/vim-normal-mode/interactions.js\":\"b578c52a5faa35e6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/workspace-header/index.js\":\"5a2617c8d27b9ce5\",\"/knowledge-medium/pr-preview/pr-1952/src/registerServiceWorker.js\":\"c4c188c1d36ebddf\",\"/knowledge-medium/pr-preview/pr-1952/src/requestPersistentStorage.js\":\"0f14e05f04073de7\",\"/knowledge-medium/pr-preview/pr-1952/src/services/authRequestDeadline.js\":\"c4684ef016ec1e3b\",\"/knowledge-medium/pr-preview/pr-1952/src/services/authStorage.js\":\"43f4564631c9fd63\",\"/knowledge-medium/pr-preview/pr-1952/src/services/powersync.js\":\"e06dee3fb88fa0b9\",\"/knowledge-medium/pr-preview/pr-1952/src/services/supabase.js\":\"2e88990aab2b6472\",\"/knowledge-medium/pr-preview/pr-1952/src/services/uploadErrorClassifier.js\":\"83d204f8aba60577\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/ActiveContexts.js\":\"baf6d94aac4eefbc\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/HotkeyReconciler.js\":\"ef9268309c1024a2\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/WipeLocalDataDialog.js\":\"a7a74fda297fae0e\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/actionDispatch.js\":\"227a1bb889a2f531\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/actionKeyHints.js\":\"a28afb7c41e5ea13\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/actionRefItems.js\":\"3a199d4788fa1429\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/applyKeybindingOverrides.js\":\"cf492a722e26398a\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/blockActions.js\":\"f349b8cef4af7ee9\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/blockMergeGesture.js\":\"2b5ed1eb33d34485\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/canonicalizeChord.js\":\"c3aaa78c2a4aff66\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/defaultContexts.js\":\"4bbefb5b3fadb254\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/defaultShortcuts.js\":\"133a53d3b51c70c4\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/effectiveActions.js\":\"24677f336922736f\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/formatChord.js\":\"18b574abe2dfc96f\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/gestureAction.js\":\"170ae9e30aa16603\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/gestureBinding.js\":\"155def0810a5fe88\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/holdRegistry.js\":\"32d4647751265548\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/keybindingConflicts.js\":\"1a28cbcf22795cce\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/keybindingOverrides.js\":\"f2779a2d7c85efcc\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/pointerAction.js\":\"0253f361a3a64fa6\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/resolve.js\":\"c82758595e6a48d7\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/runAction.js\":\"59477b2e04d26466\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/sequenceMatcher.js\":\"726c7ce434a28cfc\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/types.js\":\"ed1f06bf356cd0a7\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/useActionContext.js\":\"97965959da451142\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/useActionDiscovery.js\":\"36c01237861ffb6d\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/utils.js\":\"d9fb0d6170ade1e0\",\"/knowledge-medium/pr-preview/pr-1952/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1952/src/sw/bootStore.js\":\"f6b5647f64955f22\",\"/knowledge-medium/pr-preview/pr-1952/src/sw/previewDatabases.js\":\"62b929779e56a43d\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/byteTransform.js\":\"fa4ca6cf4b710e9b\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/attachmentCleaner.js\":\"ac52254370451e94\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/bundle/attachmentParts.js\":\"1daf69516cf6b444\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/bundle/bundleParts.js\":\"1c3316d92763ce6d\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/bundle/bundleRecord.js\":\"549c875299d5baca\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/bundle/manifest.js\":\"5bf2824d3e68ee6d\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/bundle/takeBundle.js\":\"1973ec6e02de8bc4\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/bundle/verifyBundle.js\":\"8fa168add0b747df\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/cleaningStage.js\":\"d0ace82f92d38145\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/conversionKey.js\":\"9dcdcc82d74374ef\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/conversionServer.js\":\"b1213536c7f875f0\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/flip.js\":\"c36d2b603dcf8f96\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/flipAttempts.js\":\"9806a3496a8b6e97\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/pages.js\":\"6de77d0c5b54e5cd\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/preflight.js\":\"d20cba5343dd21a3\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/reseal.js\":\"18a2f316cfa83c3d\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/runConversion.js\":\"e0770e996488ad19\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/runLock.js\":\"4621a88d93d48dfe\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/sealing.js\":\"7a1eee5f561aa654\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/sealingStage.js\":\"361499c047253507\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/stage.js\":\"3fb65735a8426071\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/verifyReseal.js\":\"23a8883e9d2b218f\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/crypto/aad.js\":\"dc49d8bff9b05ee1\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/crypto/aead.js\":\"7919e455e6b7fc61\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/crypto/base32.js\":\"dd821fe4e4551114\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/crypto/base64url.js\":\"3f5b50125f6d5634\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/crypto/binaryEnvelope.js\":\"963da77238b66df2\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/crypto/byteAead.js\":\"ea27a4952a2f6209\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/crypto/canary.js\":\"5ec9b5ed0b093b11\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/crypto/contentHash.js\":\"316c48dbddd2f08f\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/crypto/contentKey.js\":\"b922f9166e3c3eec\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/crypto/derivedIdNamespace.js\":\"ae4b2c115dc393ee\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/crypto/envelope.js\":\"2c8d2683399c4ec3\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/crypto/hex.js\":\"55227ad94e56387b\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/crypto/sha256Hex.js\":\"43e1775113dc50d2\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/crypto/workspaceKey.js\":\"ff11dc5f96e17adc\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/keys/conversionState.js\":\"94d68c1041a19b29\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/keys/flows/createEncryptedWorkspace.js\":\"6c6ad44cdd8b56dd\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/keys/flows/pastedKey.js\":\"8b1d1f1803d77c9d\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"a3097025f78ce61e\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/keys/flows/upgradeWorkspacePin.js\":\"cc20edaebd3bb6e3\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/keys/keyStore.js\":\"9113661f97502011\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/keys/mintWorkspaceKey.js\":\"988ac7351c7752b9\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/keys/modePin.js\":\"d8e6573fe85b6a90\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/keys/openWorkspaceKeys.js\":\"c0079264e29644cf\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/keys/resolveWorkspaceEntry.js\":\"574f75038bab4ad7\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/keys/resolver.js\":\"9c901b1d42829679\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/keys/workspaceAccess.js\":\"fdfada85c4968ec2\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/transform.js\":\"af10c9885a0f6939\",\"/knowledge-medium/pr-preview/pr-1952/src/themeBootDefaults.js\":\"7ef09cff3201c0a1\",\"/knowledge-medium/pr-preview/pr-1952/src/types.js\":\"0705a810950d74c7\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/ClientLocalSettings.js\":\"ebe4ff8e641ce519\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/abortableSleep.js\":\"b3c5772b7ddc1ac3\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/array.js\":\"1f2ebe64eb7c715d\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/backlinkAutocomplete.js\":\"1c363619c3e0f0a5\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/blockCrumbs.js\":\"868c9cc9b73c55a4\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/blockrefAutocomplete.js\":\"03ea936cfb31fb96\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/cadencedIdleJob.js\":\"4aa8f8ffd71f3a8c\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/callbackSet.js\":\"f61fd9bd12cce40a\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/clientId.js\":\"fef65fa000990a68\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/codemirror.js\":\"9d9261764af7cdbc\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/codemirrorCompletion.js\":\"75b659895a4091e9\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/copy.js\":\"7af774c893446fb8\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/crc32.js\":\"443052e7c89ba4e6\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/dailyPage.js\":\"2b9c5b3fb4c272fb\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/dbForensics.js\":\"bcbbc2a591101e6e\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/dbForensicsHooks.js\":\"960450042a19c126\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/deleteBlockThroughUi.js\":\"48da037111c8a363\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/dialogs.js\":\"05dad45dc2d968b0\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/dom.js\":\"0c9fd43b21dd38ba\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/downloadBlob.js\":\"1ccbdef072088acc\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/drawnWalk.js\":\"011c9d1d5edee6e5\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/exportSqliteDb.js\":\"a6999bcae969d0ae\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/fileSystemAccess.js\":\"4f8869c3608ad926\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/flipSlide.js\":\"54ad353cddba0c64\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/fnv1a.js\":\"cf86293ce367402d\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/formatBytes.js\":\"4ee9470bdf11df68\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/fuzzyRank.js\":\"705c99df1ca0ce82\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/idbKeyedStore.js\":\"a38e6f4e8b63fc0a\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/idleCallbackPolyfill.js\":\"b400ee717a492d0e\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/keyboardAwareScroll.js\":\"052ec86ddc3293e4\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/keyboardViewport.js\":\"be00518ee440495e\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/lastWorkspace.js\":\"0453fbf8989d36e0\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/layoutColumns.js\":\"9149d3d7d6d9b2d3\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/layoutSessionDom.js\":\"0491a7c2c2081e19\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/layoutSessionId.js\":\"013f9571b71747f5\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/linkClickGestures.js\":\"e4c5289fefd81836\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/linkTargetAutocomplete.js\":\"b8395199c84aee82\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/localDbCorruption.js\":\"9b3c507a639a6be4\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/localDbRecovery.js\":\"6ec42f0536e331fd\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/markdownParser.js\":\"c4d2e5a2f945c61a\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/memoize.js\":\"0de0b4bab26aaabe\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/nameFieldCommit.js\":\"6630c56a43f348ff\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/nameList.js\":\"58cc6e4927e03251\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/navigation.js\":\"5e2ff25c12c163ba\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/omnilinerNamespace.js\":\"0e60d32a6486e2fe\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/opfsPageScan.js\":\"f763e6baa01de3e4\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/panelClearance.js\":\"e677707f1681bfce\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/panelHistory.js\":\"bd80380f372432b4\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/panelLanes.js\":\"05112c56c66df6a7\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/panelLayoutProjection.js\":\"83daf260c9f0ed56\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/panelScrollAnchor.js\":\"fca8a5124e3735a1\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/panelUrlFlags.js\":\"d34a692da04f5d0f\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/platform.js\":\"36c59c5446147cd5\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/pluralize.js\":\"25fb322083e42bff\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/propertyCreation.js\":\"3fb85b72dd4036fd\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/propertyNavigation.js\":\"6ce9c8638530a4de\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/propertyValueContext.js\":\"33fae4eab83cc685\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/react.js\":\"c071544a5367678f\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/relativeDate.js\":\"a8280737fe485244\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/relativeTime.js\":\"95461aaaa2dc56cd\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/renderScope.js\":\"dbe36cb41d502614\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/resolvedThenable.js\":\"f45c62bd1625b804\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/routing.js\":\"273b3053215fc821\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/safeMode.js\":\"3a3959b48a3222ee\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/scheduleIdle.js\":\"37174e8497df979e\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/screenWakeLock.js\":\"fbecf4b7f928ecb5\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/selection.js\":\"53fcc0b732eb0b29\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/softKeyboardGrab.js\":\"592f4ad8780bbcd2\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/startupTimeline.js\":\"1c6c5875c67114e2\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/state.js\":\"b2f243aa4926703d\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/string.js\":\"bdc48363b7e21bb0\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/surfaceZoom.js\":\"e8b798749d50af3f\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/time.js\":\"bd3e7bb1007f73ad\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/toast.js\":\"681daa6bbb71fbbc\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/toggleStore.js\":\"e4d73116710371e6\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/untilStopped.js\":\"08e1479457094352\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/userActivity.js\":\"9247f87cea4dfd28\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/viewTransition.js\":\"cb1efd4b00513245\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/viewport.js\":\"4c934dd6f75dc68e\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/webLock.js\":\"436487c12d9bc0a1\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/workspaceRecovery.js\":\"5d1fa9c149a98319\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/workspaceSnapshotStore.js\":\"47a762603456916c\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/zipArchive.js\":\"dba850f346a33bed\",\"/knowledge-medium/pr-preview/pr-1952/src/vendor/react-compiler-runtime.js\":\"b758a5dc1d55a98a\",\"/knowledge-medium/pr-preview/pr-1952/src/vendor/react-dom-client.js\":\"4994fd42e4aa8413\",\"/knowledge-medium/pr-preview/pr-1952/src/vendor/react-dom-server-edge.js\":\"a64a5504fa336fbd\",\"/knowledge-medium/pr-preview/pr-1952/src/vendor/react-dom-server.js\":\"074f4f8819b9bbe2\",\"/knowledge-medium/pr-preview/pr-1952/src/vendor/react-dom-static-edge.js\":\"9b15801897592b3a\",\"/knowledge-medium/pr-preview/pr-1952/src/vendor/react-dom-static.js\":\"5db1c2355fc518de\",\"/knowledge-medium/pr-preview/pr-1952/src/vendor/react-dom-test-utils.js\":\"f27519b47636fad9\",\"/knowledge-medium/pr-preview/pr-1952/src/vendor/react-dom.js\":\"88f30b36c62b3c37\",\"/knowledge-medium/pr-preview/pr-1952/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1952/src/vendor/react-jsx-runtime.js\":\"cd2dec6bfe12ccb0\",\"/knowledge-medium/pr-preview/pr-1952/src/vendor/react.js\":\"f44948c3822cedd6\",\"/knowledge-medium/pr-preview/pr-1952/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1952/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1952/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

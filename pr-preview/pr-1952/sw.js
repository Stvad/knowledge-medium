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
		buildId: "f79c693c9266-7a2467ed",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1952/\":\"e1634e9ecf619357\",\"/knowledge-medium/pr-preview/pr-1952/index.html\":\"e1634e9ecf619357\",\"/knowledge-medium/pr-preview/pr-1952/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1952/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1952/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1952/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1952/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1952/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1952/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1952/assets/FacadeVFS-De2DkE3q.js\":\"eb957c12d90d4f00\",\"/knowledge-medium/pr-preview/pr-1952/assets/OPFSCoopSyncVFS-B-Ma7hwQ.js\":\"5b0cd7b35a38b7ce\",\"/knowledge-medium/pr-preview/pr-1952/assets/OPFSWriteAheadVFS-BTGzC8xC.js\":\"995ee01e751f3612\",\"/knowledge-medium/pr-preview/pr-1952/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1952/assets/wa-sqlite-DnsHc2IH.js\":\"e17e056705259415\",\"/knowledge-medium/pr-preview/pr-1952/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1952/assets/wa-sqlite-async-Dy2Z66p6.js\":\"6b4fbe1e4737e578\",\"/knowledge-medium/pr-preview/pr-1952/assets/worker-BOGF-oMQ.js\":\"58446ef76dbc4345\",\"/knowledge-medium/pr-preview/pr-1952/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1952/chunks/app-DUA3HBGB.js\":\"ccdd6f0788231664\",\"/knowledge-medium/pr-preview/pr-1952/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1952/index.js\":\"8d94edb6060aa9c8\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1952/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1952/assets/AccessHandlePoolVFS-CjIvVF6z.js\":\"50329e011f728b96\",\"/knowledge-medium/pr-preview/pr-1952/assets/IDBBatchAtomicVFS-D2zjeGWV.js\":\"73adb78f554a50d4\",\"/knowledge-medium/pr-preview/pr-1952/assets/MemoryVFS-ubrjsq8i.js\":\"b11d3bc98e0a9877\",\"/knowledge-medium/pr-preview/pr-1952/assets/SimpleOpfsFileSystem-CD9NP3oD.js\":\"c1d9dcf4e79fe03e\",\"/knowledge-medium/pr-preview/pr-1952/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1952/assets/mc-wa-sqlite-Dsw8QSLa.js\":\"eaf8721e594fa3c3\",\"/knowledge-medium/pr-preview/pr-1952/assets/mc-wa-sqlite-async-AA6g1eKp.js\":\"7681cd55ff1927db\",\"/knowledge-medium/pr-preview/pr-1952/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1952/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1952/chunks/AccessHandlePoolVFS-Cadnajfn.js\":\"b5199fc265e67a8d\",\"/knowledge-medium/pr-preview/pr-1952/chunks/FacadeVFS-6hzVp0UT.js\":\"b59ab31471927a5b\",\"/knowledge-medium/pr-preview/pr-1952/chunks/IDBBatchAtomicVFS-BJjaFart.js\":\"f3b9d1f78aaebaab\",\"/knowledge-medium/pr-preview/pr-1952/chunks/MemoryVFS-CdIIoe4W.js\":\"1f0da951394378ca\",\"/knowledge-medium/pr-preview/pr-1952/chunks/OPFSCoopSyncVFS-CEHL49aQ.js\":\"d0641f69773784b6\",\"/knowledge-medium/pr-preview/pr-1952/chunks/OPFSWriteAheadVFS-eLZR8BAy.js\":\"5deef858ae1c89b3\",\"/knowledge-medium/pr-preview/pr-1952/chunks/Preview-D-Ko2ydu.js\":\"4087dc393d8df4c4\",\"/knowledge-medium/pr-preview/pr-1952/chunks/SimpleOpfsFileSystem-DfAYPl7e.js\":\"9d9cca5a66a1a0b0\",\"/knowledge-medium/pr-preview/pr-1952/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1952/chunks/card-BXqoN9Dr.js\":\"69ae1be71053a7a2\",\"/knowledge-medium/pr-preview/pr-1952/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1952/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1952/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1952/chunks/dist-yIF7fNPT.js\":\"54ae34d10f202943\",\"/knowledge-medium/pr-preview/pr-1952/chunks/freezeExtensionImports-BUvz8EoB.js\":\"45de99d72d6fb490\",\"/knowledge-medium/pr-preview/pr-1952/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1952/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1952/chunks/mc-wa-sqlite-AknCT1HT.js\":\"ba29883d0a816519\",\"/knowledge-medium/pr-preview/pr-1952/chunks/mc-wa-sqlite-async-9lDNAqQS.js\":\"f4116abc5365569d\",\"/knowledge-medium/pr-preview/pr-1952/chunks/react-BA-pA_bd.js\":\"711827a4c23af462\",\"/knowledge-medium/pr-preview/pr-1952/chunks/react-BOLMWgi4.js\":\"d8a5e0779f05f1e3\",\"/knowledge-medium/pr-preview/pr-1952/chunks/react-Bli9MgGs.js\":\"000de958f30f708f\",\"/knowledge-medium/pr-preview/pr-1952/chunks/react-CCIaNqqf.js\":\"d11de479de47214c\",\"/knowledge-medium/pr-preview/pr-1952/chunks/react-CpTkHUY8.js\":\"9adf8ecbcd0e7c1f\",\"/knowledge-medium/pr-preview/pr-1952/chunks/react-Cs0Mo_w2.js\":\"6e1c6dc8968725cd\",\"/knowledge-medium/pr-preview/pr-1952/chunks/react-DpuZ4P5c.js\":\"ba3ece4c5657b842\",\"/knowledge-medium/pr-preview/pr-1952/chunks/react-JMVL860_.js\":\"bba846a40fb118b7\",\"/knowledge-medium/pr-preview/pr-1952/chunks/react-dom-server-legacy.browser.production-Bt_M1jdL.js\":\"bc9b01e43a495ab0\",\"/knowledge-medium/pr-preview/pr-1952/chunks/react-dom-server.browser.production-DyfBnH-L.js\":\"d2132f0b52283d77\",\"/knowledge-medium/pr-preview/pr-1952/chunks/react-dom-server.edge.production-APl8NPOO.js\":\"a66e841e4d8b953c\",\"/knowledge-medium/pr-preview/pr-1952/chunks/server.browser-BErQ1FiP.js\":\"4c66d72de8fe3e34\",\"/knowledge-medium/pr-preview/pr-1952/chunks/textarea-C4TxU6XH.js\":\"451451c4b4ca2190\",\"/knowledge-medium/pr-preview/pr-1952/chunks/ui-CvEYjxij.js\":\"b222890f586fe787\",\"/knowledge-medium/pr-preview/pr-1952/chunks/wa-sqlite-DwCDvITT.js\":\"4c7dde0ebff55636\",\"/knowledge-medium/pr-preview/pr-1952/chunks/wa-sqlite-async-DTMDKWlg.js\":\"2c69f6c6a6d9a012\",\"/knowledge-medium/pr-preview/pr-1952/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1952/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1952/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1952/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1952/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1952/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1952/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1952/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1952/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1952/src/App.js\":\"ed0eb3d91069174d\",\"/knowledge-medium/pr-preview/pr-1952/src/appUpdate.js\":\"7f8afbf2349bf1bf\",\"/knowledge-medium/pr-preview/pr-1952/src/appVersion.js\":\"36fd6b13ca1f9fdf\",\"/knowledge-medium/pr-preview/pr-1952/src/bootstrap/initialLayout.js\":\"32a0cfa63f05bc60\",\"/knowledge-medium/pr-preview/pr-1952/src/bootstrap/openWorkspaceData.js\":\"3d27618f18f2df10\",\"/knowledge-medium/pr-preview/pr-1952/src/bootstrap/resolveWorkspace.js\":\"3bbdbccc5842c5d1\",\"/knowledge-medium/pr-preview/pr-1952/src/bootstrap/workspaceBootstrap.js\":\"0bfdbe04e61e9631\",\"/knowledge-medium/pr-preview/pr-1952/src/components/BlockComponent.js\":\"44f0eb493f53ddd1\",\"/knowledge-medium/pr-preview/pr-1952/src/components/BlockCrumbs.js\":\"12ba80e7f7e52ab2\",\"/knowledge-medium/pr-preview/pr-1952/src/components/BlockEditor.js\":\"ed8420540e12e645\",\"/knowledge-medium/pr-preview/pr-1952/src/components/BlockLoadingPlaceholder.js\":\"83fdb5c699ecc6e8\",\"/knowledge-medium/pr-preview/pr-1952/src/components/BlockProperties.js\":\"e8c65a22edd0fd7d\",\"/knowledge-medium/pr-preview/pr-1952/src/components/BlockSearchPicker.js\":\"5d282f3ae51980b0\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ConfirmBulkDeleteDialog.js\":\"d0b4a50e63ecb55c\",\"/knowledge-medium/pr-preview/pr-1952/src/components/DividerHandle.js\":\"f47f107e61abd2e5\",\"/knowledge-medium/pr-preview/pr-1952/src/components/DraftEditor.js\":\"cdaa3d9e8676e07f\",\"/knowledge-medium/pr-preview/pr-1952/src/components/GutterPill.js\":\"bfefa719f1d70bd2\",\"/knowledge-medium/pr-preview/pr-1952/src/components/Header.js\":\"bdf785da7b447ef9\",\"/knowledge-medium/pr-preview/pr-1952/src/components/LazyBlockComponent.js\":\"688d741f17a27985\",\"/knowledge-medium/pr-preview/pr-1952/src/components/Login.js\":\"e23bf39fc40bb79c\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ZoomableSurface.js\":\"7434321d2eeb1243\",\"/knowledge-medium/pr-preview/pr-1952/src/components/editModeKeepalive.js\":\"f66090eb4a0d889f\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyDisplay/PropertyDisplayScope.js\":\"1351f51f57777bda\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"6ff9b153b26176d1\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyEditors/RefPropertyEditor.js\":\"bbe53fb73924f43c\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyEditors/RefTargetTypePicker.js\":\"81e43783c346558d\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyEditors/SelectPropertyEditor.js\":\"0b61ba5b3d3cfe63\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyEditors/TypesPropertyEditor.js\":\"95d71fc9d3c31d2c\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyEditors/defaults.js\":\"84a04df8590039cc\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyEditors/kernelValuePresets.js\":\"a4f2e2945ee3511b\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyEditors/selectablePresets.js\":\"4606cc06833d4c36\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyEditors/typesPropertyUi.js\":\"c6cff598e3a488e6\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyPanel/AddPropertyForm.js\":\"0ef72e563441c026\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyPanel/PropertyPicker.js\":\"b80666b3289b9a8d\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyPanel/PropertyRow.js\":\"541dccbdd2e51dbd\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyPanel/Rows.js\":\"af270e4c4c0bfe7f\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyPanel/actions.js\":\"92ce310ad06a526a\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyPanel/declarationOnly.js\":\"434c5eba7d79f073\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyPanel/layout.js\":\"96f9cc1e41fd673a\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyPanel/model.js\":\"c76c9908ac85e26e\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyPanel/shapeUi.js\":\"9f24146ad92ef027\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyPanel/shapes.js\":\"60cd923aad0e40c6\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyPanel/usePropertyEditingActivation.js\":\"79ffc53d5937a102\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyPanel/visibility.js\":\"be4aca4c46647cf3\",\"/knowledge-medium/pr-preview/pr-1952/src/components/propertyPanelSections.js\":\"fdbc4936668c3d07\",\"/knowledge-medium/pr-preview/pr-1952/src/components/references/BlockEmbed.js\":\"de3b714d4265b2b4\",\"/knowledge-medium/pr-preview/pr-1952/src/components/references/BlockLink.js\":\"17d018305d801a62\",\"/knowledge-medium/pr-preview/pr-1952/src/components/references/BlockRef.js\":\"955a393b4f5954c5\",\"/knowledge-medium/pr-preview/pr-1952/src/components/references/CompactReferenceLink.js\":\"b7b1d3a7bcd23a75\",\"/knowledge-medium/pr-preview/pr-1952/src/components/references/ReferenceLink.js\":\"faa9d8b56facb768\",\"/knowledge-medium/pr-preview/pr-1952/src/components/references/cycleGuard.js\":\"b32e720a0a9bc9b6\",\"/knowledge-medium/pr-preview/pr-1952/src/components/references/cycleGuardContext.js\":\"05fde355a556c7f4\",\"/knowledge-medium/pr-preview/pr-1952/src/components/references/linkInteraction.js\":\"fc419126f4bd7658\",\"/knowledge-medium/pr-preview/pr-1952/src/components/references/referenceLayout.js\":\"c47ebeceb9347325\",\"/knowledge-medium/pr-preview/pr-1952/src/components/references/useBlockRefAncestors.js\":\"5e692e14a808c609\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/BlockGutter.js\":\"a97e2fddcd8b38c2\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/BlockInfoDialog.js\":\"05362007f6f136d1\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/BlockReadText.js\":\"5eac8a780fec3ac6\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/BlockTypeBlockRenderer.js\":\"5bf639e10d4b8907\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/BulletHoverCard.js\":\"b87c27b7016c73ea\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/CodeMirrorContentRenderer.js\":\"32f545d0c4101edb\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"97e258568040312c\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/ColumnResizeHandles.js\":\"875a64a3980cfec2\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"5f2667dde42121db\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/DefaultBlockRenderer.js\":\"0280233e2349952c\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/LayoutRenderer.js\":\"c7002f8e31615ee8\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/MarkdownContentRenderer.js\":\"815383969b948873\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/MissingDataRenderer.js\":\"c81013513441a29d\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/PanelRenderer.js\":\"00a556648f43498e\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/PropertySchemaBlockRenderer.js\":\"bc6d6cf0cc68340f\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/TopLevelRenderer.js\":\"b0a8b3a8534247de\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/blockGutterMode.js\":\"634a90eed71dece0\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/blockTitleText.js\":\"62bcc043de256ee2\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/fieldCreationKeydown.js\":\"b9291e3c8fb4d0e7\",\"/knowledge-medium/pr-preview/pr-1952/src/components/renderer/layoutRootContext.js\":\"f9551e599afc1fc7\",\"/knowledge-medium/pr-preview/pr-1952/src/components/typeChip/TypeChip.js\":\"33585ed530bae33e\",\"/knowledge-medium/pr-preview/pr-1952/src/components/typeChip/chipStyle.js\":\"930310985e47a4f2\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/anchored-floating.js\":\"4a9d214a98ab1519\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/button.js\":\"dca1e8b380ce5df4\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/card.js\":\"c900402aad530b20\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/checkbox.js\":\"f696f6a8aaf069b7\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/collapsible.js\":\"3145f17559eb9302\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/command.js\":\"69d9e3bb468aaaca\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/context-menu.js\":\"b4192b70f62acace\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/dialog.js\":\"c4bee7665a0b95a3\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/dropdown-menu.js\":\"2833fed435549543\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/floating-listbox.js\":\"a4db11cffab163ff\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/index.js\":\"f044ca322ac8a7c1\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/input.js\":\"e751279153684d46\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/kbd.js\":\"479b02a92177b867\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/label.js\":\"8ad16f14dc4bab98\",\"/knowledge-medium/pr-preview/pr-1952/src/components/ui/textarea.js\":\"0859374d21f83eeb\",\"/knowledge-medium/pr-preview/pr-1952/src/components/useEditModeYieldKeepalive.js\":\"5bbe1daaf61d4d6b\",\"/knowledge-medium/pr-preview/pr-1952/src/components/util/BootFallback.js\":\"b101d06fafcd5239\",\"/knowledge-medium/pr-preview/pr-1952/src/components/util/FocusedRowLazyMount.js\":\"81095157755f1ab1\",\"/knowledge-medium/pr-preview/pr-1952/src/components/util/LazyViewportMount.js\":\"f4c69296ba500ca0\",\"/knowledge-medium/pr-preview/pr-1952/src/components/util/LocalDbCorruptionFallback.js\":\"6956ce8c8d0976aa\",\"/knowledge-medium/pr-preview/pr-1952/src/components/util/error.js\":\"f1b1d5b758df9d21\",\"/knowledge-medium/pr-preview/pr-1952/src/components/util/lazyMountRegistry.js\":\"81b37ba30da8cf8c\",\"/knowledge-medium/pr-preview/pr-1952/src/components/util/suspense.js\":\"ef746d2d826ecf43\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/CreateWorkspaceDialog.js\":\"87f4de79e60e68f5\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/PendingInvitations.js\":\"d8ac9b9330ca18bd\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/SyncProgress.js\":\"9f5ac1a4229c278b\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/UnlockProgress.js\":\"615053b44ac35270\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/WorkspaceKeyGate.js\":\"13715211eb1a682f\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/WorkspaceSettingsDialog.js\":\"2aa27f5c189ea414\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/WorkspaceSwitcher.js\":\"f504952c29d650a3\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/WorkspaceSyncGate.js\":\"b4862653a7fa8943\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/conversion/ConversionFlow.js\":\"f77e056517d94153\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/conversion/ConversionFlowHost.js\":\"7909930cf4991456\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/conversion/EncryptionSection.js\":\"d0110ce46de3fac2\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/conversion/attachmentPrompts.js\":\"50a4b32ccbfcc64d\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/conversion/bundleFolderPrompts.js\":\"a6b6442a632b2d61\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/conversion/conversionFlowDeps.js\":\"77a591e64bc8dea7\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/conversion/conversionFlowStore.js\":\"b32a6af4f0594773\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/conversion/flowUi.js\":\"064188e74acc5288\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/conversion/useConversionRun.js\":\"b7eea1811d420a1c\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/keyUi.js\":\"aaa1257185853a7a\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/useCloseOnKeyLoss.js\":\"e52e391811ef7b0f\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/useCloseOnServerE2ee.js\":\"e0d08e7638831b6a\",\"/knowledge-medium/pr-preview/pr-1952/src/components/workspace/workspaceUnlocked.js\":\"9f66ff99ae5812e7\",\"/knowledge-medium/pr-preview/pr-1952/src/context/backgroundSubtree.js\":\"7281676b8223e6c0\",\"/knowledge-medium/pr-preview/pr-1952/src/context/block.js\":\"b55f53d3409d4be6\",\"/knowledge-medium/pr-preview/pr-1952/src/context/layoutWsContext.js\":\"6b4d790d4a949cbc\",\"/knowledge-medium/pr-preview/pr-1952/src/context/propertyDisplay.js\":\"06cb9608210f4039\",\"/knowledge-medium/pr-preview/pr-1952/src/context/repo.js\":\"e4e38a0c9d0f58e6\",\"/knowledge-medium/pr-preview/pr-1952/src/data/aliasClaim.js\":\"41ac7a7fe99ed9cf\",\"/knowledge-medium/pr-preview/pr-1952/src/data/aliasSeatNamespace.js\":\"ca876ca7d274d84c\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/blockData.js\":\"280a9ac0afeaa842\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/blockType.js\":\"539429e5f9fa1d49\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/changeScope.js\":\"a05c1a3c8c565b97\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/codecs.js\":\"5efed97773148206\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/derivedData.js\":\"148e75e83fcb77d1\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/errors.js\":\"b6a15f41775362fb\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/events.js\":\"9d2a4d9bb422a8b1\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/handle.js\":\"865e2413ab6333c7\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/index.js\":\"c9047f400e577e3e\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/mutator.js\":\"890affa090d0007d\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/processor.js\":\"567f7ce3284ba3a0\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/propertySchema.js\":\"6d2e51b3aef6aab8\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/query.js\":\"ee946f1fcd42a3f9\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/sameTxProcessor.js\":\"37bb53cf82c9ac09\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/schema.js\":\"865e2413ab6333c7\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/tx.js\":\"865e2413ab6333c7\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/typedBlockQuery.js\":\"1b22216bfeb1f43e\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/user.js\":\"000c4867f4262cef\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/valuePresetCore.js\":\"9b2c7547b9510263\",\"/knowledge-medium/pr-preview/pr-1952/src/data/api/valuePresets.js\":\"aa6dacbabb9e4ddd\",\"/knowledge-medium/pr-preview/pr-1952/src/data/attachmentCleanerIOVerb.js\":\"bdabe3542b5ffaaf\",\"/knowledge-medium/pr-preview/pr-1952/src/data/block.js\":\"5a37df8c7590be67\",\"/knowledge-medium/pr-preview/pr-1952/src/data/blockCache.js\":\"05ee1ad5d1127901\",\"/knowledge-medium/pr-preview/pr-1952/src/data/blockId.js\":\"1ec679adf7a86cef\",\"/knowledge-medium/pr-preview/pr-1952/src/data/blockLiveness.js\":\"19d19c55827832b2\",\"/knowledge-medium/pr-preview/pr-1952/src/data/blockMerge.js\":\"1b2f32600279aabd\",\"/knowledge-medium/pr-preview/pr-1952/src/data/blockSchema.js\":\"da0cefd952c12457\",\"/knowledge-medium/pr-preview/pr-1952/src/data/blockTypeLookup.js\":\"60ff52fac5d7c618\",\"/knowledge-medium/pr-preview/pr-1952/src/data/blockTypes.js\":\"a2218841794e88f3\",\"/knowledge-medium/pr-preview/pr-1952/src/data/childrenView.js\":\"2b07dd51ba392024\",\"/knowledge-medium/pr-preview/pr-1952/src/data/clientContext.js\":\"b0eda2b083b40b36\",\"/knowledge-medium/pr-preview/pr-1952/src/data/dbFileSiblings.js\":\"7be4ce83cf0eecbf\",\"/knowledge-medium/pr-preview/pr-1952/src/data/definitionSeeds.js\":\"37d5262601db69dc\",\"/knowledge-medium/pr-preview/pr-1952/src/data/derivedIds.js\":\"f172e25919d5e590\",\"/knowledge-medium/pr-preview/pr-1952/src/data/drawnSubtree.js\":\"2e8181e54a04f6d0\",\"/knowledge-medium/pr-preview/pr-1952/src/data/facetBridge.js\":\"caf0a1916a57d281\",\"/knowledge-medium/pr-preview/pr-1952/src/data/facets.js\":\"eea123bae8b1e4bb\",\"/knowledge-medium/pr-preview/pr-1952/src/data/globalState.js\":\"1ccc9020f7457eb4\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/aliasClaimRederiveProcessor.js\":\"869fe5ac3cb92657\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/ancestorBatch.js\":\"bfd53c9abecc79fb\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/blockTypeTypeifyProcessor.js\":\"2082f4e979b3eb85\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/clientSchema.js\":\"3adc40b20e6afdd9\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/commitPipeline.js\":\"0cf364f77e629c59\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/devAssertions.js\":\"b93c668bb4a94ed7\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/firstSync.js\":\"f7e39c7cacea453d\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/freshInitialLoad.js\":\"46249dd40d4ec99d\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/graphBackfillClaim.js\":\"91d68f14e13b6263\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/handleStore.js\":\"db6ee955cd52df13\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/idleMarkerJobs.js\":\"4bf35c0a053a980e\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/initialDownload.js\":\"6f8f9273ad30bee6\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/initializeClientDatabase.js\":\"403f0fd49a33dd6a\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/jsonCanonical.js\":\"af9ab78e7c863417\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/kernelInvalidation.js\":\"58a8a434bce73eb8\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/kernelProcessors.js\":\"93cfba4c10cd62f4\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/kernelQueries.js\":\"65ef1993e65bf364\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/mergeTypeMembershipProcessor.js\":\"3ef2e232e9c7e783\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/normalizeReferencesProcessor.js\":\"ae2bffdc7d2ff425\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/poolInstrumentation.js\":\"41ba945e1ecafa94\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/processorRunner.js\":\"59da81f4b27ffa18\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/propertyCellBackfill.js\":\"cda61dc69cca96fa\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/propertyChildMint.js\":\"86afb8ab919643ea\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/propertyChildrenProcessor.js\":\"91fcbef258d04866\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/propertyDefinitionChangeProcessor.js\":\"f639e6240f1c6098\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/propertyDefinitionSynthesis.js\":\"751bf4977e45a4bb\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/propertyKeyScan.js\":\"71588d41fe786bd9\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/propertySchemaResolution.js\":\"f42c644cf0031e24\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/propertyValueEdits.js\":\"7807474ef623a202\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/raiseProtocol.js\":\"c2f1cfe0686aa894\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/readBatch.js\":\"28a05294cc3b5590\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/readerCatchUp.js\":\"f4fdd4b0972af78f\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/refProjection.js\":\"94be6f5e6e7b3535\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/referenceTargetLookups.js\":\"1ccfe0e29fddb676\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/referenceTargetProcessor.js\":\"c2ddb5d82368f0ca\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/replayMerge.js\":\"1487dad09e6dd227\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/sqlBinds.js\":\"a0c0aec21475ba2d\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"c717ccc2c567fd48\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/syncObserver/arrivalProcessors.js\":\"2be054cafe77a9ee\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/syncObserver/invalidate.js\":\"7e2d06077b4fda38\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/syncObserver/materialize.js\":\"f52843c5fc8169f6\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/syncObserver/observer.js\":\"80a4b1ac8c1fec23\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/syncObserver/reconcile.js\":\"e5c9bc2e100f6936\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/timingMetrics.js\":\"411564bbaf0c7100\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/treeQueries.js\":\"5da99e6d75779371\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/txEngine.js\":\"8819016f0a421a25\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/txSnapshots.js\":\"32c76fff2b64e6d1\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/typedBlockQuery.js\":\"217e3bb5f7d70489\",\"/knowledge-medium/pr-preview/pr-1952/src/data/internals/undoManager.js\":\"3dfd11cbd4a44d42\",\"/knowledge-medium/pr-preview/pr-1952/src/data/invalidation.js\":\"dec7de9bf3ffcd8a\",\"/knowledge-medium/pr-preview/pr-1952/src/data/kernelDataExtension.js\":\"bebc5ab243779f7a\",\"/knowledge-medium/pr-preview/pr-1952/src/data/kernelPage.js\":\"518305b18ab8878a\",\"/knowledge-medium/pr-preview/pr-1952/src/data/kernelValuePresetCores.js\":\"3a6b3b8786086a48\",\"/knowledge-medium/pr-preview/pr-1952/src/data/localDbCorruptionSignal.js\":\"50b34e22b0edb57b\",\"/knowledge-medium/pr-preview/pr-1952/src/data/localDbStorage.js\":\"86f3d87d25afd029\",\"/knowledge-medium/pr-preview/pr-1952/src/data/localDbVfs.js\":\"aa5952dbfc79eca6\",\"/knowledge-medium/pr-preview/pr-1952/src/data/localSchema.js\":\"163f12c1db50c7c7\",\"/knowledge-medium/pr-preview/pr-1952/src/data/maintenance.js\":\"0f82b8b2b64b9d5c\",\"/knowledge-medium/pr-preview/pr-1952/src/data/mergeProperties.js\":\"050815756c7c3a4c\",\"/knowledge-medium/pr-preview/pr-1952/src/data/metricsConsoleHook.js\":\"8ae587795b3567ca\",\"/knowledge-medium/pr-preview/pr-1952/src/data/migrationsPage.js\":\"196642de962182b6\",\"/knowledge-medium/pr-preview/pr-1952/src/data/mutators.js\":\"979f0f423c3710d2\",\"/knowledge-medium/pr-preview/pr-1952/src/data/orderKey.js\":\"1cebd15725409231\",\"/knowledge-medium/pr-preview/pr-1952/src/data/orderKeyPlacement.js\":\"1ffb151ed7c71f3d\",\"/knowledge-medium/pr-preview/pr-1952/src/data/outlineSurface.js\":\"b5e1f411ab6fdd35\",\"/knowledge-medium/pr-preview/pr-1952/src/data/pendingEditorContent.js\":\"7fdf6ecd29d08700\",\"/knowledge-medium/pr-preview/pr-1952/src/data/pendingUploadsSql.js\":\"0b24fb7ad61c2636\",\"/knowledge-medium/pr-preview/pr-1952/src/data/pluginStateExtensions.js\":\"e9b307dc406c0e7f\",\"/knowledge-medium/pr-preview/pr-1952/src/data/powerSyncLogger.js\":\"2519e0e0161fbb7a\",\"/knowledge-medium/pr-preview/pr-1952/src/data/projectorRuntime.js\":\"4074321d8399ab19\",\"/knowledge-medium/pr-preview/pr-1952/src/data/properties.js\":\"acf42e8075c4993f\",\"/knowledge-medium/pr-preview/pr-1952/src/data/propertiesPage.js\":\"24061eaa2a878637\",\"/knowledge-medium/pr-preview/pr-1952/src/data/propertyChildren.js\":\"ead6383a2f9384cb\",\"/knowledge-medium/pr-preview/pr-1952/src/data/propertyDefinitionFanout.js\":\"c57c3c4dc01bc080\",\"/knowledge-medium/pr-preview/pr-1952/src/data/propertyDefinitionMetadata.js\":\"398422d30f89b1b7\",\"/knowledge-medium/pr-preview/pr-1952/src/data/propertyDefinitionRegistry.js\":\"61b755f60343cef9\",\"/knowledge-medium/pr-preview/pr-1952/src/data/propertyDisplayMode.js\":\"f1c300e75d4cc63e\",\"/knowledge-medium/pr-preview/pr-1952/src/data/propertyRowCreation.js\":\"4b40384ddc6f455c\",\"/knowledge-medium/pr-preview/pr-1952/src/data/propertySchemaCreation.js\":\"dacf9f6338165f99\",\"/knowledge-medium/pr-preview/pr-1952/src/data/propertySeeds.js\":\"8526cad0ec9e0f9d\",\"/knowledge-medium/pr-preview/pr-1952/src/data/recentsPage.js\":\"6f6346cc2c453acb\",\"/knowledge-medium/pr-preview/pr-1952/src/data/refTargetComparableProperty.js\":\"dcf56a0a77cb0b24\",\"/knowledge-medium/pr-preview/pr-1952/src/data/referenceBlock.js\":\"ebfc483b384cee8b\",\"/knowledge-medium/pr-preview/pr-1952/src/data/rejectedUploads.js\":\"5a10e3a8a804e324\",\"/knowledge-medium/pr-preview/pr-1952/src/data/releasePowerSyncConnection.js\":\"3dd5855ff44ca8d1\",\"/knowledge-medium/pr-preview/pr-1952/src/data/repo.js\":\"4442996f0f3a78a2\",\"/knowledge-medium/pr-preview/pr-1952/src/data/repoProvider.js\":\"e81282d48e5f263d\",\"/knowledge-medium/pr-preview/pr-1952/src/data/rowProperty.js\":\"5352fb8172e4db79\",\"/knowledge-medium/pr-preview/pr-1952/src/data/searchFilter.js\":\"cc70d6a1862f4bd1\",\"/knowledge-medium/pr-preview/pr-1952/src/data/seedIdentityLedger.js\":\"160b0cfe74d1a9a0\",\"/knowledge-medium/pr-preview/pr-1952/src/data/stateBlocks.js\":\"1b766535a1ccbb31\",\"/knowledge-medium/pr-preview/pr-1952/src/data/structuralEditPolicy.js\":\"399967cdee72655e\",\"/knowledge-medium/pr-preview/pr-1952/src/data/structuralInsert.js\":\"ea21b2eed0cf290f\",\"/knowledge-medium/pr-preview/pr-1952/src/data/subtreeDelete.js\":\"2c0a7d0aa4cf1fd8\",\"/knowledge-medium/pr-preview/pr-1952/src/data/syncStreamLock.js\":\"ce3411ea05074a81\",\"/knowledge-medium/pr-preview/pr-1952/src/data/syncedTableSqlRecognizer.js\":\"728da47fe20073c4\",\"/knowledge-medium/pr-preview/pr-1952/src/data/syncedTableWriteGuard.js\":\"9678ecf13b8e8bc2\",\"/knowledge-medium/pr-preview/pr-1952/src/data/targets.js\":\"48f51a8567989623\",\"/knowledge-medium/pr-preview/pr-1952/src/data/typeColors.js\":\"d698f2273bc4f34c\",\"/knowledge-medium/pr-preview/pr-1952/src/data/typeDefinitionMetadata.js\":\"50b314407374ebe5\",\"/knowledge-medium/pr-preview/pr-1952/src/data/typeDefinitionRegistry.js\":\"c3ebac9e1ef6da69\",\"/knowledge-medium/pr-preview/pr-1952/src/data/typeExtraction.js\":\"8378360dd4647fe6\",\"/knowledge-medium/pr-preview/pr-1952/src/data/typeInitialValues.js\":\"73e6f94db8140f69\",\"/knowledge-medium/pr-preview/pr-1952/src/data/typePropertyGroups.js\":\"de13a9bae66e94e6\",\"/knowledge-medium/pr-preview/pr-1952/src/data/typeSeeds.js\":\"89aab9a6dd6be4ab\",\"/knowledge-medium/pr-preview/pr-1952/src/data/typeTagger.js\":\"2f049b48cf81abec\",\"/knowledge-medium/pr-preview/pr-1952/src/data/typedRecords.js\":\"6c5140e7fc3a2caf\",\"/knowledge-medium/pr-preview/pr-1952/src/data/typesPage.js\":\"693086dd34013e16\",\"/knowledge-medium/pr-preview/pr-1952/src/data/userPrefs.js\":\"d8c57bd95c1767a6\",\"/knowledge-medium/pr-preview/pr-1952/src/data/userSchemasService.js\":\"9989e6e81e85529e\",\"/knowledge-medium/pr-preview/pr-1952/src/data/userTypesService.js\":\"439d0e3b9306204d\",\"/knowledge-medium/pr-preview/pr-1952/src/data/valuePresetRegistry.js\":\"fcefd4f0b8b920d8\",\"/knowledge-medium/pr-preview/pr-1952/src/data/visibleChildren.js\":\"f40598fb849c5fac\",\"/knowledge-medium/pr-preview/pr-1952/src/data/workspaceConversion.js\":\"ade873e5511b12ef\",\"/knowledge-medium/pr-preview/pr-1952/src/data/workspaceFirstSync.js\":\"881a308a1dd702a8\",\"/knowledge-medium/pr-preview/pr-1952/src/data/workspaceIdNamespace.js\":\"24844ee0fc8a8bb5\",\"/knowledge-medium/pr-preview/pr-1952/src/data/workspaceSchema.js\":\"5c7f83d7d3855958\",\"/knowledge-medium/pr-preview/pr-1952/src/data/workspaces.js\":\"c482836a8f37305d\",\"/knowledge-medium/pr-preview/pr-1952/src/data/writeAheadLog.js\":\"0bada528ead85edc\",\"/knowledge-medium/pr-preview/pr-1952/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1952/src/editor/BlockPasteShellDecorator.js\":\"399762c0bb2f7960\",\"/knowledge-medium/pr-preview/pr-1952/src/editor/atTrigger.js\":\"32e8945cb0ffff20\",\"/knowledge-medium/pr-preview/pr-1952/src/editor/autocomplete.js\":\"df48143f2b663d24\",\"/knowledge-medium/pr-preview/pr-1952/src/editor/codeMirrorExtensions.js\":\"6bb011c183378a07\",\"/knowledge-medium/pr-preview/pr-1952/src/editor/contentFlush.js\":\"959994ff47d7d45e\",\"/knowledge-medium/pr-preview/pr-1952/src/editor/defaultInteractions.js\":\"b3063dba949b6022\",\"/knowledge-medium/pr-preview/pr-1952/src/editor/editSettleSignal.js\":\"81936002db6d6a70\",\"/knowledge-medium/pr-preview/pr-1952/src/editor/insertImage.js\":\"2d4d7088867cdccf\",\"/knowledge-medium/pr-preview/pr-1952/src/editor/referenceCompletionRange.js\":\"347acd8d3a01a0cb\",\"/knowledge-medium/pr-preview/pr-1952/src/editor/referenceTargetTypes.js\":\"179c59e1007502fb\",\"/knowledge-medium/pr-preview/pr-1952/src/editor/syntaxContext.js\":\"7ab4690692185bf8\",\"/knowledge-medium/pr-preview/pr-1952/src/editor/triggerMatch.js\":\"464a27be4bbafa28\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/AppRuntimeProvider.js\":\"82c3141b78074493\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/BlockFocusShellDecorator.js\":\"5bf7bf14cf641efd\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/ExtensionRenderBoundary.js\":\"22b4c1bee5beba53\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/PanelContentRecovery.js\":\"1121a5915c695a1a\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/apiCatalog.js\":\"01754db52e395ab8\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/appRuntimeController.js\":\"695145d2cb442cbe\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/approveExtensionHere.js\":\"64e1425664e49de9\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/armedCutAppMount.js\":\"c99d8559064420ea\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/batchableKeyedStore.js\":\"a34978e1de9434dc\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/blockInteraction.js\":\"6dada01cbf1c1250\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/blockSelectionAction.js\":\"94b30ad9dfbe876b\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/buildApprovalRecord.js\":\"10e8abbd9ab3cb64\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/compileExtensionModule.js\":\"e5e2d779fb299097\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/compiledModuleCache.js\":\"2427f211a87d891a\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/continuousGestures.js\":\"7f4206e912416bc3\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/core.js\":\"5082fedb7084c155\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/defaultRenderers.js\":\"9f565556286d9c5f\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/definitionFanoutAppMount.js\":\"25cbc1c205d07488\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/dialogAppMount.js\":\"41c758cc6f7e764d\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/dynamicExtensionSeeds.js\":\"fd8d413de52662b2\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/dynamicExtensions.js\":\"f36e1a4f81184500\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/exampleExtensions.js\":\"f13300c1ea241efd\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/extensionApprovalStatus.js\":\"882524133c2734f1\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/extensionImportPolicy.js\":\"b57a58efe35036bc\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/extensionLoadErrorToast.js\":\"bb7bb413b7b99746\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/extensionLoadErrors.js\":\"17819719ad2f11ef\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/extensionLookup.js\":\"210e9978cd79e00d\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/extensionToggles.js\":\"4a7a822521505e7b\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/extensionUtilitiesCss.js\":\"83378c7c8689c657\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/kernelPageDeletionGuard.js\":\"10ac936cf43e2287\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/liveRuntime.js\":\"ba4ef2598649c297\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/normalizeExtensionSource.js\":\"17e13d118e3ba35a\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/openExtensionsSettings.js\":\"7dcd9d210a408604\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/overridesCache.js\":\"443f8cd2b6ca5f23\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/pluginIds.js\":\"36a664969355d437\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/processorRejectionToast.js\":\"e308872d0dd7a5f6\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/runtimeActions.js\":\"06101e7d72fd5728\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/runtimeContext.js\":\"cf965263aed4870a\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/staticAppExtensions.js\":\"c6f69fecffea1626\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/staticDataExtensions.js\":\"4fca5f1349ad8da7\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/toastAppMount.js\":\"9c916bfb67de5c1a\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/transpileExtension.js\":\"86862f890b024c95\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/useOverrides.js\":\"a62d78d11c75d338\",\"/knowledge-medium/pr-preview/pr-1952/src/extensions/useShortcutSurfaceActivations.js\":\"200771ca44ffbdd5\",\"/knowledge-medium/pr-preview/pr-1952/src/facets/discoverToggleTree.js\":\"68d0a6e5f525db55\",\"/knowledge-medium/pr-preview/pr-1952/src/facets/facet.js\":\"111f9907a269d197\",\"/knowledge-medium/pr-preview/pr-1952/src/facets/resolveAppRuntime.js\":\"a971480bfbf13176\",\"/knowledge-medium/pr-preview/pr-1952/src/facets/runtimeEvents.js\":\"e003f61b5fd3a5f3\",\"/knowledge-medium/pr-preview/pr-1952/src/facets/togglable.js\":\"ce0d08bdeb4d5a94\",\"/knowledge-medium/pr-preview/pr-1952/src/facets/variantFacet.js\":\"ed09dbabd3492b73\",\"/knowledge-medium/pr-preview/pr-1952/src/facets/verbFacet.js\":\"eeea9d64e4669bb5\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/block.js\":\"82f886aada017842\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/focusedChild.js\":\"825c1cf100a9ba01\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/propertySchemas.js\":\"d8555b7792ce2abd\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/typeRegistry.js\":\"76c3e085a7eaf4fa\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/useAncestorCrumbs.js\":\"b272c077288cd48b\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/useAutocompleteListbox.js\":\"f20d8d365ceb3592\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/useDebouncedSearch.js\":\"3d150d1d42cabd5c\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/useDebouncedValue.js\":\"967e5adc19b211d1\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/useFacetValue.js\":\"75d8d5545e96570c\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/useIsFocalRender.js\":\"4a97bcde8b068bb1\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/useIsReadOnly.js\":\"f1b84155bb5173af\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/useMaterializeBacklog.js\":\"3d71748f2101d616\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/useMinuteClock.js\":\"d27d400a89c20d65\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/usePanelLayoutProjection.js\":\"1311fa5d5a1b56a0\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/usePendingInvitations.js\":\"ef32fc3f759daebb\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/useRendererRegistry.js\":\"2c3d51fd0d1b388b\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/useRetainedFieldRows.js\":\"47a656eea3439eb8\",\"/knowledge-medium/pr-preview/pr-1952/src/hooks/useWorkspaces.js\":\"92538919d98fd073\",\"/knowledge-medium/pr-preview/pr-1952/src/lib/utils.js\":\"aa9628d6371a430a\",\"/knowledge-medium/pr-preview/pr-1952/src/main.js\":\"51e1ea9170a71d68\",\"/knowledge-medium/pr-preview/pr-1952/src/markdown/MarkdownImage.js\":\"34db6c007935e4f1\",\"/knowledge-medium/pr-preview/pr-1952/src/markdown/blockSeparators.js\":\"555bc9b818fc16e4\",\"/knowledge-medium/pr-preview/pr-1952/src/markdown/context.js\":\"7b0e3895fc9f1851\",\"/knowledge-medium/pr-preview/pr-1952/src/markdown/defaultMarkdownExtension.js\":\"a0b336a32feaf17c\",\"/knowledge-medium/pr-preview/pr-1952/src/markdown/extensions.js\":\"518168c43e9f56e6\",\"/knowledge-medium/pr-preview/pr-1952/src/markdown/renderMarkdownHtml.js\":\"42b813f02ed50e7b\",\"/knowledge-medium/pr-preview/pr-1952/src/minimal-editor.js\":\"b4919eb3f2fa2152\",\"/knowledge-medium/pr-preview/pr-1952/src/paste/armedCut.js\":\"99307a3a7c7fc832\",\"/knowledge-medium/pr-preview/pr-1952/src/paste/captureMediaVerb.js\":\"256b3cfcf71dd846\",\"/knowledge-medium/pr-preview/pr-1952/src/paste/clipboard.js\":\"8f0e7dab4bd14248\",\"/knowledge-medium/pr-preview/pr-1952/src/paste/decision.js\":\"bd87bf26c1eb1444\",\"/knowledge-medium/pr-preview/pr-1952/src/paste/operations.js\":\"a5c4a2aa29edb3e7\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/account-header/AccountHeaderItem.js\":\"4ab8f935270e64f2\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/account-header/index.js\":\"ba05f1186ebd2765\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"ae0ca6fc31b29454\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-dispatch-companion/askAgent.js\":\"f821a131426fbf2f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-dispatch-companion/askedStore.js\":\"04ddf904bd293cc3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"587aee4e3881be18\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-dispatch-companion/chipState.js\":\"8b13d0b140d5b603\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-dispatch-companion/dataExtension.js\":\"54552a5048d7cfaa\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-dispatch-companion/index.js\":\"4b08f3eabb594e76\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"ec87f7fb4ea17af7\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-dispatch-companion/retryAgent.js\":\"96f2f7d230dc00ef\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-dispatch-companion/schema.js\":\"b91373045af3ec8f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/AgentTokensDialog.js\":\"8f3ba975a566d472\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/BridgePairingDialog.js\":\"9a9350845722d8b1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/addMedia.js\":\"650952dabb52a4f6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/agentViews/backlinks.js\":\"ade928426ef7c0a3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/agentViews/block.js\":\"9ec5102ef3793933\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/agentViews/context.js\":\"6555dd2a7786eb14\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/agentViews/displayIds.js\":\"76ba282ccd4bcd18\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/agentViews/index.js\":\"b3c8ced4b7e3bcb5\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/agentViews/outline.js\":\"5e3f09678abc7286\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/agentViews/properties.js\":\"566140eb66855fe0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/agentViews/refs.js\":\"57eef521712289f0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"600ce7af59b773b0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/agentViews/search.js\":\"06c3295a33d7053c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/agentViews/shared.js\":\"08a527b404ba5237\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"d6085960754cacf5\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/agentViews/text.js\":\"76659c1673de830b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/agentWrites.js\":\"d7fbebb4ef2f4e20\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/authoringCatalog.js\":\"66e914c891bf407c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/blockRefTargets.js\":\"586005226cc114c2\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/bridge.js\":\"20dbfb0650e5d0fe\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/bridgeLoop.js\":\"715dbb7a84fcf8ac\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/changeHistory.js\":\"5f606e4ad1422ce4\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/commands.js\":\"a1ed175ec700d8ed\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/commentsCommands.js\":\"cef6e8de192c2192\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/dataExtension.js\":\"a2826c7bad7c6a2c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/dataModelGuide.js\":\"86847b3cbb12c98e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/dayPropertyInputs.js\":\"095c1453cfe5ebc0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/describeRuntime.js\":\"4040f0ea76c30130\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/extensionLint.js\":\"343e9269f6272e0a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/grainAudit.js\":\"7cf1d1ed18c9b3a3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/healthCommand.js\":\"0704ac52256b7fcb\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/index.js\":\"fa986d0b911da687\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/presetIdentity.js\":\"11d62fd2f8cafb4f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"37a0c618550ed62f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/readMedia.js\":\"f37f4d0569e96302\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/schema.js\":\"b4b63062128a4817\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/serialization.js\":\"dd240fd06d540992\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/targets.js\":\"a5e3423f3ac55e63\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/tokens.js\":\"fabfc66ca0fdd94e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/watchEvents.js\":\"d09812279964c262\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/workspaceGuard.js\":\"695d7d2cc4b25af0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/agent-runtime/writeCommands.js\":\"e0e3c6fc5a3e9b59\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/alias/AliasCollisionToast.js\":\"80baacc2a335dc25\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/alias/DuplicateNameBanner.js\":\"f958aa36da08a742\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/alias/collisionMerge.js\":\"f8f5720658b58728\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/alias/dataExtension.js\":\"3fdce3fa32e81055\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/alias/index.js\":\"59ec6b642077b39b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/alias/mergeCollisionAction.js\":\"6499ca7649ae51ae\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/alias/pageStyling.js\":\"b15e64a7e58323d7\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/alias/rejectionToast.js\":\"a9954724cfe63e8e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/alias/syncProcessor.js\":\"96c6c34cfe727158\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/actions.js\":\"a9ae2fb3780aa3c5\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/addComment.js\":\"3822f2872f5a0cea\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/anchor.js\":\"fe71883bf55722b3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/anchorState.js\":\"e367128ed164b33f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/commentCard.js\":\"f7dacdb78e497457\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/commentLinks.js\":\"8e7d810dc86ec37b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/commentMoveActions.js\":\"db60bfb6e8e35050\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/commentTargetPicker.js\":\"b6363f4f34981cfd\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/confirmThreadDeletion.js\":\"89a93bb01733c555\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/container.js\":\"fd56ef7ff5cc483d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/dataExtension.js\":\"730f420f0ca1d06d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/deleteComment.js\":\"a79d173c486f3c4f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/highlights.js\":\"937c22b3344ca7a2\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/index.js\":\"8e651a64c0b337bc\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/linkedCommentsPill.js\":\"21bdf1aa2ea2c79f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/margin.js\":\"58f4ab47ef45f8a9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/marginAnchorLinks.js\":\"ac9d234ec28e4772\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/marginSchema.js\":\"de367b4440b128dd\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/newComment.js\":\"e7a9d67b9be421e5\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/placement.js\":\"f6eafcc6f2971777\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/queries.js\":\"44e2a5543e923406\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/quotePosition.js\":\"949dac3c1b423b79\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/quotedIn.js\":\"789bfaf246228453\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/quotedRange.js\":\"ad76cf05eb17a543\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/rangeRefs.js\":\"c2e75ddc4be4f1b0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/readHighlights.js\":\"d1696530f57eb3c5\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/readSelection.js\":\"a19cb2d8cbb50ed1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/readSelectionUi.js\":\"c5c4e2354e841eb6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/reanchor.js\":\"f5af71a2f267385e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/schema.js\":\"0145cb7e5410faaf\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/scope.js\":\"1c64996ee358d172\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/scopeThreads.js\":\"11543ca451730c74\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/splitRetarget.js\":\"4b4979d1d8ae81ed\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/suggestionCard.js\":\"cc2d1474bb6feaa1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/suggestions.js\":\"693d039d635a43c3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/summaries.js\":\"b9cace2f33009a99\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/summaryBatch.js\":\"bb9579df982f223c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/surface.js\":\"45de6c417ac3bd14\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/threadNavigation.js\":\"6fb089868ce1f157\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/threads.js\":\"6a0d88cb623ddd19\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/ui.js\":\"08893414800ea0d6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/annotations/uiStore.js\":\"7d3151aee8ae70e0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/app-intents/appIntents.js\":\"4935ec6fd155caad\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/app-intents/index.js\":\"5928a4575eb44419\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/app-update-prompt/index.js\":\"337672527d3d2144\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/app-update-prompt/status.js\":\"5e72a02aebb8f7ce\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"cdba19beee2cc389\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/MediaBlockRenderer.js\":\"b13831719ce68280\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/MediaDownLaneReplicator.js\":\"3b810fdd9dadfbf0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/MediaUploadReconciler.js\":\"efb3dfc816b5325b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/assetDownLane.js\":\"8162587dbc017d3f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/assetResolver.js\":\"16294ec09476d06a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/assetUpload.js\":\"4a6d41e4fb4b6697\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/attachmentCleanerIO.js\":\"d78f0b57611661d5\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/audit/supabaseAuditIO.js\":\"08255e687ae2a176\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/blobStore.js\":\"4127321f645c138f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/browserMedia.js\":\"be6ede6cd7e10dd6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/byteStore.js\":\"6d5bf472d7244a9d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/cleanerIO.js\":\"cf758be4c8829d92\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/cleanupAttachments.js\":\"fd0fc512b76c0e6a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/dataExtension.js\":\"26792b2cfce1f280\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/downLane.js\":\"e4f2cff5c240dafa\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/index.js\":\"ec66d7e97d9f43a4\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/insertImageContribution.js\":\"40e08aac837935db\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/laneArming.js\":\"18937f1de763cc58\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/laneLock.js\":\"b6cfd301ae0b4ed5\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/mediaBlock.js\":\"69b7ceb65fd5f1e9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/mediaCapture.js\":\"40f4d08cc5f27c77\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/mediaLanes.js\":\"70bb2a6b27da529d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/mediaViewers.js\":\"9fffbb014510defd\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/mediaViewersFacet.js\":\"a5f78928f88217ea\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/pasteCapture.js\":\"19ac851f56173595\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/resolver.js\":\"a4f1474b4c1d650f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/retryUploadsAction.js\":\"fdd42878ea2547f1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/storagePaths.js\":\"51559ea0f951de54\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/uploadDrain.js\":\"221d4d92643f0f39\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/uploadLaneStatus.js\":\"92c10bd809bb1c49\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/uploadReconcile.js\":\"e14ad6b3ec09a639\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/uploadRecovery.js\":\"6c47ca51d2e3c5e2\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/uploadStore.js\":\"393ffba4837f8c85\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/attachments/useAssetObjectUrl.js\":\"173b75f04fce906a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"a66a1e8e9320ef0e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks-view/BacklinksViewSection.js\":\"6501c38f4a88bae4\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks-view/facet.js\":\"9066a1f475ccc1af\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks-view/index.js\":\"d68820dfa5098d94\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks-view/prop.js\":\"8c657340877afcb9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/BacklinkFilters.js\":\"ac2692d90a7c6e45\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"1caddae81064d2f4\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/BlockEntry.js\":\"0262517e942d8405\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/LinkedReferences.js\":\"b2c4b4c2750a13b6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"2974e3428e3977a8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/dailyNoteDefaults.js\":\"ee5749c3a2a2f64f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/dataExtension.js\":\"b5cb48adc0fba6ab\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/edgeExclusions.js\":\"80223c132fe652b1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/filterProperty.js\":\"6adac8832b34f390\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/index.js\":\"108b77f156d84286\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"5d28b22784654019\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/inline-counts/applies.js\":\"d782ac5f45759fbe\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/inline-counts/countQuery.js\":\"eff8af94106374f2\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/inline-counts/expansionStore.js\":\"3114389e3464c313\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/inline-counts/index.js\":\"0e1847b7a381d4d3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"03b79db4174d4eea\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/presentationInvalidation.js\":\"587ef0ffacaec06c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/propertyEditorOverride.js\":\"102f0bf8a7e9cfd5\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/propertyFilter.js\":\"ff670aaf2c077d74\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/query.js\":\"6c16dd388f3d120d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/resolveFilter.js\":\"73beccb9938781b3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/sourceBatch.js\":\"b5a51d664341444b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/sources.js\":\"07d15cbc51604f82\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/useBacklinks.js\":\"6ba789fd4915a64b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"1eb0360098615f0b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/birthday/BirthdayCelebration.js\":\"a421891a759efd26\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/birthday/BirthdayOverlay.js\":\"a6d62ffcaf7640c8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/birthday/gate.js\":\"a894b540a2d041be\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/birthday/index.js\":\"3f978adb2a166041\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/birthday/wolfTheme.js\":\"8c5bd13a32ca00ea\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-drag/BlockDragLayer.js\":\"0cdbac792d2e09eb\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-drag/dragController.js\":\"93a2887279627557\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-drag/dropTarget.js\":\"09d0915b55e7f4a6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-drag/index.js\":\"62427b03730fcaf2\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-drag/projection.js\":\"852e8a96d58df664\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-info/BlockMetaCard.js\":\"a5b57228b9d176cf\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-info/index.js\":\"4c8b907ab14172a3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-tagging/AddTagDialog.js\":\"330f7b3115f89c44\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"bf36d476c3187215\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-tagging/TagNameIssueHint.js\":\"dce335ade3edb700\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-tagging/addTagAction.js\":\"f20eac5ca83d5d26\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-tagging/appendTag.js\":\"985355681e585e23\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-tagging/config.js\":\"d5e083f7ef6ae9e3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-tagging/dataExtension.js\":\"eb1f25057bb452b3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-tagging/index.js\":\"2ec31f8e7c509653\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/block-tagging/propertyEditorOverride.js\":\"d41215222e825c89\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/breadcrumbs/BreadcrumbList.js\":\"e6984a4040ce2a2e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"e2a9036bcf8e46ee\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/breadcrumbs/Breadcrumbs.js\":\"0640547c88808ba9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"5d09d6faa63dc6b2\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"08e2d414a3085f84\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/breadcrumbs/index.js\":\"219548cc7d12ce4e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"6e70fbee9f79f547\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/character-counter/CharacterCountItem.js\":\"ba5412e8cfe93276\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/character-counter/ProfilePropertyEditor.js\":\"be5ae2eb6e86a924\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/character-counter/actions.js\":\"b73d9bd153ee8be9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/character-counter/blockType.js\":\"88bcd95be5b6baf8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/character-counter/charCount.js\":\"1c5877be1541b051\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/character-counter/dataExtension.js\":\"d306720079f80fc8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/character-counter/index.js\":\"31f9635c13fa80ef\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/character-counter/profiles.js\":\"eedb04a363238df3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/character-counter/properties.js\":\"a717555f678b16e9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/character-counter/subtree.js\":\"1683f9b5252e1f05\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/character-counter/textCounts.js\":\"6914beb1a859cfd0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/colemak-keybindings/index.js\":\"9503319738dcf5b2\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/command-palette/CommandPalette.js\":\"b9486b4e14c04efe\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/command-palette/HeaderItem.js\":\"7fb5429d007c5615\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/command-palette/context.js\":\"8f6e3b7a3ecae556\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/command-palette/index.js\":\"817e8a5104ef20ab\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/command-palette/selection.js\":\"0b1b0df1bd90c72e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/command-palette/toggleStore.js\":\"93bd522f9489b8c4\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/command-palette/useCommandPaletteActions.js\":\"2c69460f5b38fa26\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/contributors/ContributorBadges.js\":\"85b63a07105f35ab\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/contributors/ProfilePicture.js\":\"4f54ffff6868fe65\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/contributors/author.js\":\"a101559984abe85c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/contributors/codeMirrorExtensions.js\":\"7eacfe4cdd2eb68d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/contributors/dataExtension.js\":\"89289c04601159db\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/contributors/index.js\":\"7b76b4cb8dd67a2a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/contributors/mentionAutocomplete.js\":\"4a9cf47553f9f00a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/contributors/processor.js\":\"5f541113fa0d5b19\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/contributors/profiles.js\":\"36139cfa0ba1fd8a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/contributors/queries.js\":\"4c6d040f0984073f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/contributors/schema.js\":\"26cc7025b2dc8852\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/contributors/useCommentAuthor.js\":\"84a5256c3b0dfc20\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"3556c41695018372\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/cursor-follows-scroll/followOrigin.js\":\"ee432e84c543ebd2\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/cursor-follows-scroll/index.js\":\"ee2918426b7a0587\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"69b65ca0f343d00b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"73e557bcedce3f03\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/CalendarGrid.js\":\"c41eba36299f9daf\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/DailyNotePicker.js\":\"08c66f97b7bc07ad\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"08b7f536cbcee073\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/DateNavDecorator.js\":\"8eff7ec8d43508c0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/DateScrubOverlay.js\":\"03073a09baeb454d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/DayPropertyControl.js\":\"a87437ce3591cccb\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/DayValueReferenceControl.js\":\"c0a4a5cb54e3500d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/HeaderItem.js\":\"8977136daef9e6a7\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/ReschedulePicker.js\":\"9ad1f740f3804ad1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/SpreadDatesDialog.js\":\"c2f31fdebab28394\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/actions.js\":\"3c89ff2c0634c7be\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/blockDateAdapter.js\":\"6ba9865b6a3d0f41\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/calendar.js\":\"2028e34b03b6f456\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/dailyNotes.js\":\"075a4c91a3829b41\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/dataExtension.js\":\"2e64ad180304cd72\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/dateScrubActions.js\":\"9d40cf0c6b318fb9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/dateScrubGesture.js\":\"6bc3dd0c055e6df2\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/dateScrubGestureActions.js\":\"12d1da32aaec9e0d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/dateScrubRecognizer.js\":\"8dd3d663fdc8a2fc\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/dayProperty.js\":\"e0c58dfb04b49edf\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"dee3dd96c6ac01a9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/deletionGuard.js\":\"3acffcd05369177a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/dueQuery.js\":\"0074cfbf2536f363\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/index.js\":\"bfe127ea9b2e9a31\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/landing.js\":\"4b0f8b287ba44534\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/localSchema.js\":\"e88e9f7e8bfb3421\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/referenceDateAdapter.js\":\"d30347f0ac7d9b52\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/rescheduleAction.js\":\"c938e5555155b267\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/schema.js\":\"068967f52824ccfb\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/spreadBlockDates.js\":\"e411386979b0aae0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/spreadDatesAction.js\":\"c2e10d833dd1ff7f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/today.js\":\"64f376eb95e4aefd\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"40b4e60134310cd4\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"803b54afe2aedcd4\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/data-integrity/audit.js\":\"846422fe8042d6ed\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/data-integrity/auditAction.js\":\"7bbf59f2703b8afe\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/data-integrity/auditRanges.js\":\"b49960c2ee08d0bc\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/data-integrity/diagnosticsSource.js\":\"10a964e427d0b8c9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/data-integrity/divergenceScan.js\":\"269afa749dcfc1ef\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/data-integrity/index.js\":\"7aed3fcd70247640\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/data-integrity/propertyChildrenChecks.js\":\"83dbcb732a0d962d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/data-integrity/referencesMirror.js\":\"38f6a443d8f53a1d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/data-integrity/rowJson.js\":\"b7fd877c72eb9e2a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/data-integrity/schedule.js\":\"38038a717923c2d8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/data-integrity/store.js\":\"d2f6939373c88b39\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-maintenance/action.js\":\"cbe022ccff2d1620\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-maintenance/index.js\":\"cc9964f307ca949b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-maintenance/plugin.js\":\"8a4ed996dabf8b83\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"587bc764758b1105\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-mirror/actions.js\":\"1522dc5fc727cb38\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-mirror/changeMarker.js\":\"d14cfca021163f68\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-mirror/diagnostics.js\":\"84d0161e94fe4ef0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-mirror/fileSystemAccess.js\":\"f0dee087107cbd44\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-mirror/filenames.js\":\"de34336b4a51d73a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-mirror/index.js\":\"3f4ba67f2f6938e7\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-mirror/mirror.js\":\"5f4abad835f82198\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-mirror/runLock.js\":\"e8b48bc762422858\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-mirror/runtimeHealth.js\":\"265906635fa17018\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-mirror/schedule.js\":\"0dcee0f76ab6d698\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/db-mirror/store.js\":\"96fcadb26c05ee92\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/default-themes/index.js\":\"96391b1e19705915\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/default-themes/themes.js\":\"3f1c1db676be7743\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/diagnostics/facet.js\":\"a895e40dc61b2e7f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/diagnostics/useDiagnostics.js\":\"7737246e0f2de027\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extension-prompts/dismissals.js\":\"343c334ddb434e81\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extension-prompts/index.js\":\"f4f781073a1933a9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extension-prompts/status.js\":\"24cef633b83d5e0c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extension-prompts/store.js\":\"8b8bafdc1dbd0582\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"80d857ee81852b47\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extensions-settings/ExtensionsSettings.js\":\"3258ad986db0b7bd\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extensions-settings/actions.js\":\"95f8eb876a6c9ab4\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extensions-settings/config.js\":\"54e3e16317beaeb8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extensions-settings/dataExtension.js\":\"6fbf5b95730c20e4\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extensions-settings/effect.js\":\"c491e27c41f43680\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extensions-settings/index.js\":\"97a7af33bd97eeac\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extensions-settings/propertyEditorOverride.js\":\"44b1fb55f7762c32\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extensions-settings/useToggleTree.js\":\"9cdab556d9d6241e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extract-type/ExtractTypeDialog.js\":\"8e80b8ce4a682cf8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"27f60dd14b60375d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extract-type/PropertyShapePicker.js\":\"c9498eaaa4552bf1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extract-type/action.js\":\"9e6e9c8be21c6810\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/extract-type/index.js\":\"daa31306c2ac5be9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/find-replace/FindReplaceDialog.js\":\"a0454c133c40c100\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/find-replace/HeaderItem.js\":\"c980975a9b60843e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/find-replace/dataExtension.js\":\"97ba22768594bee7\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/find-replace/index.js\":\"2c3890373b4cb4e3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/find-replace/search.js\":\"5b869cdc0339d0f8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/find-replace/toggleStore.js\":\"bfd0504b1af24757\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/LocationPropertyEditor.js\":\"56d8ec033dec8843\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/MapView.js\":\"e095da7fc51ebbc5\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/blockTypes.js\":\"fdada4d4bec16591\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/codeMirrorExtensions.js\":\"506f6a8edd1d9ddb\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/createOrFindPlace.js\":\"d14f795165b6ad01\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/currentLocation.js\":\"0f018c221c4b33ca\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/dataExtension.js\":\"dd61bbd1a292a5bd\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/geoContentDecorator.js\":\"bcf7c46ec88b92d0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/googlePlacesClient.js\":\"1bff17b5d2e60f03\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/index.js\":\"b37bb6370d73a85a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/locationsPage.js\":\"b9585f8e9c236347\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/mapViewport.js\":\"3e45202ddf3a708f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/pickCurrentLocation.js\":\"2a1b25b158c9e354\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/placeAutocomplete.js\":\"fa57a25f7b6065a2\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/placeNameCollision.js\":\"fdf0c7852bfb2c97\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/properties.js\":\"b3788eaf4be27dbc\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/propertyEditorOverrides.js\":\"526ccba4ec223780\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/query.js\":\"b1b3138efa27e439\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/geo/usePlaceSearch.js\":\"93589e0cc18ec977\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"e4c388bf5555ea20\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"23ba2f6ba1f1b805\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"9956b4d245fdfaac\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/grouped-backlinks/config.js\":\"9a6cbe745c2de263\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/grouped-backlinks/dataExtension.js\":\"fd0bd2228b8e5e7d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/grouped-backlinks/facet.js\":\"9a18f1be01681368\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/grouped-backlinks/grouping.js\":\"0eda49e9cba05f00\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/grouped-backlinks/index.js\":\"bf950c552aa03b79\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"150f7c3fed9679c4\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/grouped-backlinks/query.js\":\"075f9fe47a7c3c8f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/grouped-backlinks/resolveConfig.js\":\"70e2ca76dfde00ac\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"ab953bc9269b2525\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"d3eece1116ad34aa\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/html-document/HtmlDocumentContent.js\":\"ccb3c7a4bb3b0bdb\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/html-document/HtmlFrame.js\":\"9ae87ed36139e52b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/html-document/actions.js\":\"377fe68d2061bcdb\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/html-document/blockType.js\":\"1a3f73548c563d38\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/html-document/confirmRunScripts.js\":\"71f1a12290412dbc\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/html-document/dataExtension.js\":\"1d5f60c980ef2995\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/html-document/frameAnnotations.js\":\"841d3ad05407d828\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/html-document/frameDocument.js\":\"aa4024ff3f16e891\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/html-document/frameTheme.js\":\"390488e16924075a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/html-document/index.js\":\"1587c3dca70535e1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/html-document/scriptConsent.js\":\"b254c5bef5ece8cd\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/html-document/sourceMap.js\":\"a64662a695a033f2\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/html-document/useDocumentScripts.js\":\"bbf410564b1deb5e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/interaction-metrics/index.js\":\"640404209a63da64\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/interaction-metrics/record.js\":\"e4540bb3fe857be1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/interaction-metrics/recordStore.js\":\"05823e5b6582565c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/interaction-metrics/responsiveness.js\":\"6704a6b0abd3ab01\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/interaction-metrics/schedule.js\":\"c1e65744cd2d8280\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/interaction-metrics/sessionContext.js\":\"8f4b9730bad20250\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"4ab049e678527c99\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"540de4515aa89d07\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/keybindings-settings/actions.js\":\"a9d3c9991495719d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/keybindings-settings/config.js\":\"346df42518ce4149\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/keybindings-settings/dataExtension.js\":\"ab979a4061a6eae0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/keybindings-settings/effect.js\":\"0a0abc8294bb5765\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/keybindings-settings/index.js\":\"cdbb21add8648a85\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/keybindings-settings/keyCapture.js\":\"e428f5f00ad82520\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/keybindings-settings/overrideStore.js\":\"eaf49bcb4a37ff35\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"9a953eea50f97e68\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/left-sidebar/HeaderItem.js\":\"7acf787c4038bb9b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/left-sidebar/LeftSidebar.js\":\"2dfe2024a06b7285\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/left-sidebar/actions.js\":\"23a312e546fb1168\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/left-sidebar/facet.js\":\"9dd0e3e059cde09a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/left-sidebar/index.js\":\"a568cdf8be24aac9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/left-sidebar/shortcuts.js\":\"9fdb2f8b26a39429\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/left-sidebar/toggleStore.js\":\"97529edc7c8281db\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/merge-blocks/MergePicker.js\":\"98f24a3c3ac8451c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/merge-blocks/index.js\":\"26488a099f8687b8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/merge-blocks/mergeAction.js\":\"2eda6dcf01f46a45\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/merge-blocks/strategy.js\":\"9d17fd255ed96a24\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/mobile-bottom-nav/Button.js\":\"fe8b754b9ad4af8d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"0e0a2dd3abf3d880\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/mobile-bottom-nav/defaultItems.js\":\"e3f1b2cf62c8aa90\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/mobile-bottom-nav/facet.js\":\"768a9ed9377c23cc\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/mobile-bottom-nav/index.js\":\"4be98f93b35f37e3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"7ec875e015998462\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/mobile-keyboard-toolbar/actions.js\":\"232ff51a8b6de392\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"d0352354961eea14\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/mobile-keyboard-toolbar/facet.js\":\"48bab12e2b418c60\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/mobile-keyboard-toolbar/index.js\":\"6a919dcdb1a0abdf\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/move-blocks/MoveDestinationPicker.js\":\"cf332dffbc5df3d1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/move-blocks/blockSubtreeMembership.js\":\"90141630fcc9105f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/move-blocks/contextMenuItem.js\":\"a371cd5e764f9af2\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/move-blocks/index.js\":\"3483e3781fa0ceb1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/move-blocks/moveAction.js\":\"f72e19409ba78172\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/move-blocks/moveBlocks.js\":\"eea371b9e3f01774\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/move-blocks/selectionAfterMove.js\":\"7979698c0510ec34\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/onboarding/TutorialBanner.js\":\"e09ca1c7d97f3b26\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/onboarding/action.js\":\"5f885bde6e9a485b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/onboarding/bannerDismissal.js\":\"2d5b7f3849170490\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/onboarding/documents/cheatSheet.js\":\"0091b9eb2a8ed01e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/onboarding/index.js\":\"ae8be52e8fa5a7d8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/onboarding/keys.js\":\"5b7212266a25dc78\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/onboarding/landing.js\":\"9e0f0ba37451761d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/onboarding/outline.js\":\"267867bf33c621cd\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/onboarding/seed.js\":\"8f3889a9f1958690\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/perf-monitor/PerfTrendDialog.js\":\"55b6ac217d0df311\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/perf-monitor/analyze.js\":\"50a0d9652cf33fdd\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/perf-monitor/diagnosticsSource.js\":\"572aba877b5ee628\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/perf-monitor/index.js\":\"491956cdc7c06f1d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/perf-monitor/load.js\":\"d6ef7ec0aa575e09\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/perf-monitor/monitorRun.js\":\"983a037812e7cf37\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/perf-monitor/schedule.js\":\"b6bd9205568c36f1\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/perf-monitor/series.js\":\"9e8c0537a0ccf774\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/perf-monitor/store.js\":\"1ce680b88830e535\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/perf-monitor/trendAction.js\":\"794a1e0232c7456f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/perf-monitor/verdict.js\":\"fa9f768e72f76594\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/plain-outliner/clickToEditAction.js\":\"9f0b61315f3c03f0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/plain-outliner/index.js\":\"8823c928d92adf75\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/plain-outliner/interactions.js\":\"88d4a3fe8dea9dbe\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"8b54884f31a484b5\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/properties-migration/MigrationGate.js\":\"3c746e405aeaf08b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/properties-migration/MigrationGateDialog.js\":\"7ecb9b061c366061\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/properties-migration/action.js\":\"a3a7beee09d10213\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/properties-migration/index.js\":\"0eb83b2b2702da21\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/properties-migration/localRunMessage.js\":\"4c0ac4d1e0136777\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/properties-migration/plugin.js\":\"2567a5bd03bbcad3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/properties-migration/progressReport.js\":\"6b1805c68709562c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/properties-migration/sweepProgress.js\":\"86b037a18c21fc7f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/property-rows/FieldRowRenderer.js\":\"12511e60cb88fb74\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/property-rows/ValueRowRenderer.js\":\"b01dbc41dfd6d686\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/property-rows/actions.js\":\"e1c48792d3a979b2\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/property-rows/autocomplete.js\":\"7d24bf56395da2bd\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/property-rows/fieldRow.js\":\"60f60ac544b190b3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/property-rows/index.js\":\"8418d4e360171e22\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/property-rows/referenceWarning.js\":\"2e369fc825d45e91\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/property-rows/valueAutocomplete.js\":\"e2e279673aa09472\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/property-rows/valueSchema.js\":\"e898a8fd157619d2\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/quick-find/HeaderItem.js\":\"f1972250305a3e01\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/quick-find/QuickFind.js\":\"c9ce70873365588f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/quick-find/index.js\":\"984f580ef2b99c23\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/quick-find/recents.js\":\"7e0591b9b0a2c6ad\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/quick-find/resultItems.js\":\"861b5b6db56041e4\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/quick-find/selection.js\":\"03569df7b10b91f9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/quick-find/toggleStore.js\":\"13d371e60c26bc3e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/recents/HeaderItem.js\":\"3cdb7439baab3253\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/recents/RecentsPageBlockRenderer.js\":\"83d5917ce4a00d9f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/recents/grouping.js\":\"a56894302baa5030\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/recents/index.js\":\"98b71e8a81b908be\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/recents/target.js\":\"b92d82ba7e9fc225\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/codeMirrorExtensions.js\":\"6838cf37418c83fd\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/contentPrefill.js\":\"dc382ebcd4ec0409\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/dataExtension.js\":\"ef903a284320f5ff\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/index.js\":\"2185dfec7f3c68cb\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"fa89e216fe12f3d0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/invalidation.js\":\"485ef3dce12d59d3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/localSchema.js\":\"10f9622cb08edd28\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/markdown/blockrefs/index.js\":\"f7d47a17f3ca8b61\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"3b76f9e167259039\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/markdown/index.js\":\"2297f4807a30ae54\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/markdown/referenceNode.js\":\"a1f5618e50eabed7\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/markdown/remark-reference-occurrences.js\":\"9fa234e076116435\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"470d657bf9237412\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/markdown/wikilinks/index.js\":\"e7217f0e316e3373\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"1b887be084b7a5de\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"ce0d4193c9281e49\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/mergeRetargetProcessor.js\":\"6fff7e0af46742ac\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/parseFence.js\":\"f793aaae2886b42d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/referenceParser.js\":\"d0380540e5c5a328\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/referenceProjection.js\":\"be9d73a4ed3efb9f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/referencesProcessor.js\":\"2a06801b31e1ce47\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/renameProcessor.js\":\"bfa21fd604398a92\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/references/spanReplacement.js\":\"280aa1ede1b24f69\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/rich-paste/htmlToOutline.js\":\"8d5db16c3aa2d3c8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/rich-paste/index.js\":\"6e30bfa19cbbd417\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/rich-paste/normalizeClipboardDom.js\":\"037bbc0b7406cdf8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/rich-paste/pasteDecision.js\":\"775fa6a5f49802c7\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/action.js\":\"48aa16f9ec82c56e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/blockIds.js\":\"65e480754d192a5f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/content.js\":\"36b5db23d774e008\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/effect.js\":\"a33e7049492240c8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/ids.js\":\"3052ceddbdba04d3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/import.js\":\"c6341fa5d60f9ff6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/index.js\":\"22de221f1a7cd7a7\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/plan.js\":\"de5e86713e9a3eaf\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/plugin.js\":\"d0b34fc0da3203f5\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/promotion.js\":\"da56819b5b97c480\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/properties.js\":\"5a1282e2c5e31b1f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/references.js\":\"f94e7b233eff2c78\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/report.js\":\"cd0392bcea80cd13\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/roamMemo.js\":\"7c7cd517af93c03b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/runtime.js\":\"14dbde6b2810481b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/schemaReconciliation.js\":\"84705d7a9d5edaa6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/srsMarkers.js\":\"ac39836eff8c8511\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/todo.js\":\"dd3e3b1f13afbabc\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/typeCandidates.js\":\"aafb5dac818a3e8c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/roam-import/types.js\":\"b745ab563a6bad90\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/search-health/index.js\":\"7096bda975fc6ddf\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/search-health/store.js\":\"26b3855c8d455390\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/shortcut-help/HeaderItem.js\":\"df446fc2844eb819\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"d83f648a186b0102\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/shortcut-help/index.js\":\"19033e00f40db537\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/shortcut-help/model.js\":\"1090c395b25bd3e8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/shortcut-help/toggleStore.js\":\"1e3dc36e10ca9d5f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/shortcut-help/useKeyInspector.js\":\"5b1e80d9a3cf64dc\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"e6f5f29d05602079\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/spatial-navigation/ShellDecorator.js\":\"4af9cba2a5785f51\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/spatial-navigation/actions.js\":\"3156d7bc1c859c16\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/spatial-navigation/exclusionsFacet.js\":\"36afdd8c5af176be\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/spatial-navigation/index.js\":\"0d6d9738ac07c03c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/spatial-navigation/shell.js\":\"9b7689f86da5f886\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/spatial-navigation/surface.js\":\"c771fae414ab039f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/spatial-navigation/walker.js\":\"b60aed151f868c25\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-rescheduling/RescheduleToast.js\":\"10fdee991336c466\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-rescheduling/dataExtension.js\":\"dd634faf69bf793e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-rescheduling/index.js\":\"0370dd20dc0e41d4\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-rescheduling/indicator.js\":\"60b28e400951302e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-rescheduling/moveSrsState.js\":\"6f2e92d8083162e3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"8d5343df492dbf96\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-rescheduling/scheduler.js\":\"86a84154b678a1b0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-rescheduling/schema.js\":\"827cb5a3c0b6687c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"e6660ec2cbe6a291\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-rescheduling/srsClipboard.js\":\"581aa68fd30932e0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"27906c891d2f173b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/DailyNoteReviewHint.js\":\"8c7b82c5944d9d84\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/DeckPicker.js\":\"c3658a235fe9d61d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/ReviewControls.js\":\"356ecb02e2a570a8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/ReviewDeckRenderer.js\":\"4397c3467381100c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/ReviewSession.js\":\"7c30bc81c4695946\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/actions.js\":\"fa04a336d38c2006\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/archive.js\":\"14259bab2ca74ff2\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/dataExtension.js\":\"d331c04fd11fafbb\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/deck.js\":\"1afa60df23e4c42b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/dueQuery.js\":\"a20ff73e231b431f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/gradeDecision.js\":\"32cb7536c0a4f300\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/index.js\":\"68d67e8b1b23ce80\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/keyHints.js\":\"cf80467b1ce37824\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/reviewCardLayout.js\":\"46c72ccfe7ba990b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/reviewProgress.js\":\"9a8ceb288ce3c412\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/schema.js\":\"2ebeaf8abdc616ea\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/srs-review/useDueCards.js\":\"07d18c6c6a010538\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/startup-metrics/index.js\":\"3b47d9fea99e3f2f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/startup-metrics/record.js\":\"e1e6365a36fd60a3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/storage-persistence/index.js\":\"c1b12aca852509d0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/storage-persistence/persistenceStatus.js\":\"816cb4aa797cd082\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/storage-persistence/requestAction.js\":\"e4348e14f5d5bf3b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/supertags/TypeChipsDecorator.js\":\"8f7aafa60e443a2a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/supertags/codeMirrorExtensions.js\":\"f99f6bbce3f6183d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/supertags/index.js\":\"9f398399689d9c06\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/supertags/typeAutocomplete.js\":\"61fdd4525d57040e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"e7e8b72ae60ed827\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/swipe-quick-actions/actions.js\":\"0c36782d067c2dfb\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/swipe-quick-actions/anchor.js\":\"b962b2165083704e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/swipe-quick-actions/events.js\":\"e452941be97466ce\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/swipe-quick-actions/gestureActions.js\":\"e32252e4cf8eae83\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/swipe-quick-actions/index.js\":\"cb7f98cb074d9ad7\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"bc4023677e12905f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/sync-metrics/collect.js\":\"d2bf516519bf5819\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/sync-metrics/index.js\":\"e96964d48441c2bf\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/sync-metrics/record.js\":\"f688e69a0f75ffc9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/system-status/RejectionDialog.js\":\"f8045362545d6c0e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/system-status/SystemStatusHeaderItem.js\":\"5aa47a9ecf94970e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/system-status/index.js\":\"96dfdf3a601083ca\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/system-status/model.js\":\"1108a7795c3df899\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/system-status/queueCounts.js\":\"576d50e9dce5e441\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/system-status/rejectedHelpers.js\":\"c303bc3591adb203\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/system-status/rematerializeAction.js\":\"4a5a5045a0fbd99a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/system-status/useHysteresis.js\":\"859db2cca3e4fcfd\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/ColumnHeaders.js\":\"016dae4eb617827c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/QueryUi.js\":\"b65ec73c2232a04f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/TableLayout.js\":\"b0e550e96a625784\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/actions.js\":\"c436ab52c5d3190d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/cellEdits.js\":\"49f9d2003a92170e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/childrenViews.js\":\"c8f001cd8f64d63a\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/columns.js\":\"f6ca3fcb60bd5907\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/controller.js\":\"443a5954fec17544\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/convert.js\":\"36bcbb3eee470bf9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/dataExtension.js\":\"c7d8dd177e8061fc\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/index.js\":\"1ce2cc08eb1d98b7\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/keys.js\":\"bc617d4d10e50a86\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/model.js\":\"2bf5b404508fee16\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/query/QueryText.js\":\"d0acb740258c1486\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/query/backfill.js\":\"26da536ce86b40d4\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/query/completion.js\":\"77c42d178bfefa1d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/query/format.js\":\"b77653bf72a61723\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/query/parse.js\":\"090c80166c934596\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/query/queryValue.js\":\"cfe37b8c7274b312\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/query/registrations.js\":\"2023da1a63e6e72d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/query/source.js\":\"526f5189137b99a6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/registry.js\":\"c0d6c0e46d4322a4\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/rowGutter.js\":\"586fb3e1a47bc8c8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/rowVerbs.js\":\"1366fa87747e17fe\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/schema.js\":\"b0d26c466dda788b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/tables/sort.js\":\"ce98536bd8ba405d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/theme-toggle/effect.js\":\"dbb1eae56711b044\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/theme-toggle/index.js\":\"ee4b8582baec5cb6\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/theme-toggle/theme.js\":\"96a05e6054732a60\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/todo/actions.js\":\"890be30c0f5c677b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/todo/dataExtension.js\":\"2e007e6f2db217c3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/todo/index.js\":\"b4c252d3e144e112\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/todo/schema.js\":\"c4cea557431f2a2d\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/touch-selection/TouchSelectionLayer.js\":\"c34c276b4fce1bd3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/touch-selection/actions.js\":\"307bf23a68fd730f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/touch-selection/defaultItems.js\":\"ca5a3085ab8b4c7c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/touch-selection/facet.js\":\"b7f2eb2c3e3d099e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/touch-selection/holdRecognizer.js\":\"55bc985295bc0a65\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/touch-selection/index.js\":\"67e641764f08a99b\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/update-indicator/UpdateIndicator.js\":\"5fd3d5bb46371dc0\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/update-indicator/index.js\":\"afe0e45151c69ebe\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/update-indicator/loadTimes.js\":\"af635b50d836e41f\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/video-player/VideoNotesRenderer.js\":\"2035454b9c474038\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/video-player/VideoPlayerRenderer.js\":\"e87617d4a24d7f74\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/video-player/VideoTimeStamp.js\":\"113658a7ecd01281\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/video-player/actions.js\":\"2a4dfb131acb84e3\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/video-player/index.js\":\"5a431456df91a721\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/video-player/markdown.js\":\"0529f9d8efdb203c\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/video-player/notes.js\":\"4db12a6b46754956\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/video-player/registry.js\":\"05f06787ed7902b9\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/video-player/remark-timestamps.js\":\"f4f0b92c557f0dae\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/video-player/view.js\":\"3666cadd29a0b7d8\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/vim-link-hints/LinkHints.js\":\"95f8860e6d53eb1e\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/vim-link-hints/index.js\":\"8ad2149e31ef46ca\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/vim-link-hints/model.js\":\"e0d14f42a53e03eb\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/vim-link-hints/settings.js\":\"83a59c47d5cf93dd\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/vim-normal-mode/actions.js\":\"c4cda16d680e5793\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/vim-normal-mode/index.js\":\"4f48bfe3e602f0ca\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/vim-normal-mode/interactions.js\":\"5b5b3323f3215549\",\"/knowledge-medium/pr-preview/pr-1952/src/plugins/workspace-header/index.js\":\"a4a1d1a7adaf9f63\",\"/knowledge-medium/pr-preview/pr-1952/src/registerServiceWorker.js\":\"0b0d8a857bab8733\",\"/knowledge-medium/pr-preview/pr-1952/src/requestPersistentStorage.js\":\"5b76b1623ce6a86b\",\"/knowledge-medium/pr-preview/pr-1952/src/services/authRequestDeadline.js\":\"21dad6450b20e756\",\"/knowledge-medium/pr-preview/pr-1952/src/services/authStorage.js\":\"c927ec94706c661a\",\"/knowledge-medium/pr-preview/pr-1952/src/services/powersync.js\":\"7df1d3251cfec9a7\",\"/knowledge-medium/pr-preview/pr-1952/src/services/supabase.js\":\"922250340d9f9f5a\",\"/knowledge-medium/pr-preview/pr-1952/src/services/uploadErrorClassifier.js\":\"7fed126292a0759b\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/ActiveContexts.js\":\"96b2db1c280fb246\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/HotkeyReconciler.js\":\"3cfd8053a19894fe\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/WipeLocalDataDialog.js\":\"9b9c50ec16295805\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/actionDispatch.js\":\"a91bd52be32483e5\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/actionKeyHints.js\":\"ffc6654f1a4427ab\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/actionRefItems.js\":\"83e39c8c0a894c70\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/applyKeybindingOverrides.js\":\"c0f846f43fcdec16\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/blockActions.js\":\"6d71a32528f789e9\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/blockMergeGesture.js\":\"9c6b36d1cd2df27b\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/canonicalizeChord.js\":\"517973e63828fc87\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/defaultContexts.js\":\"e4c4e01d07058883\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/defaultShortcuts.js\":\"98fb2774b3d1610d\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/effectiveActions.js\":\"40d1c3ac35f2d324\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/formatChord.js\":\"e22ba741932ae0b4\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/gestureAction.js\":\"c520540f4e945bf6\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/gestureBinding.js\":\"6b90ad0f4ae2c1ed\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/holdRegistry.js\":\"75e276db4138dbec\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/keybindingConflicts.js\":\"c28f4e0586b39fc2\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/keybindingOverrides.js\":\"d459492cb686a81d\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/pointerAction.js\":\"2697a4e7806956d4\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/resolve.js\":\"78bffb72715f0737\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/runAction.js\":\"c3ce453de369bc8c\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/sequenceMatcher.js\":\"4a644f61b7d2725c\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/types.js\":\"fa1ffbc25c2eaae4\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/useActionContext.js\":\"34577c742f0cc562\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/useActionDiscovery.js\":\"a0508299642f36ac\",\"/knowledge-medium/pr-preview/pr-1952/src/shortcuts/utils.js\":\"06ce2d1abf3955a7\",\"/knowledge-medium/pr-preview/pr-1952/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1952/src/sw/bootStore.js\":\"641c3faffa6bae42\",\"/knowledge-medium/pr-preview/pr-1952/src/sw/previewDatabases.js\":\"013dde72a9d66965\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/byteTransform.js\":\"9fed7db1e49f298f\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/attachmentCleaner.js\":\"a33c789602d1bf94\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/bundle/attachmentParts.js\":\"8d548dd1ad3865f7\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/bundle/bundleParts.js\":\"3ca6c6d5856d7c2a\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/bundle/bundleRecord.js\":\"00d8889c1ef962ea\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/bundle/manifest.js\":\"281fa9e62eb6e785\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/bundle/takeBundle.js\":\"2535fd3d6d6969f7\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/bundle/verifyBundle.js\":\"ea9be356d301796f\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/cleaningStage.js\":\"3375e2f51edbc7b0\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/conversionKey.js\":\"8f3e4e6703d8482b\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/conversionServer.js\":\"8cd8b5449ad34cd5\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/flip.js\":\"fdbc36c4b93bc8fd\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/flipAttempts.js\":\"ee66a682ca5e2a4d\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/pages.js\":\"b998cd949a1fe3b8\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/preflight.js\":\"c00adabf30b23586\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/reseal.js\":\"39c7d15e056c2021\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/runConversion.js\":\"2b6ad206a224d262\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/runLock.js\":\"5c3a2eb6bc99ed45\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/sealing.js\":\"2e5d3ea59699b3e5\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/sealingStage.js\":\"94c2244686669b90\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/stage.js\":\"c9e5848aaf944f8e\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/conversion/verifyReseal.js\":\"f568a3e1405dd894\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/crypto/aad.js\":\"22fab3002cf7d59d\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/crypto/aead.js\":\"53b48b3ed6270b5b\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/crypto/base32.js\":\"140e1cd8bb6f99da\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/crypto/base64url.js\":\"112c8da0465bcfe3\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/crypto/binaryEnvelope.js\":\"4ce72017fa9ccc2f\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/crypto/byteAead.js\":\"85e56aa7835b5039\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/crypto/canary.js\":\"69d38b53fa334b94\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/crypto/contentHash.js\":\"37afd9fb545ce6a2\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/crypto/contentKey.js\":\"ac353de6272883cc\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/crypto/derivedIdNamespace.js\":\"32b7ba2a61035b34\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/crypto/envelope.js\":\"c29f7f89d501b837\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/crypto/hex.js\":\"2f6cc93013b91af3\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/crypto/sha256Hex.js\":\"2626db663b2208ed\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/crypto/workspaceKey.js\":\"a8036401caa497d8\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/keys/conversionState.js\":\"a606f6c4fa271bf2\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/keys/flows/createEncryptedWorkspace.js\":\"a9f729bcee6eda46\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/keys/flows/pastedKey.js\":\"6d2cb161e276cdb8\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"8f69fd8eb83b66dd\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/keys/flows/upgradeWorkspacePin.js\":\"30c57aef2f30db3a\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/keys/keyStore.js\":\"056876af24ae1aaf\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/keys/mintWorkspaceKey.js\":\"263023d005730f25\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/keys/modePin.js\":\"5646bb32ea8cabb2\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/keys/openWorkspaceKeys.js\":\"dec34131661d8a85\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/keys/resolveWorkspaceEntry.js\":\"1a3f6b280b9a31f2\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/keys/resolver.js\":\"d8013a94ad5c1f9a\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/keys/workspaceAccess.js\":\"f870868c16917561\",\"/knowledge-medium/pr-preview/pr-1952/src/sync/transform.js\":\"126a4b65d9bc9f70\",\"/knowledge-medium/pr-preview/pr-1952/src/themeBootDefaults.js\":\"3f5db645cf8b7949\",\"/knowledge-medium/pr-preview/pr-1952/src/types.js\":\"f5950414263517fd\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/ClientLocalSettings.js\":\"d93ad85179ab8907\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/abortableSleep.js\":\"e4408443f6f5ded4\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/array.js\":\"09eacefa38a1ee5e\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/backlinkAutocomplete.js\":\"ca31cb598a3a5d30\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/blockCrumbs.js\":\"3b880df0b1a13764\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/blockrefAutocomplete.js\":\"e7c924344bd0694a\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/cadencedIdleJob.js\":\"97857aed8f8ff50e\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/callbackSet.js\":\"5f88f2a842799073\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/clientId.js\":\"9a0c30ab31a8f610\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/codemirror.js\":\"691e026852b58692\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/codemirrorCompletion.js\":\"e86987d4cba8247a\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/copy.js\":\"88af64bdf5f17880\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/crc32.js\":\"b21a694a185b67f5\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/dailyPage.js\":\"ef00caaf5ff41a47\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/dbForensics.js\":\"38e8422c633abe23\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/dbForensicsHooks.js\":\"7266e5825dcc5075\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/deleteBlockThroughUi.js\":\"b2f2b368fdd7716b\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/dialogs.js\":\"8f64177268e30f09\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/dom.js\":\"128dade08d8a565b\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/downloadBlob.js\":\"56f2a1f8353075ae\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/drawnWalk.js\":\"c607d95b101f5523\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/exportSqliteDb.js\":\"cbd48c5f17368a41\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/fileSystemAccess.js\":\"e9f7ac59a1390788\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/flipSlide.js\":\"7038566e4a9e24a3\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/fnv1a.js\":\"b2b9500497fa4c99\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/formatBytes.js\":\"ebaa44e68a4638a9\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/fuzzyRank.js\":\"17affa6ebcb121a8\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/idbKeyedStore.js\":\"67d5ef168a896197\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/idleCallbackPolyfill.js\":\"65188570c4adb024\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/keyboardAwareScroll.js\":\"44b6af5def4ba28d\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/keyboardViewport.js\":\"1e98bd69b5e1b819\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/lastWorkspace.js\":\"902ddc8bbe20a2fa\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/layoutColumns.js\":\"661ffd8ea7d76ebc\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/layoutSessionDom.js\":\"eebab6660f0c10c3\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/layoutSessionId.js\":\"f7588a022bd5b3e2\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/linkClickGestures.js\":\"9d542a1f75f17336\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/linkTargetAutocomplete.js\":\"6daf00efb31d8dc9\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/localDbCorruption.js\":\"3ac350b168de6b97\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/localDbRecovery.js\":\"933b51f5920144bf\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/markdownParser.js\":\"571a6113375af36e\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/memoize.js\":\"ff0305ecb2159358\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/nameFieldCommit.js\":\"f59c5df05642ab99\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/nameList.js\":\"8d1521e198912773\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/navigation.js\":\"1511441afeabeb00\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/omnilinerNamespace.js\":\"24a2d29ae5c20cd7\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/opfsPageScan.js\":\"e7f7f347b1519dcd\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/panelClearance.js\":\"ff19aac9abf86e2a\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/panelHistory.js\":\"9f391ba2ae6c2829\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/panelLanes.js\":\"70b0015d7579f5fe\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/panelLayoutProjection.js\":\"34561e62a19bdb71\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/panelScrollAnchor.js\":\"2e03314f1ea7168c\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/panelUrlFlags.js\":\"9ffb77b603fae75f\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/platform.js\":\"c421177a93f7ffcb\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/pluralize.js\":\"3c62d062a13c943b\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/propertyCreation.js\":\"29d78ba55ffbbb4c\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/propertyNavigation.js\":\"b2af98a5848e4983\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/propertyValueContext.js\":\"2093f1e9afa4003f\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/react.js\":\"5991c2ecc360deb6\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/relativeDate.js\":\"94c95d36c8856706\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/relativeTime.js\":\"a776e6d000f37d8d\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/renderScope.js\":\"c15dd634083f34c6\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/resolvedThenable.js\":\"e7c5048a6a5f4522\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/routing.js\":\"5e376f9d14a0fe9d\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/safeMode.js\":\"f9b7b595fb0a1952\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/scheduleIdle.js\":\"f6a532ba54517d50\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/screenWakeLock.js\":\"5e3faee15adeeb03\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/selection.js\":\"c762cd4939ffe5bb\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/softKeyboardGrab.js\":\"2585f071ff2f9def\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/startupTimeline.js\":\"b6b12fb634207bad\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/state.js\":\"fb8e64ae4ce73dac\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/string.js\":\"2a3fb62db9c010b2\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/surfaceZoom.js\":\"dba83bdde40bf7df\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/time.js\":\"63c9746bb8e1ee80\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/toast.js\":\"be13d177f1762384\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/toggleStore.js\":\"d7c91e409c30eb74\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/untilStopped.js\":\"ec2d0c670ee631fa\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/userActivity.js\":\"f9b1d9bd0ec77400\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/viewTransition.js\":\"d22d502a2cdc6127\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/viewport.js\":\"e0c966b9a2cafe83\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/webLock.js\":\"6d12f0538afa3531\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/workspaceRecovery.js\":\"e50ee4e55b20ceff\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/workspaceSnapshotStore.js\":\"edd52fe79b5ed139\",\"/knowledge-medium/pr-preview/pr-1952/src/utils/zipArchive.js\":\"6fba01740f25d6eb\",\"/knowledge-medium/pr-preview/pr-1952/src/vendor/react-compiler-runtime.js\":\"100464e4270ae136\",\"/knowledge-medium/pr-preview/pr-1952/src/vendor/react-dom-client.js\":\"448666f70db86b01\",\"/knowledge-medium/pr-preview/pr-1952/src/vendor/react-dom-server-edge.js\":\"3ddad55a3edb9e16\",\"/knowledge-medium/pr-preview/pr-1952/src/vendor/react-dom-server.js\":\"e6e5c58a2b02e214\",\"/knowledge-medium/pr-preview/pr-1952/src/vendor/react-dom-static-edge.js\":\"88f7dc215be5abc9\",\"/knowledge-medium/pr-preview/pr-1952/src/vendor/react-dom-static.js\":\"7c0ed5599ba00dec\",\"/knowledge-medium/pr-preview/pr-1952/src/vendor/react-dom-test-utils.js\":\"26a7fa1fb7b211c1\",\"/knowledge-medium/pr-preview/pr-1952/src/vendor/react-dom.js\":\"6bb631f0889276c4\",\"/knowledge-medium/pr-preview/pr-1952/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1952/src/vendor/react-jsx-runtime.js\":\"94baec7256b1e8f0\",\"/knowledge-medium/pr-preview/pr-1952/src/vendor/react.js\":\"30a5450aff8e95d6\",\"/knowledge-medium/pr-preview/pr-1952/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1952/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1952/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

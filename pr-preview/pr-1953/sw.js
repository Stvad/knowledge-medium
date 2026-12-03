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
		buildId: "004ef6b20489-566f0347",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1953/\":\"af6643f7dc1d5258\",\"/knowledge-medium/pr-preview/pr-1953/index.html\":\"af6643f7dc1d5258\",\"/knowledge-medium/pr-preview/pr-1953/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1953/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1953/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1953/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1953/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1953/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1953/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1953/assets/FacadeVFS-Den0DOte.js\":\"0c3957e05ffa6d90\",\"/knowledge-medium/pr-preview/pr-1953/assets/OPFSCoopSyncVFS-ByZBYCFi.js\":\"385b0980685dd38e\",\"/knowledge-medium/pr-preview/pr-1953/assets/OPFSWriteAheadVFS-D-eb5-yH.js\":\"9e11894fc9c86c6d\",\"/knowledge-medium/pr-preview/pr-1953/assets/wa-sqlite-By4Xlvio.js\":\"cfbfa41396d17531\",\"/knowledge-medium/pr-preview/pr-1953/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1953/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1953/assets/wa-sqlite-async-Drb1sgeI.js\":\"eae08ce0e077523c\",\"/knowledge-medium/pr-preview/pr-1953/assets/worker-BWkr17Ta.js\":\"8523111a4da2f296\",\"/knowledge-medium/pr-preview/pr-1953/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1953/chunks/app-DODsZR8W.js\":\"b3e1c6bf12178600\",\"/knowledge-medium/pr-preview/pr-1953/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1953/index.js\":\"7db4ea4030843b9c\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1953/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1953/assets/AccessHandlePoolVFS-DK81M_74.js\":\"e419c19e4aea8437\",\"/knowledge-medium/pr-preview/pr-1953/assets/IDBBatchAtomicVFS-DGYZplXU.js\":\"8cb559bef6381183\",\"/knowledge-medium/pr-preview/pr-1953/assets/MemoryVFS-bqHDF5dZ.js\":\"70b98d1f0594fa79\",\"/knowledge-medium/pr-preview/pr-1953/assets/SimpleOpfsFileSystem-K2Z79Qo8.js\":\"0e5e8cd463cbbc2a\",\"/knowledge-medium/pr-preview/pr-1953/assets/mc-wa-sqlite-Cf61O0Rp.js\":\"a6eb435700a5c4c6\",\"/knowledge-medium/pr-preview/pr-1953/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1953/assets/mc-wa-sqlite-async-DkD7WqNf.js\":\"80228c3423584343\",\"/knowledge-medium/pr-preview/pr-1953/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1953/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1953/chunks/AccessHandlePoolVFS-Bo65r2LI.js\":\"3b10a57a2dba2f2e\",\"/knowledge-medium/pr-preview/pr-1953/chunks/FacadeVFS-BBP6RVUO.js\":\"e162a69feac9f68b\",\"/knowledge-medium/pr-preview/pr-1953/chunks/IDBBatchAtomicVFS-CilFXB9X.js\":\"a859063bb8a05fdd\",\"/knowledge-medium/pr-preview/pr-1953/chunks/MemoryVFS-CojpYbRG.js\":\"2d48568a19fc1495\",\"/knowledge-medium/pr-preview/pr-1953/chunks/OPFSCoopSyncVFS-BvxbN_zV.js\":\"10abb6223f750557\",\"/knowledge-medium/pr-preview/pr-1953/chunks/OPFSWriteAheadVFS-BAqjGxip.js\":\"0a1a50351a8dda5b\",\"/knowledge-medium/pr-preview/pr-1953/chunks/Preview-j-RXB7wY.js\":\"6628f5e010583083\",\"/knowledge-medium/pr-preview/pr-1953/chunks/SimpleOpfsFileSystem-DQbBsPRD.js\":\"f47f9936acd9de51\",\"/knowledge-medium/pr-preview/pr-1953/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1953/chunks/card-PabsDrDh.js\":\"4d9c96644f852833\",\"/knowledge-medium/pr-preview/pr-1953/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1953/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1953/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1953/chunks/dist-C12_uCmH.js\":\"f7c43ff7df5c2a43\",\"/knowledge-medium/pr-preview/pr-1953/chunks/freezeExtensionImports-DY_ae7WJ.js\":\"d0585a031f70111e\",\"/knowledge-medium/pr-preview/pr-1953/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1953/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1953/chunks/mc-wa-sqlite-async-BtlF6kCb.js\":\"0d188d907b76a0ed\",\"/knowledge-medium/pr-preview/pr-1953/chunks/mc-wa-sqlite-lF25iMy1.js\":\"dcfe099b9dd1c96a\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-B77YeZ53.js\":\"538bec47a3bd658e\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-BFS21QPx.js\":\"3e6e06ceca2b97d7\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-CAnCAmbn.js\":\"75c77ca5332441cb\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-CIePVhbS.js\":\"9598ceaae4322c62\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-D8uFaPeD.js\":\"bf7160ac986f623b\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-FElwgk8i.js\":\"d8ee4e75d9b3a3bd\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-StShKS3v.js\":\"1e1c946b8017176d\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-dMS0H54l.js\":\"a385164416684fa1\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-dom-server-legacy.browser.production-D49j1Mpf.js\":\"893a411231151284\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-dom-server.browser.production-msbwNlJS.js\":\"da4f36f8a3d92597\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-dom-server.edge.production-Bplkot_O.js\":\"f8f6a71926cc5a7e\",\"/knowledge-medium/pr-preview/pr-1953/chunks/server.browser-GyEc1AXb.js\":\"c71d3866f4f6baba\",\"/knowledge-medium/pr-preview/pr-1953/chunks/textarea-6Feo4_-r.js\":\"c20da1f2b0f2bd87\",\"/knowledge-medium/pr-preview/pr-1953/chunks/ui-CktbIEu3.js\":\"8d1f8165f4a3f54c\",\"/knowledge-medium/pr-preview/pr-1953/chunks/wa-sqlite-C2vI2KJ-.js\":\"3e75b890508a5fc8\",\"/knowledge-medium/pr-preview/pr-1953/chunks/wa-sqlite-async-DWrjNI61.js\":\"df36acafffd3e9e5\",\"/knowledge-medium/pr-preview/pr-1953/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1953/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1953/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1953/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1953/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1953/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1953/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1953/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1953/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1953/src/App.js\":\"dc9e266cacf70b84\",\"/knowledge-medium/pr-preview/pr-1953/src/appUpdate.js\":\"e923f2890348d766\",\"/knowledge-medium/pr-preview/pr-1953/src/appVersion.js\":\"9222cc9f502cd91d\",\"/knowledge-medium/pr-preview/pr-1953/src/bootstrap/initialLayout.js\":\"35c6a070d6fa140c\",\"/knowledge-medium/pr-preview/pr-1953/src/bootstrap/openWorkspaceData.js\":\"77247538f5173083\",\"/knowledge-medium/pr-preview/pr-1953/src/bootstrap/resolveWorkspace.js\":\"595749c44219668d\",\"/knowledge-medium/pr-preview/pr-1953/src/bootstrap/workspaceBootstrap.js\":\"d5508593a4a8d2cf\",\"/knowledge-medium/pr-preview/pr-1953/src/components/BlockComponent.js\":\"893250bbb92f8d4d\",\"/knowledge-medium/pr-preview/pr-1953/src/components/BlockCrumbs.js\":\"9f1b09c2e895f089\",\"/knowledge-medium/pr-preview/pr-1953/src/components/BlockEditor.js\":\"6a6027c57ae37b0f\",\"/knowledge-medium/pr-preview/pr-1953/src/components/BlockLoadingPlaceholder.js\":\"c3f7a351dc79bd19\",\"/knowledge-medium/pr-preview/pr-1953/src/components/BlockProperties.js\":\"0893130f6a134a65\",\"/knowledge-medium/pr-preview/pr-1953/src/components/BlockSearchPicker.js\":\"d360808e28aa4ca5\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ConfirmBulkDeleteDialog.js\":\"34b0feb3d618a59c\",\"/knowledge-medium/pr-preview/pr-1953/src/components/DividerHandle.js\":\"eb2b374c00ed32bc\",\"/knowledge-medium/pr-preview/pr-1953/src/components/DraftEditor.js\":\"f0961358ea9e1b17\",\"/knowledge-medium/pr-preview/pr-1953/src/components/GutterPill.js\":\"d39372b0a0554b2b\",\"/knowledge-medium/pr-preview/pr-1953/src/components/Header.js\":\"e707a0e3a9017d91\",\"/knowledge-medium/pr-preview/pr-1953/src/components/LazyBlockComponent.js\":\"2d62d4e295301e9d\",\"/knowledge-medium/pr-preview/pr-1953/src/components/Login.js\":\"56691d0cfb7a6702\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ZoomableSurface.js\":\"d7b232bacb73a198\",\"/knowledge-medium/pr-preview/pr-1953/src/components/editModeKeepalive.js\":\"520df981c067e2cc\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyDisplay/PropertyDisplayScope.js\":\"463af8f87a86d820\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"d84c4d6649df72c2\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyEditors/RefPropertyEditor.js\":\"1d86210fbe28d1ca\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyEditors/RefTargetTypePicker.js\":\"252ada5ae987538a\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyEditors/SelectPropertyEditor.js\":\"7afc03c94ebcd96b\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyEditors/TypesPropertyEditor.js\":\"a30f4491f4e46e72\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyEditors/defaults.js\":\"205c9e56cfdc6170\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyEditors/kernelValuePresets.js\":\"e794aec5f44fca72\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyEditors/selectablePresets.js\":\"451361210fcf5bc2\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyEditors/typesPropertyUi.js\":\"da5bf0cf62942af7\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/AddPropertyForm.js\":\"1e23c26da06c5900\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/PropertyPicker.js\":\"2e33a5250c7161dd\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/PropertyRow.js\":\"00ddcea914436c54\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/Rows.js\":\"bd07591d7fa13a01\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/actions.js\":\"2ef17957eef09400\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/declarationOnly.js\":\"a8e6543980eb30bf\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/layout.js\":\"c22fb6f72cb47d22\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/model.js\":\"91664aeac58f42ea\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/shapeUi.js\":\"0f4f4a37403d8019\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/shapes.js\":\"6eeae6b80652c9d5\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/usePropertyEditingActivation.js\":\"d4bf865da0efcee3\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/visibility.js\":\"35170314f8a677d9\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanelSections.js\":\"fbe5574ee19db81a\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/BlockEmbed.js\":\"797769c9eba45ac2\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/BlockLink.js\":\"a91558cfe2968cd8\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/BlockRef.js\":\"f7ea12f528eeedae\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/CompactReferenceLink.js\":\"c92d3e1fba6a2576\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/ReferenceLink.js\":\"172bb8b7914176bb\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/cycleGuard.js\":\"866bed4928c4b94a\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/cycleGuardContext.js\":\"08639674f16994be\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/linkInteraction.js\":\"e59a50637c89ccd2\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/referenceLayout.js\":\"0d76dd84de5bfa07\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/useBlockRefAncestors.js\":\"af31703d349d63e2\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/BlockGutter.js\":\"6e8be8cebcb7332b\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/BlockInfoDialog.js\":\"00b5571d58e0b070\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/BlockReadText.js\":\"58b49dabcb25aa60\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/BlockTypeBlockRenderer.js\":\"be7bea6e85f675b2\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/BulletHoverCard.js\":\"ec2236614d545e8e\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/CodeMirrorContentRenderer.js\":\"1bb9a75e33fbdbaa\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"162c38cca2db998b\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/ColumnResizeHandles.js\":\"183150d15de42233\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"b550daab78bbb9ae\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/DefaultBlockRenderer.js\":\"656f73905e22a8fe\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/LayoutRenderer.js\":\"fb9638d3de57aff3\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/MarkdownContentRenderer.js\":\"fe5cc6ac4b0dec6e\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/MissingDataRenderer.js\":\"2d844576d4c83d60\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/PanelRenderer.js\":\"96514d4b755f2299\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/PropertySchemaBlockRenderer.js\":\"1dc6f44f7a1154f8\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/TopLevelRenderer.js\":\"ff78e304a330fed3\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/blockGutterMode.js\":\"6f6078cfa24108d9\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/blockTitleText.js\":\"ec941bb1527189cf\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/fieldCreationKeydown.js\":\"dc70480ece055b89\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/layoutRootContext.js\":\"09225c648e7b4e19\",\"/knowledge-medium/pr-preview/pr-1953/src/components/typeChip/TypeChip.js\":\"9d2a3da293fb9384\",\"/knowledge-medium/pr-preview/pr-1953/src/components/typeChip/chipStyle.js\":\"ac462c86881b9366\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/anchored-floating.js\":\"9c03401e4f7c3ad1\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/button.js\":\"2731290d97a36b36\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/card.js\":\"b441941600c1993b\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/checkbox.js\":\"7716c63c25a2579d\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/collapsible.js\":\"04196fc8534e4902\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/command.js\":\"96c84ca857d4a777\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/context-menu.js\":\"28fba3fa56e40f2e\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/dialog.js\":\"c720c5f643f1e276\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/dropdown-menu.js\":\"81d536b7f7a0b9ef\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/floating-listbox.js\":\"f151b0dd039a47ea\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/index.js\":\"97d7be9a7fcf02d8\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/input.js\":\"f2bb9d068242c881\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/kbd.js\":\"aac019347ab409f6\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/label.js\":\"cf7df4261e2e854e\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/textarea.js\":\"acb30c715fc75830\",\"/knowledge-medium/pr-preview/pr-1953/src/components/useEditModeYieldKeepalive.js\":\"e916598b706dcf2d\",\"/knowledge-medium/pr-preview/pr-1953/src/components/util/BootFallback.js\":\"73b655a0e8474fb9\",\"/knowledge-medium/pr-preview/pr-1953/src/components/util/FocusedRowLazyMount.js\":\"883ae61aa01dcd20\",\"/knowledge-medium/pr-preview/pr-1953/src/components/util/LazyViewportMount.js\":\"f65c89afcec78a1c\",\"/knowledge-medium/pr-preview/pr-1953/src/components/util/LocalDbCorruptionFallback.js\":\"a5ae5ff941bd1883\",\"/knowledge-medium/pr-preview/pr-1953/src/components/util/error.js\":\"7372f70a53a1ff6d\",\"/knowledge-medium/pr-preview/pr-1953/src/components/util/lazyMountRegistry.js\":\"257cd1cb12bae3c2\",\"/knowledge-medium/pr-preview/pr-1953/src/components/util/suspense.js\":\"583e1dfe3191c31e\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/CreateWorkspaceDialog.js\":\"c3f64634fb01e83b\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/PendingInvitations.js\":\"5c11dab232eb0b7b\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/SyncProgress.js\":\"33171cd731f8f6f0\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/UnlockProgress.js\":\"0d820cb9322f1f7b\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/WorkspaceKeyGate.js\":\"dbbd712afdabfaaf\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/WorkspaceSettingsDialog.js\":\"19512fe4d8e11e1c\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/WorkspaceSwitcher.js\":\"7bd963970fb6e07e\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/WorkspaceSyncGate.js\":\"35856d6eec2ce9ca\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/conversion/ConversionFlow.js\":\"f54ebcfbe0f6fbc7\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/conversion/ConversionFlowHost.js\":\"83db3e339f35cb5c\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/conversion/EncryptionSection.js\":\"4bf785cd62aa38a5\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/conversion/attachmentPrompts.js\":\"06431820f310e9c7\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/conversion/bundleFolderPrompts.js\":\"8b07d0ff3c6137ab\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/conversion/conversionFlowDeps.js\":\"b4ab4afa99b5692b\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/conversion/conversionFlowStore.js\":\"ac52314d40203e3d\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/conversion/flowUi.js\":\"3854460a016b2994\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/conversion/useConversionRun.js\":\"efec8e194eb27522\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/keyUi.js\":\"73f8f451e2083fcf\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/useCloseOnKeyLoss.js\":\"02f54ea8d0a844eb\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/useCloseOnServerE2ee.js\":\"85d6ca631c67fb6f\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/workspaceUnlocked.js\":\"001a044b968423f0\",\"/knowledge-medium/pr-preview/pr-1953/src/context/backgroundSubtree.js\":\"ef98099df773f5a8\",\"/knowledge-medium/pr-preview/pr-1953/src/context/block.js\":\"cb7e2f65fa787feb\",\"/knowledge-medium/pr-preview/pr-1953/src/context/layoutWsContext.js\":\"ec732d899ffed7a4\",\"/knowledge-medium/pr-preview/pr-1953/src/context/propertyDisplay.js\":\"e611b4923b01b900\",\"/knowledge-medium/pr-preview/pr-1953/src/context/repo.js\":\"367cfeb3dadb096e\",\"/knowledge-medium/pr-preview/pr-1953/src/data/aliasClaim.js\":\"2111788e90f695b3\",\"/knowledge-medium/pr-preview/pr-1953/src/data/aliasSeatNamespace.js\":\"b50bd73d218ef717\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/blockData.js\":\"fd4a0fe69a21f5ad\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/blockType.js\":\"5f3509fc1ef3874d\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/changeScope.js\":\"9f6fd1312c0082a9\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/codecs.js\":\"13c36a826d22d34d\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/derivedData.js\":\"265b071279b61c03\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/errors.js\":\"f9eb5d36ca24d4ea\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/events.js\":\"506ade85d5f0f1ec\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/handle.js\":\"05dbe3df05909a8a\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/index.js\":\"f4c5deed5cd33974\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/mutator.js\":\"a9ee59b08b1638a3\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/processor.js\":\"e252ae7fcf91a4ec\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/propertySchema.js\":\"580ae72f55868fce\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/query.js\":\"e31f4e96ca20288c\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/sameTxProcessor.js\":\"e4c2c061abaf6a65\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/schema.js\":\"05dbe3df05909a8a\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/tx.js\":\"05dbe3df05909a8a\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/typedBlockQuery.js\":\"fd04ed8402ef491a\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/user.js\":\"2a3a6fbfbf0c2c74\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/valuePresetCore.js\":\"eae5b71a7fbd68ac\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/valuePresets.js\":\"0475426a735e85ce\",\"/knowledge-medium/pr-preview/pr-1953/src/data/attachmentCleanerIOVerb.js\":\"e29ab8a0a944cb59\",\"/knowledge-medium/pr-preview/pr-1953/src/data/block.js\":\"8c24e70b56db7770\",\"/knowledge-medium/pr-preview/pr-1953/src/data/blockCache.js\":\"5a0b6b0536c19943\",\"/knowledge-medium/pr-preview/pr-1953/src/data/blockId.js\":\"63d4c03a361162b8\",\"/knowledge-medium/pr-preview/pr-1953/src/data/blockLiveness.js\":\"23033e21757ea624\",\"/knowledge-medium/pr-preview/pr-1953/src/data/blockMerge.js\":\"fd6189c91e6cf104\",\"/knowledge-medium/pr-preview/pr-1953/src/data/blockSchema.js\":\"25c31b56993b829f\",\"/knowledge-medium/pr-preview/pr-1953/src/data/blockTypeLookup.js\":\"a38db4b46266d863\",\"/knowledge-medium/pr-preview/pr-1953/src/data/blockTypes.js\":\"4b39277192a096d7\",\"/knowledge-medium/pr-preview/pr-1953/src/data/childrenView.js\":\"080efc1c3a904923\",\"/knowledge-medium/pr-preview/pr-1953/src/data/clientContext.js\":\"61fd39c80693f710\",\"/knowledge-medium/pr-preview/pr-1953/src/data/dbFileSiblings.js\":\"1dce2c0f385bdc0a\",\"/knowledge-medium/pr-preview/pr-1953/src/data/definitionSeeds.js\":\"de02cbac2d55838a\",\"/knowledge-medium/pr-preview/pr-1953/src/data/derivedIds.js\":\"802c5dc4bce4d6df\",\"/knowledge-medium/pr-preview/pr-1953/src/data/drawnSubtree.js\":\"23c2fcba58ba5a27\",\"/knowledge-medium/pr-preview/pr-1953/src/data/facetBridge.js\":\"f58005ce2649e8c8\",\"/knowledge-medium/pr-preview/pr-1953/src/data/facets.js\":\"3f59a105c8c1c0df\",\"/knowledge-medium/pr-preview/pr-1953/src/data/globalState.js\":\"866c49d1ef71b011\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/aliasClaimRederiveProcessor.js\":\"fe4fbc6bdba21f54\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/ancestorBatch.js\":\"02b47089ec1f90bc\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/blockTypeTypeifyProcessor.js\":\"b4103c2ba5761195\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/clientSchema.js\":\"a383c4ff7b144b69\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/commitPipeline.js\":\"9768c4bda98782be\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/devAssertions.js\":\"17fa86f61f46da0d\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/firstSync.js\":\"2163409e694056a9\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/freshInitialLoad.js\":\"095fc95cfda98e4a\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/graphBackfillClaim.js\":\"ae96e8c9f6e36bd0\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/handleStore.js\":\"9702aaca2e661fc0\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/idleMarkerJobs.js\":\"0f4db97bf8afafe4\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/initialDownload.js\":\"e141004b4f71ddc0\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/initializeClientDatabase.js\":\"fb8e309d7029fe40\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/jsonCanonical.js\":\"c0de33544ca7aefa\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/kernelInvalidation.js\":\"3e80264f78bd2142\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/kernelProcessors.js\":\"a6b49f5b4999dd94\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/kernelQueries.js\":\"78595ccfdde98e07\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/mergeTypeMembershipProcessor.js\":\"4ad36b11ab6409cf\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/normalizeReferencesProcessor.js\":\"4f8a36f43d2f43df\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/poolInstrumentation.js\":\"9d3c5517c48273b8\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/processorRunner.js\":\"d08fcecb53eb43dd\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/propertyCellBackfill.js\":\"3bbf4ddd095e40b9\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/propertyChildMint.js\":\"9873f94da3a17db9\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/propertyChildrenProcessor.js\":\"610b8fc4d74d6ded\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/propertyDefinitionChangeProcessor.js\":\"9934e067dc71a4da\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/propertyDefinitionSynthesis.js\":\"327567337a0febf2\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/propertyKeyScan.js\":\"2c8240250b4bfca5\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/propertySchemaResolution.js\":\"8cf23f4cc795e705\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/propertyValueEdits.js\":\"44dcbc0215e4aa16\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/raiseProtocol.js\":\"4e23f70ef84a96b9\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/readBatch.js\":\"bfc7bbf67bc7995e\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/readerCatchUp.js\":\"60dd17534124003f\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/refProjection.js\":\"4e5c0b6e75371114\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/referenceTargetLookups.js\":\"546d59fdb649dd13\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/referenceTargetProcessor.js\":\"69c97ed27cd4a3d1\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/replayMerge.js\":\"0befd705698fc877\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/sqlBinds.js\":\"844ec55cab297677\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"2e36827d69bae0ac\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/syncObserver/arrivalProcessors.js\":\"ceba38431a36e531\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/syncObserver/invalidate.js\":\"b366f1d545643630\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/syncObserver/materialize.js\":\"52312939d5013cca\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/syncObserver/observer.js\":\"f0e238ae323f13a9\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/syncObserver/reconcile.js\":\"9dd2c6dd72559751\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/timingMetrics.js\":\"911bad5f20d08dd8\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/treeQueries.js\":\"6f1157b10cc4c04f\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/txEngine.js\":\"af98684be032febb\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/txSnapshots.js\":\"0acbfc8b8af334ea\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/typedBlockQuery.js\":\"3568bba6f1194ce0\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/undoManager.js\":\"2665ef78ad823cbc\",\"/knowledge-medium/pr-preview/pr-1953/src/data/invalidation.js\":\"6a8ca0cc5747ed1f\",\"/knowledge-medium/pr-preview/pr-1953/src/data/kernelDataExtension.js\":\"983125a092a0c374\",\"/knowledge-medium/pr-preview/pr-1953/src/data/kernelPage.js\":\"3735fcb264f81dab\",\"/knowledge-medium/pr-preview/pr-1953/src/data/kernelValuePresetCores.js\":\"355cb4fb53ee0282\",\"/knowledge-medium/pr-preview/pr-1953/src/data/localDbCorruptionSignal.js\":\"26e0344252d952e2\",\"/knowledge-medium/pr-preview/pr-1953/src/data/localDbStorage.js\":\"e2bcbfb6f77a8d1d\",\"/knowledge-medium/pr-preview/pr-1953/src/data/localDbVfs.js\":\"d7403d0636589229\",\"/knowledge-medium/pr-preview/pr-1953/src/data/localSchema.js\":\"171d4b587b97c12a\",\"/knowledge-medium/pr-preview/pr-1953/src/data/maintenance.js\":\"81d11e12ffeaf945\",\"/knowledge-medium/pr-preview/pr-1953/src/data/mergeProperties.js\":\"322d376643f56609\",\"/knowledge-medium/pr-preview/pr-1953/src/data/metricsConsoleHook.js\":\"2ce57f1544b35bcd\",\"/knowledge-medium/pr-preview/pr-1953/src/data/migrationsPage.js\":\"87ef757171df0a44\",\"/knowledge-medium/pr-preview/pr-1953/src/data/mutators.js\":\"b692fc29fd6cb156\",\"/knowledge-medium/pr-preview/pr-1953/src/data/orderKey.js\":\"a3d7568c8d02e924\",\"/knowledge-medium/pr-preview/pr-1953/src/data/orderKeyPlacement.js\":\"28c92a49b3f8018e\",\"/knowledge-medium/pr-preview/pr-1953/src/data/outlineSurface.js\":\"543a4043e949a249\",\"/knowledge-medium/pr-preview/pr-1953/src/data/pendingEditorContent.js\":\"b7619475eb67ce6a\",\"/knowledge-medium/pr-preview/pr-1953/src/data/pendingUploadsSql.js\":\"7db1323151c58bf1\",\"/knowledge-medium/pr-preview/pr-1953/src/data/pluginStateExtensions.js\":\"f38fc422246f20e4\",\"/knowledge-medium/pr-preview/pr-1953/src/data/powerSyncLogger.js\":\"d14b1c2e26fd39a1\",\"/knowledge-medium/pr-preview/pr-1953/src/data/projectorRuntime.js\":\"f1d8a99888275bc5\",\"/knowledge-medium/pr-preview/pr-1953/src/data/properties.js\":\"005c4d988ec23066\",\"/knowledge-medium/pr-preview/pr-1953/src/data/propertiesPage.js\":\"5b46c1f0a38fb363\",\"/knowledge-medium/pr-preview/pr-1953/src/data/propertyChildren.js\":\"55e5ce69eea9e934\",\"/knowledge-medium/pr-preview/pr-1953/src/data/propertyDefinitionFanout.js\":\"fd6bbda4819cc3d6\",\"/knowledge-medium/pr-preview/pr-1953/src/data/propertyDefinitionMetadata.js\":\"97100641db737c2d\",\"/knowledge-medium/pr-preview/pr-1953/src/data/propertyDefinitionRegistry.js\":\"484d4b5f992ce6d5\",\"/knowledge-medium/pr-preview/pr-1953/src/data/propertyDisplayMode.js\":\"175bb456b7d9f8db\",\"/knowledge-medium/pr-preview/pr-1953/src/data/propertyRowCreation.js\":\"0f8523dad03895cc\",\"/knowledge-medium/pr-preview/pr-1953/src/data/propertySchemaCreation.js\":\"665b253de4769a8a\",\"/knowledge-medium/pr-preview/pr-1953/src/data/propertySeeds.js\":\"758a707276de23ff\",\"/knowledge-medium/pr-preview/pr-1953/src/data/recentsPage.js\":\"4f1b04ea3de9d319\",\"/knowledge-medium/pr-preview/pr-1953/src/data/refTargetComparableProperty.js\":\"ad105cd717b88d6a\",\"/knowledge-medium/pr-preview/pr-1953/src/data/referenceBlock.js\":\"b57770ec703edbfa\",\"/knowledge-medium/pr-preview/pr-1953/src/data/rejectedUploads.js\":\"50e480b5f93816b4\",\"/knowledge-medium/pr-preview/pr-1953/src/data/releasePowerSyncConnection.js\":\"7a8019d00bf5453e\",\"/knowledge-medium/pr-preview/pr-1953/src/data/repo.js\":\"410a1a6498449a83\",\"/knowledge-medium/pr-preview/pr-1953/src/data/repoProvider.js\":\"eb528e843cd4fea5\",\"/knowledge-medium/pr-preview/pr-1953/src/data/rowProperty.js\":\"6a2773867f083942\",\"/knowledge-medium/pr-preview/pr-1953/src/data/searchFilter.js\":\"31ef5649dcb280e6\",\"/knowledge-medium/pr-preview/pr-1953/src/data/seedIdentityLedger.js\":\"c607613a9b92ae49\",\"/knowledge-medium/pr-preview/pr-1953/src/data/stateBlocks.js\":\"71b10cb99531e5a9\",\"/knowledge-medium/pr-preview/pr-1953/src/data/structuralEditPolicy.js\":\"7e3c16e3a92d479f\",\"/knowledge-medium/pr-preview/pr-1953/src/data/structuralInsert.js\":\"9b4ef2277c8ce223\",\"/knowledge-medium/pr-preview/pr-1953/src/data/subtreeDelete.js\":\"f63f7acbea9daafa\",\"/knowledge-medium/pr-preview/pr-1953/src/data/syncStreamLock.js\":\"93f104b1ccc8f3fc\",\"/knowledge-medium/pr-preview/pr-1953/src/data/syncedTableSqlRecognizer.js\":\"79ab1f7b28af9e00\",\"/knowledge-medium/pr-preview/pr-1953/src/data/syncedTableWriteGuard.js\":\"14065f2ed32c19c1\",\"/knowledge-medium/pr-preview/pr-1953/src/data/targets.js\":\"3bbbaa681798b235\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typeColors.js\":\"a5eb51d951dde518\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typeDefinitionMetadata.js\":\"23ad76d80faee926\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typeDefinitionRegistry.js\":\"54df1f639caa13c7\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typeExtraction.js\":\"d177b355475c1747\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typeInitialValues.js\":\"6a4219d1f272596d\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typePropertyGroups.js\":\"fe3809e2e122ff36\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typeSeeds.js\":\"b68f5e36e3c37b79\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typeTagger.js\":\"cb2b849df9d2e134\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typedRecords.js\":\"fb36135d488eb3ba\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typesPage.js\":\"7f94c626ad876255\",\"/knowledge-medium/pr-preview/pr-1953/src/data/userPrefs.js\":\"dee81b6def241b6d\",\"/knowledge-medium/pr-preview/pr-1953/src/data/userSchemasService.js\":\"b38345a9de139f29\",\"/knowledge-medium/pr-preview/pr-1953/src/data/userTypesService.js\":\"78106c5ecc07f9ae\",\"/knowledge-medium/pr-preview/pr-1953/src/data/valuePresetRegistry.js\":\"7730b6336a6cdb12\",\"/knowledge-medium/pr-preview/pr-1953/src/data/visibleChildren.js\":\"a17d11bf2c2537dd\",\"/knowledge-medium/pr-preview/pr-1953/src/data/workspaceConversion.js\":\"d9f4da5e10eda531\",\"/knowledge-medium/pr-preview/pr-1953/src/data/workspaceFirstSync.js\":\"38c865c62cbef345\",\"/knowledge-medium/pr-preview/pr-1953/src/data/workspaceIdNamespace.js\":\"feb86cac5c3b2406\",\"/knowledge-medium/pr-preview/pr-1953/src/data/workspaceSchema.js\":\"ec70c1b8e55ff9e8\",\"/knowledge-medium/pr-preview/pr-1953/src/data/workspaces.js\":\"33544bb24e67a602\",\"/knowledge-medium/pr-preview/pr-1953/src/data/writeAheadLog.js\":\"5d27607162c168a1\",\"/knowledge-medium/pr-preview/pr-1953/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/BlockPasteShellDecorator.js\":\"24b81babe7c3e842\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/atTrigger.js\":\"61b310f2822d5b81\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/autocomplete.js\":\"de92bb6f8f7b74c7\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/codeMirrorExtensions.js\":\"cb46a82d4cb7c40a\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/contentFlush.js\":\"95d73965d68e63bd\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/defaultInteractions.js\":\"330a44fa501b4d2f\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/editSettleSignal.js\":\"be0715df9fdfed31\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/insertImage.js\":\"66883183c4b737e2\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/referenceCompletionRange.js\":\"6f9868b756b44173\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/referenceTargetTypes.js\":\"124a521b87f6265f\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/syntaxContext.js\":\"f8a5a0589785ed12\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/triggerMatch.js\":\"89a1a83f199a1c09\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/AppRuntimeProvider.js\":\"07e0ce7ec4884638\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/BlockFocusShellDecorator.js\":\"ac2f1bfb344e3cc9\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/ExtensionRenderBoundary.js\":\"e7fc3c74f2d9037f\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/PanelContentRecovery.js\":\"5e6d8ed57540c22e\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/apiCatalog.js\":\"6916e750ea68066a\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/appRuntimeController.js\":\"fe4bc4b13b3a5222\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/approveExtensionHere.js\":\"7e423dff1d9be568\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/armedCutAppMount.js\":\"4f9512e9a0b9a02a\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/batchableKeyedStore.js\":\"b3eb9a8ad5a51756\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/blockInteraction.js\":\"0e6f9ec48b85841b\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/blockSelectionAction.js\":\"a61d9db8c8af6523\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/buildApprovalRecord.js\":\"9e439426eef4453f\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/compileExtensionModule.js\":\"28f40596abc163a7\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/compiledModuleCache.js\":\"53bdf05d13f5e0fd\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/continuousGestures.js\":\"328eec5e2d0f5494\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/core.js\":\"fa538815bba41422\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/defaultRenderers.js\":\"5a346d077598426b\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/definitionFanoutAppMount.js\":\"62d40de92084b46e\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/dialogAppMount.js\":\"2372d4379de592a7\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/dynamicExtensionSeeds.js\":\"ae46ea2927489748\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/dynamicExtensions.js\":\"764ce20df839645e\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/exampleExtensions.js\":\"0822226b729ffb8b\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/extensionApprovalStatus.js\":\"da99d6ef76963739\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/extensionImportPolicy.js\":\"238ce7963192960d\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/extensionLoadErrorToast.js\":\"1724a86b85edc460\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/extensionLoadErrors.js\":\"ec91b6cc9855afd0\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/extensionLookup.js\":\"53f92da1ddd3a678\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/extensionToggles.js\":\"0d87b0d00dfb0704\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/extensionUtilitiesCss.js\":\"ab12b54a998ac482\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/kernelPageDeletionGuard.js\":\"cc7451ec93ae7c73\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/liveRuntime.js\":\"31ed68059426b5e7\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/normalizeExtensionSource.js\":\"351b9680889d8731\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/openExtensionsSettings.js\":\"28d25e381a51b865\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/overridesCache.js\":\"b15e70a2bdfe5499\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/pluginIds.js\":\"3a3e47565fc30c3b\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/processorRejectionToast.js\":\"132e0172b66f506c\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/runtimeActions.js\":\"3e8cc5b5c250beb7\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/runtimeContext.js\":\"233e40295e7065ec\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/staticAppExtensions.js\":\"4da905422479fb15\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/staticDataExtensions.js\":\"6b93bb50da680c64\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/toastAppMount.js\":\"445f836e2a34ebd2\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/transpileExtension.js\":\"c6368f548c48850d\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/useOverrides.js\":\"8c29db77a69a8bda\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/useShortcutSurfaceActivations.js\":\"f96c6621bf87801d\",\"/knowledge-medium/pr-preview/pr-1953/src/facets/discoverToggleTree.js\":\"d70787aa910633b0\",\"/knowledge-medium/pr-preview/pr-1953/src/facets/facet.js\":\"94312cd8f7945479\",\"/knowledge-medium/pr-preview/pr-1953/src/facets/resolveAppRuntime.js\":\"605bffbdb3bda530\",\"/knowledge-medium/pr-preview/pr-1953/src/facets/runtimeEvents.js\":\"a3c9b983356c885e\",\"/knowledge-medium/pr-preview/pr-1953/src/facets/togglable.js\":\"511f45134390662a\",\"/knowledge-medium/pr-preview/pr-1953/src/facets/variantFacet.js\":\"367d0305b8eeddb9\",\"/knowledge-medium/pr-preview/pr-1953/src/facets/verbFacet.js\":\"802e2bb9de5e6e57\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/block.js\":\"4fcfa0f8d5cfe19d\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/focusedChild.js\":\"a29c27c88dc0263f\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/propertySchemas.js\":\"1307f2c6734cd843\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/typeRegistry.js\":\"3446aef0906d042f\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useAncestorCrumbs.js\":\"75c995a4dfe3a36a\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useAutocompleteListbox.js\":\"01340c5b980ad81f\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useDebouncedSearch.js\":\"6d9e27318d693dac\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useDebouncedValue.js\":\"eb5d81e174ef196b\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useFacetValue.js\":\"d2afa95345ee4ea6\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useIsFocalRender.js\":\"12985dd593b926b5\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useIsReadOnly.js\":\"568f409bc643a5c0\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useMaterializeBacklog.js\":\"3dc19eeb24ad4eaf\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useMinuteClock.js\":\"c11ed9d90e82f3c5\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/usePanelLayoutProjection.js\":\"47a1ac10c081c828\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/usePendingInvitations.js\":\"1dc0cfe42f7ae7f7\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useRendererRegistry.js\":\"80669d31a5242fba\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useRetainedFieldRows.js\":\"cacde8555b6440af\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useWorkspaces.js\":\"60adde521e53366b\",\"/knowledge-medium/pr-preview/pr-1953/src/lib/utils.js\":\"dab78a92f413595e\",\"/knowledge-medium/pr-preview/pr-1953/src/main.js\":\"308a4b3f513cf0d1\",\"/knowledge-medium/pr-preview/pr-1953/src/markdown/MarkdownImage.js\":\"0a5e7668d980c7ec\",\"/knowledge-medium/pr-preview/pr-1953/src/markdown/blockSeparators.js\":\"191c0a249dba7b08\",\"/knowledge-medium/pr-preview/pr-1953/src/markdown/context.js\":\"0f8fd436cdda8d4e\",\"/knowledge-medium/pr-preview/pr-1953/src/markdown/defaultMarkdownExtension.js\":\"1ab3b520ef147880\",\"/knowledge-medium/pr-preview/pr-1953/src/markdown/extensions.js\":\"e8d3782567e7bc13\",\"/knowledge-medium/pr-preview/pr-1953/src/markdown/renderMarkdownHtml.js\":\"cab938a97ff56f46\",\"/knowledge-medium/pr-preview/pr-1953/src/minimal-editor.js\":\"51aa5e48365c08b7\",\"/knowledge-medium/pr-preview/pr-1953/src/paste/armedCut.js\":\"8b2f43726c0739b4\",\"/knowledge-medium/pr-preview/pr-1953/src/paste/captureMediaVerb.js\":\"09e8e49009fa1350\",\"/knowledge-medium/pr-preview/pr-1953/src/paste/clipboard.js\":\"48d5c2c72c70fa38\",\"/knowledge-medium/pr-preview/pr-1953/src/paste/decision.js\":\"22c5fae77211e70f\",\"/knowledge-medium/pr-preview/pr-1953/src/paste/operations.js\":\"1b75a2d14a3209cf\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/account-header/AccountHeaderItem.js\":\"e83e0231dd01b651\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/account-header/index.js\":\"e210a9a99170db3e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"f6b0b54c0d9740e9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/askAgent.js\":\"3d31ccb8e0912ed6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/askedStore.js\":\"9c798661d5db2c35\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"ce97aec39b2a7ed4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/chipState.js\":\"acef79284d52488f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/dataExtension.js\":\"102dd7b3c152d195\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/index.js\":\"b0673873ef1cfb21\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"7424534a54a3d5f3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/retryAgent.js\":\"4f55d55836c26d4a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/schema.js\":\"b95de6bfed6eaffe\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/AgentTokensDialog.js\":\"35e77eebf985e5a6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/BridgePairingDialog.js\":\"0570a10cc3b4211b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/addMedia.js\":\"c47d99cd077f4304\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/backlinks.js\":\"83e8db4453ef624c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/block.js\":\"10d43ebec9013170\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/context.js\":\"39bb1151f20af429\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/displayIds.js\":\"4a1ae477badb2fb9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/index.js\":\"e4cab4a7c7096ee2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/outline.js\":\"6e3dd13e0a28bb44\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/properties.js\":\"6175e944086e7fa8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/refs.js\":\"a74d3e318f6a4fbe\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"9f8cca3dd75324dd\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/search.js\":\"f22ca66d1d1b63ed\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/shared.js\":\"c1e4788394613e55\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"2d9fac8fc41d3d8c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/text.js\":\"cb34cc72920b57cd\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentWrites.js\":\"d117afe364dc1ec4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/authoringCatalog.js\":\"d5c3c5e5ce3db7d9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/blockRefTargets.js\":\"43737e0a18630dcc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/bridge.js\":\"0ac85fcf98d7c622\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/bridgeLoop.js\":\"8880f7a5323a47af\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/changeHistory.js\":\"d39047a5634f53c4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/commands.js\":\"ab811c1b81c8616d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/commentsCommands.js\":\"aca1cde4a5ec423e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/dataExtension.js\":\"ab0f0fa20beeedca\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/dataModelGuide.js\":\"312920dea9c8ab4b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/dayPropertyInputs.js\":\"1852878886067598\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/describeRuntime.js\":\"483e83c5656021d9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/extensionLint.js\":\"a385e9df9104b174\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/grainAudit.js\":\"d33abc21ae7f83a7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/healthCommand.js\":\"a2ec04c5961fa183\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/index.js\":\"19c136c06bbd597b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/presetIdentity.js\":\"2dfaa4224eb78f5b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"e0f84e46e7f6c9ab\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/readMedia.js\":\"4c4a692c5eb1a36c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/schema.js\":\"4c632a1c52beef09\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/serialization.js\":\"d15c99e90844333f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/targets.js\":\"ebc278e2c0f15882\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/tokens.js\":\"7929bf354a32f533\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/watchEvents.js\":\"800c23136c04db17\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/workspaceGuard.js\":\"16d19aae00795e01\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/writeCommands.js\":\"69bccac145f6eefa\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/alias/AliasCollisionToast.js\":\"215a0d220c05d8f0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/alias/DuplicateNameBanner.js\":\"48046d3ae7f741ff\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/alias/collisionMerge.js\":\"14f859ef09901e1d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/alias/dataExtension.js\":\"f83af066f0e35157\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/alias/index.js\":\"2833b2194b4de586\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/alias/mergeCollisionAction.js\":\"6dc8fa72b1435ab0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/alias/pageStyling.js\":\"016d813b65436483\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/alias/rejectionToast.js\":\"fda8581f81804834\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/alias/syncProcessor.js\":\"f889ff25535eb62f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/actions.js\":\"298d0c58d0398fcd\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/addComment.js\":\"1557b5b8ea1275ae\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/anchor.js\":\"0d96474b81c034d8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/anchorState.js\":\"f1458a76bec5ae5b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/commentCard.js\":\"4f3b7d418a2467ac\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/commentLinks.js\":\"b382fed2edf05079\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/commentMoveActions.js\":\"69ad291fbf3e3a9f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/commentTargetPicker.js\":\"ab1b575001fa8e60\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/confirmThreadDeletion.js\":\"45c304b9e7634c98\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/container.js\":\"78bbfb66f5078bcc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/dataExtension.js\":\"0ecc780bad01f829\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/deleteComment.js\":\"36e8996c73ce3443\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/highlights.js\":\"20808e18f8ddb509\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/index.js\":\"9731211de1ebc641\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/linkedCommentsPill.js\":\"16b92ca600886990\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/margin.js\":\"e58cefae0adf05ee\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/marginAnchorLinks.js\":\"87fd67f1f331f20a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/marginSchema.js\":\"0f3f04b5d25c1544\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/newComment.js\":\"e6879980b074a423\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/placement.js\":\"71a02c194fdabf5b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/queries.js\":\"fa3e77b2fa5b4ae9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/quotePosition.js\":\"05f307435671baf2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/quotedIn.js\":\"2f972058c9647e81\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/quotedRange.js\":\"40684a64683f59d0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/rangeRefs.js\":\"6ae5b02648ba47d3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/readHighlights.js\":\"3a585b34018e2552\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/readSelection.js\":\"5f70cdf4bc90f0d0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/readSelectionUi.js\":\"5347c22319240002\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/reanchor.js\":\"a105b7b049bd7781\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/schema.js\":\"575edcbe9dfcb781\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/scope.js\":\"2ff7e58fa7f5b587\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/scopeThreads.js\":\"c760dce5cb66493e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/splitRetarget.js\":\"a9d547ff0b5e97e8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/suggestionCard.js\":\"4d2f344f0faec381\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/suggestions.js\":\"856727d9dba1d2bc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/summaries.js\":\"d6f2d08ca6efe687\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/summaryBatch.js\":\"d83e4201eb1f18bb\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/surface.js\":\"32dcc7500539da9d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/threadNavigation.js\":\"ffe9e8db7cf66f85\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/threads.js\":\"d91eceecd8ffa3bb\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/ui.js\":\"5b54e2668b8189e4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/uiStore.js\":\"2efce35c14eeba92\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/app-intents/appIntents.js\":\"5dfe2bd859c8bb40\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/app-intents/index.js\":\"0db5d963ece37bdc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/app-update-prompt/index.js\":\"23679c9d94f0d3fb\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/app-update-prompt/status.js\":\"8c454aee5d993499\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"ee48b04b2ab8bfb1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/MediaBlockRenderer.js\":\"6450e546608d4d66\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/MediaDownLaneReplicator.js\":\"6b2fc1837683c5d1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/MediaUploadReconciler.js\":\"9919a2c36de86c73\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/assetDownLane.js\":\"39f751735c8a2c46\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/assetResolver.js\":\"e8469403e9c3f18d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/assetUpload.js\":\"ee008e894a259149\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/attachmentCleanerIO.js\":\"a8a52c29cb8eb638\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/audit/supabaseAuditIO.js\":\"52c5719d029e1755\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/blobStore.js\":\"9094722b318807e3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/browserMedia.js\":\"e7a9f7a007a23f0a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/byteStore.js\":\"2bc287560a5f37da\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/cleanerIO.js\":\"d7e34f4b09ad0c94\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/cleanupAttachments.js\":\"252784d9782840fd\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/dataExtension.js\":\"57dbcf53c2ac171e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/downLane.js\":\"ad3cf64d646ebe90\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/index.js\":\"3d27af717ba8ac91\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/insertImageContribution.js\":\"e78c4d6250e78179\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/laneArming.js\":\"1d7225997c437f85\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/laneLock.js\":\"7e1a0364eada3678\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/mediaBlock.js\":\"a390118cba03b0b1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/mediaCapture.js\":\"013ef69a6f2c88ff\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/mediaLanes.js\":\"21e2f1246a8b66ff\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/mediaViewers.js\":\"8f29b3f70061fce4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/mediaViewersFacet.js\":\"a56e5023efd9f97f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/pasteCapture.js\":\"71bfced3702d8fc9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/resolver.js\":\"9be4328ada1863ad\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/retryUploadsAction.js\":\"0d9a28f814b33e16\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/storagePaths.js\":\"c2825c86759b2839\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/uploadDrain.js\":\"fbe49ec060e9e399\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/uploadLaneStatus.js\":\"9d4a6c8f67d7f803\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/uploadReconcile.js\":\"349351597c02fc10\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/uploadRecovery.js\":\"69fb81b952184ed0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/uploadStore.js\":\"16ef034f9aa2d9e5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/useAssetObjectUrl.js\":\"077b1a95f012c64d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"b42e1b020c797451\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks-view/BacklinksViewSection.js\":\"efaf9d842349e8c3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks-view/facet.js\":\"5287d10098cf2422\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks-view/index.js\":\"4a69c40bae933904\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks-view/prop.js\":\"bc9c43c0c044d0ff\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/BacklinkFilters.js\":\"dce428c709c8842e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"036a0f22d014a0ac\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/BlockEntry.js\":\"851c7d2180813007\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/LinkedReferences.js\":\"998e3b8faa5fb854\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"638ac55f74b59728\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/dailyNoteDefaults.js\":\"e41bacf9f4755ed9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/dataExtension.js\":\"26c31adf3ee23235\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/edgeExclusions.js\":\"0336df53daf1ddb2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/filterProperty.js\":\"e3a3016070cdef95\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/index.js\":\"014ba4a6b3380eae\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"ffcef3c4a56e2958\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/inline-counts/applies.js\":\"6630405034b942d1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/inline-counts/countQuery.js\":\"a410f28ea03bac48\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/inline-counts/expansionStore.js\":\"7c68c0851ecd1d4d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/inline-counts/index.js\":\"5a51a103732bb598\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"55acc6a3ca5d5b74\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/presentationInvalidation.js\":\"89898eeb21fd4bcd\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/propertyEditorOverride.js\":\"22905cf33a04c5e1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/propertyFilter.js\":\"2b3577d81baf1ba0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/query.js\":\"4d7ecadda1239e81\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/resolveFilter.js\":\"89ed2b759cdec824\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/sourceBatch.js\":\"96cfd61bc84b1312\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/sources.js\":\"c518f96097595750\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/useBacklinks.js\":\"f8435976050d986a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"4ebfcbd753cda102\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/birthday/BirthdayCelebration.js\":\"8a383b6317e39b1e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/birthday/BirthdayOverlay.js\":\"a546a1b41c62dbc8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/birthday/gate.js\":\"1550f3f56decbc29\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/birthday/index.js\":\"313104bffb2b1524\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/birthday/wolfTheme.js\":\"531f293f4d7e75df\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-drag/BlockDragLayer.js\":\"0b917e99c6486b1a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-drag/dragController.js\":\"5030798ef36b2d87\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-drag/dropTarget.js\":\"505ec7559f786622\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-drag/index.js\":\"b31275b64226a704\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-drag/projection.js\":\"715308d3eb00f8cc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-info/BlockMetaCard.js\":\"095492fd7f135d6e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-info/index.js\":\"7e2bc3df8a62b7b4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-tagging/AddTagDialog.js\":\"779580a6731595e0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"616f0079011924d8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-tagging/TagNameIssueHint.js\":\"b67285cef1acf65a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-tagging/addTagAction.js\":\"63d2664a7724d583\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-tagging/appendTag.js\":\"8ebc39a4d39c881f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-tagging/config.js\":\"9a5e05ee2d379cad\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-tagging/dataExtension.js\":\"40ed69a8d6739f9c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-tagging/index.js\":\"02ef73be429b47b5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-tagging/propertyEditorOverride.js\":\"1c28e37a660c0e07\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/breadcrumbs/BreadcrumbList.js\":\"4534f5ae84e32685\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"b5fdbf16fa104aa0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/breadcrumbs/Breadcrumbs.js\":\"0a1b8ee48b649136\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"d7f5a8e831b0fa62\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"b1b110d419ccc02e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/breadcrumbs/index.js\":\"d03f4ed3feebbcc4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"3659e47112a672d4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/CharacterCountItem.js\":\"a0f796ce5fbecc31\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/ProfilePropertyEditor.js\":\"d21a01d09b731a9d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/actions.js\":\"ec50d2d360ae8754\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/blockType.js\":\"7ddb2b9cf57210cb\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/charCount.js\":\"231457c9b3bc2df9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/dataExtension.js\":\"a26b15c7552a0455\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/index.js\":\"629cb994266b0747\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/profiles.js\":\"404ed30ccef9a8a9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/properties.js\":\"184390f360efe1ca\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/subtree.js\":\"013a66a83af1b99b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/textCounts.js\":\"dcc3246cf349f66c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/colemak-keybindings/index.js\":\"9941cca72d8bc0a7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/command-palette/CommandPalette.js\":\"67ee360d0969f99a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/command-palette/HeaderItem.js\":\"ea0df87debb1998e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/command-palette/context.js\":\"714db417091f69bd\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/command-palette/index.js\":\"88b0c1b798ebfcb6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/command-palette/selection.js\":\"cbd44e7347a13f05\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/command-palette/toggleStore.js\":\"55af28483d95f101\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/command-palette/useCommandPaletteActions.js\":\"138c12150b847612\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/ContributorBadges.js\":\"e502364ac6d2ba28\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/ProfilePicture.js\":\"35ae29da6c7e788e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/author.js\":\"fc8a55bebefe7ccf\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/codeMirrorExtensions.js\":\"d604d3cf248dcd69\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/dataExtension.js\":\"f09436b29195411d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/index.js\":\"eca00955c3f5bb24\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/mentionAutocomplete.js\":\"a8d1ddc1ec64a700\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/processor.js\":\"4c9058ab9210710e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/profiles.js\":\"99e887ca8d2195a9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/queries.js\":\"f66e765e805db4e4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/schema.js\":\"9526763db50824b2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/useCommentAuthor.js\":\"f31392729fed7d54\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"92dd5ee82468cb4b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/cursor-follows-scroll/followOrigin.js\":\"008593465947b3a8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/cursor-follows-scroll/index.js\":\"c9a2287dc098364a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"c27c06327948aed7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"cd74c85a8d121c49\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/CalendarGrid.js\":\"82bf3bf98083a029\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/DailyNotePicker.js\":\"f18bc0c774cc9e7d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"0b32f871460817ff\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/DateNavDecorator.js\":\"350acced948245b2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/DateScrubOverlay.js\":\"cb165fdf8a801488\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/DayPropertyControl.js\":\"2e4ef455cc4c3d5c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/DayValueReferenceControl.js\":\"abf3ba0750f01028\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/HeaderItem.js\":\"6f8cff568b8a8f76\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/ReschedulePicker.js\":\"3013508fcfcbb83c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/SpreadDatesDialog.js\":\"24dcbd0b541845ca\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/actions.js\":\"a2f919f1fabf0a5e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/blockDateAdapter.js\":\"37b4a9bbe4832be4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/calendar.js\":\"f060ccb12ac068db\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/dailyNotes.js\":\"2a173af8ce7bfe89\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/dataExtension.js\":\"3c42d3d37e4b1f5f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/dateScrubActions.js\":\"eba6118cba8e1f6c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/dateScrubGesture.js\":\"4e1c8a3cfbd6ec6d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/dateScrubGestureActions.js\":\"40e43f277f5cdfe4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/dateScrubRecognizer.js\":\"e70eb8a3657a1309\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/dayProperty.js\":\"57d38b139dd1ecd6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"1b685d67700c2dda\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/deletionGuard.js\":\"0ce3ae5766044aaf\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/dueQuery.js\":\"1e32c91190fd52e4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/index.js\":\"6b768559f8c5e769\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/landing.js\":\"9867f8e867d8f1c2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/localSchema.js\":\"c339ab43d857a2f3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/referenceDateAdapter.js\":\"6630e8990060a9de\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/rescheduleAction.js\":\"bd6a8afdeee0be2c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/schema.js\":\"173791b2f468a0fb\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/spreadBlockDates.js\":\"30ee8b00e091194e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/spreadDatesAction.js\":\"74c97a1c8ab51b4e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/today.js\":\"bfc896cde4be2f0c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"7f4f00d8fda7b9af\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"8ff7c6c45b077824\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/audit.js\":\"4197b94f46ec6f32\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/auditAction.js\":\"6edd45cb7b92996e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/auditRanges.js\":\"d17242170a0c56cd\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/diagnosticsSource.js\":\"b6e957ebaac3f740\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/divergenceScan.js\":\"0a6ce650c78609da\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/index.js\":\"f18178d5050351ce\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/propertyChildrenChecks.js\":\"179635a5df999afc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/referencesMirror.js\":\"2831fdd26f28ccf7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/rowJson.js\":\"877b25d09dacb882\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/schedule.js\":\"8cd87b8162d1e962\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/store.js\":\"dc66a2767e7ba5d5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-maintenance/action.js\":\"e7d3dca42be9ff76\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-maintenance/index.js\":\"8437c5e141f24fd1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-maintenance/plugin.js\":\"a238e3a365cf163c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"fe9bf45cef53babf\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/actions.js\":\"431bb81515e23636\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/changeMarker.js\":\"e11ac52fe4af8c50\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/diagnostics.js\":\"a11835e0707fd26f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/fileSystemAccess.js\":\"696f63e99c50e79c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/filenames.js\":\"e8f01be8d7aff1e0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/index.js\":\"03c4f6e6035d83f9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/mirror.js\":\"ac5da97b409a150b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/runLock.js\":\"4bc7a433632fcde6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/runtimeHealth.js\":\"4f79a9c3bac07ff8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/schedule.js\":\"9e27ea595e3b2a5e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/store.js\":\"fc0ddd776c797602\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/default-themes/index.js\":\"bd24d9bb6aa9d042\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/default-themes/themes.js\":\"16a789dbdf4567c9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/diagnostics/facet.js\":\"c8bf1a9e8fb0beaf\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/diagnostics/useDiagnostics.js\":\"62db929ef6192340\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extension-prompts/dismissals.js\":\"5be04673a9b7725e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extension-prompts/index.js\":\"257231cc1d332077\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extension-prompts/status.js\":\"e4fb7affc38ba2e1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extension-prompts/store.js\":\"9be508af280e67fb\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"2997006349fe4fd7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extensions-settings/ExtensionsSettings.js\":\"06b84234812c82d3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extensions-settings/actions.js\":\"4cd842111915ff49\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extensions-settings/config.js\":\"67e263ab0d7d73cc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extensions-settings/dataExtension.js\":\"0ba6a3fbfd98509a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extensions-settings/effect.js\":\"ea792144985e55e6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extensions-settings/index.js\":\"e08c180b570660de\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extensions-settings/propertyEditorOverride.js\":\"5cb6dd7949390a3a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extensions-settings/useToggleTree.js\":\"743298cb7d3c44ba\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extract-type/ExtractTypeDialog.js\":\"4c8d5c5489e3da33\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"8f1f967a29a84498\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extract-type/PropertyShapePicker.js\":\"642a09fdbe1a8a6a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extract-type/action.js\":\"4765f4d05ac485dc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extract-type/index.js\":\"f7918ef5279de55d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/find-replace/FindReplaceDialog.js\":\"c55f8dbb43993bb7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/find-replace/HeaderItem.js\":\"0cf88d981cd60865\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/find-replace/dataExtension.js\":\"87a90837ee9ead39\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/find-replace/index.js\":\"4abcfc39affc6ee2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/find-replace/search.js\":\"96be175272767972\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/find-replace/toggleStore.js\":\"844efa0156b6e903\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/LocationPropertyEditor.js\":\"d4226d77c58d76a3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/MapView.js\":\"0f7891fad124ea19\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/blockTypes.js\":\"f2adc3bf304cb8b4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/codeMirrorExtensions.js\":\"0bce418e9d501f34\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/createOrFindPlace.js\":\"e06a09a2509d4263\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/currentLocation.js\":\"03b1ceaca24b3f0f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/dataExtension.js\":\"893e4f3a1fa83a34\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/geoContentDecorator.js\":\"e3b6f9702e3c4d5f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/googlePlacesClient.js\":\"89d67b04876267ff\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/index.js\":\"79abb0f1133b661f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/locationsPage.js\":\"9a08b356ec9e0d21\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/mapViewport.js\":\"9556a61cb9c7af31\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/pickCurrentLocation.js\":\"4d0ed360465e816e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/placeAutocomplete.js\":\"1a610a42c51b96de\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/placeNameCollision.js\":\"846ae5f13e637a40\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/properties.js\":\"9748c69d9ab5d1bc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/propertyEditorOverrides.js\":\"7a42437a8889c317\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/query.js\":\"8009bd4946e9d3a7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/usePlaceSearch.js\":\"25567a27ac2c9174\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"ac8158d93d315cd8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"fccea4d9cbc5477a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"1951b34b9e1f0756\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/config.js\":\"8821602dbdf489f4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/dataExtension.js\":\"b198a3e8de9f7879\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/facet.js\":\"5dc3016df860acae\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/grouping.js\":\"94e3866a646b54b3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/index.js\":\"d8f9442c426bb069\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"a0425bff07e947b1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/query.js\":\"0dec649863db0000\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/resolveConfig.js\":\"e77c1b4f14035f0e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"40a09a535baefacb\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"9594e5d46665f978\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/HtmlDocumentContent.js\":\"5f964bcd240adc41\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/HtmlFrame.js\":\"89ec332e6cfc35da\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/actions.js\":\"65a7bdf7094ad5cb\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/blockType.js\":\"925e100c7bcca44f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/confirmRunScripts.js\":\"565602587c983097\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/dataExtension.js\":\"37216f59181ca7ac\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/frameAnnotations.js\":\"c698b4ec9a41de05\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/frameDocument.js\":\"4623343ade97af19\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/frameTheme.js\":\"e1db7163a0524dde\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/index.js\":\"b1322ff3584d0265\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/scriptConsent.js\":\"0d2d35389704fbad\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/sourceMap.js\":\"ac4d473fe520a003\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/useDocumentScripts.js\":\"d0318f7575c4036a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/interaction-metrics/index.js\":\"64fa23ae0d15934e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/interaction-metrics/record.js\":\"e71dced56035b2a5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/interaction-metrics/recordStore.js\":\"e5c833b310e331d1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/interaction-metrics/responsiveness.js\":\"80137e8ea916bb27\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/interaction-metrics/schedule.js\":\"d47a8078c34a38fd\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/interaction-metrics/sessionContext.js\":\"365b1dd3ce42ce69\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"5aa8992191b17e04\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"7af820504def870e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/actions.js\":\"2e1a617eefa2d2c4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/config.js\":\"48584600324baab7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/dataExtension.js\":\"8460aacbd6fe7d56\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/effect.js\":\"72e6b41b4e3db203\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/index.js\":\"625f1ad40da50311\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/keyCapture.js\":\"bf05d74c6e086fd3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/overrideStore.js\":\"a6f4caad61c406cc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"d6d163f89302357e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/left-sidebar/HeaderItem.js\":\"eb1a197f95f2c768\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/left-sidebar/LeftSidebar.js\":\"a7a13132d3fbaf29\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/left-sidebar/actions.js\":\"5be75e5d352b382c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/left-sidebar/facet.js\":\"84c6cc5b90d6f624\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/left-sidebar/index.js\":\"b37cbe66e98ae4c6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/left-sidebar/shortcuts.js\":\"71465d59b65fd094\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/left-sidebar/toggleStore.js\":\"a1f5af3ee9a2b0a9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/merge-blocks/MergePicker.js\":\"384f673521fa7180\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/merge-blocks/index.js\":\"02eef916b9d6ba4e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/merge-blocks/mergeAction.js\":\"0b2ef07750b72030\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/merge-blocks/strategy.js\":\"beb86bf037aca3e5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-bottom-nav/Button.js\":\"8e58d6df04e64cc1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"6d6125bbe073f869\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-bottom-nav/defaultItems.js\":\"52d3246c930eb1e3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-bottom-nav/facet.js\":\"b19f377c4393b931\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-bottom-nav/index.js\":\"3d952a86bc0af426\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"c45956c9470db26c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-keyboard-toolbar/actions.js\":\"3a9c893984810ff8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"42592202754639fc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-keyboard-toolbar/facet.js\":\"7c712ccf4a6c12ab\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-keyboard-toolbar/index.js\":\"4e6fe51b92cbdf49\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/move-blocks/MoveDestinationPicker.js\":\"7163db58bea9b946\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/move-blocks/blockSubtreeMembership.js\":\"25430363d95e2bd1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/move-blocks/contextMenuItem.js\":\"e787f6f5881c7cd7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/move-blocks/index.js\":\"8fa1fc57be6f8f47\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/move-blocks/moveAction.js\":\"ab4ff392ffb62999\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/move-blocks/moveBlocks.js\":\"2a2247d469901379\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/move-blocks/selectionAfterMove.js\":\"5bd8c36532acc33a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/onboarding/TutorialBanner.js\":\"b21c82292673f55a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/onboarding/action.js\":\"6c4a94e8de4c78b5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/onboarding/bannerDismissal.js\":\"d82ed9c8f5d92bc1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/onboarding/documents/cheatSheet.js\":\"c1c2563c4156023d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/onboarding/index.js\":\"24d4944c08933603\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/onboarding/keys.js\":\"c6362e39b167183d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/onboarding/landing.js\":\"7b6564674f58b999\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/onboarding/outline.js\":\"dc027ca920432802\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/onboarding/seed.js\":\"f697e9b83ad648b0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/PerfTrendDialog.js\":\"c65ddf090f97f3cb\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/analyze.js\":\"8c3c3cbcd7d26b50\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/diagnosticsSource.js\":\"2f36309317daf5a6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/index.js\":\"958537840c3b23a7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/load.js\":\"e308a66f9497882a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/monitorRun.js\":\"922f0ee93f1fb83b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/schedule.js\":\"56a68ae0f80411c3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/series.js\":\"343c71017363f413\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/store.js\":\"83bcae44cb00c62d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/trendAction.js\":\"e352abfb993c7b9f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/verdict.js\":\"c4f323590f8097d1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/plain-outliner/clickToEditAction.js\":\"8a99735ddf9f7163\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/plain-outliner/index.js\":\"a3ad42024124a97a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/plain-outliner/interactions.js\":\"85970c93901f2233\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"445267ea5356d820\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/properties-migration/MigrationGate.js\":\"fb88417425923c17\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/properties-migration/MigrationGateDialog.js\":\"f5bfc0fa13fd540c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/properties-migration/action.js\":\"8d26cc8768f699c3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/properties-migration/index.js\":\"e54c08b5e7e8f7fa\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/properties-migration/localRunMessage.js\":\"8799206a8fdb93d1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/properties-migration/plugin.js\":\"0726648c0c86c0b5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/properties-migration/progressReport.js\":\"7129ae8a0852c474\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/properties-migration/sweepProgress.js\":\"6c0ca3cdc5683258\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/property-rows/FieldRowRenderer.js\":\"61dc4738a24b7156\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/property-rows/ValueRowRenderer.js\":\"ea438b43bf2afa77\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/property-rows/actions.js\":\"c9ab3b3f86e425ac\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/property-rows/autocomplete.js\":\"3a8de06c0079bafd\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/property-rows/fieldRow.js\":\"8fcf3ed3fc9a7c3b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/property-rows/index.js\":\"dfd1a16b44f104ce\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/property-rows/referenceWarning.js\":\"4dd67f4b76afe1de\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/property-rows/valueAutocomplete.js\":\"7ca7255408508f2c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/property-rows/valueSchema.js\":\"939d7fd3108328de\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/quick-find/HeaderItem.js\":\"3da2d67c31cc9e12\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/quick-find/QuickFind.js\":\"6c4e796c5a581372\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/quick-find/index.js\":\"b28bd7799740dbe3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/quick-find/recents.js\":\"019c075408bfc1db\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/quick-find/resultItems.js\":\"8b2534ea54a78286\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/quick-find/selection.js\":\"acad9fab7d997f3f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/quick-find/toggleStore.js\":\"9931c870a9dd7eb9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/recents/HeaderItem.js\":\"5dcc11588c549c73\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/recents/RecentsPageBlockRenderer.js\":\"31ec7815070bccd8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/recents/grouping.js\":\"9606734fdec03d6d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/recents/index.js\":\"6a0ea19a3d60a553\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/recents/target.js\":\"6c24cee30ed19254\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/codeMirrorExtensions.js\":\"2954965e915ac465\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/contentPrefill.js\":\"37dc0b21ae2342bc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/dataExtension.js\":\"1c8c09177f2a2088\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/index.js\":\"8a204e2432175199\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"e5a5665731e4672a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/invalidation.js\":\"832d487946a0ac3e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/localSchema.js\":\"c1c3abbc0f44b7f7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/markdown/blockrefs/index.js\":\"6f65a5f4bf7b84e0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"5a74d93b3f427908\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/markdown/index.js\":\"2443f4cb1c4e5ab5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/markdown/referenceNode.js\":\"aad55989c963012e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/markdown/remark-reference-occurrences.js\":\"d45d65f63e21d24a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"c5c7f0fabdfd87c6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/markdown/wikilinks/index.js\":\"86067adc93382214\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"ca13e7285816f441\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"699708b20296a9ce\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/mergeRetargetProcessor.js\":\"7af9cc20ee08ffc8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/parseFence.js\":\"9ee57876db99a52a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/referenceParser.js\":\"2df21509b248bb6e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/referenceProjection.js\":\"44d3d52c7b941bc4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/referencesProcessor.js\":\"4342c626074d9a71\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/renameProcessor.js\":\"e40f6b87094349dc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/spanReplacement.js\":\"3d1535d4cfb0e53c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/rich-paste/htmlToOutline.js\":\"b4bfd68078190d76\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/rich-paste/index.js\":\"35763036cd2dfefc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/rich-paste/normalizeClipboardDom.js\":\"8eb3f8f757f912b1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/rich-paste/pasteDecision.js\":\"36c6e3a7c9fab398\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/action.js\":\"a655e9a50669c942\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/blockIds.js\":\"38d6ed065d35ceb7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/content.js\":\"051db0c60df89976\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/effect.js\":\"abc7f99c6eee20b5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/ids.js\":\"870e18d2969dc748\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/import.js\":\"0c975bc2dc94a5a2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/index.js\":\"a7b2bcb465c23884\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/plan.js\":\"6a9f9327bc94e8f5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/plugin.js\":\"c770dcf111908876\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/promotion.js\":\"9405ddc7ff48837b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/properties.js\":\"ae63f56a08983275\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/references.js\":\"c3493cb0f813e97c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/report.js\":\"2c82ec239d6710c5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/roamMemo.js\":\"f4d3dd51fbd5b563\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/runtime.js\":\"724d08ed825fdbcd\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/schemaReconciliation.js\":\"7b84479bb3894a84\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/srsMarkers.js\":\"70e7557d9acdd077\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/todo.js\":\"70d0ee624e8cb3f5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/typeCandidates.js\":\"13fe6c9411678eb6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/types.js\":\"b6161b2199dfd36c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/search-health/index.js\":\"8dc98f545e183a3d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/search-health/store.js\":\"423b7a28a0af99cc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/shortcut-help/HeaderItem.js\":\"98418ec3d9f5f32d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"06999e9cea7c8745\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/shortcut-help/index.js\":\"ea8db7ca4e5ebad0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/shortcut-help/model.js\":\"101db4679e78945e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/shortcut-help/toggleStore.js\":\"87c46a7ba30e7290\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/shortcut-help/useKeyInspector.js\":\"193227f81b3b1b8f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"207804bb74f737d0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/spatial-navigation/ShellDecorator.js\":\"854385ee2e22de42\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/spatial-navigation/actions.js\":\"32540a853ae3331b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/spatial-navigation/exclusionsFacet.js\":\"01d7c1566c6d09ff\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/spatial-navigation/index.js\":\"a3da44b4085d83df\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/spatial-navigation/shell.js\":\"0438707bfb633fe5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/spatial-navigation/surface.js\":\"7d210769acc5372a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/spatial-navigation/walker.js\":\"7a38d2b4f488322c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/RescheduleToast.js\":\"3469d9727f5cbdfc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/dataExtension.js\":\"5d2c4889e1fb0bed\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/index.js\":\"3fb4d723202ace74\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/indicator.js\":\"72fd53f0d890e911\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/moveSrsState.js\":\"32cb7cde2bd551a7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"9eb6e388393e73b3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/scheduler.js\":\"622777bce1c9d768\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/schema.js\":\"5e15d73ca391da22\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"7da52f66273ad5d5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/srsClipboard.js\":\"1ba3ac60b25db2b6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"5cbd95590039e26f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/DailyNoteReviewHint.js\":\"2bc7c048ccc335a5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/DeckPicker.js\":\"a90e85299f32047b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/ReviewControls.js\":\"ada458b273645aa0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/ReviewDeckRenderer.js\":\"4099f1c52766bda7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/ReviewSession.js\":\"18df294fe2d02839\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/actions.js\":\"7c91b0bb2d41d2fd\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/archive.js\":\"1e83bba6ec437569\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/dataExtension.js\":\"3f76d4d148308963\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/deck.js\":\"e4d69ca52fa95991\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/dueQuery.js\":\"1ff9ac4b41e399b2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/gradeDecision.js\":\"4c4c17a2f49527d5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/index.js\":\"61e80c1f7ce26e4e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/keyHints.js\":\"1a81711b96dcd9de\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/reviewCardLayout.js\":\"a66a62886877e520\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/reviewProgress.js\":\"d56f9c2f914b5c79\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/schema.js\":\"6cc3b903d11e4ff3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/useDueCards.js\":\"f3985f279f3c5a1c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/startup-metrics/index.js\":\"16cc817bdb1a2e01\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/startup-metrics/record.js\":\"4775e2873ea44e82\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/storage-persistence/index.js\":\"0f55504c5d18cae6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/storage-persistence/persistenceStatus.js\":\"13b1352d0444450c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/storage-persistence/requestAction.js\":\"56a11d531112d2bf\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/supertags/TypeChipsDecorator.js\":\"64e4cb3f811fd929\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/supertags/codeMirrorExtensions.js\":\"4b55b4f70eb12b8e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/supertags/index.js\":\"538602c416cf1bb9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/supertags/typeAutocomplete.js\":\"bb4309a9c2e6c464\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"4786552a68fb003e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/swipe-quick-actions/actions.js\":\"3d076cdc03edfd44\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/swipe-quick-actions/anchor.js\":\"bb54a7f962ea2404\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/swipe-quick-actions/events.js\":\"2d9968d074bc264c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/swipe-quick-actions/gestureActions.js\":\"c31e8cc0491063f2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/swipe-quick-actions/index.js\":\"599bedf02c1f9057\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"4532479dc214a35b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/sync-metrics/collect.js\":\"7b95609e1b365762\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/sync-metrics/index.js\":\"b60226a46f83975b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/sync-metrics/record.js\":\"4efc5ec06c753a9d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/system-status/RejectionDialog.js\":\"5d38b5bc6d587b9c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/system-status/SystemStatusHeaderItem.js\":\"6eab5f0498bc9110\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/system-status/index.js\":\"2aa778b7f562aaf7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/system-status/model.js\":\"4e50917cc8aa59f0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/system-status/queueCounts.js\":\"91782aa6d77d031d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/system-status/rejectedHelpers.js\":\"84e9abb09b4ccaf2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/system-status/rematerializeAction.js\":\"cab446d1bba30303\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/system-status/useHysteresis.js\":\"ca73d4c100885797\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/ColumnHeaders.js\":\"c09385a5dcf5047e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/QueryUi.js\":\"1ad004d260b2d121\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/TableLayout.js\":\"963cac4a3f92f247\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/actions.js\":\"41c05d8710b77e86\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/cellEdits.js\":\"0bfa7b5b7f1380d6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/childrenViews.js\":\"ceb9db2131d76ec9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/columns.js\":\"b034a4dd5a2c70da\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/controller.js\":\"ed68e43e5d3ec06d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/convert.js\":\"dcc9101fd134fbc5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/dataExtension.js\":\"a424d4e30b4cd0cd\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/index.js\":\"b0cefda2348304f6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/keys.js\":\"760fd9275becb642\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/model.js\":\"77b05e57e3916d83\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/query/QueryText.js\":\"1ffcf2e5a9f05389\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/query/backfill.js\":\"812d655985635aa2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/query/completion.js\":\"a7b1af03b49169d8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/query/format.js\":\"640c4b9684e24158\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/query/parse.js\":\"7779b4aa326497c0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/query/queryValue.js\":\"13be386ae1f630c4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/query/registrations.js\":\"bb130b1633c1ca7b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/query/source.js\":\"b8d871edcdfe6219\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/registry.js\":\"fd278f2d7a91229b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/rowGutter.js\":\"50434b302246ee8c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/rowVerbs.js\":\"0392a42a37619782\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/schema.js\":\"c5cfc196f108174c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/sort.js\":\"2e37847803c110a8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/theme-toggle/effect.js\":\"c535d606eaa552f7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/theme-toggle/index.js\":\"ecd66a7e59fe96f0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/theme-toggle/theme.js\":\"a321c6f3e35d34d6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/todo/actions.js\":\"aad4f9b9a51402b9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/todo/dataExtension.js\":\"b655ce08b246b098\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/todo/index.js\":\"8cb422334b223d6e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/todo/schema.js\":\"73b97cf7eaa4b3d6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/touch-selection/TouchSelectionLayer.js\":\"0befe3b0bd1093c7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/touch-selection/actions.js\":\"822df37c238c0e7b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/touch-selection/defaultItems.js\":\"da8471ac6c72da53\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/touch-selection/facet.js\":\"b3d8d661594dd11b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/touch-selection/holdRecognizer.js\":\"4ced27177490af98\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/touch-selection/index.js\":\"955bf885556ccdd2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/update-indicator/UpdateIndicator.js\":\"7c3a620f04583efe\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/update-indicator/index.js\":\"9c36e8869e0c7088\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/update-indicator/loadTimes.js\":\"d1f7563216c2dddb\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/VideoNotesRenderer.js\":\"0c50f8dc589b6b29\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/VideoPlayerRenderer.js\":\"ef3206db924494bb\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/VideoTimeStamp.js\":\"bd25e50ed72be585\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/actions.js\":\"a6b26d204e990f5c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/index.js\":\"d02e98e95d85d332\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/markdown.js\":\"dd2dc0b881f71c7b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/notes.js\":\"ad4d3e2eb9d24d83\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/registry.js\":\"50956e35432d9234\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/remark-timestamps.js\":\"7da98d100d89d64d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/view.js\":\"141bf3f98dd8dd34\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/vim-link-hints/LinkHints.js\":\"0f6732584cb92bd7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/vim-link-hints/index.js\":\"252ce0a523cea1aa\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/vim-link-hints/model.js\":\"215bce07084c4263\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/vim-link-hints/settings.js\":\"36e6cad0d69fcc94\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/vim-normal-mode/actions.js\":\"ec84316682ef8a8b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/vim-normal-mode/index.js\":\"fff9ad2ac46c5358\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/vim-normal-mode/interactions.js\":\"eb47c2c617ecaac2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/workspace-header/index.js\":\"8362b4829888132b\",\"/knowledge-medium/pr-preview/pr-1953/src/registerServiceWorker.js\":\"4e6fe23db7432294\",\"/knowledge-medium/pr-preview/pr-1953/src/requestPersistentStorage.js\":\"3c74ba6140eeda75\",\"/knowledge-medium/pr-preview/pr-1953/src/services/authRequestDeadline.js\":\"0b0a1e8aacb93473\",\"/knowledge-medium/pr-preview/pr-1953/src/services/authStorage.js\":\"600c34179f6cee88\",\"/knowledge-medium/pr-preview/pr-1953/src/services/powersync.js\":\"0ac4e4b299e6dd11\",\"/knowledge-medium/pr-preview/pr-1953/src/services/supabase.js\":\"d53db03abd312523\",\"/knowledge-medium/pr-preview/pr-1953/src/services/uploadErrorClassifier.js\":\"fa28f53aa59f87a4\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/ActiveContexts.js\":\"1c5c3179b3c75867\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/HotkeyReconciler.js\":\"e2129cb9d9532acf\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/WipeLocalDataDialog.js\":\"0af2628000780e34\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/actionDispatch.js\":\"e89d6630fa7df7aa\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/actionKeyHints.js\":\"2e73bbe10bfda772\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/actionRefItems.js\":\"56831041f4227020\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/applyKeybindingOverrides.js\":\"069e7665440a258d\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/blockActions.js\":\"618bc5ba2da132ad\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/blockMergeGesture.js\":\"bbfd4d2dcf8b34d4\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/canonicalizeChord.js\":\"6c5f61f03b613795\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/defaultContexts.js\":\"58d474eecf47e750\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/defaultShortcuts.js\":\"c503755cc1b3aca0\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/effectiveActions.js\":\"ddb3f8b1b9be2efc\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/formatChord.js\":\"9d73a98df9238353\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/gestureAction.js\":\"ea307a8d82871611\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/gestureBinding.js\":\"21133394a7c8c2c1\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/holdRegistry.js\":\"18ac121e52d0f2e0\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/keybindingConflicts.js\":\"077bd4300149bb0f\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/keybindingOverrides.js\":\"ea35f9024e1cb632\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/pointerAction.js\":\"de9284b3b1f20af1\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/resolve.js\":\"eeb0bff2d0014d65\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/runAction.js\":\"1a316adb957947cc\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/sequenceMatcher.js\":\"5f49fd1a6cad64b1\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/types.js\":\"912295d665b9bb95\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/useActionContext.js\":\"6491b8d9831b52c3\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/useActionDiscovery.js\":\"c04d4cbec4b766d2\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/utils.js\":\"3e6027bb96589e49\",\"/knowledge-medium/pr-preview/pr-1953/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1953/src/sw/bootStore.js\":\"c810cbf326feeabd\",\"/knowledge-medium/pr-preview/pr-1953/src/sw/previewDatabases.js\":\"3d863e4c16cdd0c2\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/byteTransform.js\":\"12e0bc0d9ce44e1d\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/attachmentCleaner.js\":\"ab0c9c99024cd655\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/bundle/attachmentParts.js\":\"fb8078ba0b488c8c\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/bundle/bundleParts.js\":\"6c6186305fa7d81e\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/bundle/bundleRecord.js\":\"6e49712db38a8f21\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/bundle/manifest.js\":\"2db144ffd0086e75\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/bundle/takeBundle.js\":\"777f9e1a64837648\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/bundle/verifyBundle.js\":\"1cd96ff39a55363d\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/cleaningStage.js\":\"d4c267939386366c\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/conversionKey.js\":\"89c99d1c4c5defe2\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/conversionServer.js\":\"577571736e7deca9\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/flip.js\":\"a5aa5ea1349c646b\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/flipAttempts.js\":\"cef98e861df6ae69\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/pages.js\":\"fdf4bf03f6d39125\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/preflight.js\":\"1d3f9206295072fe\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/reseal.js\":\"f7f4634342098323\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/runConversion.js\":\"3ac0aa566a76cd28\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/runLock.js\":\"b6280493108943a8\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/sealing.js\":\"b0a4fd523f8cf572\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/sealingStage.js\":\"8d4082d8e3909a00\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/stage.js\":\"c254ba1cc7c620b4\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/verifyReseal.js\":\"94956e60546ca5a1\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/aad.js\":\"b6719c47a45b833d\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/aead.js\":\"734a617fa6c4442e\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/base32.js\":\"2e1cd38ee1bf800c\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/base64url.js\":\"d170ff1b9d16d5a1\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/binaryEnvelope.js\":\"5d50fe04ffbe0c1f\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/byteAead.js\":\"ea99ba5cdcca450e\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/canary.js\":\"9b58e7bc034dce97\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/contentHash.js\":\"c22396c381491ad8\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/contentKey.js\":\"1aace8c9f425de4f\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/derivedIdNamespace.js\":\"ae58e165f5b94d59\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/envelope.js\":\"7f3a119596d9f2f3\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/hex.js\":\"48f85cf86f968c22\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/sha256Hex.js\":\"a04dc07250bb02d8\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/workspaceKey.js\":\"29281186828a304d\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/conversionState.js\":\"163b0bf9a2631467\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/flows/createEncryptedWorkspace.js\":\"dbe6d4476ede000d\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/flows/pastedKey.js\":\"ae42e466422e48fc\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"6438ed62f6ee8103\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/flows/upgradeWorkspacePin.js\":\"1e3d81190e1089a6\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/keyStore.js\":\"b9b1ac397ef3fa4b\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/mintWorkspaceKey.js\":\"33761110777be089\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/modePin.js\":\"fc4be53e72b467b4\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/openWorkspaceKeys.js\":\"f25e5b45835e5ede\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/resolveWorkspaceEntry.js\":\"39203f9518c49985\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/resolver.js\":\"135c1e4f3163b6a2\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/workspaceAccess.js\":\"3fd205c6ca2ddcae\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/transform.js\":\"fc52abbe15bc7c49\",\"/knowledge-medium/pr-preview/pr-1953/src/themeBootDefaults.js\":\"096c0aa621d0d82e\",\"/knowledge-medium/pr-preview/pr-1953/src/types.js\":\"b0ef1161e22d1e23\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/ClientLocalSettings.js\":\"ce0f89e34df1483b\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/abortableSleep.js\":\"5f034a5e0c06756f\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/array.js\":\"8e5de501fcd738a0\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/backlinkAutocomplete.js\":\"89666f5e2706d5a3\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/blockCrumbs.js\":\"85f7580b3c412515\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/blockrefAutocomplete.js\":\"e2e1beb21b79bc98\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/cadencedIdleJob.js\":\"3e8d9a28615481cc\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/callbackSet.js\":\"c663ad2434456f24\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/clientId.js\":\"29b16e4d39bb56c1\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/codemirror.js\":\"ed61d4904aab2479\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/codemirrorCompletion.js\":\"1496648b2db27781\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/copy.js\":\"ca9ac29a4ba4eb84\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/dailyPage.js\":\"f1d49d83844c3eae\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/dbForensics.js\":\"16d1e5cc554f7d74\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/dbForensicsHooks.js\":\"39ee742b154b5872\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/deleteBlockThroughUi.js\":\"1733d830403e5954\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/dialogs.js\":\"59bd1cd8a8807b30\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/dom.js\":\"1e1a695d5e0ed8a9\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/downloadBlob.js\":\"bb71b548190f8f0d\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/drawnWalk.js\":\"19579f1a200ffbe2\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/exportSqliteDb.js\":\"117feb021b282fee\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/fileSystemAccess.js\":\"b4161b90f35ed641\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/flipSlide.js\":\"3d815e8683380f5e\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/fnv1a.js\":\"0340276f046ef7a4\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/formatBytes.js\":\"0ed71bd9c85207d0\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/fuzzyRank.js\":\"9269b45410e1aed9\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/idbKeyedStore.js\":\"6e9ff8a7af862306\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/idleCallbackPolyfill.js\":\"e0e0c58aae24c5a6\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/keyboardAwareScroll.js\":\"dad8d90e82779662\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/keyboardViewport.js\":\"c06b9f554b773f75\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/lastWorkspace.js\":\"e6524e7ab7dc6a54\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/layoutColumns.js\":\"d6cb92507aa70d74\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/layoutSessionDom.js\":\"17143fbb0cc43440\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/layoutSessionId.js\":\"e938260f2992460c\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/linkClickGestures.js\":\"3fe2e1423ee81bae\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/linkTargetAutocomplete.js\":\"9e3098f79a56804b\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/localDbCorruption.js\":\"b23b16dd0b196caa\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/localDbRecovery.js\":\"b768a36812cd3972\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/markdownParser.js\":\"8847d642350f1365\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/memoize.js\":\"e01ac8cda6495fe3\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/nameFieldCommit.js\":\"d0211ee466aff5b4\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/nameList.js\":\"808e991cf1b7504d\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/navigation.js\":\"c0e4fc93905ae732\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/omnilinerNamespace.js\":\"c3516a9d527d2b3a\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/opfsPageScan.js\":\"c3298799d4774501\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/panelClearance.js\":\"b7c368c28c1481ed\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/panelHistory.js\":\"3b7eca36ee47427c\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/panelLanes.js\":\"6646f3b9a16f1d57\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/panelLayoutProjection.js\":\"09e3df952ad91ba4\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/panelScrollAnchor.js\":\"4e8eee3f33b66f39\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/panelUrlFlags.js\":\"c3a1350e5941ab1e\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/platform.js\":\"5b212c5e9051cf74\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/pluralize.js\":\"2acbebb9545f4952\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/propertyCreation.js\":\"605f14ca37eae45c\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/propertyNavigation.js\":\"007ddb0b0c00063b\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/propertyValueContext.js\":\"729c6b7fe5a4441f\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/react.js\":\"3ecc721c95408dae\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/relativeDate.js\":\"3a316b58987fe7c1\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/relativeTime.js\":\"b8b786fc9af75b2c\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/renderScope.js\":\"853ed140d81b3d25\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/resolvedThenable.js\":\"7698c0021e591dfe\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/routing.js\":\"eaeee418f027d082\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/safeMode.js\":\"b3b3183c1860ae54\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/scheduleIdle.js\":\"98927ace14529979\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/screenWakeLock.js\":\"ac9779143d3d1cca\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/selection.js\":\"07f90bb71ab8881d\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/softKeyboardGrab.js\":\"556dd7e1e787bc37\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/startupTimeline.js\":\"7d667852c7d8957b\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/state.js\":\"d4225dcb17f9e813\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/string.js\":\"a2cb1fb40cbc4d95\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/surfaceZoom.js\":\"4882addebd0132ea\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/time.js\":\"71451e6c9a84a221\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/toast.js\":\"90185e48605c7704\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/toggleStore.js\":\"eed6a400bb6416c0\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/untilStopped.js\":\"159d3d0c5d8f52c1\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/userActivity.js\":\"077352ed81aa213a\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/viewTransition.js\":\"154f73a6e6ff0f39\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/viewport.js\":\"f0aaead789b8734f\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/webLock.js\":\"617816b04f16350c\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/workspaceRecovery.js\":\"a51a460b0abf9d73\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/workspaceSnapshotStore.js\":\"a6051d2a6f9f0ea8\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-compiler-runtime.js\":\"7857c002f4ca3d9a\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-dom-client.js\":\"8719decb3400ffe6\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-dom-server-edge.js\":\"0a04083ce881d1f4\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-dom-server.js\":\"33e73665048f2b4b\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-dom-static-edge.js\":\"ba111a06eb66c35e\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-dom-static.js\":\"27a678877d45b609\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-dom-test-utils.js\":\"453200229a29f54b\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-dom.js\":\"ce31b8655a664459\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-jsx-runtime.js\":\"71f7f585254ae1de\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react.js\":\"c63e8764eacaa031\",\"/knowledge-medium/pr-preview/pr-1953/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1953/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1953/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

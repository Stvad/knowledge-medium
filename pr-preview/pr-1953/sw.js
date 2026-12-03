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
		buildId: "1ec9ba33ddb7-de3d78d6",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1953/\":\"ff53566a74125ba3\",\"/knowledge-medium/pr-preview/pr-1953/index.html\":\"ff53566a74125ba3\",\"/knowledge-medium/pr-preview/pr-1953/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1953/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1953/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1953/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1953/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1953/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1953/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1953/assets/FacadeVFS-Den0DOte.js\":\"0c3957e05ffa6d90\",\"/knowledge-medium/pr-preview/pr-1953/assets/OPFSCoopSyncVFS-ByZBYCFi.js\":\"385b0980685dd38e\",\"/knowledge-medium/pr-preview/pr-1953/assets/OPFSWriteAheadVFS-D-eb5-yH.js\":\"9e11894fc9c86c6d\",\"/knowledge-medium/pr-preview/pr-1953/assets/wa-sqlite-By4Xlvio.js\":\"cfbfa41396d17531\",\"/knowledge-medium/pr-preview/pr-1953/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1953/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1953/assets/wa-sqlite-async-Drb1sgeI.js\":\"eae08ce0e077523c\",\"/knowledge-medium/pr-preview/pr-1953/assets/worker-BWkr17Ta.js\":\"8523111a4da2f296\",\"/knowledge-medium/pr-preview/pr-1953/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1953/chunks/app-HuIsFcuw.js\":\"9e44d8e54f0d619b\",\"/knowledge-medium/pr-preview/pr-1953/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1953/index.js\":\"f8442bce99617f79\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1953/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1953/assets/AccessHandlePoolVFS-DK81M_74.js\":\"e419c19e4aea8437\",\"/knowledge-medium/pr-preview/pr-1953/assets/IDBBatchAtomicVFS-DGYZplXU.js\":\"8cb559bef6381183\",\"/knowledge-medium/pr-preview/pr-1953/assets/MemoryVFS-bqHDF5dZ.js\":\"70b98d1f0594fa79\",\"/knowledge-medium/pr-preview/pr-1953/assets/SimpleOpfsFileSystem-K2Z79Qo8.js\":\"0e5e8cd463cbbc2a\",\"/knowledge-medium/pr-preview/pr-1953/assets/mc-wa-sqlite-Cf61O0Rp.js\":\"a6eb435700a5c4c6\",\"/knowledge-medium/pr-preview/pr-1953/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1953/assets/mc-wa-sqlite-async-DkD7WqNf.js\":\"80228c3423584343\",\"/knowledge-medium/pr-preview/pr-1953/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1953/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1953/chunks/AccessHandlePoolVFS-BdrUV5nK.js\":\"62528349d08ef357\",\"/knowledge-medium/pr-preview/pr-1953/chunks/FacadeVFS-DUBJqpty.js\":\"6384b607433d8d71\",\"/knowledge-medium/pr-preview/pr-1953/chunks/IDBBatchAtomicVFS-F4rkuVyp.js\":\"d58b58ba223243d6\",\"/knowledge-medium/pr-preview/pr-1953/chunks/MemoryVFS-DmG29zhi.js\":\"0b026077ca48b319\",\"/knowledge-medium/pr-preview/pr-1953/chunks/OPFSCoopSyncVFS-HyU-DvOD.js\":\"d4dcffd321096f26\",\"/knowledge-medium/pr-preview/pr-1953/chunks/OPFSWriteAheadVFS-D4E-smX4.js\":\"b943fc5e23579ae2\",\"/knowledge-medium/pr-preview/pr-1953/chunks/Preview-5OiUc_xw.js\":\"67fdf791eb298295\",\"/knowledge-medium/pr-preview/pr-1953/chunks/SimpleOpfsFileSystem-C2r_X_Sk.js\":\"de058413dff3f1c2\",\"/knowledge-medium/pr-preview/pr-1953/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1953/chunks/card-BHe8sCXQ.js\":\"00c9e5eb9eb2accb\",\"/knowledge-medium/pr-preview/pr-1953/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1953/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1953/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1953/chunks/dist-DNhvjcWn.js\":\"d6c36c6eda7af6d3\",\"/knowledge-medium/pr-preview/pr-1953/chunks/freezeExtensionImports-DOSbvMBp.js\":\"cb1edbeb27fc6e13\",\"/knowledge-medium/pr-preview/pr-1953/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1953/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1953/chunks/mc-wa-sqlite-async-BtlF6kCb.js\":\"0d188d907b76a0ed\",\"/knowledge-medium/pr-preview/pr-1953/chunks/mc-wa-sqlite-lF25iMy1.js\":\"dcfe099b9dd1c96a\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-0LtEBYVb.js\":\"570dbbe72292c256\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-BCkD76n7.js\":\"eeec65753d3fb28e\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-BNyayoyU.js\":\"7937d65c0ed241ee\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-BjUZOzKc.js\":\"b0671a5ab7a8232f\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-CWIQTVBh.js\":\"ff170ad319c6bb29\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-JLmPQXqR.js\":\"1a197a4f8c3798d4\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-O-JceBOC.js\":\"813c329f0916559d\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-V00VI53n.js\":\"dac396f32af5b04b\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-dom-server-legacy.browser.production-Ovjo94fc.js\":\"6770d27b4c911885\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-dom-server.browser.production-14Li7oMt.js\":\"338657119e65534e\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-dom-server.edge.production-DgJQL2IZ.js\":\"08a137c5ce8985e0\",\"/knowledge-medium/pr-preview/pr-1953/chunks/server.browser-DVgrNeMy.js\":\"7af28b39babd62b2\",\"/knowledge-medium/pr-preview/pr-1953/chunks/textarea-CBf7nb5v.js\":\"6872cddc9b7dffd3\",\"/knowledge-medium/pr-preview/pr-1953/chunks/ui-gLqxrpPr.js\":\"a767e1b34fb67a44\",\"/knowledge-medium/pr-preview/pr-1953/chunks/wa-sqlite-C2vI2KJ-.js\":\"3e75b890508a5fc8\",\"/knowledge-medium/pr-preview/pr-1953/chunks/wa-sqlite-async-DWrjNI61.js\":\"df36acafffd3e9e5\",\"/knowledge-medium/pr-preview/pr-1953/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1953/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1953/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1953/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1953/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1953/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1953/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1953/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1953/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1953/src/App.js\":\"957a92bce895278c\",\"/knowledge-medium/pr-preview/pr-1953/src/appUpdate.js\":\"dd4db00ce8ccc8c6\",\"/knowledge-medium/pr-preview/pr-1953/src/appVersion.js\":\"3abd0fe3558ec577\",\"/knowledge-medium/pr-preview/pr-1953/src/bootstrap/initialLayout.js\":\"ee2cbc8d257b0453\",\"/knowledge-medium/pr-preview/pr-1953/src/bootstrap/openWorkspaceData.js\":\"3b9f2f2a5658cde4\",\"/knowledge-medium/pr-preview/pr-1953/src/bootstrap/resolveWorkspace.js\":\"a5cacd6c3a07bb69\",\"/knowledge-medium/pr-preview/pr-1953/src/bootstrap/workspaceBootstrap.js\":\"74b7d96c51111a6d\",\"/knowledge-medium/pr-preview/pr-1953/src/components/BlockComponent.js\":\"95e02584cd5bc4c5\",\"/knowledge-medium/pr-preview/pr-1953/src/components/BlockCrumbs.js\":\"086ea53dbd16afd8\",\"/knowledge-medium/pr-preview/pr-1953/src/components/BlockEditor.js\":\"55f3b9e1e9583f9d\",\"/knowledge-medium/pr-preview/pr-1953/src/components/BlockLoadingPlaceholder.js\":\"00dcbd9c0ec09400\",\"/knowledge-medium/pr-preview/pr-1953/src/components/BlockProperties.js\":\"f3887680fc8d62bf\",\"/knowledge-medium/pr-preview/pr-1953/src/components/BlockSearchPicker.js\":\"1ea89b51ddf3e792\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ConfirmBulkDeleteDialog.js\":\"71adf8c73459a09c\",\"/knowledge-medium/pr-preview/pr-1953/src/components/DividerHandle.js\":\"dd242f53a9f7a067\",\"/knowledge-medium/pr-preview/pr-1953/src/components/DraftEditor.js\":\"0d3825ad0ab4a3f6\",\"/knowledge-medium/pr-preview/pr-1953/src/components/GutterPill.js\":\"b96c8ef368b040e3\",\"/knowledge-medium/pr-preview/pr-1953/src/components/Header.js\":\"47c263604e8a44d0\",\"/knowledge-medium/pr-preview/pr-1953/src/components/LazyBlockComponent.js\":\"aedd43b54eaa5623\",\"/knowledge-medium/pr-preview/pr-1953/src/components/Login.js\":\"dcba8ecdda0b54a6\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ZoomableSurface.js\":\"62e137de9dd42326\",\"/knowledge-medium/pr-preview/pr-1953/src/components/editModeKeepalive.js\":\"38217458c6a05d25\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyDisplay/PropertyDisplayScope.js\":\"9ea5cb22424da716\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"7cb83f8764125226\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyEditors/RefPropertyEditor.js\":\"cb69aa3ebbfe3cb4\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyEditors/RefTargetTypePicker.js\":\"804e67ba323b6539\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyEditors/SelectPropertyEditor.js\":\"2a410f4f757ef192\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyEditors/TypesPropertyEditor.js\":\"b63c15b44c4c72b0\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyEditors/defaults.js\":\"02f263dbc4f110ce\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyEditors/kernelValuePresets.js\":\"16e418ee832545c3\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyEditors/selectablePresets.js\":\"b16e7c8f549f6a83\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyEditors/typesPropertyUi.js\":\"2672217bf5af375b\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/AddPropertyForm.js\":\"a47a3f67015fe6be\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/PropertyPicker.js\":\"3f738b8c4bd4e1a9\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/PropertyRow.js\":\"8119ed5fe93f6ec0\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/Rows.js\":\"52227edc3daed5b1\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/actions.js\":\"a09351a8a2549b4d\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/declarationOnly.js\":\"b410f2abdce27f4d\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/layout.js\":\"e04f0fb7f6f91835\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/model.js\":\"7353c9f2ea69f88e\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/shapeUi.js\":\"c0e090421629455a\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/shapes.js\":\"3a0394f982d9e4fb\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/usePropertyEditingActivation.js\":\"63f950170b42f38f\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/visibility.js\":\"31339f16c1f5b42e\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanelSections.js\":\"0078957b422f9ca5\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/BlockEmbed.js\":\"1ed8bdf4fa9bfccb\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/BlockLink.js\":\"25e4bdb71fbc552b\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/BlockRef.js\":\"19e625f0328c2b62\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/CompactReferenceLink.js\":\"ac9eb3bf9dbdfe04\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/ReferenceLink.js\":\"b485c63553c52bc3\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/cycleGuard.js\":\"1422c3a52dd5b235\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/cycleGuardContext.js\":\"f783caa81d494fae\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/linkInteraction.js\":\"7d9d4bc8f2a1be02\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/referenceLayout.js\":\"dfed1dbbdcdc4c80\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/useBlockRefAncestors.js\":\"a30122e9a89e3646\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/BlockGutter.js\":\"51ec46d1007a7961\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/BlockInfoDialog.js\":\"e081fb49ce1b645b\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/BlockReadText.js\":\"3298a84cebedf5d5\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/BlockTypeBlockRenderer.js\":\"e425b6714ad747c1\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/BulletHoverCard.js\":\"250caab65a1d54c8\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/CodeMirrorContentRenderer.js\":\"f921b32d44d568d1\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"4c2dd786eb693778\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/ColumnResizeHandles.js\":\"c93d15649cc8f529\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"3d62615909d882c2\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/DefaultBlockRenderer.js\":\"87ebded9a31046a8\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/LayoutRenderer.js\":\"423f5e18b0145641\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/MarkdownContentRenderer.js\":\"bd9015068ec09977\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/MissingDataRenderer.js\":\"c4c7a6a660308ca1\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/PanelRenderer.js\":\"97b841a8c428898f\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/PropertySchemaBlockRenderer.js\":\"8489a13e9d7317b7\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/TopLevelRenderer.js\":\"b7cd1d830dad8590\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/blockGutterMode.js\":\"c9454db5e6012844\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/blockTitleText.js\":\"43da5607539ffa98\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/fieldCreationKeydown.js\":\"1cceb323a5706162\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/layoutRootContext.js\":\"3231e92efabea033\",\"/knowledge-medium/pr-preview/pr-1953/src/components/typeChip/TypeChip.js\":\"266f5dff74a038d4\",\"/knowledge-medium/pr-preview/pr-1953/src/components/typeChip/chipStyle.js\":\"89b9a5483d3b33e2\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/anchored-floating.js\":\"bebf9441af8c5736\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/button.js\":\"c0264d3e11fa7e21\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/card.js\":\"ffb2cd744a124e6f\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/checkbox.js\":\"c11ac7ec96b68867\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/collapsible.js\":\"bd1d58d9119f6b1e\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/command.js\":\"f9fc1251ed699992\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/context-menu.js\":\"adf78eb3441f4b7c\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/dialog.js\":\"0d04d2b31887cd3a\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/dropdown-menu.js\":\"eee1d7ba40e98b53\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/floating-listbox.js\":\"ac7c5c2b59c1949b\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/index.js\":\"5ebb1e18a8809c62\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/input.js\":\"10df5e55ad20b94a\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/kbd.js\":\"fb65af28ffe32eed\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/label.js\":\"a9d72f7e8fd3b906\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/textarea.js\":\"0042b89df41331ac\",\"/knowledge-medium/pr-preview/pr-1953/src/components/useEditModeYieldKeepalive.js\":\"ff108353ae5028ae\",\"/knowledge-medium/pr-preview/pr-1953/src/components/util/BootFallback.js\":\"41ee6266a65e5c96\",\"/knowledge-medium/pr-preview/pr-1953/src/components/util/FocusedRowLazyMount.js\":\"ce5d15d71c84777e\",\"/knowledge-medium/pr-preview/pr-1953/src/components/util/LazyViewportMount.js\":\"52c770ca0229a3d7\",\"/knowledge-medium/pr-preview/pr-1953/src/components/util/LocalDbCorruptionFallback.js\":\"64ee8c68599cb058\",\"/knowledge-medium/pr-preview/pr-1953/src/components/util/error.js\":\"9db6bba841a9b646\",\"/knowledge-medium/pr-preview/pr-1953/src/components/util/lazyMountRegistry.js\":\"424a383832123737\",\"/knowledge-medium/pr-preview/pr-1953/src/components/util/suspense.js\":\"b0bcc1de175fb65c\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/CreateWorkspaceDialog.js\":\"4dfd522b9db4469f\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/PendingInvitations.js\":\"fa80d6b4b48fe22b\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/SyncProgress.js\":\"79ce19a1fd38c554\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/UnlockProgress.js\":\"50856521cb42716b\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/WorkspaceKeyGate.js\":\"d8a3b827404ac77c\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/WorkspaceSettingsDialog.js\":\"0ec3f6959859d035\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/WorkspaceSwitcher.js\":\"ec0fa9481bb9f428\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/WorkspaceSyncGate.js\":\"0f607ee0063e006c\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/conversion/ConversionFlow.js\":\"87cbd4be309aa78c\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/conversion/ConversionFlowHost.js\":\"874301dfce308eae\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/conversion/EncryptionSection.js\":\"015b388474aea2eb\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/conversion/attachmentPrompts.js\":\"e6c38bd8c3992870\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/conversion/bundleFolderPrompts.js\":\"91c867d61abd8e49\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/conversion/conversionFlowDeps.js\":\"df96b719a1e45b28\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/conversion/conversionFlowStore.js\":\"55619586f274e1dd\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/conversion/flowUi.js\":\"66f3b979729c4283\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/conversion/useConversionRun.js\":\"78d307e526a124d5\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/keyUi.js\":\"ed7dc7cda2b5a5d6\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/useCloseOnKeyLoss.js\":\"db15f988e8a16355\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/useCloseOnServerE2ee.js\":\"c72ef77543d9cdc5\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/workspaceUnlocked.js\":\"3c7a2cdcbc64a1bb\",\"/knowledge-medium/pr-preview/pr-1953/src/context/backgroundSubtree.js\":\"1d6827df1f09eb9a\",\"/knowledge-medium/pr-preview/pr-1953/src/context/block.js\":\"1db089620534628a\",\"/knowledge-medium/pr-preview/pr-1953/src/context/layoutWsContext.js\":\"30bdd74ec5279593\",\"/knowledge-medium/pr-preview/pr-1953/src/context/propertyDisplay.js\":\"c3aa7261de7f8250\",\"/knowledge-medium/pr-preview/pr-1953/src/context/repo.js\":\"285f21a093d0c8e0\",\"/knowledge-medium/pr-preview/pr-1953/src/data/aliasClaim.js\":\"ef8860eb007f76cb\",\"/knowledge-medium/pr-preview/pr-1953/src/data/aliasSeatNamespace.js\":\"5e3c9bf237f34913\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/blockData.js\":\"28904775494453ad\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/blockType.js\":\"b201e81e8d9de61f\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/changeScope.js\":\"aede7f6c049df435\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/codecs.js\":\"5bf8ea543f90b323\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/derivedData.js\":\"e9521ce019efafe1\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/errors.js\":\"c655853aa59c6892\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/events.js\":\"29684bb157581f0c\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/handle.js\":\"9e621d2a2f3336ba\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/index.js\":\"d3a12d394beb820c\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/mutator.js\":\"ba69f67ef3ef29e1\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/processor.js\":\"3bffa9cc48864b31\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/propertySchema.js\":\"bdd8b47c7b8a09fd\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/query.js\":\"5b631c4b31e22137\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/sameTxProcessor.js\":\"f497fa1455ce5e05\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/schema.js\":\"9e621d2a2f3336ba\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/tx.js\":\"9e621d2a2f3336ba\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/typedBlockQuery.js\":\"f2eb6a11b617ae97\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/user.js\":\"f6967873ae6b017a\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/valuePresetCore.js\":\"d9dc8cd76f22d89d\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/valuePresets.js\":\"b760a9e625b2f032\",\"/knowledge-medium/pr-preview/pr-1953/src/data/attachmentCleanerIOVerb.js\":\"6400a5f0a5b6ef89\",\"/knowledge-medium/pr-preview/pr-1953/src/data/block.js\":\"749df57030c7faf6\",\"/knowledge-medium/pr-preview/pr-1953/src/data/blockCache.js\":\"fbef0193cad5cadc\",\"/knowledge-medium/pr-preview/pr-1953/src/data/blockId.js\":\"5ee57e7b04757a2d\",\"/knowledge-medium/pr-preview/pr-1953/src/data/blockLiveness.js\":\"68e53ec5008314f9\",\"/knowledge-medium/pr-preview/pr-1953/src/data/blockMerge.js\":\"9586200fbb459020\",\"/knowledge-medium/pr-preview/pr-1953/src/data/blockSchema.js\":\"d211f7845f40cd08\",\"/knowledge-medium/pr-preview/pr-1953/src/data/blockTypeLookup.js\":\"06be9c67acb9dca6\",\"/knowledge-medium/pr-preview/pr-1953/src/data/blockTypes.js\":\"13465221b52599a8\",\"/knowledge-medium/pr-preview/pr-1953/src/data/childrenView.js\":\"95261b9cf79ee924\",\"/knowledge-medium/pr-preview/pr-1953/src/data/clientContext.js\":\"db07fe6744413d35\",\"/knowledge-medium/pr-preview/pr-1953/src/data/dbFileSiblings.js\":\"1361bd0214ef10b4\",\"/knowledge-medium/pr-preview/pr-1953/src/data/definitionSeeds.js\":\"dfdd7a33606e6945\",\"/knowledge-medium/pr-preview/pr-1953/src/data/derivedIds.js\":\"8f7dee1cbc99dea8\",\"/knowledge-medium/pr-preview/pr-1953/src/data/drawnSubtree.js\":\"1ddcaf9c84cbb80e\",\"/knowledge-medium/pr-preview/pr-1953/src/data/facetBridge.js\":\"0eae9ee362e520c1\",\"/knowledge-medium/pr-preview/pr-1953/src/data/facets.js\":\"cbf15926f6dbb7cb\",\"/knowledge-medium/pr-preview/pr-1953/src/data/globalState.js\":\"f256ab3cbdb35eb6\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/aliasClaimRederiveProcessor.js\":\"f4da9c8dc815297f\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/ancestorBatch.js\":\"ba9a2c5b3c287438\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/blockTypeTypeifyProcessor.js\":\"ff87ed8fc8deddfe\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/clientSchema.js\":\"82d31765fa6ea2f5\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/commitPipeline.js\":\"8451595760ca38bd\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/devAssertions.js\":\"13e21af7e127d456\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/firstSync.js\":\"abd7341e81d24577\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/freshInitialLoad.js\":\"88e91b15fad5fc9b\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/graphBackfillClaim.js\":\"6b3fd63fe71b110f\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/handleStore.js\":\"1ead4284826460cc\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/idleMarkerJobs.js\":\"9ad5be0ffbb78dff\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/initialDownload.js\":\"0dcc7de713f69bf0\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/initializeClientDatabase.js\":\"cf316037e9a4644a\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/jsonCanonical.js\":\"5c9032823d521360\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/kernelInvalidation.js\":\"40548e23acae05dd\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/kernelProcessors.js\":\"53153dd220b42826\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/kernelQueries.js\":\"d613a0aacbef856d\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/mergeTypeMembershipProcessor.js\":\"c7b3ad5c57bfba17\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/normalizeReferencesProcessor.js\":\"91a5fd4a7b20df3a\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/poolInstrumentation.js\":\"58a2e33d5e22ae99\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/processorRunner.js\":\"c305623f9522a400\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/propertyCellBackfill.js\":\"e930fc8b52c5660e\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/propertyChildMint.js\":\"9dafe88b8d3a3843\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/propertyChildrenProcessor.js\":\"7a143280ef7d6d03\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/propertyDefinitionChangeProcessor.js\":\"ce5a9d3e03f8768a\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/propertyDefinitionSynthesis.js\":\"4c8ddd1a8fdece1f\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/propertyKeyScan.js\":\"47d20fbe8b9a7045\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/propertySchemaResolution.js\":\"ff25c3f1e7076e9b\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/propertyValueEdits.js\":\"3c1e20c17c0dec91\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/raiseProtocol.js\":\"cc44ef7d66377fb1\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/readBatch.js\":\"12bf20fcf685bc94\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/readerCatchUp.js\":\"f224bb04f0e29517\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/refProjection.js\":\"19a2ffea7f1fe074\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/referenceTargetLookups.js\":\"58b2b8374cf601b7\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/referenceTargetProcessor.js\":\"e7fe2858f2b2771e\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/replayMerge.js\":\"7f9236f0875ef699\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/sqlBinds.js\":\"f72567d1ccfe792a\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"c29872e0a9456fe6\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/syncObserver/arrivalProcessors.js\":\"cef6a9dc4eaf66e8\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/syncObserver/invalidate.js\":\"4b5c08ee03e445cb\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/syncObserver/materialize.js\":\"a757c69aa7207f25\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/syncObserver/observer.js\":\"f1882a816fec22ba\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/syncObserver/reconcile.js\":\"c64b1b4075aa2fb5\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/timingMetrics.js\":\"ef1da02123b235ee\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/treeQueries.js\":\"f03bc157d99b4283\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/txEngine.js\":\"c104d0f46d5d131c\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/txSnapshots.js\":\"d3ff692fc64486ed\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/typedBlockQuery.js\":\"8ea1f39396d70165\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/undoManager.js\":\"993512b9dfd6f566\",\"/knowledge-medium/pr-preview/pr-1953/src/data/invalidation.js\":\"8d5c846d8d98607a\",\"/knowledge-medium/pr-preview/pr-1953/src/data/kernelDataExtension.js\":\"4cc49f87549d60a1\",\"/knowledge-medium/pr-preview/pr-1953/src/data/kernelPage.js\":\"8bd40d8e1dc79cbb\",\"/knowledge-medium/pr-preview/pr-1953/src/data/kernelValuePresetCores.js\":\"af0a874cf3118d90\",\"/knowledge-medium/pr-preview/pr-1953/src/data/localDbCorruptionSignal.js\":\"cb407ee1c1fef84c\",\"/knowledge-medium/pr-preview/pr-1953/src/data/localDbStorage.js\":\"058a97772fa37c9c\",\"/knowledge-medium/pr-preview/pr-1953/src/data/localDbVfs.js\":\"7f707a992a61a159\",\"/knowledge-medium/pr-preview/pr-1953/src/data/localSchema.js\":\"3c8f7d9c10079300\",\"/knowledge-medium/pr-preview/pr-1953/src/data/maintenance.js\":\"ed7165dc9d3506d6\",\"/knowledge-medium/pr-preview/pr-1953/src/data/mergeProperties.js\":\"f329776a26c4b471\",\"/knowledge-medium/pr-preview/pr-1953/src/data/metricsConsoleHook.js\":\"c5a439cc0213ba3b\",\"/knowledge-medium/pr-preview/pr-1953/src/data/migrationsPage.js\":\"3bc26b54f830ca3b\",\"/knowledge-medium/pr-preview/pr-1953/src/data/mutators.js\":\"5f1dd03ca05bcbfd\",\"/knowledge-medium/pr-preview/pr-1953/src/data/orderKey.js\":\"bc265f7a0572bed9\",\"/knowledge-medium/pr-preview/pr-1953/src/data/orderKeyPlacement.js\":\"3c5b8252c87bd7a1\",\"/knowledge-medium/pr-preview/pr-1953/src/data/outlineSurface.js\":\"a3dc25154dda155a\",\"/knowledge-medium/pr-preview/pr-1953/src/data/pendingEditorContent.js\":\"6251d91726b51e1f\",\"/knowledge-medium/pr-preview/pr-1953/src/data/pendingUploadsSql.js\":\"45ebb6e53adda9a1\",\"/knowledge-medium/pr-preview/pr-1953/src/data/pluginStateExtensions.js\":\"4a013c5f5174d3fe\",\"/knowledge-medium/pr-preview/pr-1953/src/data/powerSyncLogger.js\":\"e797564bc7d187ec\",\"/knowledge-medium/pr-preview/pr-1953/src/data/projectorRuntime.js\":\"edf274aa5b27335b\",\"/knowledge-medium/pr-preview/pr-1953/src/data/properties.js\":\"ca8c7f54ae36e7c8\",\"/knowledge-medium/pr-preview/pr-1953/src/data/propertiesPage.js\":\"42d97993d0e20c4c\",\"/knowledge-medium/pr-preview/pr-1953/src/data/propertyChildren.js\":\"5ab9b5ecfca1b50d\",\"/knowledge-medium/pr-preview/pr-1953/src/data/propertyDefinitionFanout.js\":\"bd0f127f96b1973b\",\"/knowledge-medium/pr-preview/pr-1953/src/data/propertyDefinitionMetadata.js\":\"c1ce287c130c62cc\",\"/knowledge-medium/pr-preview/pr-1953/src/data/propertyDefinitionRegistry.js\":\"459a3c5e86675d58\",\"/knowledge-medium/pr-preview/pr-1953/src/data/propertyDisplayMode.js\":\"01ddec68c55fc9ce\",\"/knowledge-medium/pr-preview/pr-1953/src/data/propertyRowCreation.js\":\"eb6f6e76ea12434b\",\"/knowledge-medium/pr-preview/pr-1953/src/data/propertySchemaCreation.js\":\"c7d7faf72d975be1\",\"/knowledge-medium/pr-preview/pr-1953/src/data/propertySeeds.js\":\"f5543cb2cf37b7fb\",\"/knowledge-medium/pr-preview/pr-1953/src/data/recentsPage.js\":\"824da674b9835ec8\",\"/knowledge-medium/pr-preview/pr-1953/src/data/refTargetComparableProperty.js\":\"dd7be7591f940689\",\"/knowledge-medium/pr-preview/pr-1953/src/data/referenceBlock.js\":\"febe827e6c46e806\",\"/knowledge-medium/pr-preview/pr-1953/src/data/rejectedUploads.js\":\"87ed7eec6145e98d\",\"/knowledge-medium/pr-preview/pr-1953/src/data/releasePowerSyncConnection.js\":\"4a92157b4a0814da\",\"/knowledge-medium/pr-preview/pr-1953/src/data/repo.js\":\"d9992bc05f03275a\",\"/knowledge-medium/pr-preview/pr-1953/src/data/repoProvider.js\":\"7547f380c339257d\",\"/knowledge-medium/pr-preview/pr-1953/src/data/rowProperty.js\":\"b2a333df3f2575a6\",\"/knowledge-medium/pr-preview/pr-1953/src/data/searchFilter.js\":\"17764a88c205127f\",\"/knowledge-medium/pr-preview/pr-1953/src/data/seedIdentityLedger.js\":\"33021a503ab54cd3\",\"/knowledge-medium/pr-preview/pr-1953/src/data/stateBlocks.js\":\"f335ed438b5dff7d\",\"/knowledge-medium/pr-preview/pr-1953/src/data/structuralEditPolicy.js\":\"76e59b78407dd8f2\",\"/knowledge-medium/pr-preview/pr-1953/src/data/structuralInsert.js\":\"47f578585653e82a\",\"/knowledge-medium/pr-preview/pr-1953/src/data/subtreeDelete.js\":\"eb6e3b4503d16be1\",\"/knowledge-medium/pr-preview/pr-1953/src/data/syncStreamLock.js\":\"13add3c80058ff93\",\"/knowledge-medium/pr-preview/pr-1953/src/data/syncedTableSqlRecognizer.js\":\"c7b9232bda2f2d28\",\"/knowledge-medium/pr-preview/pr-1953/src/data/syncedTableWriteGuard.js\":\"be8bb1bd739023f6\",\"/knowledge-medium/pr-preview/pr-1953/src/data/targets.js\":\"56e739e69c31fbfd\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typeColors.js\":\"09dc5543f234c4af\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typeDefinitionMetadata.js\":\"2b65109fd943d4a0\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typeDefinitionRegistry.js\":\"449fa2cd38978cce\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typeExtraction.js\":\"efef8064a4f81ca2\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typeInitialValues.js\":\"654b4e0b62e443bc\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typePropertyGroups.js\":\"4808d5733c909ac7\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typeSeeds.js\":\"726822e3c8b30ca8\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typeTagger.js\":\"b6e4094a15d2fbde\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typedRecords.js\":\"e934779cd0f57569\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typesPage.js\":\"c90646c1cd094326\",\"/knowledge-medium/pr-preview/pr-1953/src/data/userPrefs.js\":\"7b141a5cf585ea20\",\"/knowledge-medium/pr-preview/pr-1953/src/data/userSchemasService.js\":\"e7c6b59be7c34ea9\",\"/knowledge-medium/pr-preview/pr-1953/src/data/userTypesService.js\":\"6ab467972bbb1de9\",\"/knowledge-medium/pr-preview/pr-1953/src/data/valuePresetRegistry.js\":\"8511d4a0c5177b11\",\"/knowledge-medium/pr-preview/pr-1953/src/data/visibleChildren.js\":\"25953b9e361cbc23\",\"/knowledge-medium/pr-preview/pr-1953/src/data/workspaceConversion.js\":\"b4e341b7a38fd446\",\"/knowledge-medium/pr-preview/pr-1953/src/data/workspaceFirstSync.js\":\"56fb54274afbbb91\",\"/knowledge-medium/pr-preview/pr-1953/src/data/workspaceIdNamespace.js\":\"3229bbe6531ea9ed\",\"/knowledge-medium/pr-preview/pr-1953/src/data/workspaceSchema.js\":\"2b5d27de5e4c3336\",\"/knowledge-medium/pr-preview/pr-1953/src/data/workspaces.js\":\"6b565163f5222acc\",\"/knowledge-medium/pr-preview/pr-1953/src/data/writeAheadLog.js\":\"be4f203b0187704a\",\"/knowledge-medium/pr-preview/pr-1953/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/BlockPasteShellDecorator.js\":\"d7866894fcb774db\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/atTrigger.js\":\"db6e8d779c83278b\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/autocomplete.js\":\"932a14123f0e0ff6\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/codeMirrorExtensions.js\":\"eda3bdefe085f8d5\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/contentFlush.js\":\"23d7e2d7ca513a6f\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/defaultInteractions.js\":\"43d27e17ac3e5108\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/editSettleSignal.js\":\"ab364ec1022df8a2\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/insertImage.js\":\"082b277183525b18\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/referenceCompletionRange.js\":\"cba0297b51b176d9\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/referenceTargetTypes.js\":\"7fc75f45e7afa655\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/syntaxContext.js\":\"9e68653913c37b22\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/triggerMatch.js\":\"ae625baf33b91253\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/AppRuntimeProvider.js\":\"9b2aa0388c214f50\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/BlockFocusShellDecorator.js\":\"73b2737e3ccd8820\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/ExtensionRenderBoundary.js\":\"a053dd86e7c481c1\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/PanelContentRecovery.js\":\"f2c5b471c0cef40c\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/apiCatalog.js\":\"baab4c0afadc2aa7\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/appRuntimeController.js\":\"b47bd9e848414b4b\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/approveExtensionHere.js\":\"177f27f0bf015bd6\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/armedCutAppMount.js\":\"e81f58c1c866efe4\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/batchableKeyedStore.js\":\"2f39fa2b850003d6\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/blockInteraction.js\":\"ce195dc3be8dd580\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/blockSelectionAction.js\":\"5a915503c2741cc3\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/buildApprovalRecord.js\":\"90daa61b21acc00f\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/compileExtensionModule.js\":\"a2da0d7103df6988\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/compiledModuleCache.js\":\"ff49460e441b602c\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/continuousGestures.js\":\"6c19343c1bb41657\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/core.js\":\"8a8d83ef056a2869\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/defaultRenderers.js\":\"d7c57fd9ea463aaa\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/definitionFanoutAppMount.js\":\"4443933510cd7315\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/dialogAppMount.js\":\"686e03ce24e49dcc\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/dynamicExtensionSeeds.js\":\"dcde9ef9be4e1c63\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/dynamicExtensions.js\":\"7ba6f21dce5f0c24\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/exampleExtensions.js\":\"e1418fdf76e0c1a1\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/extensionApprovalStatus.js\":\"5788d974d439987d\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/extensionImportPolicy.js\":\"b6014446308b495f\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/extensionLoadErrorToast.js\":\"3d2c56cedbe33645\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/extensionLoadErrors.js\":\"2df06ef82817a28d\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/extensionLookup.js\":\"c6f27e97f071e3f9\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/extensionToggles.js\":\"731874216055946a\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/extensionUtilitiesCss.js\":\"3a5663b4415e4a8a\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/kernelPageDeletionGuard.js\":\"7c068a1ca7722b51\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/liveRuntime.js\":\"47266e7cd8381398\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/normalizeExtensionSource.js\":\"0b796047172d3e80\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/openExtensionsSettings.js\":\"74a2d1ba91d0ec16\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/overridesCache.js\":\"4302f531326f57d5\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/pluginIds.js\":\"42a30a210d1ab37b\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/processorRejectionToast.js\":\"855ddbb6f817a45a\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/runtimeActions.js\":\"f0ad42196cf10240\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/runtimeContext.js\":\"c640cf14449c69fc\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/staticAppExtensions.js\":\"87f20f54c7979bc7\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/staticDataExtensions.js\":\"1e505bb829a382fa\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/toastAppMount.js\":\"d8bdc59a13523bc9\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/transpileExtension.js\":\"63c3aada0d76dabd\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/useOverrides.js\":\"6cb98403895e5687\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/useShortcutSurfaceActivations.js\":\"b69d429052f2c809\",\"/knowledge-medium/pr-preview/pr-1953/src/facets/discoverToggleTree.js\":\"bd740e77b11f538b\",\"/knowledge-medium/pr-preview/pr-1953/src/facets/facet.js\":\"790cceb67980497c\",\"/knowledge-medium/pr-preview/pr-1953/src/facets/resolveAppRuntime.js\":\"9ddb16bb10b0fa5e\",\"/knowledge-medium/pr-preview/pr-1953/src/facets/runtimeEvents.js\":\"ee5d5a592e8c3180\",\"/knowledge-medium/pr-preview/pr-1953/src/facets/togglable.js\":\"c0caebbb774ca6a8\",\"/knowledge-medium/pr-preview/pr-1953/src/facets/variantFacet.js\":\"47674915a8b367f1\",\"/knowledge-medium/pr-preview/pr-1953/src/facets/verbFacet.js\":\"956e041f6b225c2d\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/block.js\":\"cf786a13b2387156\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/focusedChild.js\":\"1008e7b1e03e34a1\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/propertySchemas.js\":\"aabf539ad63ebe44\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/typeRegistry.js\":\"15a39d17112b68eb\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useAncestorCrumbs.js\":\"9f237b92c16418b0\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useAutocompleteListbox.js\":\"c3ace496b0d46b9e\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useDebouncedSearch.js\":\"1488d2229fe47688\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useDebouncedValue.js\":\"055543fd71d3f680\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useFacetValue.js\":\"02053b9bdcb8014f\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useIsFocalRender.js\":\"46ef456bb0651c6f\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useIsReadOnly.js\":\"3196746c4fe1b79a\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useMaterializeBacklog.js\":\"50b6c0c812bc52dc\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useMinuteClock.js\":\"5caaa141df6e3df2\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/usePanelLayoutProjection.js\":\"767c40adabea5283\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/usePendingInvitations.js\":\"4a288bee6882f3a8\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useRendererRegistry.js\":\"399c083fd9017b08\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useRetainedFieldRows.js\":\"8e4291946658827b\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useWorkspaces.js\":\"d3fe8d37a72ab768\",\"/knowledge-medium/pr-preview/pr-1953/src/lib/utils.js\":\"1529cfbb47c025b8\",\"/knowledge-medium/pr-preview/pr-1953/src/main.js\":\"f58d71f37bdc8119\",\"/knowledge-medium/pr-preview/pr-1953/src/markdown/MarkdownImage.js\":\"413db353b56e2597\",\"/knowledge-medium/pr-preview/pr-1953/src/markdown/blockSeparators.js\":\"17bb9423057b7b23\",\"/knowledge-medium/pr-preview/pr-1953/src/markdown/context.js\":\"f4dc7fefce7c9fb1\",\"/knowledge-medium/pr-preview/pr-1953/src/markdown/defaultMarkdownExtension.js\":\"2236692d3fbd640b\",\"/knowledge-medium/pr-preview/pr-1953/src/markdown/extensions.js\":\"704c7b407be7a8b4\",\"/knowledge-medium/pr-preview/pr-1953/src/markdown/renderMarkdownHtml.js\":\"17a6e098fe84a87a\",\"/knowledge-medium/pr-preview/pr-1953/src/minimal-editor.js\":\"b6f6095d6c05e443\",\"/knowledge-medium/pr-preview/pr-1953/src/paste/armedCut.js\":\"1be69ab6b5273217\",\"/knowledge-medium/pr-preview/pr-1953/src/paste/captureMediaVerb.js\":\"233c0875f1a78399\",\"/knowledge-medium/pr-preview/pr-1953/src/paste/clipboard.js\":\"cbcf636fc96f3971\",\"/knowledge-medium/pr-preview/pr-1953/src/paste/decision.js\":\"f7ceec1a2ec934fc\",\"/knowledge-medium/pr-preview/pr-1953/src/paste/operations.js\":\"9ae653f1b52a8d1b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/account-header/AccountHeaderItem.js\":\"f61dae30f0e6eed9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/account-header/index.js\":\"cf64135d15d7ae21\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"0cf3822a14a753cd\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/askAgent.js\":\"0edc127ee07823eb\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/askedStore.js\":\"badca215a8f6bb88\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"5ae40d56e591bc72\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/chipState.js\":\"773425db484a2980\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/dataExtension.js\":\"0e7c22429c875e00\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/index.js\":\"24cc83eb12cb75e7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"cc7cea87e9bda498\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/retryAgent.js\":\"d514455bad6bb465\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/schema.js\":\"d2b055335e050541\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/AgentTokensDialog.js\":\"cc19dfbe8ea046f7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/BridgePairingDialog.js\":\"4291aca148a667d3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/addMedia.js\":\"92a871c6670b9d82\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/backlinks.js\":\"d1ebaff87f9b2797\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/block.js\":\"aacdd25a9241e0e7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/context.js\":\"32041be96dc973be\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/displayIds.js\":\"7eb41be6248b1172\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/index.js\":\"18743efeb4ca8b75\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/outline.js\":\"d80e7c548f2b2cb8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/properties.js\":\"20fd17054fa98d80\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/refs.js\":\"63e3263e5796dbd3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"fc8aa96fe9d597c8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/search.js\":\"9c6e0e96abc8c654\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/shared.js\":\"6ffb8f7156fc2bed\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"04b8b4a95bb1fa7e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/text.js\":\"20b87f7da65447fe\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentWrites.js\":\"d282b534501acd68\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/authoringCatalog.js\":\"39265b697d2d6df6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/blockRefTargets.js\":\"0129870dc772f0e7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/bridge.js\":\"ea657cb0ff95b85c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/bridgeLoop.js\":\"6904d9d0a0da7c22\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/changeHistory.js\":\"d6ae08262692151b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/commands.js\":\"74653072b4bbafe9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/commentsCommands.js\":\"29735ac13a946b5f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/dataExtension.js\":\"4ea33a8d0c24a0f6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/dataModelGuide.js\":\"3f24401599ed1658\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/dayPropertyInputs.js\":\"c38905470b374193\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/describeRuntime.js\":\"902fb628860a134a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/extensionLint.js\":\"000a9031d7784039\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/grainAudit.js\":\"d766b847f09933ad\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/healthCommand.js\":\"431789496d010098\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/index.js\":\"76f7e0c0fe1853b0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/presetIdentity.js\":\"c67e8659a7eda545\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"7174c76e9b4fc755\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/readMedia.js\":\"3640e611111d6561\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/schema.js\":\"8e6cef43a84ed463\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/serialization.js\":\"fb524711c5490658\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/targets.js\":\"b680ccba67afd09a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/tokens.js\":\"6bcddeb136576e2c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/watchEvents.js\":\"f1ca27ed3a9c5399\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/workspaceGuard.js\":\"6cc927989b32539d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/writeCommands.js\":\"01299bd6f906b131\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/alias/AliasCollisionToast.js\":\"72a52a0de5518013\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/alias/DuplicateNameBanner.js\":\"bb80f027588b421a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/alias/collisionMerge.js\":\"286824b97f5b9300\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/alias/dataExtension.js\":\"0751d96aa863c3ce\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/alias/index.js\":\"d3d319f9c5e832e8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/alias/mergeCollisionAction.js\":\"4142b5ff7135dffa\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/alias/pageStyling.js\":\"57d48e4a727cd10e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/alias/rejectionToast.js\":\"4826200ac2ba3056\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/alias/syncProcessor.js\":\"e478e19c0c0a63d6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/actions.js\":\"18d62e400e81ce9f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/addComment.js\":\"271574c5249fc393\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/anchor.js\":\"0405a9a313032908\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/anchorState.js\":\"0ff10b76ae4e6d88\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/commentCard.js\":\"c71cdbdc38bc78cb\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/commentLinks.js\":\"3109bcc6c0cbe792\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/commentMoveActions.js\":\"1fcc1cc76d7eed14\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/commentTargetPicker.js\":\"2df43e7f18283c9f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/confirmThreadDeletion.js\":\"f5ec77f282fffd67\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/container.js\":\"b00b01fd5651c6a3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/dataExtension.js\":\"ce95fced2e779acd\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/deleteComment.js\":\"8d12387fad4e0256\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/highlights.js\":\"f3caf0a4539a9028\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/index.js\":\"d626715872d3ffb5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/linkedCommentsPill.js\":\"430fd736eb02e58f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/margin.js\":\"ff0cb8af6e95a78a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/marginAnchorLinks.js\":\"6035615822bc9c1f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/marginSchema.js\":\"7db621405965ced7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/newComment.js\":\"547a19258344f7c1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/placement.js\":\"a66e1afebcd88543\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/queries.js\":\"e348e1ad20fc6bd7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/quotePosition.js\":\"b19f87511d468023\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/quotedIn.js\":\"be00aec3bf43e44b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/quotedRange.js\":\"85216b36e3290309\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/rangeRefs.js\":\"39e3b9dfcbf433b8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/readHighlights.js\":\"ab585a5313cb5353\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/readSelection.js\":\"7f9d90c9e85693b6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/readSelectionUi.js\":\"fe5568e7cf2532bc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/reanchor.js\":\"d98308d9456e2ba8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/schema.js\":\"eeb679a904e1db64\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/scope.js\":\"74271ebe7d9f7b77\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/scopeThreads.js\":\"7fe2efc762202ac6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/splitRetarget.js\":\"bd0e0f1c67232c7d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/suggestionCard.js\":\"c35cb781db6e1028\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/suggestions.js\":\"2d38dc7ddcb76892\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/summaries.js\":\"485b2a9808005969\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/summaryBatch.js\":\"89a7124b5d781a30\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/surface.js\":\"03dc6ed3c9cd3b68\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/threadNavigation.js\":\"cdeeb827cba7f973\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/threads.js\":\"dacab7540fe54e38\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/ui.js\":\"0092790dfb5b4cb9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/uiStore.js\":\"9e7dc89aeaadf8fe\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/app-intents/appIntents.js\":\"cf8ef8ea20c7be9a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/app-intents/index.js\":\"7b339473a02c8e33\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/app-update-prompt/index.js\":\"a33705add60c4247\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/app-update-prompt/status.js\":\"3f4fea794bfdff76\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"b2de5ccc2bcf7f59\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/MediaBlockRenderer.js\":\"8fed958a75e8ac3c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/MediaDownLaneReplicator.js\":\"dd001637b9869e8b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/MediaUploadReconciler.js\":\"aada2eaae0b494d1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/assetDownLane.js\":\"4d94c2812c98c49c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/assetResolver.js\":\"838ad804ff2a0487\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/assetUpload.js\":\"5560580617ce741b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/attachmentCleanerIO.js\":\"6a5e6fd4ec03839b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/audit/supabaseAuditIO.js\":\"1227a517a5b1210e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/blobStore.js\":\"a2e9e6ce955e4867\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/browserMedia.js\":\"524ea1e432f0e88e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/byteStore.js\":\"c3bdf465a67fa9c3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/cleanerIO.js\":\"d9b7217cc67f18b1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/cleanupAttachments.js\":\"08283447fa302f6d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/dataExtension.js\":\"0b8bc7e3daf99e49\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/downLane.js\":\"4353b5475d95fc09\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/index.js\":\"8801b6d372310f40\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/insertImageContribution.js\":\"9e4a7b995ab77506\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/laneArming.js\":\"3384539917719835\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/laneLock.js\":\"879a21868fa18391\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/mediaBlock.js\":\"d7bf11e63de39c78\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/mediaCapture.js\":\"db527e86a708ba6c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/mediaLanes.js\":\"026e4e29fcc0dd9a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/mediaViewers.js\":\"073d8a6cd8cd7d4f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/mediaViewersFacet.js\":\"81d1c88400ab34d7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/pasteCapture.js\":\"795597f46af9fe8a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/resolver.js\":\"2558346b7318733a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/retryUploadsAction.js\":\"e514fb7556fb7b5a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/storagePaths.js\":\"93849362b87d1325\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/uploadDrain.js\":\"38ffd2dfe1cb9ff7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/uploadLaneStatus.js\":\"698c7d0fc2f59bf1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/uploadReconcile.js\":\"32e449d7fc8f6e56\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/uploadRecovery.js\":\"c802e29f96a20703\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/uploadStore.js\":\"6ec7d1492ab75d57\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/useAssetObjectUrl.js\":\"a02c9abb86202316\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"34ef2a3e34fa78cc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks-view/BacklinksViewSection.js\":\"95d02337c9596aeb\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks-view/facet.js\":\"0bb16fc80d0fc2f4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks-view/index.js\":\"6d71fa582bed1f20\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks-view/prop.js\":\"96f2c1ee9e84c987\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/BacklinkFilters.js\":\"e5dc0309780fa16d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"f983f0170bf1c985\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/BlockEntry.js\":\"9bd466afefbc5cc2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/LinkedReferences.js\":\"c294e45f75461dc3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"e98a940f96ab009e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/dailyNoteDefaults.js\":\"a039635da345f58d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/dataExtension.js\":\"e2e0dc1e6966cabd\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/edgeExclusions.js\":\"a8aa355e8b381da9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/filterProperty.js\":\"a02fc77ac8e749c9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/index.js\":\"9c442a9d885c1b75\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"7ce2c5ffee0834ca\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/inline-counts/applies.js\":\"1de515f8f0a9b6d1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/inline-counts/countQuery.js\":\"cd8fe212ba1271dc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/inline-counts/expansionStore.js\":\"3260d8b3931929c9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/inline-counts/index.js\":\"c6dbfb475ebaae69\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"ac59a7b071334fa5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/presentationInvalidation.js\":\"d85dff40524c023f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/propertyEditorOverride.js\":\"eeb3b366b9110947\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/propertyFilter.js\":\"e41f23f7fcfef678\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/query.js\":\"78da7ee4b6ed859c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/resolveFilter.js\":\"161bf50cdb43d69a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/sourceBatch.js\":\"b6c8903cb8f51f28\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/sources.js\":\"89a35de666eee485\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/useBacklinks.js\":\"9964a3b3948c629d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"1a95aa22e1f72970\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/birthday/BirthdayCelebration.js\":\"d73567a9d0cec3c9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/birthday/BirthdayOverlay.js\":\"e83257f2bbdc6233\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/birthday/gate.js\":\"17e5500826369520\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/birthday/index.js\":\"e5b72fa32fcf1f6e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/birthday/wolfTheme.js\":\"66b8d02011149856\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-drag/BlockDragLayer.js\":\"174eb1a267218c79\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-drag/dragController.js\":\"3c7e9893a6a5f200\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-drag/dropTarget.js\":\"4b6c641a56f5f643\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-drag/index.js\":\"67360e8dcf932c6a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-drag/projection.js\":\"d2244066021fb9ff\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-info/BlockMetaCard.js\":\"25c09f64fc48315b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-info/index.js\":\"471fe77d996c46ac\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-tagging/AddTagDialog.js\":\"78573b7662d694ac\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"9e3bf68829448be0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-tagging/TagNameIssueHint.js\":\"c34e8f3625aae7ff\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-tagging/addTagAction.js\":\"8b701e54ecbd16f0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-tagging/appendTag.js\":\"ed0274468d8905aa\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-tagging/config.js\":\"449708b517ad081a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-tagging/dataExtension.js\":\"3ee28ccf37b6d3d8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-tagging/index.js\":\"6d7c44ad84c713bf\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-tagging/propertyEditorOverride.js\":\"7f63fb37ce4b2f7f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/breadcrumbs/BreadcrumbList.js\":\"20d9232bf0bacdc2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"a5eb70af7d847229\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/breadcrumbs/Breadcrumbs.js\":\"13e4ff6384b8c592\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"8da3c2559ed216ab\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"9596ea5aa646d48c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/breadcrumbs/index.js\":\"77af46097c988ca0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"72f3f4a277c5b482\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/CharacterCountItem.js\":\"abaeb67bc1cce776\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/ProfilePropertyEditor.js\":\"10f732427821dd8a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/actions.js\":\"ee08cc8a2f8c1c48\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/blockType.js\":\"b364ceac98289d81\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/charCount.js\":\"45ba8e4a573aef20\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/dataExtension.js\":\"32e378b890381687\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/index.js\":\"5e037616d65942ec\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/profiles.js\":\"f5f20b024ec305e9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/properties.js\":\"b197cb2b7c66f51f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/subtree.js\":\"4de66af76ee9a32e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/textCounts.js\":\"8c16ab463cb0f56c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/colemak-keybindings/index.js\":\"177f6f1407d23ec5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/command-palette/CommandPalette.js\":\"b810f9492dcd9854\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/command-palette/HeaderItem.js\":\"fb4c8d43c0b5848d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/command-palette/context.js\":\"d90aaea3508f86a5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/command-palette/index.js\":\"d44d7b894bcd2dfa\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/command-palette/selection.js\":\"474c3719c51cd273\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/command-palette/toggleStore.js\":\"1328fb3c56377b2e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/command-palette/useCommandPaletteActions.js\":\"805b8bdb9f6ba317\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/ContributorBadges.js\":\"eaac1359d10dff7a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/ProfilePicture.js\":\"0ee2de65eb4ebf8c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/author.js\":\"3fba332f8074e089\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/codeMirrorExtensions.js\":\"7f499eb10a4457b0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/dataExtension.js\":\"d7afa5507da6eb39\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/index.js\":\"f098e3a2098bb53d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/mentionAutocomplete.js\":\"f23f350cfbf05ca8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/processor.js\":\"29b693c631d2f33c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/profiles.js\":\"4bc2de76245c555f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/queries.js\":\"c840519de6539a1b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/schema.js\":\"f6109cb64dcf1547\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/useCommentAuthor.js\":\"507871ac64c000b4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"23759fb23af00de5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/cursor-follows-scroll/followOrigin.js\":\"1eefd53c24cfd891\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/cursor-follows-scroll/index.js\":\"59bd7112c11d441b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"6451c762d0687217\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"43b3f63d1b5d411d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/CalendarGrid.js\":\"4ea852d94637dfe6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/DailyNotePicker.js\":\"5411c6c489fe39a1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"3ce7b0d1264b9fb4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/DateNavDecorator.js\":\"3fbb48e210764e60\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/DateScrubOverlay.js\":\"6153f7819735c042\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/DayPropertyControl.js\":\"324c4fadc2bd0603\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/DayValueReferenceControl.js\":\"752d8e3e86911fdb\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/HeaderItem.js\":\"a5c6eb31a8c8f69d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/ReschedulePicker.js\":\"0600802338a3cb17\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/SpreadDatesDialog.js\":\"cd23bde1ecc8400f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/actions.js\":\"e9a48dd1a050ab7a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/blockDateAdapter.js\":\"667d4473fe4f1160\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/calendar.js\":\"97508c3d5d856b45\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/dailyNotes.js\":\"3ee52a4e56eaf04b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/dataExtension.js\":\"0b7edfe1eada567f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/dateScrubActions.js\":\"dbdc352afa4f182c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/dateScrubGesture.js\":\"2ae7aeed31d99aa3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/dateScrubGestureActions.js\":\"63c39e499ec025ec\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/dateScrubRecognizer.js\":\"82731559a67040aa\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/dayProperty.js\":\"83d0845249003682\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"4ac5736889f3f22a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/deletionGuard.js\":\"ae65f1e685513d48\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/dueQuery.js\":\"5c4541ac68fcd36d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/index.js\":\"710523ff79e42494\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/landing.js\":\"cd91fcca2d266673\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/localSchema.js\":\"a20307119d4f425f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/referenceDateAdapter.js\":\"62f307df9288249d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/rescheduleAction.js\":\"71ac1c902b570b28\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/schema.js\":\"1a76fee6c2129fd4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/spreadBlockDates.js\":\"6e4d3aadb37fc56a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/spreadDatesAction.js\":\"474e8d730407fb10\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/today.js\":\"75bfadee85531bcd\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"ece7322ee3e82490\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"24b20efdd042469a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/audit.js\":\"50d740e939139c7a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/auditAction.js\":\"b32b6a2371f85d2d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/auditRanges.js\":\"5b2f0b0234031f2c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/diagnosticsSource.js\":\"426422854a51f81a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/divergenceScan.js\":\"c571dad6af65b5c2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/index.js\":\"1057cdbf53f4a353\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/propertyChildrenChecks.js\":\"96ec7989360cc833\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/referencesMirror.js\":\"a4622fdb4b7180a2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/rowJson.js\":\"d7bad7bfde798b9d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/schedule.js\":\"b5ce028bf9b64b8d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/store.js\":\"94a9e451bc8402a0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-maintenance/action.js\":\"cb79f0c69178f40a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-maintenance/index.js\":\"873a09f51d4370d9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-maintenance/plugin.js\":\"4db6e3b0e2558a1d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"515d8ee7343736a9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/actions.js\":\"5c61fbb0841d74eb\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/changeMarker.js\":\"4ec8a68f93d4aad6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/diagnostics.js\":\"2f4db4221b088f5a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/fileSystemAccess.js\":\"08471c632ca43d9d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/filenames.js\":\"d44b1c0eb0f1112a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/index.js\":\"9bbb4150c72c38ef\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/mirror.js\":\"c900e07d0e46aa05\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/runLock.js\":\"12ec7a605022141f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/runtimeHealth.js\":\"96f7dacacbc6dcf9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/schedule.js\":\"53d274069e6f2593\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/store.js\":\"40e4430fc7202c90\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/default-themes/index.js\":\"c36b1caaea7daae4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/default-themes/themes.js\":\"0466facef69e0dee\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/diagnostics/facet.js\":\"7ebd1bb8b31ad8b6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/diagnostics/useDiagnostics.js\":\"6dc2c6a08cd3a7ef\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extension-prompts/dismissals.js\":\"4a2ef5d5a44a80f5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extension-prompts/index.js\":\"c09c4f76a04c5d15\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extension-prompts/status.js\":\"abbe5fbeb9a57dbd\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extension-prompts/store.js\":\"542e53a6ebad565f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"aee0c256c454836f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extensions-settings/ExtensionsSettings.js\":\"c0fa70f89591fc4e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extensions-settings/actions.js\":\"35ca6cd098227db6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extensions-settings/config.js\":\"5c73530b44c7ee54\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extensions-settings/dataExtension.js\":\"83ad4920d875167e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extensions-settings/effect.js\":\"41782f0825df1a0e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extensions-settings/index.js\":\"73ec16e4c4c619aa\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extensions-settings/propertyEditorOverride.js\":\"f86fb3bcebc58b8a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extensions-settings/useToggleTree.js\":\"de1d9555fdaa184a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extract-type/ExtractTypeDialog.js\":\"82eabf8f9194adbd\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"a98d44d945c60d8b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extract-type/PropertyShapePicker.js\":\"f56ee12ece70c578\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extract-type/action.js\":\"cbfb9d4a41bb0e62\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extract-type/index.js\":\"a03b16e2d8c0f011\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/find-replace/FindReplaceDialog.js\":\"d94a8f19bbd6b345\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/find-replace/HeaderItem.js\":\"dec5441c190fe36e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/find-replace/dataExtension.js\":\"905073bbfc24eed8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/find-replace/index.js\":\"71729a2c9eb47a16\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/find-replace/search.js\":\"13f873c8bea4b872\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/find-replace/toggleStore.js\":\"b527eaaf226dfa83\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/LocationPropertyEditor.js\":\"ec08a7d086eacb4a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/MapView.js\":\"8aa7a54b1ebe2a6a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/blockTypes.js\":\"fa5f8ebb88c02b4a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/codeMirrorExtensions.js\":\"6ffb66845470bf69\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/createOrFindPlace.js\":\"3b1fca037cec2d36\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/currentLocation.js\":\"40cfe8bdf2586058\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/dataExtension.js\":\"30ab4036a610f3e9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/geoContentDecorator.js\":\"c2276e54195b58a0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/googlePlacesClient.js\":\"e160fd53c6f1ba26\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/index.js\":\"034124683987f587\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/locationsPage.js\":\"69ea8fe1eaccfd48\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/mapViewport.js\":\"0e11422b65672ec8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/pickCurrentLocation.js\":\"63ebf3781bf7efa0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/placeAutocomplete.js\":\"d29b106bcbf481df\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/placeNameCollision.js\":\"7a4961406b0b7ad4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/properties.js\":\"46fb11e95af76bd3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/propertyEditorOverrides.js\":\"2f5c2c4149ab449c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/query.js\":\"227da5a6115123d9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/usePlaceSearch.js\":\"9b780f2208bc860c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"7b0c41e849f9a0c5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"3e5be050713c204e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"9c957d93aac46400\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/config.js\":\"ac2224040c20ce2f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/dataExtension.js\":\"a2ef9713c1aa2d36\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/facet.js\":\"82baeb99921a79cc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/grouping.js\":\"241eb86e95bea090\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/index.js\":\"12ca1570f64119af\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"adbee528fa904086\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/query.js\":\"10383f0d6eb7f525\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/resolveConfig.js\":\"c82bddf01a1bcba0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"4e69708b33200306\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"a6b13e24d7068fef\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/HtmlDocumentContent.js\":\"43b47ef6d1921f3f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/HtmlFrame.js\":\"0d1401b4b37132ed\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/actions.js\":\"945350dcb1163687\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/blockType.js\":\"c7c6f7dbd83965a7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/confirmRunScripts.js\":\"78c0e4bfc171cfca\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/dataExtension.js\":\"544275d6d035a479\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/frameAnnotations.js\":\"380daee4c0213732\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/frameDocument.js\":\"508c27f90c2b9f36\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/frameTheme.js\":\"3fb95dabcb5cf4ab\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/index.js\":\"7bf31aff213704c3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/scriptConsent.js\":\"d87d07bb5d60379f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/sourceMap.js\":\"ff2bf79c5c2f3661\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/useDocumentScripts.js\":\"642180028dc780d4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/interaction-metrics/index.js\":\"b06be6415bed6ad2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/interaction-metrics/record.js\":\"b5e0a9a68d8645b0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/interaction-metrics/recordStore.js\":\"4a0169a2e7401f14\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/interaction-metrics/responsiveness.js\":\"5f23e2e3cd63edf4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/interaction-metrics/schedule.js\":\"65e724d8be2ac8be\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/interaction-metrics/sessionContext.js\":\"c642ca2cb22085e3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"15a75260d9f718fd\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"cbfb81d7a05c3f64\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/actions.js\":\"3958d09752659ef2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/config.js\":\"06bcf7497937541d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/dataExtension.js\":\"a31d1068c8f7cc36\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/effect.js\":\"acf50a403f31a4b6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/index.js\":\"f1152fa591fb1050\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/keyCapture.js\":\"86593044c937c016\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/overrideStore.js\":\"afd52d57f2dfdbdb\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"ed422d94b01b9c7a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/left-sidebar/HeaderItem.js\":\"ab786a827abee365\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/left-sidebar/LeftSidebar.js\":\"447d5914b9ea1958\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/left-sidebar/actions.js\":\"5f7af2ee54e978c0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/left-sidebar/facet.js\":\"6c24541953afda7f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/left-sidebar/index.js\":\"a9847d498f9cfdda\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/left-sidebar/shortcuts.js\":\"2b358c623199cc02\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/left-sidebar/toggleStore.js\":\"333e9fe84bb8fc81\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/merge-blocks/MergePicker.js\":\"4a9653f04d62e5ab\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/merge-blocks/index.js\":\"6be3ec8f67b3c0b7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/merge-blocks/mergeAction.js\":\"7aa7dbc42c31206b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/merge-blocks/strategy.js\":\"2a79c0d4bfb92262\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-bottom-nav/Button.js\":\"8f6cb8378c581ac2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"8f6c8948ae3dd56d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-bottom-nav/defaultItems.js\":\"0605bd33f11d9bfa\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-bottom-nav/facet.js\":\"330cce53ede814ad\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-bottom-nav/index.js\":\"ad0c6eceba680214\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"bc23dc6c0d27760a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-keyboard-toolbar/actions.js\":\"4626663f39e44b5b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"b386d4e82074de95\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-keyboard-toolbar/facet.js\":\"2a17504289404c85\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-keyboard-toolbar/index.js\":\"a6248528e0a93db3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/move-blocks/MoveDestinationPicker.js\":\"c86584ecf56e7230\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/move-blocks/blockSubtreeMembership.js\":\"6ac92ae06e3145f0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/move-blocks/contextMenuItem.js\":\"85c16951620b21f5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/move-blocks/index.js\":\"b87a85b6609d103a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/move-blocks/moveAction.js\":\"20b3f26d07faad8d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/move-blocks/moveBlocks.js\":\"5d0256c44cf8df71\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/move-blocks/selectionAfterMove.js\":\"78a57fb75cbcb597\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/onboarding/TutorialBanner.js\":\"36bcf0ec305baa8a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/onboarding/action.js\":\"7c2dea59cdadd48d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/onboarding/bannerDismissal.js\":\"cc5058edce4a4332\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/onboarding/documents/cheatSheet.js\":\"da24d5fde5c06931\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/onboarding/index.js\":\"3557b8e531737bfa\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/onboarding/keys.js\":\"d95e47de17e70fc6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/onboarding/landing.js\":\"034d4d65c96fd78b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/onboarding/outline.js\":\"5bb25a670f177cb7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/onboarding/seed.js\":\"fa6619408a609385\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/PerfTrendDialog.js\":\"35a47a8783a40563\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/analyze.js\":\"3e08d162eea6b4ee\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/diagnosticsSource.js\":\"a0d9754b686a8769\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/index.js\":\"97d3c2bd2708b563\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/load.js\":\"b0a5172e5668ee5d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/monitorRun.js\":\"8b0d644e7513e04d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/schedule.js\":\"a276a0a99fcf6936\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/series.js\":\"6171e3af4715c6f3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/store.js\":\"235a708d26c53ad2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/trendAction.js\":\"f7a79fc2759e8f8b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/verdict.js\":\"55acaefae336cea2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/plain-outliner/clickToEditAction.js\":\"e7f2fed19d4eb23a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/plain-outliner/index.js\":\"63c9115a14c5db21\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/plain-outliner/interactions.js\":\"8168df6c2262fc88\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"afbadfab69b0156c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/properties-migration/MigrationGate.js\":\"f43148029a07ea3f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/properties-migration/MigrationGateDialog.js\":\"84a0788047fb9eff\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/properties-migration/action.js\":\"8b7f242e9dd05a21\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/properties-migration/index.js\":\"e172ddfcdde2f1b7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/properties-migration/localRunMessage.js\":\"125a9fabde96f2ee\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/properties-migration/plugin.js\":\"b9d1cfd0591731da\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/properties-migration/progressReport.js\":\"002c67ec7b719956\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/properties-migration/sweepProgress.js\":\"c9fa9a2e969b67e1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/property-rows/FieldRowRenderer.js\":\"19010f5a68d30458\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/property-rows/ValueRowRenderer.js\":\"64d6c5bd20695ca6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/property-rows/actions.js\":\"0753bd8d0a358c4a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/property-rows/autocomplete.js\":\"970c51bcd7d6a9ee\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/property-rows/fieldRow.js\":\"712c014c2b3e1b90\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/property-rows/index.js\":\"39be9f40a2d130c6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/property-rows/referenceWarning.js\":\"dfd25d621371fecd\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/property-rows/valueAutocomplete.js\":\"9f48fc005a93552e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/property-rows/valueSchema.js\":\"3d438d56f3ae8463\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/quick-find/HeaderItem.js\":\"bc7b7b89b73e737b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/quick-find/QuickFind.js\":\"3dbd5d7db5a5d625\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/quick-find/index.js\":\"4eb7f0ab7f4cf001\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/quick-find/recents.js\":\"27211096e997a637\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/quick-find/resultItems.js\":\"79324223773ca6f5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/quick-find/selection.js\":\"3fc65345b9337fe4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/quick-find/toggleStore.js\":\"c0e53147f2cb5510\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/recents/HeaderItem.js\":\"d6b13b67c5540d2e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/recents/RecentsPageBlockRenderer.js\":\"a6d0b993f744b9c1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/recents/grouping.js\":\"f1fdad4c5ce5df20\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/recents/index.js\":\"267288b5b38d7321\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/recents/target.js\":\"f7e7f893860c5408\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/codeMirrorExtensions.js\":\"72e8e616c689efe5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/contentPrefill.js\":\"1d1c16e9c31a8137\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/dataExtension.js\":\"52df1d34f4c5c775\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/index.js\":\"2a96dfd3d97cfd2d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"0d0198380103036a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/invalidation.js\":\"9f97e1a2dfea8214\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/localSchema.js\":\"db3767ae6715730d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/markdown/blockrefs/index.js\":\"06c880447c371f93\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"1cae0655fdf70c4b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/markdown/index.js\":\"067077f19ffc9b08\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/markdown/referenceNode.js\":\"6ba6d24022973cd2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/markdown/remark-reference-occurrences.js\":\"5e70016c964e1325\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"1ea5da89363bf8bb\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/markdown/wikilinks/index.js\":\"82ca980f0d4380f6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"888cc710851a1861\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"bd30c112a3f81c69\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/mergeRetargetProcessor.js\":\"22d77702c4086715\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/parseFence.js\":\"91b8f1c0726680f2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/referenceParser.js\":\"47cdf602af62f5f4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/referenceProjection.js\":\"5b5d7b0b65c29b31\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/referencesProcessor.js\":\"d5561789ee918abb\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/renameProcessor.js\":\"71cd132e8a9f6d25\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/spanReplacement.js\":\"0f53fc3998c4c1ce\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/rich-paste/htmlToOutline.js\":\"a3eead424f11d62b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/rich-paste/index.js\":\"c62b730388427d96\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/rich-paste/normalizeClipboardDom.js\":\"313575478289d76b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/rich-paste/pasteDecision.js\":\"403da5894897a5a9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/action.js\":\"999832be942b55bb\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/blockIds.js\":\"179be048efae4949\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/content.js\":\"a9cdae97da3f41b4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/effect.js\":\"49ee24ded1e61f76\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/ids.js\":\"94ed7d53fb0dd866\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/import.js\":\"f0b851e831af2c86\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/index.js\":\"afd0cf2dd26d3f06\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/plan.js\":\"18fb91297b19fbe6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/plugin.js\":\"c680d7b90e784b64\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/promotion.js\":\"76045d827fd9dae7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/properties.js\":\"f5289a9d54e6f057\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/references.js\":\"a24f9e594c8d025f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/report.js\":\"983e1146aa02930e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/roamMemo.js\":\"940a53b348494dc2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/runtime.js\":\"999f32e0eeebd4d4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/schemaReconciliation.js\":\"877bf502b262a98b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/srsMarkers.js\":\"103642d2573d30b9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/todo.js\":\"71328c9bae70fa5a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/typeCandidates.js\":\"0bfc2e6f945f1ab7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/types.js\":\"f9c43580effec26a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/search-health/index.js\":\"1ea624203f1ff573\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/search-health/store.js\":\"4c8f2df7afea2824\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/shortcut-help/HeaderItem.js\":\"8f07107f7de26edd\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"82f3f1a8fa05328a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/shortcut-help/index.js\":\"d85985c7916a6510\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/shortcut-help/model.js\":\"4e51b3ac930d233b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/shortcut-help/toggleStore.js\":\"27b42da7d96e045c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/shortcut-help/useKeyInspector.js\":\"5c94abd094c61a4c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"6f3e7591b8340bdc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/spatial-navigation/ShellDecorator.js\":\"ab7eed2350931e2b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/spatial-navigation/actions.js\":\"7fd2f54569064e14\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/spatial-navigation/exclusionsFacet.js\":\"c5faa4f0b6b1048f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/spatial-navigation/index.js\":\"ad3ee509674ef640\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/spatial-navigation/shell.js\":\"bea883ee63d5fcd2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/spatial-navigation/surface.js\":\"813721bf593c30fe\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/spatial-navigation/walker.js\":\"e0d49fb767023a93\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/RescheduleToast.js\":\"161c7bbe5b2621be\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/dataExtension.js\":\"2b1ea04914e794bb\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/index.js\":\"622582729b562768\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/indicator.js\":\"1df6abce63431b68\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/moveSrsState.js\":\"eb6a32a726295682\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"dcdc25769c933c80\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/scheduler.js\":\"ac8a37af073b2d76\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/schema.js\":\"b15ef96f7180b230\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"5629537f9a8345e0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/srsClipboard.js\":\"3bb35608b5c247ce\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"b4921b2ee35375d3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/DailyNoteReviewHint.js\":\"c8577198941b9af0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/DeckPicker.js\":\"99eb07f24486d00c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/ReviewControls.js\":\"4faf84fcc4691979\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/ReviewDeckRenderer.js\":\"8b8d11e8b46d9482\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/ReviewSession.js\":\"60a872af0e61bab5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/actions.js\":\"4135268928dbb30b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/archive.js\":\"cd68de1a960b2bae\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/dataExtension.js\":\"f201d740d2345ec9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/deck.js\":\"5c13e72e50d691db\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/dueQuery.js\":\"6dba454afea85830\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/gradeDecision.js\":\"a60aa497952d3e96\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/index.js\":\"6fe958d6adb4ed03\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/keyHints.js\":\"60b300fb9365b3da\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/reviewCardLayout.js\":\"b0af551c86c77149\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/reviewProgress.js\":\"29b7f7ef24581ae4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/schema.js\":\"266a82ceddac0237\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/useDueCards.js\":\"dcb2ac349f53094d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/startup-metrics/index.js\":\"3c036dcb236ee98d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/startup-metrics/record.js\":\"4de62b804bc6ade5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/storage-persistence/index.js\":\"d8d722a2c53fd67a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/storage-persistence/persistenceStatus.js\":\"a92d6409401fcbea\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/storage-persistence/requestAction.js\":\"490e14f2a84368a3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/supertags/TypeChipsDecorator.js\":\"a9f625572230956e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/supertags/codeMirrorExtensions.js\":\"8b3643885fb2ffe2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/supertags/index.js\":\"0012203da6f5b7f1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/supertags/typeAutocomplete.js\":\"b08d404bf25b9247\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"67ecdfaa05825118\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/swipe-quick-actions/actions.js\":\"7ba2f9cd014f7c3c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/swipe-quick-actions/anchor.js\":\"000232a32ee054c3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/swipe-quick-actions/events.js\":\"855b349e78e91f07\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/swipe-quick-actions/gestureActions.js\":\"04066dedf49d2455\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/swipe-quick-actions/index.js\":\"529c1a0c1b594cd8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"486503825788776c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/sync-metrics/collect.js\":\"16647f26738c0b42\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/sync-metrics/index.js\":\"540eaabd9899af8a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/sync-metrics/record.js\":\"a1f7db979d6243af\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/system-status/RejectionDialog.js\":\"8ee836b551fd80a6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/system-status/SystemStatusHeaderItem.js\":\"95951ff96d3c97f2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/system-status/index.js\":\"8a260bd920819b9e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/system-status/model.js\":\"447c90acdfd0fe6a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/system-status/queueCounts.js\":\"867c0f7afea50868\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/system-status/rejectedHelpers.js\":\"28dff16ab8afb174\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/system-status/rematerializeAction.js\":\"8565db058fe0cca2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/system-status/useHysteresis.js\":\"52ac91c704aec4e3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/ColumnHeaders.js\":\"5eff24f36aecccde\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/QueryUi.js\":\"c339acee2ec18d1f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/TableLayout.js\":\"c57131576338d560\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/actions.js\":\"09259c577868a331\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/cellEdits.js\":\"88c0c36e5911d6be\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/childrenViews.js\":\"88ecc285d17d8a55\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/columns.js\":\"51042f11bbf9d8b1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/controller.js\":\"810df3209be62395\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/convert.js\":\"2084ddef3784296a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/dataExtension.js\":\"c10395df26902bf9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/index.js\":\"680b335ba88ae006\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/keys.js\":\"0f5462fe65e25db3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/model.js\":\"c1fd13d2ead8d61f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/query/QueryText.js\":\"5359197c7d4111cc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/query/backfill.js\":\"84af199ee6e9e910\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/query/completion.js\":\"f0959bdf263c6e4e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/query/format.js\":\"bee45622e26abc3b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/query/parse.js\":\"c54cba673975fe80\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/query/queryValue.js\":\"cf8ae3b7b4f854b3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/query/registrations.js\":\"a61a476cd5031ac3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/query/source.js\":\"f8b0dda5d7b780a8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/registry.js\":\"dfc6376abcbab7e0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/rowGutter.js\":\"357fefbf2a1ba341\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/rowVerbs.js\":\"4102512a9bea1ac9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/schema.js\":\"cfebea4d23d32e76\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/sort.js\":\"d78f1b6dfcb11053\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/theme-toggle/effect.js\":\"bcd35a37678b2606\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/theme-toggle/index.js\":\"2a6ee60e5db641cd\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/theme-toggle/theme.js\":\"439b93693a1af607\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/todo/actions.js\":\"d1b7e92832a94e7b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/todo/dataExtension.js\":\"2da7076904349316\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/todo/index.js\":\"e567dd8bf895d534\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/todo/schema.js\":\"d0001ee52aab1846\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/touch-selection/TouchSelectionLayer.js\":\"b189f152ad1de14e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/touch-selection/actions.js\":\"b27736bc4d639fde\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/touch-selection/defaultItems.js\":\"0ad7b724af4551bf\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/touch-selection/facet.js\":\"48512447a5857aa8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/touch-selection/holdRecognizer.js\":\"dc6cf7aa565261ba\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/touch-selection/index.js\":\"8ce7dab5ef7ac855\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/update-indicator/UpdateIndicator.js\":\"e09819fa0a6849fa\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/update-indicator/index.js\":\"bcfc68e937f11e6d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/update-indicator/loadTimes.js\":\"77911c73402ea895\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/VideoNotesRenderer.js\":\"5e78db912dae3317\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/VideoPlayerRenderer.js\":\"e9850ccfdc546b95\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/VideoTimeStamp.js\":\"05b523bb47bc2b1a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/actions.js\":\"5849fdf2531eb4c3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/index.js\":\"a37110c58ef128cf\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/markdown.js\":\"56f41c0db09128ec\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/notes.js\":\"10f9890ad9fc9b2d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/registry.js\":\"abecb52772d3fa85\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/remark-timestamps.js\":\"a5d5061fe964914b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/view.js\":\"9066a0784555a15a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/vim-link-hints/LinkHints.js\":\"c16e724d81532fe5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/vim-link-hints/index.js\":\"12c247d89646bb38\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/vim-link-hints/model.js\":\"edf362ae46ab9210\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/vim-link-hints/settings.js\":\"f6490c05c627dea4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/vim-normal-mode/actions.js\":\"b0a6ffad01356a54\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/vim-normal-mode/index.js\":\"1d4bbe13df5b0056\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/vim-normal-mode/interactions.js\":\"4d9a0da93a339669\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/workspace-header/index.js\":\"e1aef9336507188d\",\"/knowledge-medium/pr-preview/pr-1953/src/registerServiceWorker.js\":\"89298167b8174c69\",\"/knowledge-medium/pr-preview/pr-1953/src/requestPersistentStorage.js\":\"0b81a3643ed5993f\",\"/knowledge-medium/pr-preview/pr-1953/src/services/authRequestDeadline.js\":\"88591a9891d453b9\",\"/knowledge-medium/pr-preview/pr-1953/src/services/authStorage.js\":\"da657c973d886ef5\",\"/knowledge-medium/pr-preview/pr-1953/src/services/powersync.js\":\"c9e8d305fb21239e\",\"/knowledge-medium/pr-preview/pr-1953/src/services/supabase.js\":\"20c536b2a927269e\",\"/knowledge-medium/pr-preview/pr-1953/src/services/uploadErrorClassifier.js\":\"8e9583b7535429d9\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/ActiveContexts.js\":\"9bbc93b3b1225570\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/HotkeyReconciler.js\":\"333219a42131bffc\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/WipeLocalDataDialog.js\":\"4befb5f9e2383e20\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/actionDispatch.js\":\"43b8db274489a838\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/actionKeyHints.js\":\"86ea6b81b71779ab\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/actionRefItems.js\":\"db627b6928ee6316\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/applyKeybindingOverrides.js\":\"b7982ad950230317\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/blockActions.js\":\"e8aa95859504e42a\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/blockMergeGesture.js\":\"043294b9ed3d7e2a\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/canonicalizeChord.js\":\"d8a4ea1d8372155d\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/defaultContexts.js\":\"e8ed5a123d612fe4\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/defaultShortcuts.js\":\"e412b9ab682e88c7\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/effectiveActions.js\":\"7954cc01aa45d6f0\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/formatChord.js\":\"a62e6e66b25eba59\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/gestureAction.js\":\"5325d3ea72f54e85\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/gestureBinding.js\":\"e1aa8421c2278bb0\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/holdRegistry.js\":\"c47ccb9be2d89ce5\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/keybindingConflicts.js\":\"b1ea7c0788d632f3\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/keybindingOverrides.js\":\"db15b23969e82d50\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/pointerAction.js\":\"d466ec182d52eb10\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/resolve.js\":\"db2d9e4941685c95\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/runAction.js\":\"6b2c3c62f613cb1a\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/sequenceMatcher.js\":\"6416fb76e44ac3d0\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/types.js\":\"cb5b120b2329c9ec\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/useActionContext.js\":\"95a34052b1967e41\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/useActionDiscovery.js\":\"61e4d748ea1f542e\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/utils.js\":\"34303c1596979fbb\",\"/knowledge-medium/pr-preview/pr-1953/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1953/src/sw/bootStore.js\":\"c052df4171aa1717\",\"/knowledge-medium/pr-preview/pr-1953/src/sw/previewDatabases.js\":\"e0dc40497ee4d476\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/byteTransform.js\":\"9898f477ef3c64ba\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/attachmentCleaner.js\":\"db97256b101b5dea\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/bundle/attachmentParts.js\":\"cdbe7dbf3a4d503f\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/bundle/bundleParts.js\":\"b61fbca2b550311c\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/bundle/bundleRecord.js\":\"be2dc1ed4d34d466\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/bundle/manifest.js\":\"9e0ccf1da508f616\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/bundle/takeBundle.js\":\"3e375d0518cb24f8\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/bundle/verifyBundle.js\":\"6248d9bbed184468\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/cleaningStage.js\":\"dd7368b532828ab8\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/conversionKey.js\":\"4bb064a19731a9bd\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/conversionServer.js\":\"c931d183eb4d3686\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/flip.js\":\"5b37f708a5bf3128\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/flipAttempts.js\":\"ededce3947f981df\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/pages.js\":\"431767569d6fbdba\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/preflight.js\":\"bea32448abcc2b26\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/reseal.js\":\"1f4dcd4b77e09f26\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/runConversion.js\":\"fcf5ab97775f3d1b\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/runLock.js\":\"2b09cc71ac06c379\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/sealing.js\":\"428bbd97f60f6867\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/sealingStage.js\":\"f836758d7ec60e44\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/stage.js\":\"a764e0b9b0fd3101\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/verifyReseal.js\":\"6871016f63ad1cc8\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/aad.js\":\"4dff36c6d10b7833\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/aead.js\":\"c5208bb08d053a2d\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/base32.js\":\"1e9ebeccd10b6df1\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/base64url.js\":\"36cd2367c35071d0\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/binaryEnvelope.js\":\"c87e4d1a881c8af7\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/byteAead.js\":\"fcb76f876ec89f56\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/canary.js\":\"64c29f7b5ea4b02d\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/contentHash.js\":\"ee34ef1d2764527a\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/contentKey.js\":\"d3b4d3055e58533c\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/derivedIdNamespace.js\":\"89a32fa05bb75b39\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/envelope.js\":\"862c13b36108560e\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/hex.js\":\"cd225f662efa5812\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/sha256Hex.js\":\"969c3a111c46a106\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/workspaceKey.js\":\"3939149ffeb64de6\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/conversionState.js\":\"71951cfe39492669\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/flows/createEncryptedWorkspace.js\":\"0058a9968bbdc1ea\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/flows/pastedKey.js\":\"443f55d934ebcc4a\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"1b45f1bda1a7f3e5\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/flows/upgradeWorkspacePin.js\":\"fb0007fdfb804be1\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/keyStore.js\":\"56aa1a9ee646472f\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/mintWorkspaceKey.js\":\"cdfaa25c0ea6a77a\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/modePin.js\":\"90f44b3cdbb72d4e\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/openWorkspaceKeys.js\":\"d3bb07961f373b53\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/resolveWorkspaceEntry.js\":\"dabefdaed8a9004a\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/resolver.js\":\"b2136017fbcd9e4b\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/workspaceAccess.js\":\"0c8fe3df0d217dd5\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/transform.js\":\"4ba041680fb90538\",\"/knowledge-medium/pr-preview/pr-1953/src/themeBootDefaults.js\":\"d931ea8d0b3ee2f9\",\"/knowledge-medium/pr-preview/pr-1953/src/types.js\":\"a1f64570f61b0f86\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/ClientLocalSettings.js\":\"4f00b7a56242d816\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/abortableSleep.js\":\"907e2bc86161d2ea\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/array.js\":\"bc6165df5e420860\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/backlinkAutocomplete.js\":\"c224d4c1aef61448\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/blockCrumbs.js\":\"63498ceaf48a5e24\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/blockrefAutocomplete.js\":\"c0f00c458ec14849\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/cadencedIdleJob.js\":\"2f5bbe97178e084e\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/callbackSet.js\":\"bfc38105a2650832\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/clientId.js\":\"868a15b7e16cd9ef\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/codemirror.js\":\"f54c7470d45828da\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/codemirrorCompletion.js\":\"980c98c246d3fd66\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/copy.js\":\"1e26eb28f12d13d2\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/dailyPage.js\":\"38b1c849691d7e70\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/dbForensics.js\":\"d1f8fb8542985e88\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/dbForensicsHooks.js\":\"7a1ef7f7cb9aa08c\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/deleteBlockThroughUi.js\":\"8cc5d822a2217d80\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/dialogs.js\":\"e6a731e2adfc773c\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/dom.js\":\"93ab3482b8f6c89e\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/downloadBlob.js\":\"56610f7529c6a3fa\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/drawnWalk.js\":\"44e8cd72089e3c85\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/exportSqliteDb.js\":\"6881687dd672022f\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/fileSystemAccess.js\":\"42212b2b10ac89f4\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/flipSlide.js\":\"74673435eccf97cc\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/fnv1a.js\":\"b75691e9c8886e37\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/formatBytes.js\":\"c9ea1d2f13fa70d8\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/fuzzyRank.js\":\"dba693e3ce681c79\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/idbKeyedStore.js\":\"4e2618713fbb3f69\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/idleCallbackPolyfill.js\":\"6a982848ba92e3c5\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/keyboardAwareScroll.js\":\"f426bad4a782176d\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/keyboardViewport.js\":\"563eb0d623088059\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/lastWorkspace.js\":\"c56fe952524e43a2\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/layoutColumns.js\":\"2316031c37c04296\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/layoutSessionDom.js\":\"50a98d678ec8d8a5\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/layoutSessionId.js\":\"bdf67fe36b452195\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/linkClickGestures.js\":\"4fd9c874f6ab5950\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/linkTargetAutocomplete.js\":\"fa727d073a701e44\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/localDbCorruption.js\":\"9c4f4881fde1623b\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/localDbRecovery.js\":\"cc34d11acf1b442a\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/markdownParser.js\":\"ceb2641b2e318bd1\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/memoize.js\":\"1b700a5c482aa6dd\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/nameFieldCommit.js\":\"fdd0a94b08ba99db\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/nameList.js\":\"c7830a5a530aa1e7\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/navigation.js\":\"9f4b62097c319b96\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/omnilinerNamespace.js\":\"2d7fbc2cd461aac8\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/opfsPageScan.js\":\"4edf9aa559f0eeab\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/panelClearance.js\":\"3a398218772520c7\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/panelHistory.js\":\"9fc3688363c17605\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/panelLanes.js\":\"15b7c5175e31f143\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/panelLayoutProjection.js\":\"86165f4ec69ab04d\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/panelScrollAnchor.js\":\"a62a3aef6b426018\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/panelUrlFlags.js\":\"6affe6a944633adb\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/platform.js\":\"3aa4f9154d5ca78c\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/pluralize.js\":\"83dd4b5d0bc55ff8\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/propertyCreation.js\":\"9db87c9ab075995a\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/propertyNavigation.js\":\"653d049c64bc5b2f\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/propertyValueContext.js\":\"44f6fa5fbdbe324b\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/react.js\":\"1ebcac960e9f8720\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/relativeDate.js\":\"1c8f77856f946b7c\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/relativeTime.js\":\"d0c830da03ed9f10\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/renderScope.js\":\"727db95fe4ef2994\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/resolvedThenable.js\":\"c728709754ac0bd7\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/routing.js\":\"60fda6c30bedf3d5\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/safeMode.js\":\"fe87f5b98a6a1328\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/scheduleIdle.js\":\"a2317c97c79bd7dc\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/screenWakeLock.js\":\"5004b5919ccf7426\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/selection.js\":\"97f335ee0e75c51e\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/softKeyboardGrab.js\":\"4d1053fc11febd8a\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/startupTimeline.js\":\"e79640ad58982ec1\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/state.js\":\"d7cf9f512df68190\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/string.js\":\"e0b512f0e738238f\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/surfaceZoom.js\":\"7e27e5286992231e\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/time.js\":\"05f191f2f993c268\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/toast.js\":\"53365d7cf0c119ca\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/toggleStore.js\":\"689238dd8a583933\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/untilStopped.js\":\"6d02d31b457e703f\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/userActivity.js\":\"55a295e115d56bc4\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/viewTransition.js\":\"8e928100dfe87d9b\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/viewport.js\":\"b5adbb11e02c13db\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/webLock.js\":\"faa3a81e432a9d6f\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/workspaceRecovery.js\":\"d084b128b347dcaa\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/workspaceSnapshotStore.js\":\"cf9f1aa8cbaac65e\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-compiler-runtime.js\":\"0e486a7dd590fe7e\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-dom-client.js\":\"65df26c21b9ef38b\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-dom-server-edge.js\":\"f97f8a4fe5ecc760\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-dom-server.js\":\"288b6a988203d066\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-dom-static-edge.js\":\"069bcd8092f0fc58\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-dom-static.js\":\"1532616504c0964b\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-dom-test-utils.js\":\"e6f746e01b3ab435\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-dom.js\":\"bd98f377ca922476\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-jsx-runtime.js\":\"bdf6e153cd9713cc\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react.js\":\"18947d984ae4e017\",\"/knowledge-medium/pr-preview/pr-1953/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1953/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1953/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

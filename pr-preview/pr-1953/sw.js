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
		buildId: "eec53e19bac3-7a7313de",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1953/\":\"f4e1cf6fcbd9fe78\",\"/knowledge-medium/pr-preview/pr-1953/index.html\":\"f4e1cf6fcbd9fe78\",\"/knowledge-medium/pr-preview/pr-1953/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1953/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1953/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1953/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1953/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1953/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1953/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1953/assets/FacadeVFS-Den0DOte.js\":\"0c3957e05ffa6d90\",\"/knowledge-medium/pr-preview/pr-1953/assets/OPFSCoopSyncVFS-ByZBYCFi.js\":\"385b0980685dd38e\",\"/knowledge-medium/pr-preview/pr-1953/assets/OPFSWriteAheadVFS-D-eb5-yH.js\":\"9e11894fc9c86c6d\",\"/knowledge-medium/pr-preview/pr-1953/assets/wa-sqlite-By4Xlvio.js\":\"cfbfa41396d17531\",\"/knowledge-medium/pr-preview/pr-1953/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1953/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1953/assets/wa-sqlite-async-Drb1sgeI.js\":\"eae08ce0e077523c\",\"/knowledge-medium/pr-preview/pr-1953/assets/worker-BWkr17Ta.js\":\"8523111a4da2f296\",\"/knowledge-medium/pr-preview/pr-1953/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1953/chunks/app-D_tCOp8Q.js\":\"49d9865658a59bdd\",\"/knowledge-medium/pr-preview/pr-1953/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1953/index.js\":\"8d09dcf512496412\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1953/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1953/assets/AccessHandlePoolVFS-DK81M_74.js\":\"e419c19e4aea8437\",\"/knowledge-medium/pr-preview/pr-1953/assets/IDBBatchAtomicVFS-DGYZplXU.js\":\"8cb559bef6381183\",\"/knowledge-medium/pr-preview/pr-1953/assets/MemoryVFS-bqHDF5dZ.js\":\"70b98d1f0594fa79\",\"/knowledge-medium/pr-preview/pr-1953/assets/SimpleOpfsFileSystem-K2Z79Qo8.js\":\"0e5e8cd463cbbc2a\",\"/knowledge-medium/pr-preview/pr-1953/assets/mc-wa-sqlite-Cf61O0Rp.js\":\"a6eb435700a5c4c6\",\"/knowledge-medium/pr-preview/pr-1953/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1953/assets/mc-wa-sqlite-async-DkD7WqNf.js\":\"80228c3423584343\",\"/knowledge-medium/pr-preview/pr-1953/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1953/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1953/chunks/AccessHandlePoolVFS-BW-VKIqD.js\":\"848075e6c0a331ff\",\"/knowledge-medium/pr-preview/pr-1953/chunks/FacadeVFS-C30kuzm9.js\":\"9eed02d6be222f96\",\"/knowledge-medium/pr-preview/pr-1953/chunks/IDBBatchAtomicVFS-hLkZqPN-.js\":\"a1ea043d6a049fe4\",\"/knowledge-medium/pr-preview/pr-1953/chunks/MemoryVFS-COFe_thr.js\":\"f1148e4c52830cb2\",\"/knowledge-medium/pr-preview/pr-1953/chunks/OPFSCoopSyncVFS-BTMrlH9v.js\":\"10a06b4cd591ba21\",\"/knowledge-medium/pr-preview/pr-1953/chunks/OPFSWriteAheadVFS-sJ7av-Hv.js\":\"8c6de5b46f1610a7\",\"/knowledge-medium/pr-preview/pr-1953/chunks/Preview-DP1AeGYf.js\":\"383083e2eda68e13\",\"/knowledge-medium/pr-preview/pr-1953/chunks/SimpleOpfsFileSystem-ClUedw8M.js\":\"a2a0327e1ad66553\",\"/knowledge-medium/pr-preview/pr-1953/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1953/chunks/card-CfNqWrqh.js\":\"969cac08ffa5631d\",\"/knowledge-medium/pr-preview/pr-1953/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1953/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1953/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1953/chunks/dist-CVsmx-PP.js\":\"6d10f5a5822ec521\",\"/knowledge-medium/pr-preview/pr-1953/chunks/freezeExtensionImports-DVG06CC9.js\":\"bee3594649baa414\",\"/knowledge-medium/pr-preview/pr-1953/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1953/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1953/chunks/mc-wa-sqlite-async-BtlF6kCb.js\":\"0d188d907b76a0ed\",\"/knowledge-medium/pr-preview/pr-1953/chunks/mc-wa-sqlite-lF25iMy1.js\":\"dcfe099b9dd1c96a\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-BhRx9oE5.js\":\"595c2ea25a2da9a1\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-BqjFX8YX.js\":\"a4c40004c56bc369\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-CEjnUh5u.js\":\"d7431ce25c3e2aa6\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-DHJAovnV.js\":\"41e564b1e3765d21\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-Din6VjI1.js\":\"213a75f58830f77f\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-DvcnvROw.js\":\"67535cb7ae26599c\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-V9IHm9x9.js\":\"be808e468c9e6676\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-dom-server-legacy.browser.production-GimeAtm_.js\":\"955d8db983b940b8\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-dom-server.browser.production-BJ596_m9.js\":\"88ad275b69b2866b\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-dom-server.edge.production-D-toXH9V.js\":\"b61e3b08f35ae34b\",\"/knowledge-medium/pr-preview/pr-1953/chunks/react-xM3WhNx1.js\":\"c24b0d78348a1773\",\"/knowledge-medium/pr-preview/pr-1953/chunks/server.browser-CXPsPGb-.js\":\"35710406bf74609d\",\"/knowledge-medium/pr-preview/pr-1953/chunks/textarea-YbUDgTH6.js\":\"2aa58e2d2e944e20\",\"/knowledge-medium/pr-preview/pr-1953/chunks/ui-C7VdkD5b.js\":\"436072a79b87816b\",\"/knowledge-medium/pr-preview/pr-1953/chunks/wa-sqlite-C2vI2KJ-.js\":\"3e75b890508a5fc8\",\"/knowledge-medium/pr-preview/pr-1953/chunks/wa-sqlite-async-DWrjNI61.js\":\"df36acafffd3e9e5\",\"/knowledge-medium/pr-preview/pr-1953/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1953/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1953/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1953/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1953/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1953/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1953/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1953/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1953/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1953/src/App.js\":\"247bee9c44ed828d\",\"/knowledge-medium/pr-preview/pr-1953/src/appUpdate.js\":\"1fd89800e3441c46\",\"/knowledge-medium/pr-preview/pr-1953/src/appVersion.js\":\"19442ee575eb8584\",\"/knowledge-medium/pr-preview/pr-1953/src/bootstrap/initialLayout.js\":\"33a46b9d2de7e662\",\"/knowledge-medium/pr-preview/pr-1953/src/bootstrap/openWorkspaceData.js\":\"28e872177d60c3ac\",\"/knowledge-medium/pr-preview/pr-1953/src/bootstrap/resolveWorkspace.js\":\"05a59ca99e03c579\",\"/knowledge-medium/pr-preview/pr-1953/src/bootstrap/workspaceBootstrap.js\":\"0c54a97ef2a0aff1\",\"/knowledge-medium/pr-preview/pr-1953/src/components/BlockComponent.js\":\"4403988e81953daf\",\"/knowledge-medium/pr-preview/pr-1953/src/components/BlockCrumbs.js\":\"8771b0cf62357440\",\"/knowledge-medium/pr-preview/pr-1953/src/components/BlockEditor.js\":\"84460f60105a5ad3\",\"/knowledge-medium/pr-preview/pr-1953/src/components/BlockLoadingPlaceholder.js\":\"6ef74c9c61a8af7e\",\"/knowledge-medium/pr-preview/pr-1953/src/components/BlockProperties.js\":\"cd606874a4bd5228\",\"/knowledge-medium/pr-preview/pr-1953/src/components/BlockSearchPicker.js\":\"9014a5e9b36fedd8\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ConfirmBulkDeleteDialog.js\":\"a037b04b5d7677de\",\"/knowledge-medium/pr-preview/pr-1953/src/components/DividerHandle.js\":\"0d5eb5becdbebdc7\",\"/knowledge-medium/pr-preview/pr-1953/src/components/DraftEditor.js\":\"6e38a39cf4a29c86\",\"/knowledge-medium/pr-preview/pr-1953/src/components/GutterPill.js\":\"93967cae3eedabce\",\"/knowledge-medium/pr-preview/pr-1953/src/components/Header.js\":\"e05f67a29686cfd6\",\"/knowledge-medium/pr-preview/pr-1953/src/components/LazyBlockComponent.js\":\"8de220c02457a39e\",\"/knowledge-medium/pr-preview/pr-1953/src/components/Login.js\":\"622a9a176e66899f\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ZoomableSurface.js\":\"fff629a983436bb3\",\"/knowledge-medium/pr-preview/pr-1953/src/components/editModeKeepalive.js\":\"d9ff4b2c790b04cb\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyDisplay/PropertyDisplayScope.js\":\"fe3174af0dfcd13b\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"0ed4adfb84ce9b7f\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyEditors/RefPropertyEditor.js\":\"b11f0672279633c6\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyEditors/RefTargetTypePicker.js\":\"2f4a0b31554fba3c\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyEditors/SelectPropertyEditor.js\":\"ee735dc8b4888060\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyEditors/TypesPropertyEditor.js\":\"2471d5c78955c0ad\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyEditors/defaults.js\":\"4aa89375b17463b7\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyEditors/kernelValuePresets.js\":\"d87e5fa2fb01ae1e\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyEditors/selectablePresets.js\":\"93c68f4b4e779129\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyEditors/typesPropertyUi.js\":\"fbff76b6b75efc34\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/AddPropertyForm.js\":\"21b42aced407c82f\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/PropertyPicker.js\":\"75703d8767f9df13\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/PropertyRow.js\":\"58c7684484f56512\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/Rows.js\":\"b46486963351402e\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/actions.js\":\"709b43f96a825b86\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/declarationOnly.js\":\"ac4a28a5a704897b\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/layout.js\":\"b6f55d015b37efc3\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/model.js\":\"b3a82342bd4800a1\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/shapeUi.js\":\"8505861ad6688a86\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/shapes.js\":\"5c8b9c5846f08e33\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/usePropertyEditingActivation.js\":\"7b3d161aba03d1a0\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanel/visibility.js\":\"c7e30e69f4bfeebe\",\"/knowledge-medium/pr-preview/pr-1953/src/components/propertyPanelSections.js\":\"10d3845bb388524e\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/BlockEmbed.js\":\"1380bc113183c442\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/BlockLink.js\":\"2f9c0e7e756259e2\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/BlockRef.js\":\"586a6ddbe4fe5fed\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/CompactReferenceLink.js\":\"df79aa01c26af249\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/ReferenceLink.js\":\"79b54ef812bac30f\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/cycleGuard.js\":\"4abbd6e0f5512b68\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/cycleGuardContext.js\":\"33a2560a0b27b855\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/linkInteraction.js\":\"cde2322989c8e8de\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/referenceLayout.js\":\"9cc56488dad071b5\",\"/knowledge-medium/pr-preview/pr-1953/src/components/references/useBlockRefAncestors.js\":\"b1c3b7e8c9303c49\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/BlockGutter.js\":\"17baa65e40f1b890\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/BlockInfoDialog.js\":\"985cc87b7214a40e\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/BlockReadText.js\":\"f95003eb96077c0d\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/BlockTypeBlockRenderer.js\":\"819b84050b40c395\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/BulletHoverCard.js\":\"6a3c4d47bf6a16b8\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/CodeMirrorContentRenderer.js\":\"f17467d1b964d479\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"94ee4c22717f06d8\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/ColumnResizeHandles.js\":\"cac4be9f61ea9f18\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"6e9133defcc5eae8\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/DefaultBlockRenderer.js\":\"b2f035b5abbaa5b3\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/LayoutRenderer.js\":\"42832d50931dc4ef\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/MarkdownContentRenderer.js\":\"ed40686474021f7c\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/MissingDataRenderer.js\":\"157bb017fb9c5296\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/PanelRenderer.js\":\"1b93182b0236ffbf\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/PropertySchemaBlockRenderer.js\":\"ce3b299542490afe\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/TopLevelRenderer.js\":\"01f07f1fa835a82d\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/blockGutterMode.js\":\"057c2210b6364cb4\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/blockTitleText.js\":\"3929d0a5f18a83da\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/fieldCreationKeydown.js\":\"31ca1f108b313a24\",\"/knowledge-medium/pr-preview/pr-1953/src/components/renderer/layoutRootContext.js\":\"7a04d28c6095ebc0\",\"/knowledge-medium/pr-preview/pr-1953/src/components/typeChip/TypeChip.js\":\"3086c6b00295cdca\",\"/knowledge-medium/pr-preview/pr-1953/src/components/typeChip/chipStyle.js\":\"426cfdc9c547f807\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/anchored-floating.js\":\"ab61fdd95ee68403\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/button.js\":\"23ef32b7d174b30b\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/card.js\":\"3c3619a9d646c43d\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/checkbox.js\":\"721a650d83651642\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/collapsible.js\":\"bb09729a1b3e3391\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/command.js\":\"f9604d3b376d331e\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/context-menu.js\":\"c81fc5b78768b44e\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/dialog.js\":\"b9cf9a4b07d97216\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/dropdown-menu.js\":\"664fb997adbaee6b\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/floating-listbox.js\":\"b7babad256562231\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/index.js\":\"16c15c264532b137\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/input.js\":\"36555ded4d48864d\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/kbd.js\":\"f076ec03d63131e1\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/label.js\":\"87fd21ebeee05af4\",\"/knowledge-medium/pr-preview/pr-1953/src/components/ui/textarea.js\":\"405d65d9a528ee0a\",\"/knowledge-medium/pr-preview/pr-1953/src/components/useEditModeYieldKeepalive.js\":\"96cbd9446ab7a006\",\"/knowledge-medium/pr-preview/pr-1953/src/components/util/BootFallback.js\":\"e2f7f3cbb1493700\",\"/knowledge-medium/pr-preview/pr-1953/src/components/util/FocusedRowLazyMount.js\":\"e8a07c6a9246ca20\",\"/knowledge-medium/pr-preview/pr-1953/src/components/util/LazyViewportMount.js\":\"e4736b8862fe205a\",\"/knowledge-medium/pr-preview/pr-1953/src/components/util/LocalDbCorruptionFallback.js\":\"a776bbd71c23abee\",\"/knowledge-medium/pr-preview/pr-1953/src/components/util/error.js\":\"d67ad3843711b726\",\"/knowledge-medium/pr-preview/pr-1953/src/components/util/lazyMountRegistry.js\":\"20f812e0dd4ad0b8\",\"/knowledge-medium/pr-preview/pr-1953/src/components/util/suspense.js\":\"0d706626461ec55f\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/CreateWorkspaceDialog.js\":\"73b1f9f984966d10\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/PendingInvitations.js\":\"7a9e9b4dc79df716\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/SyncProgress.js\":\"d23130cba7e3e67c\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/UnlockProgress.js\":\"509d99e590214850\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/WorkspaceKeyGate.js\":\"cf3dc2f6915e9c4d\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/WorkspaceSettingsDialog.js\":\"401c202890a7a8d7\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/WorkspaceSwitcher.js\":\"a5150aed66f826e1\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/WorkspaceSyncGate.js\":\"c4359680626bb427\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/conversion/ConversionFlow.js\":\"09725325b1816d50\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/conversion/ConversionFlowHost.js\":\"fad93e46314b3660\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/conversion/EncryptionSection.js\":\"52cca609762e2de0\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/conversion/attachmentPrompts.js\":\"c21fbbbb834b9807\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/conversion/bundleFolderPrompts.js\":\"68e1f1e7b3c82e71\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/conversion/conversionFlowDeps.js\":\"82f26c5e3644d016\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/conversion/conversionFlowStore.js\":\"f94c60c8c2ef942a\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/conversion/flowUi.js\":\"f68a88ed7d020be4\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/conversion/useConversionRun.js\":\"2148fe7222ecbde8\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/keyUi.js\":\"5a2b3258fc55a038\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/useCloseOnKeyLoss.js\":\"7503cd620422efdf\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/useCloseOnServerE2ee.js\":\"6f9d968b2697b840\",\"/knowledge-medium/pr-preview/pr-1953/src/components/workspace/workspaceUnlocked.js\":\"69bfb45dc1bf67fc\",\"/knowledge-medium/pr-preview/pr-1953/src/context/backgroundSubtree.js\":\"63d66dda29178209\",\"/knowledge-medium/pr-preview/pr-1953/src/context/block.js\":\"e29cffe5ded689a7\",\"/knowledge-medium/pr-preview/pr-1953/src/context/layoutWsContext.js\":\"f0c9b9cb44b5ed2f\",\"/knowledge-medium/pr-preview/pr-1953/src/context/propertyDisplay.js\":\"3548050b99e4cf5d\",\"/knowledge-medium/pr-preview/pr-1953/src/context/repo.js\":\"9e86b39f2786d4d0\",\"/knowledge-medium/pr-preview/pr-1953/src/data/aliasClaim.js\":\"4772b8754375a9d3\",\"/knowledge-medium/pr-preview/pr-1953/src/data/aliasSeatNamespace.js\":\"837626ef335fd65f\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/blockData.js\":\"1e3683752db9cfc3\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/blockType.js\":\"4f9f9ba39f584b15\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/changeScope.js\":\"784a8873ea36d927\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/codecs.js\":\"d1f353a35ba8b43a\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/derivedData.js\":\"c767180eee3d9681\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/errors.js\":\"a24f1dd58f3ffd18\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/events.js\":\"0893af283e81eb39\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/handle.js\":\"a9601d50815c9830\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/index.js\":\"e93fccdffeb4dbe1\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/mutator.js\":\"ca73d72f24ace781\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/processor.js\":\"e0e83fbc73fefec2\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/propertySchema.js\":\"ae7719bbcb3a3e77\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/query.js\":\"07afc63ca2e76da4\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/sameTxProcessor.js\":\"c64799e5bd685af9\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/schema.js\":\"a9601d50815c9830\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/tx.js\":\"a9601d50815c9830\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/typedBlockQuery.js\":\"8808fc873c59f4ee\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/user.js\":\"0009e40ff1f95223\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/valuePresetCore.js\":\"1743056e35b3a6b4\",\"/knowledge-medium/pr-preview/pr-1953/src/data/api/valuePresets.js\":\"dd66caa9cdfeba12\",\"/knowledge-medium/pr-preview/pr-1953/src/data/attachmentCleanerIOVerb.js\":\"a4584f9e26cc235e\",\"/knowledge-medium/pr-preview/pr-1953/src/data/block.js\":\"9fbae7a1fe538621\",\"/knowledge-medium/pr-preview/pr-1953/src/data/blockCache.js\":\"91cf8007ef032f32\",\"/knowledge-medium/pr-preview/pr-1953/src/data/blockId.js\":\"ae078a49c5634cb2\",\"/knowledge-medium/pr-preview/pr-1953/src/data/blockLiveness.js\":\"255c457633555dd4\",\"/knowledge-medium/pr-preview/pr-1953/src/data/blockMerge.js\":\"3a6457967a0213a5\",\"/knowledge-medium/pr-preview/pr-1953/src/data/blockSchema.js\":\"b7143c81b1df12dc\",\"/knowledge-medium/pr-preview/pr-1953/src/data/blockTypeLookup.js\":\"898241b64212845e\",\"/knowledge-medium/pr-preview/pr-1953/src/data/blockTypes.js\":\"8ec8149171b90043\",\"/knowledge-medium/pr-preview/pr-1953/src/data/childrenView.js\":\"469fb99cd1cf0748\",\"/knowledge-medium/pr-preview/pr-1953/src/data/clientContext.js\":\"54bf84000c9dc124\",\"/knowledge-medium/pr-preview/pr-1953/src/data/dbFileSiblings.js\":\"78362aacc1df4fdf\",\"/knowledge-medium/pr-preview/pr-1953/src/data/definitionSeeds.js\":\"7e465ac3aae99a52\",\"/knowledge-medium/pr-preview/pr-1953/src/data/derivedIds.js\":\"e4285b5bcc77ef1b\",\"/knowledge-medium/pr-preview/pr-1953/src/data/drawnSubtree.js\":\"70194dc2a6d59400\",\"/knowledge-medium/pr-preview/pr-1953/src/data/facetBridge.js\":\"152b395e4aa58d1b\",\"/knowledge-medium/pr-preview/pr-1953/src/data/facets.js\":\"15cd57f7574711c3\",\"/knowledge-medium/pr-preview/pr-1953/src/data/globalState.js\":\"2a82eb94f8dc40ca\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/aliasClaimRederiveProcessor.js\":\"7fa042cf8f9fb3db\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/ancestorBatch.js\":\"e491797dcf0c1a19\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/blockTypeTypeifyProcessor.js\":\"8f6118369c22e4a2\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/clientSchema.js\":\"65e2d46b68da84dd\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/commitPipeline.js\":\"420a098db42c3e9e\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/devAssertions.js\":\"13f5788b2c3b51a3\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/firstSync.js\":\"290be9838378ee38\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/freshInitialLoad.js\":\"1239e18bf6285212\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/graphBackfillClaim.js\":\"a87ed237d9db2c3d\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/handleStore.js\":\"f7357b4ade8dd6d6\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/idleMarkerJobs.js\":\"c5d3f776a18b5238\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/initialDownload.js\":\"b5cf5c02f94535df\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/initializeClientDatabase.js\":\"ac37662ec85a14a2\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/jsonCanonical.js\":\"cdeae2e815088316\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/kernelInvalidation.js\":\"b9ab2c5fd0cd65af\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/kernelProcessors.js\":\"6ca826a1fef7c454\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/kernelQueries.js\":\"8eee6fa418fe9f31\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/mergeTypeMembershipProcessor.js\":\"1da7514b7c04b725\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/normalizeReferencesProcessor.js\":\"33d701f034f2ab94\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/poolInstrumentation.js\":\"347955d617b76009\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/processorRunner.js\":\"1c1c7c686c4f4d1f\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/propertyCellBackfill.js\":\"30a658b6f221f8be\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/propertyChildMint.js\":\"af99909c840a355f\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/propertyChildrenProcessor.js\":\"ebe2bd3c911fe74a\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/propertyDefinitionChangeProcessor.js\":\"b2484f32533ad6fe\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/propertyDefinitionSynthesis.js\":\"fdb6f4b03ed89410\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/propertyKeyScan.js\":\"b92c02c0a2fc7028\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/propertySchemaResolution.js\":\"72344de089e962b3\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/propertyValueEdits.js\":\"2842097d8d1c1233\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/raiseProtocol.js\":\"2079e138ba26ade4\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/readBatch.js\":\"a32c93f670226ab0\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/readerCatchUp.js\":\"40ff789b802bb3a1\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/refProjection.js\":\"7eda3db8f1521732\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/referenceTargetLookups.js\":\"0be3dc01f077d543\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/referenceTargetProcessor.js\":\"852bedc1ff3bef5c\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/replayMerge.js\":\"1e3cf42a2887540e\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/sqlBinds.js\":\"cdf193d352559a17\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"d95b7eabc0afdc5a\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/syncObserver/arrivalProcessors.js\":\"55b18db2b866b06d\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/syncObserver/invalidate.js\":\"6d653c5972fc6ca8\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/syncObserver/materialize.js\":\"e1728a8b0f36f192\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/syncObserver/observer.js\":\"e02e29e2f478cf3e\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/syncObserver/reconcile.js\":\"0ff1ce95b87a7e45\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/timingMetrics.js\":\"ba760c450779fe2e\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/treeQueries.js\":\"c139ddced9f12cba\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/txEngine.js\":\"ee144f398006bd89\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/txSnapshots.js\":\"fa9131c0b7c5fca0\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/typedBlockQuery.js\":\"f9739ed7209de73e\",\"/knowledge-medium/pr-preview/pr-1953/src/data/internals/undoManager.js\":\"8909d865ba356fdb\",\"/knowledge-medium/pr-preview/pr-1953/src/data/invalidation.js\":\"aa395a7d4cb3ee4b\",\"/knowledge-medium/pr-preview/pr-1953/src/data/kernelDataExtension.js\":\"afb9120945e083ce\",\"/knowledge-medium/pr-preview/pr-1953/src/data/kernelPage.js\":\"b0ab0794b5cfe45b\",\"/knowledge-medium/pr-preview/pr-1953/src/data/kernelValuePresetCores.js\":\"f4179ea2d984f6ed\",\"/knowledge-medium/pr-preview/pr-1953/src/data/localDbCorruptionSignal.js\":\"26ff9e7880715e4e\",\"/knowledge-medium/pr-preview/pr-1953/src/data/localDbStorage.js\":\"8f4a7fe720e7e7ba\",\"/knowledge-medium/pr-preview/pr-1953/src/data/localDbVfs.js\":\"5cac8ea30e1932aa\",\"/knowledge-medium/pr-preview/pr-1953/src/data/localSchema.js\":\"e9b5668cb9d4d233\",\"/knowledge-medium/pr-preview/pr-1953/src/data/maintenance.js\":\"f7d60661efac4053\",\"/knowledge-medium/pr-preview/pr-1953/src/data/mergeProperties.js\":\"25a1e95bb03d459e\",\"/knowledge-medium/pr-preview/pr-1953/src/data/metricsConsoleHook.js\":\"017513fe4d83a0fc\",\"/knowledge-medium/pr-preview/pr-1953/src/data/migrationsPage.js\":\"9f7bb10ed046ccd8\",\"/knowledge-medium/pr-preview/pr-1953/src/data/mutators.js\":\"2d319c7fb80bd6da\",\"/knowledge-medium/pr-preview/pr-1953/src/data/orderKey.js\":\"486cfcbb1c59bc8b\",\"/knowledge-medium/pr-preview/pr-1953/src/data/orderKeyPlacement.js\":\"f9d9ce02ec3740c4\",\"/knowledge-medium/pr-preview/pr-1953/src/data/outlineSurface.js\":\"dd221e44abb41ac8\",\"/knowledge-medium/pr-preview/pr-1953/src/data/pendingEditorContent.js\":\"32db699ca7f3dbdd\",\"/knowledge-medium/pr-preview/pr-1953/src/data/pendingUploadsSql.js\":\"29c9aeefdfb33e3c\",\"/knowledge-medium/pr-preview/pr-1953/src/data/pluginStateExtensions.js\":\"63f811c64b16fbbb\",\"/knowledge-medium/pr-preview/pr-1953/src/data/powerSyncLogger.js\":\"42d2a4a11ec6b1af\",\"/knowledge-medium/pr-preview/pr-1953/src/data/projectorRuntime.js\":\"269290ddfcf5b3fb\",\"/knowledge-medium/pr-preview/pr-1953/src/data/properties.js\":\"0d06cb9cb20ad51d\",\"/knowledge-medium/pr-preview/pr-1953/src/data/propertiesPage.js\":\"e4ac1bb5fe01f9fc\",\"/knowledge-medium/pr-preview/pr-1953/src/data/propertyChildren.js\":\"fa83a5e17c0e3b3e\",\"/knowledge-medium/pr-preview/pr-1953/src/data/propertyDefinitionFanout.js\":\"5e9b328384143fa4\",\"/knowledge-medium/pr-preview/pr-1953/src/data/propertyDefinitionMetadata.js\":\"c068e2fad1cfd349\",\"/knowledge-medium/pr-preview/pr-1953/src/data/propertyDefinitionRegistry.js\":\"641dfbc28d9a33bc\",\"/knowledge-medium/pr-preview/pr-1953/src/data/propertyDisplayMode.js\":\"5028150bc47cf7d0\",\"/knowledge-medium/pr-preview/pr-1953/src/data/propertyRowCreation.js\":\"985ced161a16c2a9\",\"/knowledge-medium/pr-preview/pr-1953/src/data/propertySchemaCreation.js\":\"07e0eec2b0611a6a\",\"/knowledge-medium/pr-preview/pr-1953/src/data/propertySeeds.js\":\"5ca62d0738f9ba66\",\"/knowledge-medium/pr-preview/pr-1953/src/data/recentsPage.js\":\"38a86f5f0f0eb5e5\",\"/knowledge-medium/pr-preview/pr-1953/src/data/refTargetComparableProperty.js\":\"50d2a404a5e14f60\",\"/knowledge-medium/pr-preview/pr-1953/src/data/referenceBlock.js\":\"fcf37e2e4f13ddf1\",\"/knowledge-medium/pr-preview/pr-1953/src/data/rejectedUploads.js\":\"3876c723f8a63f80\",\"/knowledge-medium/pr-preview/pr-1953/src/data/releasePowerSyncConnection.js\":\"b0f2434e546798d5\",\"/knowledge-medium/pr-preview/pr-1953/src/data/repo.js\":\"3c812d75c15b0260\",\"/knowledge-medium/pr-preview/pr-1953/src/data/repoProvider.js\":\"e532730c04fd8c4d\",\"/knowledge-medium/pr-preview/pr-1953/src/data/rowProperty.js\":\"32d216d251ae9452\",\"/knowledge-medium/pr-preview/pr-1953/src/data/searchFilter.js\":\"d861f8e52efe1886\",\"/knowledge-medium/pr-preview/pr-1953/src/data/seedIdentityLedger.js\":\"38bdfa066fa2950d\",\"/knowledge-medium/pr-preview/pr-1953/src/data/stateBlocks.js\":\"52b3849f7d2356d9\",\"/knowledge-medium/pr-preview/pr-1953/src/data/structuralEditPolicy.js\":\"79a521486938e57b\",\"/knowledge-medium/pr-preview/pr-1953/src/data/structuralInsert.js\":\"0bd24e9413e70d26\",\"/knowledge-medium/pr-preview/pr-1953/src/data/subtreeDelete.js\":\"abebd876d6b20a7c\",\"/knowledge-medium/pr-preview/pr-1953/src/data/syncStreamLock.js\":\"7dc3a37ce4f01b02\",\"/knowledge-medium/pr-preview/pr-1953/src/data/syncedTableSqlRecognizer.js\":\"4253e2ef106aaaf5\",\"/knowledge-medium/pr-preview/pr-1953/src/data/syncedTableWriteGuard.js\":\"35d1bab36e43cd94\",\"/knowledge-medium/pr-preview/pr-1953/src/data/targets.js\":\"91dd24efb1285c84\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typeColors.js\":\"b12b22da28242988\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typeDefinitionMetadata.js\":\"230b84a016bf10ff\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typeDefinitionRegistry.js\":\"bfe44eadac5cfcd0\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typeExtraction.js\":\"80ffc09035a6fbf5\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typeInitialValues.js\":\"77ea623c6ca281b9\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typePropertyGroups.js\":\"08e4ad755dbd7aac\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typeSeeds.js\":\"6fc4951954e20232\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typeTagger.js\":\"17b7ddaecc7e203c\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typedRecords.js\":\"9706782321aac661\",\"/knowledge-medium/pr-preview/pr-1953/src/data/typesPage.js\":\"dab4dd6d1c09eb2e\",\"/knowledge-medium/pr-preview/pr-1953/src/data/userPrefs.js\":\"4505abe03f68afd5\",\"/knowledge-medium/pr-preview/pr-1953/src/data/userSchemasService.js\":\"f1caa516eedcf95b\",\"/knowledge-medium/pr-preview/pr-1953/src/data/userTypesService.js\":\"a24d839bcd603b56\",\"/knowledge-medium/pr-preview/pr-1953/src/data/valuePresetRegistry.js\":\"bf7ea05fd9459da7\",\"/knowledge-medium/pr-preview/pr-1953/src/data/visibleChildren.js\":\"8d010403ffad8322\",\"/knowledge-medium/pr-preview/pr-1953/src/data/workspaceConversion.js\":\"f1f1a53ad3f28daa\",\"/knowledge-medium/pr-preview/pr-1953/src/data/workspaceFirstSync.js\":\"2a75e4af709a327a\",\"/knowledge-medium/pr-preview/pr-1953/src/data/workspaceIdNamespace.js\":\"1d5b5aec0480bc32\",\"/knowledge-medium/pr-preview/pr-1953/src/data/workspaceSchema.js\":\"685109c004966d69\",\"/knowledge-medium/pr-preview/pr-1953/src/data/workspaces.js\":\"f1902590e57426ab\",\"/knowledge-medium/pr-preview/pr-1953/src/data/writeAheadLog.js\":\"7bbfa0a21c8683d2\",\"/knowledge-medium/pr-preview/pr-1953/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/BlockPasteShellDecorator.js\":\"db0c9b49b4e6c8c3\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/atTrigger.js\":\"4dc6935d13e13c51\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/autocomplete.js\":\"245dad7bbab93ea2\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/codeMirrorExtensions.js\":\"e76f39caaf43fe44\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/contentFlush.js\":\"a6764a3087358330\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/defaultInteractions.js\":\"89e8f1e7bea73b2f\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/editSettleSignal.js\":\"a60e767cfd002ba6\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/insertImage.js\":\"de8da194cf8eb7c5\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/referenceCompletionRange.js\":\"0d826dba04705d61\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/referenceTargetTypes.js\":\"1a2f30572327aabf\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/syntaxContext.js\":\"50f8c7da9af4a70a\",\"/knowledge-medium/pr-preview/pr-1953/src/editor/triggerMatch.js\":\"0fe413d82336608a\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/AppRuntimeProvider.js\":\"b5694dfafcd5df02\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/BlockFocusShellDecorator.js\":\"d0a6a2980d517092\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/ExtensionRenderBoundary.js\":\"93fd7742e92f1754\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/PanelContentRecovery.js\":\"f1ec39a1d2832de0\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/apiCatalog.js\":\"7a0a675bfe379333\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/appRuntimeController.js\":\"ec04ee226607163c\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/approveExtensionHere.js\":\"5255835ac0b207af\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/armedCutAppMount.js\":\"50146b02fa5b34a4\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/batchableKeyedStore.js\":\"e42c73729b06b3eb\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/blockInteraction.js\":\"0b27ae507d4672d0\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/blockSelectionAction.js\":\"7ea6090d0f8cce26\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/buildApprovalRecord.js\":\"19c30259df3421dc\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/compileExtensionModule.js\":\"8b88fae3a1f97ecc\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/compiledModuleCache.js\":\"fae4be9478405749\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/continuousGestures.js\":\"2c7944036edb7f28\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/core.js\":\"fc0164a9583f8b7b\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/defaultRenderers.js\":\"85193d99959c7bb2\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/definitionFanoutAppMount.js\":\"9952915ab9636330\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/dialogAppMount.js\":\"6d062ba0b0dd154f\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/dynamicExtensionSeeds.js\":\"37d97fc25eb13dcd\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/dynamicExtensions.js\":\"c739dad7ed35fcb1\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/exampleExtensions.js\":\"6745083b721a362f\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/extensionApprovalStatus.js\":\"94c016f9ff4b6f31\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/extensionImportPolicy.js\":\"49e3f567ca9db5ec\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/extensionLoadErrorToast.js\":\"ceb9176a890fa7bb\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/extensionLoadErrors.js\":\"ba72e5b079119682\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/extensionLookup.js\":\"4f3de02736098f2f\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/extensionToggles.js\":\"1fa15a74c5194ebd\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/extensionUtilitiesCss.js\":\"e53ca43dfb85a2eb\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/kernelPageDeletionGuard.js\":\"f445b185773b5bb1\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/liveRuntime.js\":\"0fe7c90e63c6917b\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/normalizeExtensionSource.js\":\"2390ec63c65deec2\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/openExtensionsSettings.js\":\"8705045ca4a8e0f1\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/overridesCache.js\":\"3af507fc8ae3d393\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/pluginIds.js\":\"8ac85c41b706f2b6\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/processorRejectionToast.js\":\"ee29b34b495e2296\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/runtimeActions.js\":\"91e1a6fa18953a38\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/runtimeContext.js\":\"d6a22c09f731844a\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/staticAppExtensions.js\":\"c0038be4d1d2a55f\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/staticDataExtensions.js\":\"360d766972c18d7b\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/toastAppMount.js\":\"98cf7c162a9fe306\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/transpileExtension.js\":\"0c99bcc941b62891\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/useOverrides.js\":\"a98d82b77e07a66d\",\"/knowledge-medium/pr-preview/pr-1953/src/extensions/useShortcutSurfaceActivations.js\":\"823aad6509017a02\",\"/knowledge-medium/pr-preview/pr-1953/src/facets/discoverToggleTree.js\":\"6523dbebcfeaa237\",\"/knowledge-medium/pr-preview/pr-1953/src/facets/facet.js\":\"da96f06eccc3e697\",\"/knowledge-medium/pr-preview/pr-1953/src/facets/resolveAppRuntime.js\":\"6863773f9aa5e7d9\",\"/knowledge-medium/pr-preview/pr-1953/src/facets/runtimeEvents.js\":\"76c1246c8b226ca3\",\"/knowledge-medium/pr-preview/pr-1953/src/facets/togglable.js\":\"e9e955cd1e62ddbe\",\"/knowledge-medium/pr-preview/pr-1953/src/facets/variantFacet.js\":\"343814fe27c6be1d\",\"/knowledge-medium/pr-preview/pr-1953/src/facets/verbFacet.js\":\"f203933117c59a16\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/block.js\":\"141eeb4cc48ceff5\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/focusedChild.js\":\"eee831bb7b4561c7\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/propertySchemas.js\":\"7ab4208e6c25794d\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/typeRegistry.js\":\"551538d2eda15c3d\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useAncestorCrumbs.js\":\"f2134e3b2c875b8d\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useAutocompleteListbox.js\":\"11a0895edd86ad42\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useDebouncedSearch.js\":\"cffc66894f815376\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useDebouncedValue.js\":\"b522ee32f8c8ed62\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useFacetValue.js\":\"59fa70414c2f07eb\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useIsFocalRender.js\":\"c8551796b5803607\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useIsReadOnly.js\":\"c8ccb2cbb0341239\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useMaterializeBacklog.js\":\"c5fc107850491df8\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useMinuteClock.js\":\"e1596ddecc8eefd4\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/usePanelLayoutProjection.js\":\"45a96ddd9035ad5f\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/usePendingInvitations.js\":\"92dd4e97d2204ba2\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useRendererRegistry.js\":\"883e5e92d08ec287\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useRetainedFieldRows.js\":\"24dfa96672b6f7cc\",\"/knowledge-medium/pr-preview/pr-1953/src/hooks/useWorkspaces.js\":\"060180737ef1c5bc\",\"/knowledge-medium/pr-preview/pr-1953/src/lib/utils.js\":\"02dbddea3e112c08\",\"/knowledge-medium/pr-preview/pr-1953/src/main.js\":\"a7456a42eacb11b9\",\"/knowledge-medium/pr-preview/pr-1953/src/markdown/MarkdownImage.js\":\"3dead7bb6d9697a7\",\"/knowledge-medium/pr-preview/pr-1953/src/markdown/blockSeparators.js\":\"808db62b606999fd\",\"/knowledge-medium/pr-preview/pr-1953/src/markdown/context.js\":\"547a5d07a30eeb23\",\"/knowledge-medium/pr-preview/pr-1953/src/markdown/defaultMarkdownExtension.js\":\"2b7909d8452412ce\",\"/knowledge-medium/pr-preview/pr-1953/src/markdown/extensions.js\":\"ccac66dbb65f8ecf\",\"/knowledge-medium/pr-preview/pr-1953/src/markdown/renderMarkdownHtml.js\":\"886b5c9920b6b54c\",\"/knowledge-medium/pr-preview/pr-1953/src/minimal-editor.js\":\"330b9059f3bca822\",\"/knowledge-medium/pr-preview/pr-1953/src/paste/armedCut.js\":\"8661c1487b67c075\",\"/knowledge-medium/pr-preview/pr-1953/src/paste/captureMediaVerb.js\":\"a32672bf08e38ddb\",\"/knowledge-medium/pr-preview/pr-1953/src/paste/clipboard.js\":\"c9a1a014fedd38a5\",\"/knowledge-medium/pr-preview/pr-1953/src/paste/decision.js\":\"dea041374bf66751\",\"/knowledge-medium/pr-preview/pr-1953/src/paste/operations.js\":\"28934a727cb3b515\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/account-header/AccountHeaderItem.js\":\"1b25199012178824\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/account-header/index.js\":\"e4b69b970fa83ffe\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"6ac14884486ef694\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/askAgent.js\":\"be35da1ead1c52b5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/askedStore.js\":\"64520eb4980a7fa3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"975f2f978673e712\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/chipState.js\":\"f0a8ac19677bf167\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/dataExtension.js\":\"36e09efb79200fed\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/index.js\":\"2c51a8d5a42afe30\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"5c4e3b03f1d9247c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/retryAgent.js\":\"89a189e189f3882c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-dispatch-companion/schema.js\":\"3ac91724fd5b0508\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/AgentTokensDialog.js\":\"0f45b9a4f2a0700b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/BridgePairingDialog.js\":\"8c37c778043eb8f8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/addMedia.js\":\"875e48fcaebf91a8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/backlinks.js\":\"8bc38afdab4f2f95\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/block.js\":\"24eaa8c246eadf15\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/context.js\":\"12fd4eb63355798d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/displayIds.js\":\"db94a7bd61e6b5b5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/index.js\":\"2301deeaafcf3dfa\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/outline.js\":\"4c768b757af230bf\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/properties.js\":\"d6dada9c373bedea\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/refs.js\":\"7e455dba4a95ed36\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"9037aac5fb24683c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/search.js\":\"51e72956ebdef8e2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/shared.js\":\"b2280d713c333024\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"edc13fc3f94072ab\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentViews/text.js\":\"8548e02aa02b845b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/agentWrites.js\":\"430c1c6e5069504f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/authoringCatalog.js\":\"e1177b6918f60206\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/blockRefTargets.js\":\"06a82cde1485329f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/bridge.js\":\"a90a3e0bef3e9bd8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/bridgeLoop.js\":\"02739883b024478d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/changeHistory.js\":\"14130bf55f6944ef\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/commands.js\":\"e7ff7acbbe808a96\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/commentsCommands.js\":\"067a3b84265c690b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/dataExtension.js\":\"c0517f530e8d1107\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/dataModelGuide.js\":\"3b7cb74f98503a5b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/dayPropertyInputs.js\":\"8387ad6d0ccd4534\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/describeRuntime.js\":\"b271b708c33cab5a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/extensionLint.js\":\"c3ba159448d1fca3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/grainAudit.js\":\"4190b67827354a85\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/healthCommand.js\":\"ce8abb8f84535e9f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/index.js\":\"32cc94e2dbac5e1b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/presetIdentity.js\":\"801890b7bec9a212\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"c607a8c714209221\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/readMedia.js\":\"e4f5a23b78706993\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/schema.js\":\"3460563e1185b302\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/serialization.js\":\"b197a28220ba24fb\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/targets.js\":\"13fbe59bd6900fc5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/tokens.js\":\"7ffa5eb18543ebf3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/watchEvents.js\":\"5113be33faae8f1f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/workspaceGuard.js\":\"1b6ad7755cbfec49\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/agent-runtime/writeCommands.js\":\"14a0fd129acc67bf\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/alias/AliasCollisionToast.js\":\"76ff47cf5c91f1b7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/alias/DuplicateNameBanner.js\":\"f1c42175aa85af34\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/alias/collisionMerge.js\":\"ee8d53a3875b0a32\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/alias/dataExtension.js\":\"16c9925b284b22e6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/alias/index.js\":\"68bcb11ea6f3f95f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/alias/mergeCollisionAction.js\":\"9547179c671735a5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/alias/pageStyling.js\":\"948ddccd0887cc28\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/alias/rejectionToast.js\":\"1b8ad34ac273d029\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/alias/syncProcessor.js\":\"6b964c36262bb730\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/actions.js\":\"b499fae28878cf79\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/addComment.js\":\"bfa377f0f7211aaf\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/anchor.js\":\"6c757313b614b576\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/anchorState.js\":\"8d24c99c11d464ad\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/commentCard.js\":\"6f73279bd0471c22\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/commentLinks.js\":\"e1bb48c990a63fab\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/commentMoveActions.js\":\"d805a34f3647d85f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/commentTargetPicker.js\":\"bf7ca7e7ed8e4fc4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/confirmThreadDeletion.js\":\"fac93c60c4ee840a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/container.js\":\"40324347a84f78e7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/dataExtension.js\":\"24c3c37bd5b9375f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/deleteComment.js\":\"e2a3f088b93c70d2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/highlights.js\":\"c5847a7caff380a6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/index.js\":\"922da7f659026e1c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/linkedCommentsPill.js\":\"cd93df6f0311d7e2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/margin.js\":\"2e4117dfbb442976\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/marginAnchorLinks.js\":\"66b24e9432797129\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/marginSchema.js\":\"db9db32d97a8f3b6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/newComment.js\":\"182ae8a282f3ad06\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/placement.js\":\"0471428d503098fa\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/queries.js\":\"f19083efe921708d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/quotePosition.js\":\"ee491c337807d43f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/quotedIn.js\":\"d11c0b4d0cfd35aa\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/quotedRange.js\":\"009c04737ae80658\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/rangeRefs.js\":\"70d12fc42227cbc8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/readHighlights.js\":\"055315ac8d3a77be\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/readSelection.js\":\"aca53fda86a92366\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/readSelectionUi.js\":\"ba135d4123e61108\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/reanchor.js\":\"6aacd50673f5a976\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/schema.js\":\"edc332d36add861b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/scope.js\":\"11cf4ff4550ee982\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/scopeThreads.js\":\"c037f44028143d06\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/splitRetarget.js\":\"6ab38bd253323100\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/suggestionCard.js\":\"fec9a352208bc96c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/suggestions.js\":\"554389eea62438b4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/summaries.js\":\"1a3fb475b8dc3014\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/summaryBatch.js\":\"bc810ca6fa9c5e5c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/surface.js\":\"d547cfd778f2740f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/threadNavigation.js\":\"3ae652bedacac6ce\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/threads.js\":\"6ddc126912365126\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/ui.js\":\"b13104bd6be45cee\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/annotations/uiStore.js\":\"b6939ee3a5998908\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/app-intents/appIntents.js\":\"a3eae971d2fc8f95\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/app-intents/index.js\":\"e85fd82208049638\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/app-update-prompt/index.js\":\"bcdade7a3852ac7e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/app-update-prompt/status.js\":\"182a3e125dbbd81f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"d8df2482ce38bf88\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/MediaBlockRenderer.js\":\"afdbafbc2c0d4897\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/MediaDownLaneReplicator.js\":\"d575e3d8fb5ee718\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/MediaUploadReconciler.js\":\"5856acbc6ef16112\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/assetDownLane.js\":\"82a3d06f3b46e91b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/assetResolver.js\":\"2946e19bdbe08538\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/assetUpload.js\":\"1242a93815063dc8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/attachmentCleanerIO.js\":\"016fc2ad10258793\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/audit/supabaseAuditIO.js\":\"a037807f42baf313\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/blobStore.js\":\"008244ee7d1d9c0e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/browserMedia.js\":\"890221bf11b25b74\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/byteStore.js\":\"222f74e8f990966e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/cleanerIO.js\":\"8693e35307bd55e7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/cleanupAttachments.js\":\"23e3bba4687cce4a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/dataExtension.js\":\"a2b1ebd7f8552bcf\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/downLane.js\":\"d5585a8a05e6444f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/index.js\":\"099c8d3104f02408\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/insertImageContribution.js\":\"496e65b17a7abfb0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/laneArming.js\":\"a86aa8d0ad1a7c89\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/laneLock.js\":\"badf03c1417f37dc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/mediaBlock.js\":\"22e7b3a41601afd4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/mediaCapture.js\":\"cd63c43af217310d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/mediaLanes.js\":\"c245c34989cc6050\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/mediaViewers.js\":\"72bd0ee5daed47dc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/mediaViewersFacet.js\":\"688702b8e6339697\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/pasteCapture.js\":\"c7deaf3afa7126fa\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/resolver.js\":\"24aad92ab471b45a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/retryUploadsAction.js\":\"58fd71d78d91110a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/storagePaths.js\":\"3feb7a1a12825997\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/uploadDrain.js\":\"72b682e804881351\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/uploadLaneStatus.js\":\"2ae2dcee9b3d8751\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/uploadReconcile.js\":\"052eba991c26f06d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/uploadRecovery.js\":\"ef66a3c2eb76209e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/uploadStore.js\":\"aa4885ecb77fb835\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/attachments/useAssetObjectUrl.js\":\"2e12f648c7028470\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"07e00aa8bf465272\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks-view/BacklinksViewSection.js\":\"5836e9d26c2262f8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks-view/facet.js\":\"09878b87e4ba7831\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks-view/index.js\":\"8d767335ccbbd439\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks-view/prop.js\":\"4ea30b11b88d768b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/BacklinkFilters.js\":\"94db66a2bfb68bb2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"9f8d2e8ad8375143\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/BlockEntry.js\":\"83d24442f3354a92\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/LinkedReferences.js\":\"835cae7acd52ee39\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"6d3c9ce0695ce091\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/dailyNoteDefaults.js\":\"7d5de19a5d945468\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/dataExtension.js\":\"6d2f808ce8dceee4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/edgeExclusions.js\":\"6565bea73b7033b0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/filterProperty.js\":\"41e51981dda07b5e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/index.js\":\"143b6121ffa8b64c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"40b4116e7b309d90\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/inline-counts/applies.js\":\"ffe48942bf10e1e6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/inline-counts/countQuery.js\":\"3b7ae2497c9e9517\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/inline-counts/expansionStore.js\":\"25c3fe9c71098f6a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/inline-counts/index.js\":\"8158ddfa1353e6a4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"8f0831dcac25e6bd\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/presentationInvalidation.js\":\"303b1fac60f594df\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/propertyEditorOverride.js\":\"0b5b7fb5c30fbbac\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/propertyFilter.js\":\"94211bd2fc462f35\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/query.js\":\"0a4b8640e369a703\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/resolveFilter.js\":\"85a0f7dccd71ee47\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/sourceBatch.js\":\"441c25311705b2fe\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/sources.js\":\"32fd9cc86cc3bbc2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/useBacklinks.js\":\"381ae5d075e2b736\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"536d892a406d9034\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/birthday/BirthdayCelebration.js\":\"4333d7f09de18719\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/birthday/BirthdayOverlay.js\":\"875526b50967e4c3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/birthday/gate.js\":\"3fc1fdd1bfd70492\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/birthday/index.js\":\"ffe9c056ba2af6e3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/birthday/wolfTheme.js\":\"475210e3397f8b29\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-drag/BlockDragLayer.js\":\"d96968a521d51830\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-drag/dragController.js\":\"f9afc772f8daf85c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-drag/dropTarget.js\":\"eeaab0fe7ea09101\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-drag/index.js\":\"cc864b45a5307f0b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-drag/projection.js\":\"00ad154e0ed6df8e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-info/BlockMetaCard.js\":\"cb44841dd82b6f3e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-info/index.js\":\"58d4734e25749521\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-tagging/AddTagDialog.js\":\"d25a739db49b9369\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"cda64ed1494cf697\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-tagging/TagNameIssueHint.js\":\"0c3a52ff637b17a2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-tagging/addTagAction.js\":\"b9afc6992c0d9d3e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-tagging/appendTag.js\":\"702167b1de501bc2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-tagging/config.js\":\"6cc0b3118ccc6b52\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-tagging/dataExtension.js\":\"9fdc0a7be03448c4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-tagging/index.js\":\"b5d51da97d2f3842\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/block-tagging/propertyEditorOverride.js\":\"af21f5be51eae4e8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/breadcrumbs/BreadcrumbList.js\":\"754264251d2ad6cc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"eb4565e60ddf3d23\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/breadcrumbs/Breadcrumbs.js\":\"7a1a11686f73a2de\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"a215c0863110105f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"e21eef67fc6e73e4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/breadcrumbs/index.js\":\"cd03205ad67dd2ec\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"6c5c935df4adc476\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/CharacterCountItem.js\":\"c8a988fee362ee80\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/ProfilePropertyEditor.js\":\"e4821f8e44305e1e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/actions.js\":\"3dd96ca6d379f1fc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/blockType.js\":\"b7963342690d2360\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/charCount.js\":\"d63f8b431a45060b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/dataExtension.js\":\"11c7deb8c3f7b749\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/index.js\":\"e8d66da8b1ca042b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/profiles.js\":\"d09cf453c9b9204a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/properties.js\":\"e81202d853e6436e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/subtree.js\":\"e87ba79b74d70988\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/character-counter/textCounts.js\":\"dd4053a3c8cae107\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/colemak-keybindings/index.js\":\"312191ea43d161b8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/command-palette/CommandPalette.js\":\"796559603546478b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/command-palette/HeaderItem.js\":\"9462e99404875731\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/command-palette/context.js\":\"2ae4d8ee5849042c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/command-palette/index.js\":\"065fb2f53301c4d3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/command-palette/selection.js\":\"174c725b21f1b777\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/command-palette/toggleStore.js\":\"7db2a0361936915a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/command-palette/useCommandPaletteActions.js\":\"0add1f6db78a1aba\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/ContributorBadges.js\":\"18143748ff52daf6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/ProfilePicture.js\":\"558becf3f59b8cac\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/author.js\":\"d58e5aa9832f6cd3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/codeMirrorExtensions.js\":\"bf5b9b0ae713e910\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/dataExtension.js\":\"e0d4dfb2affaa633\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/index.js\":\"8a5de3e246c26625\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/mentionAutocomplete.js\":\"9d8a9134f078e740\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/processor.js\":\"4a23e4e438181ba7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/profiles.js\":\"14297d5d2dfb0095\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/queries.js\":\"b9b36dc430f7aeb8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/schema.js\":\"8105c5bc58c57478\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/contributors/useCommentAuthor.js\":\"9a4e536b5dbd4a95\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"f79e21061c324212\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/cursor-follows-scroll/followOrigin.js\":\"89b20462a8eb1e5c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/cursor-follows-scroll/index.js\":\"01987b2f63d76692\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"df2c9b83c4eb97a5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"a59b3010f61d537c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/CalendarGrid.js\":\"226fe18f29a2250d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/DailyNotePicker.js\":\"187a0f18330ac8b8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"cfe4ab761a304e9d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/DateNavDecorator.js\":\"3cddd9ae6776abfd\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/DateScrubOverlay.js\":\"2f991233559a1d0a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/DayPropertyControl.js\":\"346d74a1ee26d87a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/DayValueReferenceControl.js\":\"40b1271b582f85f7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/HeaderItem.js\":\"65684d97c34125e4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/ReschedulePicker.js\":\"bc5de5c25c513347\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/SpreadDatesDialog.js\":\"ca426effe7bfe038\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/actions.js\":\"de3fd4a522bf47aa\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/blockDateAdapter.js\":\"ae919ba42107a41b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/calendar.js\":\"f35aac61efbac7a4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/dailyNotes.js\":\"5b1ea5b94a2743e4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/dataExtension.js\":\"e3f90615aabb729d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/dateScrubActions.js\":\"c1c64f150a72c146\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/dateScrubGesture.js\":\"24705b1e29cc5b93\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/dateScrubGestureActions.js\":\"c488e82851b7ca61\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/dateScrubRecognizer.js\":\"6cf383ef2c54d014\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/dayProperty.js\":\"2ea8d7c701bf25d1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"5a14b57388879ac7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/deletionGuard.js\":\"ef59885528ad335e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/dueQuery.js\":\"543191130f41df8d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/index.js\":\"4362da3f52a42bbc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/landing.js\":\"7ddc5cb8d0438adc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/localSchema.js\":\"6c1613e1c236eddc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/referenceDateAdapter.js\":\"d4d263aae512c26a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/rescheduleAction.js\":\"4681c49e340696ce\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/schema.js\":\"33c119d057c9ef77\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/spreadBlockDates.js\":\"0cf621cc1c0becaf\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/spreadDatesAction.js\":\"6d18826b144b2f20\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/today.js\":\"4247d19292c30d32\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"5776432c5596cf2d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"81a3338ebcf4f21c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/audit.js\":\"15fac8682fd21826\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/auditAction.js\":\"3fbaea60c9e149b3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/auditRanges.js\":\"040a484a23ba9d6d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/diagnosticsSource.js\":\"ca948a37207d0be2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/divergenceScan.js\":\"a50706d7f8ee3159\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/index.js\":\"386322a84f3a2d8a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/propertyChildrenChecks.js\":\"31eb01d9270d0d7b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/referencesMirror.js\":\"71ac6d33dcd5365e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/rowJson.js\":\"50a018a3f44a12b4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/schedule.js\":\"b3189cfde96096b9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/data-integrity/store.js\":\"a3f486f5b17d0ee0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-maintenance/action.js\":\"7a6b65760ae8af64\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-maintenance/index.js\":\"bd6919e897462eda\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-maintenance/plugin.js\":\"2161377e8a2786ab\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"fdc17379a9bf68cb\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/actions.js\":\"d2932a8beac3f199\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/changeMarker.js\":\"4c4254ff32e4d749\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/diagnostics.js\":\"4c0560a3bc72ac23\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/fileSystemAccess.js\":\"3e10f52bbee18611\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/filenames.js\":\"970fcb9501a5e300\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/index.js\":\"37ce02c3469e7300\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/mirror.js\":\"5534f39613f0acb7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/runLock.js\":\"52e3f75de06d1538\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/runtimeHealth.js\":\"19c7842c6b06892a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/schedule.js\":\"c17b68e8b1660197\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/db-mirror/store.js\":\"c891de08e5260ed1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/default-themes/index.js\":\"9647906ab5789af7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/default-themes/themes.js\":\"5db1d84f15131a5a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/diagnostics/facet.js\":\"74e7288067665a62\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/diagnostics/useDiagnostics.js\":\"c6b9dcda1b7956d6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extension-prompts/dismissals.js\":\"1197e4e5ef3fe5e3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extension-prompts/index.js\":\"6fa9cb3342e4e265\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extension-prompts/status.js\":\"3f7ff1f0aefcd7aa\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extension-prompts/store.js\":\"b01afcffc713437b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"d55707673c28d5ac\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extensions-settings/ExtensionsSettings.js\":\"65007dba48d7230a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extensions-settings/actions.js\":\"2b64aa69121d4455\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extensions-settings/config.js\":\"2dae4cfa62650e44\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extensions-settings/dataExtension.js\":\"b052f516aad9c459\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extensions-settings/effect.js\":\"452342d8b318b510\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extensions-settings/index.js\":\"9febfb09e59091f5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extensions-settings/propertyEditorOverride.js\":\"fd1281dca19348f9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extensions-settings/useToggleTree.js\":\"abb136cb5d6c0921\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extract-type/ExtractTypeDialog.js\":\"a37d2edae066e1be\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"1566921a17722e0a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extract-type/PropertyShapePicker.js\":\"4be2eb355199155a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extract-type/action.js\":\"9f79d8d02504d1ee\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/extract-type/index.js\":\"6f14b3a14622bc98\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/find-replace/FindReplaceDialog.js\":\"c71ff4bfc3c06180\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/find-replace/HeaderItem.js\":\"fa6d17e45fc216f3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/find-replace/dataExtension.js\":\"598bddb7a68a1e96\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/find-replace/index.js\":\"17a9c0bf27a788af\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/find-replace/search.js\":\"ab1da8e19a246ad6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/find-replace/toggleStore.js\":\"7b40d8c22333d27e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/LocationPropertyEditor.js\":\"9dbad434d1c12bc1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/MapView.js\":\"4bb7454421984a10\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/blockTypes.js\":\"ada5d62a0813cef2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/codeMirrorExtensions.js\":\"a9d67070dfdfa6f3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/createOrFindPlace.js\":\"424cca96f7dad220\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/currentLocation.js\":\"a23996f0163fd3c0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/dataExtension.js\":\"fbdb06769c6cfdd6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/geoContentDecorator.js\":\"77ee4d4b075518f9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/googlePlacesClient.js\":\"2c8477973914fd1d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/index.js\":\"bbc054dd08115d43\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/locationsPage.js\":\"3af7e05d25db86aa\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/mapViewport.js\":\"2482edcb671ee31e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/pickCurrentLocation.js\":\"5be8447f5b5eb082\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/placeAutocomplete.js\":\"7f0867e66aaa91b2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/placeNameCollision.js\":\"8d741e76d2f4232a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/properties.js\":\"6c2af861ea5fd90e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/propertyEditorOverrides.js\":\"81be3f237a8f67f6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/query.js\":\"b136a61b2d7032c9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/geo/usePlaceSearch.js\":\"e09bc963573274b0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"a2cd42b382a7a7d8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"f48afdc71fb9b3ed\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"a75af9ff38100a49\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/config.js\":\"9c8e225ad2bdd61a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/dataExtension.js\":\"463daf52bc5e4289\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/facet.js\":\"a7ad3fb2480aff25\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/grouping.js\":\"d219db24ee4cbd81\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/index.js\":\"dabb0b00b601be14\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"6807698ba6b27c44\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/query.js\":\"b384f1bcce6ebb42\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/resolveConfig.js\":\"de1537bb669c08e2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"6649bb7502a1fe84\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"8c10fb05dff582b3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/HtmlDocumentContent.js\":\"366a004bdb74e0ed\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/HtmlFrame.js\":\"15e3d1383a7de2f6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/actions.js\":\"620e82883582ee91\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/blockType.js\":\"5a532fe1fae0e2ea\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/confirmRunScripts.js\":\"464abeb144c99512\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/dataExtension.js\":\"e808206e52818d1f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/frameAnnotations.js\":\"2e8c208190615bf4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/frameDocument.js\":\"f1965a8e6085f4d3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/frameTheme.js\":\"7cb272291a211968\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/index.js\":\"bc6004183c3ec529\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/scriptConsent.js\":\"95b48904154f59b9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/sourceMap.js\":\"b24a79f32857fcbf\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/html-document/useDocumentScripts.js\":\"c8914ef775b8440e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/interaction-metrics/index.js\":\"85622830f034f3f0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/interaction-metrics/record.js\":\"a31635f0c0faacc9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/interaction-metrics/recordStore.js\":\"7ab256e1191c6c3e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/interaction-metrics/responsiveness.js\":\"b1c32db894cf5e73\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/interaction-metrics/schedule.js\":\"a5ef704f85eea006\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/interaction-metrics/sessionContext.js\":\"6f2c443a17e59ef0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"6e755011e7016f10\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"14bc925c8a8b4908\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/actions.js\":\"30740fff054d3308\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/config.js\":\"29f7e9a5cd64d903\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/dataExtension.js\":\"9adf54c423207ec1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/effect.js\":\"1926f496b598bdcc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/index.js\":\"7d1d7b2953fee00f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/keyCapture.js\":\"614a62add2426924\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/overrideStore.js\":\"a98ae2ad9f283a40\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"a65b31867db85c54\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/left-sidebar/HeaderItem.js\":\"b23a665dd28bf8df\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/left-sidebar/LeftSidebar.js\":\"6440c26a0e5fb019\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/left-sidebar/actions.js\":\"694b13c6045b6930\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/left-sidebar/facet.js\":\"b27d358116fd3ee9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/left-sidebar/index.js\":\"44ca912bbd012ebb\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/left-sidebar/shortcuts.js\":\"e6f27515d6b6e6e8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/left-sidebar/toggleStore.js\":\"777cf412ae09f820\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/merge-blocks/MergePicker.js\":\"59e59a276e811114\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/merge-blocks/index.js\":\"64029e962397cf52\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/merge-blocks/mergeAction.js\":\"49d477fcc8870ca8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/merge-blocks/strategy.js\":\"a72da20575722b68\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-bottom-nav/Button.js\":\"7a6fd952fc745611\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"2e925d39d9dd22ee\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-bottom-nav/defaultItems.js\":\"461ea61c24b31520\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-bottom-nav/facet.js\":\"153a6c5b7d333678\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-bottom-nav/index.js\":\"8f9c329a232ed73f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"3b3249ce579a7519\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-keyboard-toolbar/actions.js\":\"5c11d97be74da951\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"3d05a5252a75c5bd\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-keyboard-toolbar/facet.js\":\"0fc3ad263831ca26\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/mobile-keyboard-toolbar/index.js\":\"ae57039dfcb7e953\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/move-blocks/MoveDestinationPicker.js\":\"ffee50093fcb4033\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/move-blocks/blockSubtreeMembership.js\":\"5217cfee79e31a74\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/move-blocks/contextMenuItem.js\":\"f17536a78b695bf4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/move-blocks/index.js\":\"552080762850a062\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/move-blocks/moveAction.js\":\"0406e9a7e7119906\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/move-blocks/moveBlocks.js\":\"d14f6e235d2582aa\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/move-blocks/selectionAfterMove.js\":\"0d3c357e30bf6bc8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/onboarding/TutorialBanner.js\":\"80c974a2181efa29\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/onboarding/action.js\":\"375073ab7f0ced53\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/onboarding/bannerDismissal.js\":\"0fb78069d4935bf1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/onboarding/documents/cheatSheet.js\":\"1e1cc1c5f59bba60\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/onboarding/index.js\":\"64ebe5e17b4fb467\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/onboarding/keys.js\":\"d08864a9ff559d06\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/onboarding/landing.js\":\"46b1fb1d0f774723\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/onboarding/outline.js\":\"853a3ee341aaa2fa\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/onboarding/seed.js\":\"f2f02d304d92de6c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/PerfTrendDialog.js\":\"0f532a3326945edb\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/analyze.js\":\"6a978db1c4a0f0cc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/diagnosticsSource.js\":\"3d624b8f4e89d217\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/index.js\":\"cc56ef185179e160\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/load.js\":\"2744c0d302df9d59\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/monitorRun.js\":\"4da8487c3b9982bc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/schedule.js\":\"fe730c2058a27ee8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/series.js\":\"bc844b42aa32fddc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/store.js\":\"5680d7b7743b31e2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/trendAction.js\":\"8ecebcdd53ecedd8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/perf-monitor/verdict.js\":\"b9381a8fcce995e2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/plain-outliner/clickToEditAction.js\":\"2e000d35d1efbc98\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/plain-outliner/index.js\":\"08e157225efce017\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/plain-outliner/interactions.js\":\"0b1c1f7263c0e2b9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"55d3b0b1d7879472\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/properties-migration/MigrationGate.js\":\"4a1bdd1f3a5015e6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/properties-migration/MigrationGateDialog.js\":\"46d8b880d77d1b0a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/properties-migration/action.js\":\"a941bcb1a4af4ffc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/properties-migration/index.js\":\"b92ddb588ddb7d2a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/properties-migration/localRunMessage.js\":\"f83527bc451e6549\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/properties-migration/plugin.js\":\"be9945dc49362c7c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/properties-migration/progressReport.js\":\"b678ced7502eb7c6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/properties-migration/sweepProgress.js\":\"d85416a095db547d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/property-rows/FieldRowRenderer.js\":\"8351a267353ab20a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/property-rows/ValueRowRenderer.js\":\"d9de491da2b21be4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/property-rows/actions.js\":\"74c396cb39a1c709\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/property-rows/autocomplete.js\":\"82709dada03dc980\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/property-rows/fieldRow.js\":\"eb0376bd65363997\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/property-rows/index.js\":\"6014bbc6474eca41\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/property-rows/referenceWarning.js\":\"499aa9d98f291620\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/property-rows/valueAutocomplete.js\":\"fafe73e9ffdd3b86\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/property-rows/valueSchema.js\":\"246105450bebad34\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/quick-find/HeaderItem.js\":\"b8a56dfa5ce824f1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/quick-find/QuickFind.js\":\"ad498acbbfe4c16a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/quick-find/index.js\":\"d4890147d78c80a3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/quick-find/recents.js\":\"0d2da541b0edb0b6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/quick-find/resultItems.js\":\"fb215e1cabff6752\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/quick-find/selection.js\":\"d10ce770c35a0a6f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/quick-find/toggleStore.js\":\"580a9316d3313f7e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/recents/HeaderItem.js\":\"e33e4d8182c6abf8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/recents/RecentsPageBlockRenderer.js\":\"6b5b36a15396ad6c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/recents/grouping.js\":\"168b1196316828fb\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/recents/index.js\":\"2d542056016edc35\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/recents/target.js\":\"c11a1c93a37cf118\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/codeMirrorExtensions.js\":\"2562f28720474205\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/contentPrefill.js\":\"c61df4e53d742b82\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/dataExtension.js\":\"2dc66cabd2ccc0d7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/index.js\":\"2cf4c6eeac5133ed\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"15618705c0dcad2b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/invalidation.js\":\"30a2537a2dd9f63d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/localSchema.js\":\"f601ef3caf242ad5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/markdown/blockrefs/index.js\":\"fef6419602e07ec6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"4fdf8f064f130c28\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/markdown/index.js\":\"39ba24592fd48d26\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/markdown/referenceNode.js\":\"0148444518f67103\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/markdown/remark-reference-occurrences.js\":\"bcc79ae0dbf735ae\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"2f58d464dfba61bf\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/markdown/wikilinks/index.js\":\"9b31d2c347642aa6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"e424d7a1bb050099\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"d4dac0e5187b953b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/mergeRetargetProcessor.js\":\"37e8e07f629c64f3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/parseFence.js\":\"143cef0f39935693\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/referenceParser.js\":\"35b609d3273da03b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/referenceProjection.js\":\"a7a3f39f1e3565af\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/referencesProcessor.js\":\"3a8d6d0de3eb4657\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/renameProcessor.js\":\"199882fdc04d721d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/references/spanReplacement.js\":\"c7172db36254e8cf\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/rich-paste/htmlToOutline.js\":\"ae5b4b8f40e6cf14\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/rich-paste/index.js\":\"43cc1b53a30934be\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/rich-paste/normalizeClipboardDom.js\":\"9d07442454f2b159\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/rich-paste/pasteDecision.js\":\"caea9b930424100e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/action.js\":\"4f88debd095e424b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/blockIds.js\":\"bdadab678a22cb97\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/content.js\":\"949ed95b835f8906\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/effect.js\":\"780da65c4f0b18c2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/ids.js\":\"e1256f9670ce0481\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/import.js\":\"68f67099136a6ad4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/index.js\":\"728886b828a3def7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/plan.js\":\"0e1311906a95702a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/plugin.js\":\"0d775a8133d94bb2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/promotion.js\":\"20fa0447ae504b52\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/properties.js\":\"98d8d1e20d184ff2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/references.js\":\"cfef1428a20e39c4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/report.js\":\"27d51757cb3f66d0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/roamMemo.js\":\"204b77b67aafffd6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/runtime.js\":\"98bfa6eab2cec79f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/schemaReconciliation.js\":\"cbd43f63188f7afa\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/srsMarkers.js\":\"2ebe890ff464e14c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/todo.js\":\"48306dd92e8be79f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/typeCandidates.js\":\"5d9cc64485157d68\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/roam-import/types.js\":\"18be11bd425d9fa6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/search-health/index.js\":\"b774005aa1bafa6e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/search-health/store.js\":\"c86e27513565b67d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/shortcut-help/HeaderItem.js\":\"4abb5ae4417438ac\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"6852b69f6f3ff3f8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/shortcut-help/index.js\":\"04785ce556c231f9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/shortcut-help/model.js\":\"fc7882fc3ec3cf4d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/shortcut-help/toggleStore.js\":\"5de1c991b9b7d623\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/shortcut-help/useKeyInspector.js\":\"00d1b4f8b8da6524\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"0df63ee19ec5917c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/spatial-navigation/ShellDecorator.js\":\"f2945f878e82f3b4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/spatial-navigation/actions.js\":\"80abd2bf4a56f0e6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/spatial-navigation/exclusionsFacet.js\":\"c483065130e30eac\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/spatial-navigation/index.js\":\"eabc9580d2ab055e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/spatial-navigation/shell.js\":\"ca1fee139cdb2056\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/spatial-navigation/surface.js\":\"7cdf4c5be522c185\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/spatial-navigation/walker.js\":\"44e8479c92013451\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/RescheduleToast.js\":\"ed34a50cd388affb\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/dataExtension.js\":\"1f5d589462de2352\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/index.js\":\"316471ab46ebe373\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/indicator.js\":\"02801e29b57ec9ca\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/moveSrsState.js\":\"a593c4a4d6568a6e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"8bb100185776d7b3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/scheduler.js\":\"b257a88c4ce62d46\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/schema.js\":\"b7cda616324f6570\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"b69f4c98b43cf3b6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/srsClipboard.js\":\"23bbce9f0e46c217\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"dc55ad3766cdb9f3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/DailyNoteReviewHint.js\":\"6507b13408a24083\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/DeckPicker.js\":\"35c8bca3893b605b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/ReviewControls.js\":\"53341fbf05895489\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/ReviewDeckRenderer.js\":\"b0a6f2ef43cee3fb\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/ReviewSession.js\":\"96cf58b2a25b7dd6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/actions.js\":\"a3a872e82f247bca\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/archive.js\":\"eb77f2b90672a96c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/dataExtension.js\":\"b0630504e76e177e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/deck.js\":\"8e5a8190c86a38c1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/dueQuery.js\":\"53fdc3d2a8aaf6f3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/gradeDecision.js\":\"527179ed16c4f3e2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/index.js\":\"b215649434fef9f1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/keyHints.js\":\"c388fe0243f7deb4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/reviewCardLayout.js\":\"a3a68b0960122f0f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/reviewProgress.js\":\"ac0e349ccab711e1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/schema.js\":\"171c4fa462eacf98\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/srs-review/useDueCards.js\":\"2f0e5bd79334b360\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/startup-metrics/index.js\":\"58d573f86e469114\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/startup-metrics/record.js\":\"c52ebda02fa9e48c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/storage-persistence/index.js\":\"8410cc294a29fe33\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/storage-persistence/persistenceStatus.js\":\"8ae2ef91836d490c\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/storage-persistence/requestAction.js\":\"51606723bf6c8b32\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/supertags/TypeChipsDecorator.js\":\"593196bbe52caeaa\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/supertags/codeMirrorExtensions.js\":\"4f0028deba7554d8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/supertags/index.js\":\"7b0cb22aeaa34d27\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/supertags/typeAutocomplete.js\":\"d5570d02d4e49aa4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"727f0cc2fecfdaa9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/swipe-quick-actions/actions.js\":\"64307b8f0f067d3e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/swipe-quick-actions/anchor.js\":\"1025ea754829c808\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/swipe-quick-actions/events.js\":\"775fa4a7d91b951a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/swipe-quick-actions/gestureActions.js\":\"66b48cf752467f92\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/swipe-quick-actions/index.js\":\"f07dd97de163ac96\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"0aae6bb30f3333ee\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/sync-metrics/collect.js\":\"4a9b9d33780f6316\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/sync-metrics/index.js\":\"91d4981acf2e31f9\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/sync-metrics/record.js\":\"e9c5813fe9bdf006\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/system-status/RejectionDialog.js\":\"a0214148f8df7a4b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/system-status/SystemStatusHeaderItem.js\":\"01022aa3cfa375c5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/system-status/index.js\":\"46b98920f768e7bb\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/system-status/model.js\":\"57938dacc28e7409\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/system-status/queueCounts.js\":\"ce425e1377e3fc48\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/system-status/rejectedHelpers.js\":\"0525ab8202232874\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/system-status/rematerializeAction.js\":\"a0df945e9865f476\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/system-status/useHysteresis.js\":\"bb78579b1b8de729\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/ColumnHeaders.js\":\"0c8602171398d9c2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/QueryUi.js\":\"137fd265c9303e42\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/TableLayout.js\":\"89c04ecd302ea1dc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/actions.js\":\"7bd7891a161e2742\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/cellEdits.js\":\"089835a81ef200c8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/childrenViews.js\":\"6d3abb3392d0af00\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/columns.js\":\"7ae8801d89d028c1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/controller.js\":\"e3906918e7605fc3\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/convert.js\":\"586ca937574a5a54\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/dataExtension.js\":\"cb64970249a6a4e5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/index.js\":\"ee9af964696eb6c6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/keys.js\":\"7ad165aacf925acc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/model.js\":\"d900512e72c62841\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/query/QueryText.js\":\"183b62301ef5dcdc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/query/backfill.js\":\"1136f3bf3228344a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/query/completion.js\":\"24a895ac4b116e38\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/query/format.js\":\"a649b971ca3e9a66\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/query/parse.js\":\"defc0f521d505fd2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/query/queryValue.js\":\"82aaad4381593fad\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/query/registrations.js\":\"af9ca987a1514f68\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/query/source.js\":\"be82a5088c085f43\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/registry.js\":\"0849d61d69ddd1cc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/rowGutter.js\":\"265435a5d2bca59d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/rowVerbs.js\":\"1565a7342cfb6270\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/schema.js\":\"368c2cab95123424\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/tables/sort.js\":\"c0233bb1d9847698\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/theme-toggle/effect.js\":\"258cc2838c15e8b2\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/theme-toggle/index.js\":\"7a127b610737c1e5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/theme-toggle/theme.js\":\"f3ff953d29ad9cfe\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/todo/actions.js\":\"16f1983cf21437d8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/todo/dataExtension.js\":\"e1eeee86eca27bc4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/todo/index.js\":\"2fb32766c47f7d4f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/todo/schema.js\":\"2951159617a64253\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/touch-selection/TouchSelectionLayer.js\":\"e1f0000ecc9c39d5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/touch-selection/actions.js\":\"f167e70890e43067\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/touch-selection/defaultItems.js\":\"3982539015e0bda7\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/touch-selection/facet.js\":\"0abbe5d131700364\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/touch-selection/holdRecognizer.js\":\"235c67c179dcfd3b\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/touch-selection/index.js\":\"9fce360323c2ce0e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/update-indicator/UpdateIndicator.js\":\"893aee0002030e8a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/update-indicator/index.js\":\"d207ce8a85a95ec5\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/update-indicator/loadTimes.js\":\"3848ac13848a0870\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/VideoNotesRenderer.js\":\"ae6419264d50218d\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/VideoPlayerRenderer.js\":\"3c1e0162d3ae16c6\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/VideoTimeStamp.js\":\"f260c9928a785cdc\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/actions.js\":\"5050c8bf9f1b294f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/index.js\":\"16e1af9eb61fe0e1\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/markdown.js\":\"e89eb0ff3a973cce\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/notes.js\":\"3e5e0ff0a09ffc70\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/registry.js\":\"1ee610fc2206ff3e\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/remark-timestamps.js\":\"69baa37c383cf9ed\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/video-player/view.js\":\"5e9235ed999aaab0\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/vim-link-hints/LinkHints.js\":\"70667eb087b1d217\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/vim-link-hints/index.js\":\"4ed25746bff296b8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/vim-link-hints/model.js\":\"58d9cdac37d4245f\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/vim-link-hints/settings.js\":\"d8e85e204db10db4\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/vim-normal-mode/actions.js\":\"c56d76431a2b18c8\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/vim-normal-mode/index.js\":\"eeaeb7cf3c800665\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/vim-normal-mode/interactions.js\":\"2d58ce5ab4b26f8a\",\"/knowledge-medium/pr-preview/pr-1953/src/plugins/workspace-header/index.js\":\"468e5474d3c2d4ff\",\"/knowledge-medium/pr-preview/pr-1953/src/registerServiceWorker.js\":\"1d0ea84cba7043cf\",\"/knowledge-medium/pr-preview/pr-1953/src/requestPersistentStorage.js\":\"6718ede273900da0\",\"/knowledge-medium/pr-preview/pr-1953/src/services/authRequestDeadline.js\":\"1020503b38c827b3\",\"/knowledge-medium/pr-preview/pr-1953/src/services/authStorage.js\":\"d90600428d99c78c\",\"/knowledge-medium/pr-preview/pr-1953/src/services/powersync.js\":\"64bd9b17f562efee\",\"/knowledge-medium/pr-preview/pr-1953/src/services/supabase.js\":\"1daf502b20dfc277\",\"/knowledge-medium/pr-preview/pr-1953/src/services/uploadErrorClassifier.js\":\"c1a30ac54fa59527\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/ActiveContexts.js\":\"423b1bd7be8447f4\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/HotkeyReconciler.js\":\"64c38942f5a4c609\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/WipeLocalDataDialog.js\":\"39f665e1489379a7\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/actionDispatch.js\":\"55fe9ba7472bd8bb\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/actionKeyHints.js\":\"414f634590266fb2\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/actionRefItems.js\":\"ba49efbfa57af28d\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/applyKeybindingOverrides.js\":\"60f4a425a1299841\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/blockActions.js\":\"6637af831aafcc75\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/blockMergeGesture.js\":\"9f18ff2bf4d7bbb5\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/canonicalizeChord.js\":\"830db21b2afe1f81\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/defaultContexts.js\":\"3e1385d89640b380\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/defaultShortcuts.js\":\"92ebfe0e8f0ed1dd\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/effectiveActions.js\":\"42517c3ba2b9c45e\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/formatChord.js\":\"ba03cf15027dfbd9\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/gestureAction.js\":\"7b9ca1dccc6f0580\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/gestureBinding.js\":\"d3e1b7a2c7c8fd6a\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/holdRegistry.js\":\"7ec4409be988caea\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/keybindingConflicts.js\":\"c924ade8c7c1fda9\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/keybindingOverrides.js\":\"3ccf207c4c165bb8\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/pointerAction.js\":\"554ff1abe3b71998\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/resolve.js\":\"d41e4214d6a1d0de\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/runAction.js\":\"f823abd03dba63a2\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/sequenceMatcher.js\":\"190053df22f72de2\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/types.js\":\"5b51bd5f1fa4879e\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/useActionContext.js\":\"3bf36596d82421a7\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/useActionDiscovery.js\":\"13d96421b6303500\",\"/knowledge-medium/pr-preview/pr-1953/src/shortcuts/utils.js\":\"dca6444e372853d0\",\"/knowledge-medium/pr-preview/pr-1953/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1953/src/sw/bootStore.js\":\"43d771e76ae0ac65\",\"/knowledge-medium/pr-preview/pr-1953/src/sw/previewDatabases.js\":\"978ab119da97b12c\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/byteTransform.js\":\"639b5fc8b28d229f\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/attachmentCleaner.js\":\"fb1d892267dd0d26\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/bundle/attachmentParts.js\":\"f8be28da4497aa32\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/bundle/bundleParts.js\":\"f2542f61e9618d40\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/bundle/bundleRecord.js\":\"85be1771df2b563e\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/bundle/manifest.js\":\"86d170e9c696206b\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/bundle/takeBundle.js\":\"b37ee697a4de0580\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/bundle/verifyBundle.js\":\"c27adc86cadd8c23\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/cleaningStage.js\":\"3d4590677060741b\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/conversionKey.js\":\"0005b0f716508bcf\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/conversionServer.js\":\"fc55a1a4209ea40d\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/flip.js\":\"a39b38bba27ed49a\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/flipAttempts.js\":\"2953fd4bac805921\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/pages.js\":\"d98a8a79d707e3e5\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/preflight.js\":\"5abcae686005fa91\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/reseal.js\":\"e3bf515575f6041a\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/runConversion.js\":\"47948ff7d5e9675a\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/runLock.js\":\"83502e2364f6de53\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/sealing.js\":\"e543a708358b6821\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/sealingStage.js\":\"7fb1cd6610288960\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/stage.js\":\"d29bc4aec0492de6\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/conversion/verifyReseal.js\":\"ed40094970634286\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/aad.js\":\"3706cc16a23c8b5d\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/aead.js\":\"7aebdc94c9febc90\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/base32.js\":\"050c67901741e53c\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/base64url.js\":\"25aab9e0f7c09a55\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/binaryEnvelope.js\":\"31128cef8450d3a3\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/byteAead.js\":\"0ab9dbad0c6e09e5\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/canary.js\":\"758bf5dcccbbf64a\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/contentHash.js\":\"da7487a1393e2333\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/contentKey.js\":\"0bf24360279fb1dc\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/derivedIdNamespace.js\":\"adc023ae2e9e7ca8\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/envelope.js\":\"38afec1e58072a13\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/hex.js\":\"e2a739485b97da75\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/sha256Hex.js\":\"c92781033d2da928\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/crypto/workspaceKey.js\":\"92b08e3b0f7affc2\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/conversionState.js\":\"fda00816732f7948\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/flows/createEncryptedWorkspace.js\":\"a1d747bf49cc4fe5\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/flows/pastedKey.js\":\"7e8cbbc9f8766326\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"eab55d7091967124\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/flows/upgradeWorkspacePin.js\":\"deffb632dafeb8e4\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/keyStore.js\":\"1403d2f519f046a9\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/mintWorkspaceKey.js\":\"bf5eccb3d407316d\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/modePin.js\":\"2a07eac4160ec9ab\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/openWorkspaceKeys.js\":\"38c369fa11de1f2d\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/resolveWorkspaceEntry.js\":\"48be640a2fd4469a\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/resolver.js\":\"2f9023a58e4b9c6b\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/keys/workspaceAccess.js\":\"a5c20ccd9e811437\",\"/knowledge-medium/pr-preview/pr-1953/src/sync/transform.js\":\"f365e4c3282c6e4b\",\"/knowledge-medium/pr-preview/pr-1953/src/themeBootDefaults.js\":\"4584f82e22e0702c\",\"/knowledge-medium/pr-preview/pr-1953/src/types.js\":\"d000bd11baa59e79\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/ClientLocalSettings.js\":\"ffb2b776e2bab513\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/abortableSleep.js\":\"273f4be1bdd359aa\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/array.js\":\"d9eaa92b98b1efff\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/backlinkAutocomplete.js\":\"2b61f5fc0277de3b\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/blockCrumbs.js\":\"f442533ed8e05fcf\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/blockrefAutocomplete.js\":\"c105a316f3610e9d\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/cadencedIdleJob.js\":\"a158a1e372700836\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/callbackSet.js\":\"bbe7715d99b1134c\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/clientId.js\":\"9c0d2a0d9d4eef09\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/codemirror.js\":\"b9203cab377a1ed1\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/codemirrorCompletion.js\":\"ef6eeda82a0d783a\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/copy.js\":\"f4bd2da58e5e9829\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/dailyPage.js\":\"a95e8876edfef0b8\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/dbForensics.js\":\"fc79ed2721cc7bd7\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/dbForensicsHooks.js\":\"2d44929c63dfecb4\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/deleteBlockThroughUi.js\":\"e746508ea5337565\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/dialogs.js\":\"65546abaa47c3d28\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/dom.js\":\"fafbf28b63cdcb92\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/downloadBlob.js\":\"e0627d58c9b11e05\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/drawnWalk.js\":\"f6727218a73342af\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/exportSqliteDb.js\":\"a0b9b52fa82d41f4\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/fileSystemAccess.js\":\"d0ce477b6a0a027b\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/flipSlide.js\":\"aa621526c3d14049\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/fnv1a.js\":\"1a4fa72868380f4a\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/formatBytes.js\":\"3d601d63b246548e\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/fuzzyRank.js\":\"a7c6547a0b1a2df2\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/idbKeyedStore.js\":\"bd6ff05ee0b4fae3\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/idleCallbackPolyfill.js\":\"201a81192b9b0e52\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/keyboardAwareScroll.js\":\"15e8503dcb39b5f4\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/keyboardViewport.js\":\"9c400a234c0f4a1f\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/lastWorkspace.js\":\"e78493e0c8f99c29\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/layoutColumns.js\":\"cd1d2e52afe91753\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/layoutSessionDom.js\":\"eed8fc916f6b12aa\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/layoutSessionId.js\":\"b51c8f5910a5e4ee\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/linkClickGestures.js\":\"b53c1d0f9318fe96\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/linkTargetAutocomplete.js\":\"7cb020196bd0a6cc\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/localDbCorruption.js\":\"53b569659c964327\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/localDbRecovery.js\":\"969a300e2ad9b1e6\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/markdownParser.js\":\"a8bb8801f7d1dedf\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/memoize.js\":\"f49bc0b7912c8457\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/nameFieldCommit.js\":\"5143b32633fbb306\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/nameList.js\":\"36e26fab95c41e77\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/navigation.js\":\"b011e65c3ca24e68\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/omnilinerNamespace.js\":\"66b218acf88d5bcb\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/opfsPageScan.js\":\"9546c422b6ccec1e\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/panelClearance.js\":\"2b9bc82f8983caed\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/panelHistory.js\":\"39385384f5d46ef1\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/panelLanes.js\":\"3d5c85ea5448ad1d\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/panelLayoutProjection.js\":\"804fc842f559c780\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/panelScrollAnchor.js\":\"91cc7e02873438d1\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/panelUrlFlags.js\":\"5354115807273dbc\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/platform.js\":\"f5b0fcdec989765d\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/pluralize.js\":\"874198971abb86de\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/propertyCreation.js\":\"f0fa0459904f1877\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/propertyNavigation.js\":\"6ca5b09f0ebb0a05\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/propertyValueContext.js\":\"11713302984008c6\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/react.js\":\"2e6c1f838f8ceb7f\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/relativeDate.js\":\"2a222927a4487c50\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/relativeTime.js\":\"93613d0d55cf6d9a\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/renderScope.js\":\"fc567a538cd3f386\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/resolvedThenable.js\":\"30ff7ecf4d813d66\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/routing.js\":\"5e26986dc1407992\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/safeMode.js\":\"0ba3486e7d0abc6d\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/scheduleIdle.js\":\"03070b545a4702a8\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/screenWakeLock.js\":\"4ba70fd944592291\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/selection.js\":\"f442c26dff98b8ee\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/softKeyboardGrab.js\":\"ad51c4d00d7686d1\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/startupTimeline.js\":\"33388fcf8197ceb2\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/state.js\":\"04d274bc9ab9572c\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/string.js\":\"3b04660598b3fd02\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/surfaceZoom.js\":\"d19c5165a3f9b453\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/time.js\":\"ca16c5b90f779a3b\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/toast.js\":\"d45c1dbe05a829ea\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/toggleStore.js\":\"6a0affbda2df4a90\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/untilStopped.js\":\"94e5869a7d0de231\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/userActivity.js\":\"a3452081499554cc\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/viewTransition.js\":\"6a946b4b90793ec2\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/viewport.js\":\"c4bca569caf50516\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/webLock.js\":\"205cd2105753970c\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/workspaceRecovery.js\":\"e8c8c1d9a2642e7f\",\"/knowledge-medium/pr-preview/pr-1953/src/utils/workspaceSnapshotStore.js\":\"add0dbbb8c3301e4\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-compiler-runtime.js\":\"a4859af1a4985ddb\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-dom-client.js\":\"ec77ff7352d6959a\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-dom-server-edge.js\":\"f1b05024c40ceb9f\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-dom-server.js\":\"6575575c9e0e4d77\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-dom-static-edge.js\":\"fe888fc33e13e6a6\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-dom-static.js\":\"da2a794aa3802f46\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-dom-test-utils.js\":\"3f5d3cb3363b7a0f\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-dom.js\":\"b28e56df4fa7c827\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react-jsx-runtime.js\":\"f6d0c4b3bfa48d45\",\"/knowledge-medium/pr-preview/pr-1953/src/vendor/react.js\":\"8c13e82d0c3f57b8\",\"/knowledge-medium/pr-preview/pr-1953/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1953/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1953/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

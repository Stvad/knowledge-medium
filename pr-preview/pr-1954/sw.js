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
		buildId: "655b3b210c35-4fdf9793",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1954/\":\"9b801722285325ed\",\"/knowledge-medium/pr-preview/pr-1954/index.html\":\"9b801722285325ed\",\"/knowledge-medium/pr-preview/pr-1954/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1954/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1954/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1954/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1954/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1954/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1954/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1954/assets/FacadeVFS-TOBNzVtf.js\":\"74543871b9d80fe9\",\"/knowledge-medium/pr-preview/pr-1954/assets/OPFSCoopSyncVFS-B7ifu23w.js\":\"33f5354e00b161be\",\"/knowledge-medium/pr-preview/pr-1954/assets/OPFSWriteAheadVFS-DgXegs9J.js\":\"9448196e214c7236\",\"/knowledge-medium/pr-preview/pr-1954/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1954/assets/wa-sqlite-CuF5IFtC.js\":\"ebed1d7cb89e0ed5\",\"/knowledge-medium/pr-preview/pr-1954/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1954/assets/wa-sqlite-async-C2cD1tST.js\":\"659b6714bd14cbf8\",\"/knowledge-medium/pr-preview/pr-1954/assets/worker-CHexBhsY.js\":\"cdbfe0ec7ed9db3f\",\"/knowledge-medium/pr-preview/pr-1954/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1954/chunks/app-Bliqq6Mm.js\":\"cd75560a08454f38\",\"/knowledge-medium/pr-preview/pr-1954/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1954/index.js\":\"7391a1fd4f4651eb\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1954/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1954/assets/AccessHandlePoolVFS-CVXj_7u_.js\":\"64a619ed426bce47\",\"/knowledge-medium/pr-preview/pr-1954/assets/IDBBatchAtomicVFS-BLI_Xrr0.js\":\"d80ddd61df607915\",\"/knowledge-medium/pr-preview/pr-1954/assets/MemoryVFS-BWmlPnGP.js\":\"4addcd19c43e0b67\",\"/knowledge-medium/pr-preview/pr-1954/assets/SimpleOpfsFileSystem-CiAOpIXB.js\":\"a0eabb7aeaf2570f\",\"/knowledge-medium/pr-preview/pr-1954/assets/mc-wa-sqlite-CTeZvm6n.js\":\"d06deb183d7ffb35\",\"/knowledge-medium/pr-preview/pr-1954/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1954/assets/mc-wa-sqlite-async-CM1CiIX8.js\":\"5c5be968db128a15\",\"/knowledge-medium/pr-preview/pr-1954/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1954/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1954/chunks/AccessHandlePoolVFS-Dl7J9Kdd.js\":\"7043cb26bfb9677e\",\"/knowledge-medium/pr-preview/pr-1954/chunks/FacadeVFS-BEU5l70s.js\":\"79807521db7f8b27\",\"/knowledge-medium/pr-preview/pr-1954/chunks/IDBBatchAtomicVFS-DWRuVtxg.js\":\"e1d26bfabf109a19\",\"/knowledge-medium/pr-preview/pr-1954/chunks/MemoryVFS-De33pyju.js\":\"8faf0efb1dc9e6c9\",\"/knowledge-medium/pr-preview/pr-1954/chunks/OPFSCoopSyncVFS-CY2ve_wu.js\":\"2730c75d49d0688d\",\"/knowledge-medium/pr-preview/pr-1954/chunks/OPFSWriteAheadVFS-DKGWKFJ1.js\":\"debca978bc77302c\",\"/knowledge-medium/pr-preview/pr-1954/chunks/Preview-CeKMIK8S.js\":\"a51649a5f71bc63d\",\"/knowledge-medium/pr-preview/pr-1954/chunks/SimpleOpfsFileSystem-Y3KZX2lE.js\":\"c5474eced1283937\",\"/knowledge-medium/pr-preview/pr-1954/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1954/chunks/card-Cn84fhxS.js\":\"c2f8b1fd6d37a146\",\"/knowledge-medium/pr-preview/pr-1954/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1954/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1954/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1954/chunks/dist-CvJoVOIB.js\":\"c6d0edfd3251b994\",\"/knowledge-medium/pr-preview/pr-1954/chunks/freezeExtensionImports-DA-tmB7W.js\":\"70377fdd139d6cdf\",\"/knowledge-medium/pr-preview/pr-1954/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1954/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1954/chunks/mc-wa-sqlite-BRqkzMnc.js\":\"ac458db723067c83\",\"/knowledge-medium/pr-preview/pr-1954/chunks/mc-wa-sqlite-async-ChggoQGt.js\":\"c7f0a9abb0bbc796\",\"/knowledge-medium/pr-preview/pr-1954/chunks/react-B0WeQBQu.js\":\"26720607d718db60\",\"/knowledge-medium/pr-preview/pr-1954/chunks/react-CiRE-B2I.js\":\"7566ba394007de42\",\"/knowledge-medium/pr-preview/pr-1954/chunks/react-CzUIXa9e.js\":\"e14c27f7d92058ae\",\"/knowledge-medium/pr-preview/pr-1954/chunks/react-D3ynzaXg.js\":\"d5db98c849419120\",\"/knowledge-medium/pr-preview/pr-1954/chunks/react-Dl5V2Vpu.js\":\"4fe68d88189bc21a\",\"/knowledge-medium/pr-preview/pr-1954/chunks/react-XXvr6ljw.js\":\"e0161b76317c2550\",\"/knowledge-medium/pr-preview/pr-1954/chunks/react-Z6XQt79k.js\":\"e4b3012683372f1d\",\"/knowledge-medium/pr-preview/pr-1954/chunks/react-_WG17v8n.js\":\"535f41963720737f\",\"/knowledge-medium/pr-preview/pr-1954/chunks/react-dom-server-legacy.browser.production-kdr_OKx9.js\":\"75f58bf8fcc3e57c\",\"/knowledge-medium/pr-preview/pr-1954/chunks/react-dom-server.browser.production-C3xCGyFp.js\":\"c04241d3559dd264\",\"/knowledge-medium/pr-preview/pr-1954/chunks/react-dom-server.edge.production-_Umhb6JY.js\":\"7dc6955078f019ad\",\"/knowledge-medium/pr-preview/pr-1954/chunks/server.browser-DH2JAA6y.js\":\"4973c5ceb8a95bfd\",\"/knowledge-medium/pr-preview/pr-1954/chunks/textarea-D7XRcNWy.js\":\"de10d235bb66d44d\",\"/knowledge-medium/pr-preview/pr-1954/chunks/ui-CmneF-u2.js\":\"d8d79810a275365d\",\"/knowledge-medium/pr-preview/pr-1954/chunks/wa-sqlite-async-BxgV1dzV.js\":\"342deb81459367f5\",\"/knowledge-medium/pr-preview/pr-1954/chunks/wa-sqlite-iJEHRyJp.js\":\"7a86eaa25496f713\",\"/knowledge-medium/pr-preview/pr-1954/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1954/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1954/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1954/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1954/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1954/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1954/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1954/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1954/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1954/src/App.js\":\"1054b694dd8528ee\",\"/knowledge-medium/pr-preview/pr-1954/src/appUpdate.js\":\"0885e3c15355f653\",\"/knowledge-medium/pr-preview/pr-1954/src/appVersion.js\":\"9e3e4eff7e82785b\",\"/knowledge-medium/pr-preview/pr-1954/src/bootstrap/initialLayout.js\":\"6fddbadbed957145\",\"/knowledge-medium/pr-preview/pr-1954/src/bootstrap/openWorkspaceData.js\":\"f4e42fa3211f247a\",\"/knowledge-medium/pr-preview/pr-1954/src/bootstrap/resolveWorkspace.js\":\"040a79b9ca200411\",\"/knowledge-medium/pr-preview/pr-1954/src/bootstrap/workspaceBootstrap.js\":\"9bcc4db48961492a\",\"/knowledge-medium/pr-preview/pr-1954/src/components/BlockComponent.js\":\"8bfc227e0627a04b\",\"/knowledge-medium/pr-preview/pr-1954/src/components/BlockCrumbs.js\":\"65b07c602c7bb4b7\",\"/knowledge-medium/pr-preview/pr-1954/src/components/BlockEditor.js\":\"c225736decf3ebeb\",\"/knowledge-medium/pr-preview/pr-1954/src/components/BlockLoadingPlaceholder.js\":\"18bc99139018f3a3\",\"/knowledge-medium/pr-preview/pr-1954/src/components/BlockProperties.js\":\"38cd669d340097a3\",\"/knowledge-medium/pr-preview/pr-1954/src/components/BlockSearchPicker.js\":\"89ad874c302f612f\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ConfirmBulkDeleteDialog.js\":\"dbcdc18ea24d1d92\",\"/knowledge-medium/pr-preview/pr-1954/src/components/DividerHandle.js\":\"a7b98f3290b2708d\",\"/knowledge-medium/pr-preview/pr-1954/src/components/DraftEditor.js\":\"e1df934d5e11beba\",\"/knowledge-medium/pr-preview/pr-1954/src/components/GutterPill.js\":\"2908f64ebfffccf9\",\"/knowledge-medium/pr-preview/pr-1954/src/components/Header.js\":\"9ef0c80cc989427c\",\"/knowledge-medium/pr-preview/pr-1954/src/components/LazyBlockComponent.js\":\"d2c61078a66bf6ae\",\"/knowledge-medium/pr-preview/pr-1954/src/components/Login.js\":\"680613e1f9c57588\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ZoomableSurface.js\":\"80c805707108ad8e\",\"/knowledge-medium/pr-preview/pr-1954/src/components/editModeKeepalive.js\":\"a6fd37a34d6ac2e1\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyDisplay/PropertyDisplayScope.js\":\"fce6b01038f14c4d\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"e747cc64f2203dcc\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyEditors/RefPropertyEditor.js\":\"6aada6380b54d226\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyEditors/RefTargetTypePicker.js\":\"8a2458a8f535f272\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyEditors/SelectPropertyEditor.js\":\"47488da0dffeb73f\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyEditors/TypesPropertyEditor.js\":\"154844a3d2af2fd5\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyEditors/defaults.js\":\"ec68df3cd96a7214\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyEditors/kernelValuePresets.js\":\"c6756e7f4eb8e868\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyEditors/selectablePresets.js\":\"a675538809b676d8\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyEditors/typesPropertyUi.js\":\"80d641619e6d1a8b\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyPanel/AddPropertyForm.js\":\"64e803ddeca3130f\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyPanel/PropertyPicker.js\":\"f1364a7cff7cc1a4\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyPanel/PropertyRow.js\":\"2ad93faf24d19d05\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyPanel/Rows.js\":\"0fe7ea6328451bf8\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyPanel/actions.js\":\"b5e43e6d2c72ddb4\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyPanel/declarationOnly.js\":\"73c76ca198adda81\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyPanel/layout.js\":\"cd1076ed24725192\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyPanel/model.js\":\"bba74103463177fa\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyPanel/shapeUi.js\":\"49fa571381de7cfc\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyPanel/shapes.js\":\"87a3e824379230f6\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyPanel/usePropertyEditingActivation.js\":\"b8c520773ee6d9b2\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyPanel/visibility.js\":\"292929dee0869cf6\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyPanelSections.js\":\"b139e531e914c6b9\",\"/knowledge-medium/pr-preview/pr-1954/src/components/references/BlockEmbed.js\":\"eb389a48f1a382ec\",\"/knowledge-medium/pr-preview/pr-1954/src/components/references/BlockLink.js\":\"cb3cff6ed5cf8dab\",\"/knowledge-medium/pr-preview/pr-1954/src/components/references/BlockRef.js\":\"4ca6a09a6a9d81ba\",\"/knowledge-medium/pr-preview/pr-1954/src/components/references/CompactReferenceLink.js\":\"593d15c4f4fe8c3c\",\"/knowledge-medium/pr-preview/pr-1954/src/components/references/ReferenceLink.js\":\"678c0f7f4ff10815\",\"/knowledge-medium/pr-preview/pr-1954/src/components/references/cycleGuard.js\":\"3207a37b5aab52dd\",\"/knowledge-medium/pr-preview/pr-1954/src/components/references/cycleGuardContext.js\":\"10bd69e60731b5a3\",\"/knowledge-medium/pr-preview/pr-1954/src/components/references/linkInteraction.js\":\"177ec91466775e5b\",\"/knowledge-medium/pr-preview/pr-1954/src/components/references/referenceLayout.js\":\"f7e14dbac29ebcd0\",\"/knowledge-medium/pr-preview/pr-1954/src/components/references/useBlockRefAncestors.js\":\"a02396989e62c91a\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/BlockGutter.js\":\"f2ebb4617546ab59\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/BlockInfoDialog.js\":\"248dab970a6aaeca\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/BlockReadText.js\":\"bcdb55b3abca66eb\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/BlockTypeBlockRenderer.js\":\"c123f60498310d3b\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/BulletHoverCard.js\":\"8a01b756d8245ceb\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/CodeMirrorContentRenderer.js\":\"518ec05e5c005149\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"a145874d9e48b093\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/ColumnResizeHandles.js\":\"a99f7e3770380634\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"56ac277b63f8a9b6\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/DefaultBlockRenderer.js\":\"469d04d41181b468\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/LayoutRenderer.js\":\"8476e115297cf12d\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/MarkdownContentRenderer.js\":\"270663b366f73e53\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/MissingDataRenderer.js\":\"4ac5a43e78c871c3\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/PanelRenderer.js\":\"cf8dbda0d8967f83\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/PropertySchemaBlockRenderer.js\":\"4db03bafec3c2c22\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/TopLevelRenderer.js\":\"b9d531b7d4589d66\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/blockGutterMode.js\":\"f5c4885509186754\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/blockTitleText.js\":\"4b5e6a8f166e4886\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/fieldCreationKeydown.js\":\"5e15eb0db3de8e11\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/layoutRootContext.js\":\"14a9c811bb0bbbdb\",\"/knowledge-medium/pr-preview/pr-1954/src/components/typeChip/TypeChip.js\":\"17e079095950ce2d\",\"/knowledge-medium/pr-preview/pr-1954/src/components/typeChip/chipStyle.js\":\"8aafc3ab12588ac1\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/anchored-floating.js\":\"4f7fbac0b9537723\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/button.js\":\"2429be37ccf09390\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/card.js\":\"1e95a45bb7e433ae\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/checkbox.js\":\"371d37a06c3497a8\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/collapsible.js\":\"c36b5d80cb61af21\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/command.js\":\"26e365b2f5f98ac5\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/context-menu.js\":\"66e3c2f4ff4f15b8\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/dialog.js\":\"73d4ab5bd3d5cbb7\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/dropdown-menu.js\":\"98c3262cdcfadfe0\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/floating-listbox.js\":\"632724ea4eb8a154\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/index.js\":\"2080728c3181df5f\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/input.js\":\"acc300d619a1dc3c\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/kbd.js\":\"6ac9a2efe05eba93\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/label.js\":\"6101372f1bd72c82\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/textarea.js\":\"9415089b8afc181a\",\"/knowledge-medium/pr-preview/pr-1954/src/components/useEditModeYieldKeepalive.js\":\"77b3dbac193d075e\",\"/knowledge-medium/pr-preview/pr-1954/src/components/util/BootFallback.js\":\"ed96148e2be7f9bc\",\"/knowledge-medium/pr-preview/pr-1954/src/components/util/FocusedRowLazyMount.js\":\"a66a07a2c7761822\",\"/knowledge-medium/pr-preview/pr-1954/src/components/util/LazyViewportMount.js\":\"ac33c3facb81b976\",\"/knowledge-medium/pr-preview/pr-1954/src/components/util/LocalDbCorruptionFallback.js\":\"294f2f1eee77f444\",\"/knowledge-medium/pr-preview/pr-1954/src/components/util/error.js\":\"7e3842c9c99c47dc\",\"/knowledge-medium/pr-preview/pr-1954/src/components/util/lazyMountRegistry.js\":\"73a5dd8d27d1299e\",\"/knowledge-medium/pr-preview/pr-1954/src/components/util/suspense.js\":\"e55490042bd2fa08\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/CreateWorkspaceDialog.js\":\"390c0723145b228b\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/PendingInvitations.js\":\"c7ddda2998d33845\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/SyncProgress.js\":\"bca7671a26396dbc\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/UnlockProgress.js\":\"9c2d426b5a1aa332\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/WorkspaceKeyGate.js\":\"d4753c99efd28d81\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/WorkspaceSettingsDialog.js\":\"09ffc1874c6acc8b\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/WorkspaceSwitcher.js\":\"b418071e53b69394\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/WorkspaceSyncGate.js\":\"591278086c54990c\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/conversion/ConversionFlow.js\":\"0a7539082d224bbe\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/conversion/ConversionFlowHost.js\":\"a1ffb121c722c939\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/conversion/EncryptionSection.js\":\"8b395ad3a7756f0b\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/conversion/attachmentPrompts.js\":\"c508e8045c7517ba\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/conversion/bundleFolderPrompts.js\":\"ebeeb45f8e2dfd64\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/conversion/conversionFlowDeps.js\":\"913f212865fab561\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/conversion/conversionFlowStore.js\":\"68f4661f06f808af\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/conversion/flowUi.js\":\"4be0871eb67892ae\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/conversion/useConversionRun.js\":\"0b0ba4b7a2ac6047\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/keyUi.js\":\"1f4eb040016498ae\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/useCloseOnKeyLoss.js\":\"817529f5e8a3691d\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/useCloseOnServerE2ee.js\":\"a511487cf725e45e\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/workspaceUnlocked.js\":\"ae4309e26a9d9a53\",\"/knowledge-medium/pr-preview/pr-1954/src/context/backgroundSubtree.js\":\"667322e3864899c9\",\"/knowledge-medium/pr-preview/pr-1954/src/context/block.js\":\"bd2820a34fa4f722\",\"/knowledge-medium/pr-preview/pr-1954/src/context/layoutWsContext.js\":\"6c6a2c32532ede75\",\"/knowledge-medium/pr-preview/pr-1954/src/context/propertyDisplay.js\":\"43722d671f6dbf0b\",\"/knowledge-medium/pr-preview/pr-1954/src/context/repo.js\":\"880c73746d94ea4f\",\"/knowledge-medium/pr-preview/pr-1954/src/data/aliasClaim.js\":\"434af852540c1529\",\"/knowledge-medium/pr-preview/pr-1954/src/data/aliasSeatNamespace.js\":\"c024de24bfdedbbc\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/blockData.js\":\"1e61ccc9cd6a502e\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/blockType.js\":\"4278c4b0ef704c40\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/changeScope.js\":\"804f08af6888970b\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/codecs.js\":\"70fbc920245a12a3\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/derivedData.js\":\"7bc3ace3bcd543f8\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/errors.js\":\"d685275e6879e10a\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/events.js\":\"f36947c3dcf12a98\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/handle.js\":\"ca3a07760bd8bf72\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/index.js\":\"7c6ae02659fc19fe\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/mutator.js\":\"e36445833e545647\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/processor.js\":\"4ff72da9b2f6a0fe\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/propertySchema.js\":\"3dbc8212c9376fe0\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/query.js\":\"91e07a69c866652e\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/sameTxProcessor.js\":\"9835f66292d74af7\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/schema.js\":\"ca3a07760bd8bf72\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/tx.js\":\"ca3a07760bd8bf72\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/typedBlockQuery.js\":\"53ce1692615e8431\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/user.js\":\"b3306f720527d48b\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/valuePresetCore.js\":\"3561b617b2168286\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/valuePresets.js\":\"ecb5765e1201ba79\",\"/knowledge-medium/pr-preview/pr-1954/src/data/attachmentCleanerIOVerb.js\":\"c7c3a5d0aaecac9a\",\"/knowledge-medium/pr-preview/pr-1954/src/data/block.js\":\"55403caef94d590e\",\"/knowledge-medium/pr-preview/pr-1954/src/data/blockCache.js\":\"bc998981a75a63cd\",\"/knowledge-medium/pr-preview/pr-1954/src/data/blockId.js\":\"2655dd08a2684356\",\"/knowledge-medium/pr-preview/pr-1954/src/data/blockLiveness.js\":\"9176a6eace2b9536\",\"/knowledge-medium/pr-preview/pr-1954/src/data/blockMerge.js\":\"7f22bb91965ac877\",\"/knowledge-medium/pr-preview/pr-1954/src/data/blockSchema.js\":\"03bcd8b842a1e111\",\"/knowledge-medium/pr-preview/pr-1954/src/data/blockTypeLookup.js\":\"06ca2bde1c003f82\",\"/knowledge-medium/pr-preview/pr-1954/src/data/blockTypes.js\":\"148505fb366cbefe\",\"/knowledge-medium/pr-preview/pr-1954/src/data/childrenView.js\":\"bd2ec6565b341c84\",\"/knowledge-medium/pr-preview/pr-1954/src/data/clientContext.js\":\"cf2d3fb5e2564b41\",\"/knowledge-medium/pr-preview/pr-1954/src/data/dbFileSiblings.js\":\"f17c0997bbdfeaf6\",\"/knowledge-medium/pr-preview/pr-1954/src/data/definitionSeeds.js\":\"16335ebcaf3db5f4\",\"/knowledge-medium/pr-preview/pr-1954/src/data/derivedIds.js\":\"abdb4464058efece\",\"/knowledge-medium/pr-preview/pr-1954/src/data/drawnSubtree.js\":\"3bf25b5f5071dc34\",\"/knowledge-medium/pr-preview/pr-1954/src/data/facetBridge.js\":\"27fef56f0552705c\",\"/knowledge-medium/pr-preview/pr-1954/src/data/facets.js\":\"5fd16bc2a6e78a5c\",\"/knowledge-medium/pr-preview/pr-1954/src/data/globalState.js\":\"cb0460323992b507\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/aliasClaimRederiveProcessor.js\":\"cca7186c3432752c\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/ancestorBatch.js\":\"a47431ce1194ffaa\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/blockTypeTypeifyProcessor.js\":\"933cb66b9cff2d18\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/clientSchema.js\":\"fc2bd703f3403d57\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/commitPipeline.js\":\"fb5d5e447cf1f62f\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/devAssertions.js\":\"becfb076d030a379\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/firstSync.js\":\"335ef24b984a5dcc\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/freshInitialLoad.js\":\"ff1ce1c570eae635\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/graphBackfillClaim.js\":\"fc210847a27e0516\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/handleStore.js\":\"6f6c34772134e4b2\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/idleMarkerJobs.js\":\"bbe0857141699033\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/initialDownload.js\":\"019cfd866a1c34ad\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/initializeClientDatabase.js\":\"efc71db9f9ac37d1\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/jsonCanonical.js\":\"5804f01818d22332\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/kernelInvalidation.js\":\"f08f6aef7e69ec9b\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/kernelProcessors.js\":\"380e84b9906eece7\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/kernelQueries.js\":\"2374aead602b8b6c\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/mergeTypeMembershipProcessor.js\":\"07addacd6068b652\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/normalizeReferencesProcessor.js\":\"ca792d10e126cfaa\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/poolInstrumentation.js\":\"f47de660e4f53da4\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/processorRunner.js\":\"27559a7104d37135\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/propertyCellBackfill.js\":\"2281ee924d0818f9\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/propertyChildMint.js\":\"9609781cab83a2a4\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/propertyChildrenProcessor.js\":\"48e37cf4907471fb\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/propertyDefinitionChangeProcessor.js\":\"8f1eae40675fad8a\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/propertyDefinitionSynthesis.js\":\"85ccc56da7fe72ca\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/propertyKeyScan.js\":\"f7c293d24280842d\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/propertySchemaResolution.js\":\"bafa3ef081ae1f40\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/propertyValueEdits.js\":\"14c1f1e130196850\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/raiseProtocol.js\":\"e0b29e9af3c6d64f\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/readBatch.js\":\"a1101a3f42630b65\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/readerCatchUp.js\":\"4d89b3adba81f1c5\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/refProjection.js\":\"447065ca0c0e3022\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/referenceTargetLookups.js\":\"4e502bd8aeb38d20\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/referenceTargetProcessor.js\":\"df4eb685d0d1f826\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/replayMerge.js\":\"98f74e0aa54c0add\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/sqlBinds.js\":\"4081acfb0f40af57\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"e93b8ba7c41e7edb\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/syncObserver/arrivalProcessors.js\":\"d329a77938edb0d7\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/syncObserver/invalidate.js\":\"c4c5a233273018d9\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/syncObserver/materialize.js\":\"595b02483b8a815d\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/syncObserver/observer.js\":\"19ce2afcc1bfd8e2\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/syncObserver/reconcile.js\":\"f6b63ad60d7c99c9\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/timingMetrics.js\":\"ee06118c8747bc4a\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/treeQueries.js\":\"47e2faa10c60c384\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/txEngine.js\":\"6f69a212c7f8ff74\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/txSnapshots.js\":\"28bec71de65ee4da\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/typedBlockQuery.js\":\"9422134cb3130356\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/undoManager.js\":\"fc5028b9c9cb35fd\",\"/knowledge-medium/pr-preview/pr-1954/src/data/invalidation.js\":\"938363446c96b9a0\",\"/knowledge-medium/pr-preview/pr-1954/src/data/kernelDataExtension.js\":\"a60b6d23deb7a131\",\"/knowledge-medium/pr-preview/pr-1954/src/data/kernelPage.js\":\"9297c5819ee0cbd1\",\"/knowledge-medium/pr-preview/pr-1954/src/data/kernelValuePresetCores.js\":\"82a7f009b0a5c339\",\"/knowledge-medium/pr-preview/pr-1954/src/data/localDbCorruptionSignal.js\":\"770cc86476993acf\",\"/knowledge-medium/pr-preview/pr-1954/src/data/localDbStorage.js\":\"6f41baeec56a3146\",\"/knowledge-medium/pr-preview/pr-1954/src/data/localDbVfs.js\":\"2c9aa09708008cd7\",\"/knowledge-medium/pr-preview/pr-1954/src/data/localSchema.js\":\"5a59d0b5388386b4\",\"/knowledge-medium/pr-preview/pr-1954/src/data/maintenance.js\":\"05a04e8a3d483245\",\"/knowledge-medium/pr-preview/pr-1954/src/data/mergeProperties.js\":\"683c237fd918411e\",\"/knowledge-medium/pr-preview/pr-1954/src/data/metricsConsoleHook.js\":\"587107ebd450185a\",\"/knowledge-medium/pr-preview/pr-1954/src/data/migrationsPage.js\":\"49c20c3c2bbc763d\",\"/knowledge-medium/pr-preview/pr-1954/src/data/mutators.js\":\"ce3a1ad1e838f4a6\",\"/knowledge-medium/pr-preview/pr-1954/src/data/orderKey.js\":\"313a5a9cde708a39\",\"/knowledge-medium/pr-preview/pr-1954/src/data/orderKeyPlacement.js\":\"6cc5f4961b19c91f\",\"/knowledge-medium/pr-preview/pr-1954/src/data/outlineSurface.js\":\"fab152fa5c266cb6\",\"/knowledge-medium/pr-preview/pr-1954/src/data/pendingEditorContent.js\":\"b3d240544d7a6d17\",\"/knowledge-medium/pr-preview/pr-1954/src/data/pendingUploadsSql.js\":\"6c83b0f804d19f83\",\"/knowledge-medium/pr-preview/pr-1954/src/data/pluginStateExtensions.js\":\"68b780c0e7b4e380\",\"/knowledge-medium/pr-preview/pr-1954/src/data/powerSyncLogger.js\":\"285aed07233361d8\",\"/knowledge-medium/pr-preview/pr-1954/src/data/projectorRuntime.js\":\"969c2105badf041f\",\"/knowledge-medium/pr-preview/pr-1954/src/data/properties.js\":\"49dd7d930243d72b\",\"/knowledge-medium/pr-preview/pr-1954/src/data/propertiesPage.js\":\"37023c778d6e809f\",\"/knowledge-medium/pr-preview/pr-1954/src/data/propertyChildren.js\":\"d5f1b8e90c422981\",\"/knowledge-medium/pr-preview/pr-1954/src/data/propertyDefinitionFanout.js\":\"b16ccfe2f8e1a028\",\"/knowledge-medium/pr-preview/pr-1954/src/data/propertyDefinitionMetadata.js\":\"07587401c8db7bb2\",\"/knowledge-medium/pr-preview/pr-1954/src/data/propertyDefinitionRegistry.js\":\"e4620b688a370f6e\",\"/knowledge-medium/pr-preview/pr-1954/src/data/propertyDisplayMode.js\":\"4bfba499324f8624\",\"/knowledge-medium/pr-preview/pr-1954/src/data/propertyRowCreation.js\":\"5f996c3b5c8c42e7\",\"/knowledge-medium/pr-preview/pr-1954/src/data/propertySchemaCreation.js\":\"c02120419402f093\",\"/knowledge-medium/pr-preview/pr-1954/src/data/propertySeeds.js\":\"8abce5e2522f8d8a\",\"/knowledge-medium/pr-preview/pr-1954/src/data/recentsPage.js\":\"e79d5a6db2f711cc\",\"/knowledge-medium/pr-preview/pr-1954/src/data/refTargetComparableProperty.js\":\"ea98b813946d4222\",\"/knowledge-medium/pr-preview/pr-1954/src/data/referenceBlock.js\":\"4f30ef3c307a0c9a\",\"/knowledge-medium/pr-preview/pr-1954/src/data/rejectedUploads.js\":\"df6218744ff5e3ff\",\"/knowledge-medium/pr-preview/pr-1954/src/data/releasePowerSyncConnection.js\":\"6fd76f56de6ed7e8\",\"/knowledge-medium/pr-preview/pr-1954/src/data/repo.js\":\"f108b6e255581604\",\"/knowledge-medium/pr-preview/pr-1954/src/data/repoProvider.js\":\"4888d2ed070a1cf2\",\"/knowledge-medium/pr-preview/pr-1954/src/data/rowProperty.js\":\"6a98cd2e1a4195cb\",\"/knowledge-medium/pr-preview/pr-1954/src/data/searchFilter.js\":\"46b790e99d7a5499\",\"/knowledge-medium/pr-preview/pr-1954/src/data/seedIdentityLedger.js\":\"7320e655c0b3e6d5\",\"/knowledge-medium/pr-preview/pr-1954/src/data/stateBlocks.js\":\"3b803580a373273e\",\"/knowledge-medium/pr-preview/pr-1954/src/data/structuralEditPolicy.js\":\"6cb099f9db466ba2\",\"/knowledge-medium/pr-preview/pr-1954/src/data/structuralInsert.js\":\"a75a879b0894150b\",\"/knowledge-medium/pr-preview/pr-1954/src/data/subtreeDelete.js\":\"5f60c5d32f14f978\",\"/knowledge-medium/pr-preview/pr-1954/src/data/syncStreamLock.js\":\"5857050116418129\",\"/knowledge-medium/pr-preview/pr-1954/src/data/syncedTableSqlRecognizer.js\":\"0b7e00026aca2d53\",\"/knowledge-medium/pr-preview/pr-1954/src/data/syncedTableWriteGuard.js\":\"900e58e05da29b35\",\"/knowledge-medium/pr-preview/pr-1954/src/data/targets.js\":\"18c01423f3da22f5\",\"/knowledge-medium/pr-preview/pr-1954/src/data/typeColors.js\":\"03b4c143d6bcb703\",\"/knowledge-medium/pr-preview/pr-1954/src/data/typeDefinitionMetadata.js\":\"e6c800713026a5e6\",\"/knowledge-medium/pr-preview/pr-1954/src/data/typeDefinitionRegistry.js\":\"e1b975203d1186ea\",\"/knowledge-medium/pr-preview/pr-1954/src/data/typeExtraction.js\":\"1b9782ea77f8e211\",\"/knowledge-medium/pr-preview/pr-1954/src/data/typeInitialValues.js\":\"6574fb4ac3bd244f\",\"/knowledge-medium/pr-preview/pr-1954/src/data/typePropertyGroups.js\":\"134d0f3d0d309759\",\"/knowledge-medium/pr-preview/pr-1954/src/data/typeSeeds.js\":\"13136b42531f7c88\",\"/knowledge-medium/pr-preview/pr-1954/src/data/typeTagger.js\":\"69d1ccbe729f286c\",\"/knowledge-medium/pr-preview/pr-1954/src/data/typedRecords.js\":\"aefcbd44325a355c\",\"/knowledge-medium/pr-preview/pr-1954/src/data/typesPage.js\":\"1a48895347a609e5\",\"/knowledge-medium/pr-preview/pr-1954/src/data/userPrefs.js\":\"57a80cdb740ef005\",\"/knowledge-medium/pr-preview/pr-1954/src/data/userSchemasService.js\":\"cc1f638ecbeffe0a\",\"/knowledge-medium/pr-preview/pr-1954/src/data/userTypesService.js\":\"78ec5bcd9787e792\",\"/knowledge-medium/pr-preview/pr-1954/src/data/valuePresetRegistry.js\":\"e52eae8dc252d520\",\"/knowledge-medium/pr-preview/pr-1954/src/data/visibleChildren.js\":\"79535c812be803ee\",\"/knowledge-medium/pr-preview/pr-1954/src/data/workspaceConversion.js\":\"fa95b3edcbac944a\",\"/knowledge-medium/pr-preview/pr-1954/src/data/workspaceFirstSync.js\":\"ab0ef7a70794c82a\",\"/knowledge-medium/pr-preview/pr-1954/src/data/workspaceIdNamespace.js\":\"e9e85b810ceb6c4b\",\"/knowledge-medium/pr-preview/pr-1954/src/data/workspaceSchema.js\":\"d8daf72f882d5c7c\",\"/knowledge-medium/pr-preview/pr-1954/src/data/workspaces.js\":\"d8587eb803141322\",\"/knowledge-medium/pr-preview/pr-1954/src/data/writeAheadLog.js\":\"d134723d9afce07e\",\"/knowledge-medium/pr-preview/pr-1954/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1954/src/editor/BlockPasteShellDecorator.js\":\"ac9b67ef6415d46c\",\"/knowledge-medium/pr-preview/pr-1954/src/editor/atTrigger.js\":\"2ed9987f459e148c\",\"/knowledge-medium/pr-preview/pr-1954/src/editor/autocomplete.js\":\"e822e284ae966757\",\"/knowledge-medium/pr-preview/pr-1954/src/editor/codeMirrorExtensions.js\":\"72c9dbfdabacc9c9\",\"/knowledge-medium/pr-preview/pr-1954/src/editor/contentFlush.js\":\"7e7e361b287a7d73\",\"/knowledge-medium/pr-preview/pr-1954/src/editor/defaultInteractions.js\":\"9b3d67d32284f3d0\",\"/knowledge-medium/pr-preview/pr-1954/src/editor/editSettleSignal.js\":\"ef8f199b15c97ef4\",\"/knowledge-medium/pr-preview/pr-1954/src/editor/insertImage.js\":\"f4fd05de12c2afb7\",\"/knowledge-medium/pr-preview/pr-1954/src/editor/referenceCompletionRange.js\":\"d602de0ad6847a1b\",\"/knowledge-medium/pr-preview/pr-1954/src/editor/referenceTargetTypes.js\":\"af0be407088253f2\",\"/knowledge-medium/pr-preview/pr-1954/src/editor/syntaxContext.js\":\"f35953f0fb7707ea\",\"/knowledge-medium/pr-preview/pr-1954/src/editor/triggerMatch.js\":\"35d29e97f7f15fd7\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/AppRuntimeProvider.js\":\"6ea43888d8c17e9a\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/BlockFocusShellDecorator.js\":\"8692489f52c8708e\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/ExtensionRenderBoundary.js\":\"83829efdc8deecea\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/PanelContentRecovery.js\":\"5e49e67b0094a8bd\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/apiCatalog.js\":\"b9c668e04bd2ed99\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/appRuntimeController.js\":\"31ebbd0e2578ab71\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/approveExtensionHere.js\":\"ac927c32f3f75495\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/armedCutAppMount.js\":\"2bb58037fbfe591e\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/batchableKeyedStore.js\":\"de51f9f84f15ae04\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/blockInteraction.js\":\"7e2f425b37af580b\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/blockSelectionAction.js\":\"5276cc06fbdf69ca\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/buildApprovalRecord.js\":\"63f9b6d8a240cc84\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/compileExtensionModule.js\":\"2c73bfeda9a63e55\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/compiledModuleCache.js\":\"4e627463580172de\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/continuousGestures.js\":\"56470352dcc8d84f\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/core.js\":\"6ec8de5eb8df0b51\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/defaultRenderers.js\":\"4ecfd980538cd620\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/definitionFanoutAppMount.js\":\"c5ecdca28a6462cf\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/dialogAppMount.js\":\"e2ac2c6a98595553\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/dynamicExtensionSeeds.js\":\"e87b3835648ad20c\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/dynamicExtensions.js\":\"d591a21f616714f9\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/exampleExtensions.js\":\"1f02a19631041c0c\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/extensionApprovalStatus.js\":\"cb073e99e6a11ee2\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/extensionImportPolicy.js\":\"dd35f2adb6bdafa0\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/extensionLoadErrorToast.js\":\"eca7684a478a5332\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/extensionLoadErrors.js\":\"2c4ccb7ea9dc333f\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/extensionLookup.js\":\"d088beb7c6dcf6a0\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/extensionToggles.js\":\"b17aa32648af1bea\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/extensionUtilitiesCss.js\":\"bc68e54f632b3754\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/kernelPageDeletionGuard.js\":\"0b9ce2e6fc4a4d12\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/liveRuntime.js\":\"be390cbefab0b38e\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/normalizeExtensionSource.js\":\"0f906b00d0b157f8\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/openExtensionsSettings.js\":\"003f5f5158e5eb90\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/overridesCache.js\":\"9f6f2c4c28896f4f\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/pluginIds.js\":\"719ee7bde8f2f199\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/processorRejectionToast.js\":\"55c1d60054fbf86f\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/runtimeActions.js\":\"edc40147e1727079\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/runtimeContext.js\":\"09c294f9c71ed533\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/staticAppExtensions.js\":\"76eb80a919ebefe2\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/staticDataExtensions.js\":\"91d7466c68920eb0\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/toastAppMount.js\":\"d7fa9152b6035e3e\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/transpileExtension.js\":\"32c97b64c48406b4\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/useOverrides.js\":\"c9610ec85101b954\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/useShortcutSurfaceActivations.js\":\"f88a20dc5cfa4ca6\",\"/knowledge-medium/pr-preview/pr-1954/src/facets/discoverToggleTree.js\":\"770a7e85d634e9f8\",\"/knowledge-medium/pr-preview/pr-1954/src/facets/facet.js\":\"ba7267d492558a83\",\"/knowledge-medium/pr-preview/pr-1954/src/facets/resolveAppRuntime.js\":\"efbfd19f46028018\",\"/knowledge-medium/pr-preview/pr-1954/src/facets/runtimeEvents.js\":\"d623bd3a889343ea\",\"/knowledge-medium/pr-preview/pr-1954/src/facets/togglable.js\":\"5ea078a3eab76459\",\"/knowledge-medium/pr-preview/pr-1954/src/facets/variantFacet.js\":\"a2c33d4a050f4b24\",\"/knowledge-medium/pr-preview/pr-1954/src/facets/verbFacet.js\":\"611a69c4b561a336\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/block.js\":\"a2532c57068f0007\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/focusedChild.js\":\"347a724c26eb4b0b\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/propertySchemas.js\":\"047e81f8a0f63eb5\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/typeRegistry.js\":\"65f8ec521f771ec0\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/useAncestorCrumbs.js\":\"0a7466f7cee4d463\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/useAutocompleteListbox.js\":\"acaeeb48bc71b252\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/useDebouncedSearch.js\":\"78d3e2edab201dbd\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/useDebouncedValue.js\":\"850c2496f5cbab3b\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/useFacetValue.js\":\"533d1ed5e7548190\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/useIsFocalRender.js\":\"1dd9e3898f6d6ef3\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/useIsReadOnly.js\":\"17a3d39ae233b0ff\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/useMaterializeBacklog.js\":\"5dca205252fe730a\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/useMinuteClock.js\":\"e134f6642f1068d7\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/usePanelLayoutProjection.js\":\"d7bdd0a8f339d63d\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/usePendingInvitations.js\":\"810209467e3cce2e\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/useRendererRegistry.js\":\"176497ba162ff240\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/useRetainedFieldRows.js\":\"1d3a45f9d55cf4ce\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/useWorkspaces.js\":\"5075e9e1df05c982\",\"/knowledge-medium/pr-preview/pr-1954/src/lib/utils.js\":\"4613a74f526bd12f\",\"/knowledge-medium/pr-preview/pr-1954/src/main.js\":\"6b8f7540dc07e8f3\",\"/knowledge-medium/pr-preview/pr-1954/src/markdown/MarkdownImage.js\":\"ebe4703cb5fd97f3\",\"/knowledge-medium/pr-preview/pr-1954/src/markdown/blockSeparators.js\":\"4efe495145a7f61c\",\"/knowledge-medium/pr-preview/pr-1954/src/markdown/context.js\":\"8ff1a93d5c060e7e\",\"/knowledge-medium/pr-preview/pr-1954/src/markdown/defaultMarkdownExtension.js\":\"3f17768147834673\",\"/knowledge-medium/pr-preview/pr-1954/src/markdown/extensions.js\":\"c19e397415ea97a6\",\"/knowledge-medium/pr-preview/pr-1954/src/markdown/renderMarkdownHtml.js\":\"9f1963f8c8bee44a\",\"/knowledge-medium/pr-preview/pr-1954/src/minimal-editor.js\":\"e4dcca382bcdd43f\",\"/knowledge-medium/pr-preview/pr-1954/src/paste/armedCut.js\":\"18af532fb0435808\",\"/knowledge-medium/pr-preview/pr-1954/src/paste/captureMediaVerb.js\":\"a51699a968a51a58\",\"/knowledge-medium/pr-preview/pr-1954/src/paste/clipboard.js\":\"27d8b3e43c9b7d01\",\"/knowledge-medium/pr-preview/pr-1954/src/paste/decision.js\":\"15dfb6d5f26ce083\",\"/knowledge-medium/pr-preview/pr-1954/src/paste/operations.js\":\"baa837a9e76265bf\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/account-header/AccountHeaderItem.js\":\"941ea2c4a81d445a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/account-header/index.js\":\"83800707cbe10037\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"e9b8e438180ff538\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-dispatch-companion/askAgent.js\":\"b39c87275d89faed\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-dispatch-companion/askedStore.js\":\"b219e46519b3ee43\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"ce2ff3520368d893\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-dispatch-companion/chipState.js\":\"8c80b5344aca0c7a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-dispatch-companion/dataExtension.js\":\"7506713f30364c35\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-dispatch-companion/index.js\":\"75c5431a768d5cc4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"51733bc3ab960604\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-dispatch-companion/retryAgent.js\":\"852a9691a07fa218\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-dispatch-companion/schema.js\":\"56c893961dae5c35\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/AgentTokensDialog.js\":\"95d61082cbbfe179\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/BridgePairingDialog.js\":\"c0f7b448ca355b55\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/addMedia.js\":\"0fa35984876373a7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/agentViews/backlinks.js\":\"dc01b3d2cd01f168\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/agentViews/block.js\":\"d7fa3f3b88eaed08\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/agentViews/context.js\":\"ff03e3ee4aa036c9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/agentViews/displayIds.js\":\"78d464ea7527e7cd\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/agentViews/index.js\":\"26bb04ceb03a29a3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/agentViews/outline.js\":\"6fae55da617bb36a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/agentViews/properties.js\":\"5ac1ba1317cd6d49\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/agentViews/refs.js\":\"d8517e2afdece283\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"e12af8d7fe650d03\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/agentViews/search.js\":\"f74c031f94e864b1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/agentViews/shared.js\":\"69a4f8b259d37f1f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"16485a8f50bb9fd4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/agentViews/text.js\":\"f7829e24dc5c4d11\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/agentWrites.js\":\"9423b9efb59991c6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/authoringCatalog.js\":\"04a75403d8ab7c23\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/blockRefTargets.js\":\"34d2df11991ff132\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/bridge.js\":\"a263429e3505ad01\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/bridgeLoop.js\":\"5f0652c74e7d28b8\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/changeHistory.js\":\"8a56756a05f5c95c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/commands.js\":\"8298dc1c85be59df\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/commentsCommands.js\":\"b4f97572793f35b0\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/dataExtension.js\":\"15e60af4413b9f56\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/dataModelGuide.js\":\"fcf736de047efe2f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/dayPropertyInputs.js\":\"ea48f35b69981587\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/describeRuntime.js\":\"cd2c09848e000925\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/extensionLint.js\":\"03e1067b97896ced\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/grainAudit.js\":\"43199fd45bf8f7ab\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/healthCommand.js\":\"494582cfac4bc797\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/index.js\":\"f4e74ce53bf36dc0\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/presetIdentity.js\":\"ccf449dccd015c5d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"5b89e910709f4ffd\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/readMedia.js\":\"54ec3498a674ca76\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/schema.js\":\"f7b2b20bb34bb370\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/serialization.js\":\"bf4c2c34ec638fac\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/targets.js\":\"5e35c5b07cb4eec5\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/tokens.js\":\"de11c979bde94f30\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/watchEvents.js\":\"694a7128a11370e0\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/workspaceGuard.js\":\"3964d181b1e7becf\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/writeCommands.js\":\"a0059bbc239989af\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/alias/AliasCollisionToast.js\":\"ce708eb7c69473d0\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/alias/DuplicateNameBanner.js\":\"f4143456ac417bc5\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/alias/collisionMerge.js\":\"2802f2900b23f144\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/alias/dataExtension.js\":\"f998f0e2877c8553\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/alias/index.js\":\"98a84129baab06d0\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/alias/mergeCollisionAction.js\":\"8627a29e4c8411d6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/alias/pageStyling.js\":\"4c2981be1e991a85\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/alias/rejectionToast.js\":\"ff28f4b2c8399930\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/alias/syncProcessor.js\":\"f9943c89a568e222\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/actions.js\":\"581f9dfe0b71868c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/addComment.js\":\"86d0261e372c7592\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/anchor.js\":\"2355a2e5441aa04b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/anchorState.js\":\"25f00573bb8552d5\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/commentCard.js\":\"ff009d33edd74fe7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/commentLinks.js\":\"16b1b8536521f3c9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/commentMoveActions.js\":\"2021fbaeb6348a5b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/commentTargetPicker.js\":\"d0431ffc98080626\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/confirmThreadDeletion.js\":\"4d32986190deadaa\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/container.js\":\"d0ec16656a0775f0\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/dataExtension.js\":\"10f1324927f58a1b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/deleteComment.js\":\"9aa39615bdd3a71d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/highlights.js\":\"cbdfb02799ebd480\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/index.js\":\"0b126d8c27526fcf\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/linkedCommentsPill.js\":\"48cc9b7003a2304b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/margin.js\":\"d8c1337262740bda\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/marginAnchorLinks.js\":\"efb8e0f3af6183bb\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/marginSchema.js\":\"745c647c93288115\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/newComment.js\":\"9471e26de7b2636a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/placement.js\":\"eb17ecb0f0aa7447\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/queries.js\":\"0d0fd53b6865f3f2\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/quotePosition.js\":\"015e269e0d0e161f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/quotedIn.js\":\"e24d045199d36245\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/quotedRange.js\":\"93dc7cb776ec2ce1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/rangeRefs.js\":\"6e82a1266746ebba\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/readHighlights.js\":\"f6c5903060ec6a81\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/readSelection.js\":\"b0ae7b0551f2c0cb\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/readSelectionUi.js\":\"2df31a69fbf3478b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/reanchor.js\":\"75bc022a4e659685\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/schema.js\":\"9295893489f9fbed\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/scope.js\":\"0e1a1f147c5f5451\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/scopeThreads.js\":\"fdd2308c8e95785a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/splitRetarget.js\":\"b01f91285a0d1c8d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/suggestionCard.js\":\"74b0f409d5663a7b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/suggestions.js\":\"e867ec2069802188\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/summaries.js\":\"257ecb1622481824\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/summaryBatch.js\":\"e4a2b9c1a2162e01\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/surface.js\":\"f39fa5d977e27bb1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/threadNavigation.js\":\"07096c82b60f5667\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/threads.js\":\"12233ec0ea7b89d1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/ui.js\":\"392b3c61fb07671c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/uiStore.js\":\"80f4813a922f23d2\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/app-intents/appIntents.js\":\"4955ba6960ad37ae\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/app-intents/index.js\":\"49801a4271d470ee\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/app-update-prompt/index.js\":\"d0f6277ade8f62ee\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/app-update-prompt/status.js\":\"bcb0ef10d5f74ac3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"62bd1a6d31c7316d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/MediaBlockRenderer.js\":\"05b88b8c8a2e4db0\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/MediaDownLaneReplicator.js\":\"d8c5a66bb4eb4c05\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/MediaUploadReconciler.js\":\"eb4d42454e73cb47\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/assetDownLane.js\":\"72959db84b5ed43d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/assetResolver.js\":\"b2e38eca642f4586\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/assetUpload.js\":\"31243bc58b0cf242\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/attachmentCleanerIO.js\":\"8b058e706d706797\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/audit/supabaseAuditIO.js\":\"512a8c2baa4d98f0\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/blobStore.js\":\"131f4e3302ba5874\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/browserMedia.js\":\"ee1ad0332d506173\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/byteStore.js\":\"82336d66e4756aff\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/cleanerIO.js\":\"e272b2671177b747\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/cleanupAttachments.js\":\"69dcf7359f84b270\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/dataExtension.js\":\"0ec2ed92049146ae\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/downLane.js\":\"083ac1a4ca58b0ac\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/index.js\":\"297a7fc9c8d7093d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/insertImageContribution.js\":\"213fd5e7f6d08cbb\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/laneArming.js\":\"3b021b854f3310d9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/laneLock.js\":\"7c8b3b076f2e5968\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/mediaBlock.js\":\"4cce49266cd22830\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/mediaCapture.js\":\"1d0662e43e9b21aa\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/mediaLanes.js\":\"d7fe1c62fd8c7366\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/mediaViewers.js\":\"fba51a1a649b5264\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/mediaViewersFacet.js\":\"02ba8cab713c76cb\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/pasteCapture.js\":\"cf31fb2c14286101\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/resolver.js\":\"2479f539421b9af7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/retryUploadsAction.js\":\"e69dda2944fc5793\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/storagePaths.js\":\"0c73db9735aa09a6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/uploadDrain.js\":\"d5d1aef74f1cd169\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/uploadLaneStatus.js\":\"0eac6eb7831658b0\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/uploadReconcile.js\":\"83f1d0368ca4fe55\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/uploadRecovery.js\":\"d4c4e530b8d5c979\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/uploadStore.js\":\"c3d944ab4cc1ec15\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/useAssetObjectUrl.js\":\"55ee3f2bc1b2ae13\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"2c73867a4294d814\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks-view/BacklinksViewSection.js\":\"6a7239d6ce625f5e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks-view/facet.js\":\"db21503a08d30b29\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks-view/index.js\":\"b14f345b38fea961\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks-view/prop.js\":\"d5bb7b5a51b01d83\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/BacklinkFilters.js\":\"6679a7056c5e36c9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"cb8a38d872a3d6d9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/BlockEntry.js\":\"6178e21b9f84e57e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/LinkedReferences.js\":\"721adebbe86ea576\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"543df2f95fdb2f27\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/dailyNoteDefaults.js\":\"d73157214fd8deda\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/dataExtension.js\":\"e07a0db902d51231\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/edgeExclusions.js\":\"56fbbd141da26672\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/filterProperty.js\":\"6b8d2929361a2320\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/index.js\":\"37629c0bb39fc1d7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"f5c3780d3c5e72b3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/inline-counts/applies.js\":\"7defb8b8879861b9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/inline-counts/countQuery.js\":\"673973d4b2e9762d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/inline-counts/expansionStore.js\":\"acd39f00efccdef3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/inline-counts/index.js\":\"0cf26d7202fa6efa\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"b614fc60c11abd71\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/presentationInvalidation.js\":\"88984384965609b7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/propertyEditorOverride.js\":\"9f4af04269aba015\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/propertyFilter.js\":\"4769b1ba77c1882c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/query.js\":\"d7fac619d198a57b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/resolveFilter.js\":\"0fdb33dee21ac86c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/sourceBatch.js\":\"3055ac3cd7028360\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/sources.js\":\"8d6386c0d6dbe646\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/useBacklinks.js\":\"553ce0b40915793f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"87faf5517652a86c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/birthday/BirthdayCelebration.js\":\"d3e84be66a0ff03a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/birthday/BirthdayOverlay.js\":\"a9ca212709f30fd6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/birthday/gate.js\":\"ad46704eb304814d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/birthday/index.js\":\"b7573783802b05ca\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/birthday/wolfTheme.js\":\"101e61cf876f17fa\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-drag/BlockDragLayer.js\":\"bde858e84084340a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-drag/dragController.js\":\"e2c4639e37eb6f58\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-drag/dropTarget.js\":\"cd6b680d16693a81\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-drag/index.js\":\"319e1acfab3edfb3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-drag/projection.js\":\"97e56dc5d91dac48\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-info/BlockMetaCard.js\":\"59af781a968fe593\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-info/index.js\":\"97f1f9f9e2623025\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-tagging/AddTagDialog.js\":\"d780ca1fd8c91809\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"24a0d3fe8a6bbf26\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-tagging/TagNameIssueHint.js\":\"eca3000a94e91a19\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-tagging/addTagAction.js\":\"e1b0b33b2175d1d5\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-tagging/appendTag.js\":\"99e5efdb21e8641d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-tagging/config.js\":\"5bc054907f730ec8\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-tagging/dataExtension.js\":\"9a8378227ecb08c9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-tagging/index.js\":\"910b04785b18643e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-tagging/propertyEditorOverride.js\":\"a6b7d9f95ab7bbf9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/breadcrumbs/BreadcrumbList.js\":\"5769e407777295cb\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"108860bb10c77da9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/breadcrumbs/Breadcrumbs.js\":\"b6bf70bc9d7e1595\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"ad44f1e3030dd4ad\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"1029de7e4d765fe1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/breadcrumbs/index.js\":\"bb3cbdf5c3559f4f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"785e9596bbf92e3b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/character-counter/CharacterCountItem.js\":\"092610978c8e9b38\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/character-counter/ProfilePropertyEditor.js\":\"65cb9aa51015ff11\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/character-counter/actions.js\":\"51acd0d8d3094340\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/character-counter/blockType.js\":\"2a69ffd4a30e8375\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/character-counter/charCount.js\":\"e5aa1302b805c6d4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/character-counter/dataExtension.js\":\"e94d6c867d1de9fe\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/character-counter/index.js\":\"a8ac6f9659fed024\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/character-counter/profiles.js\":\"c00b6875ab1b82b5\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/character-counter/properties.js\":\"84e003c92ac777e4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/character-counter/subtree.js\":\"d578c0f0fe9d77cb\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/character-counter/textCounts.js\":\"cf3179468b756242\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/colemak-keybindings/index.js\":\"2ac0f58b0ef0f30d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/command-palette/CommandPalette.js\":\"7098c7bd5f356beb\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/command-palette/HeaderItem.js\":\"6f4ce8226916e6c3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/command-palette/context.js\":\"3825828fea97d492\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/command-palette/index.js\":\"ee291291e37e2da4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/command-palette/selection.js\":\"02b00c3eaed8f8e1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/command-palette/toggleStore.js\":\"2d62897d91bbef66\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/command-palette/useCommandPaletteActions.js\":\"5600308e105aa114\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/contributors/ContributorBadges.js\":\"e4b6e473461a8909\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/contributors/ProfilePicture.js\":\"bb103ba5cbd7797f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/contributors/author.js\":\"157d246f8be53b75\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/contributors/codeMirrorExtensions.js\":\"4d7768174efc2028\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/contributors/dataExtension.js\":\"6c1fcf56f7a87cd7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/contributors/index.js\":\"78a975a317ba7cbc\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/contributors/mentionAutocomplete.js\":\"ab1101adf3159aff\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/contributors/processor.js\":\"9539467d154025b6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/contributors/profiles.js\":\"4bb43c09de984acb\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/contributors/queries.js\":\"d0276ee2274a61ad\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/contributors/schema.js\":\"7e41572e2baaec6a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/contributors/useCommentAuthor.js\":\"58936fe43f798bc1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"536fd5b831fd6131\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/cursor-follows-scroll/followOrigin.js\":\"f7b116d2bc09a31e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/cursor-follows-scroll/index.js\":\"61dc5f4de06551d9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"e84f922567c33f8b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"1db37a13de3f044e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/CalendarGrid.js\":\"a846d35c3b8acce1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/DailyNotePicker.js\":\"06343c37df990547\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"a9a58e11afea4874\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/DateNavDecorator.js\":\"c43257341c7b486f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/DateScrubOverlay.js\":\"9877c17a1768234d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/DayPropertyControl.js\":\"121966340ce8b47e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/DayValueReferenceControl.js\":\"f1875d58dd94ed8f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/HeaderItem.js\":\"723c1f3a15a4a19a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/ReschedulePicker.js\":\"3462239c5a6bc1c7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/SpreadDatesDialog.js\":\"f249db1a16c7618b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/actions.js\":\"aefe019e2bbe26b5\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/blockDateAdapter.js\":\"122e1f4a1ed8398d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/calendar.js\":\"b3c90759a0c31ffb\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/dailyNotes.js\":\"717380b2ae1d7009\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/dataExtension.js\":\"e7e5c24375b7c01d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/dateScrubActions.js\":\"ad1de0eb9c959395\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/dateScrubGesture.js\":\"1aa9fb8b6a75655f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/dateScrubGestureActions.js\":\"bc7e6beb91378734\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/dateScrubRecognizer.js\":\"e87ac50cf7a8892d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/dayProperty.js\":\"aca5f52be779921a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"979f72ab5e03b043\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/deletionGuard.js\":\"45ffc26d8a9ddd93\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/dueQuery.js\":\"f08716f9be78f2bc\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/index.js\":\"d13cdae641958608\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/landing.js\":\"80fee25960998a89\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/localSchema.js\":\"f8d2ae2cc011a057\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/referenceDateAdapter.js\":\"7c2fbc96525fb739\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/rescheduleAction.js\":\"2b710388669d5ee8\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/schema.js\":\"eb57b9a2931e9b2f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/spreadBlockDates.js\":\"450141732d84db10\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/spreadDatesAction.js\":\"93e8771315fb84a7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/today.js\":\"28d62fef5ac34c55\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"33593a16c820444e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"b7b57b6f9a169861\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/data-integrity/audit.js\":\"fbeb97de7affd43f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/data-integrity/auditAction.js\":\"c31c47e3c444b665\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/data-integrity/auditRanges.js\":\"6401a0c8920d994e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/data-integrity/diagnosticsSource.js\":\"aa76dc003ecddb9c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/data-integrity/divergenceScan.js\":\"136bfdf26055949d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/data-integrity/index.js\":\"10e1c864a8bc334c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/data-integrity/propertyChildrenChecks.js\":\"0a524546de1ea004\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/data-integrity/referencesMirror.js\":\"6c9efb6d28237b38\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/data-integrity/rowJson.js\":\"9d1f063f5c14c9ed\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/data-integrity/schedule.js\":\"998373abbfa2384e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/data-integrity/store.js\":\"a5291feb0ed95a0a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-maintenance/action.js\":\"d6f299c84bf7eed3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-maintenance/index.js\":\"617863ba14689cc2\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-maintenance/plugin.js\":\"486899510fc581ce\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"a6decddf4f370962\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-mirror/actions.js\":\"5f66d2c1e179b1b7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-mirror/changeMarker.js\":\"cb13f0d427bf7276\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-mirror/diagnostics.js\":\"19a5150d5a510d90\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-mirror/fileSystemAccess.js\":\"6a3042e3a9c14c0a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-mirror/filenames.js\":\"ed8f7b7e186f80cd\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-mirror/index.js\":\"57942fe08e50bf2f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-mirror/mirror.js\":\"d117b2f817a21869\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-mirror/runLock.js\":\"b7c3794b30a62222\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-mirror/runtimeHealth.js\":\"5953787449729caf\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-mirror/schedule.js\":\"6ceb3c1ba80deb2a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-mirror/store.js\":\"dceadfaf141ebaa6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/default-themes/index.js\":\"2d2f72be1906f072\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/default-themes/themes.js\":\"8ef103849801bf92\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/diagnostics/facet.js\":\"901075fe40cd2b14\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/diagnostics/useDiagnostics.js\":\"787ff8f779c603c7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extension-prompts/dismissals.js\":\"50e121440cbddff3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extension-prompts/index.js\":\"6bda8ec27b10848b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extension-prompts/status.js\":\"4e852a3eb03269dd\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extension-prompts/store.js\":\"3601d212c3018e72\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"c386ea9326e87b90\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extensions-settings/ExtensionsSettings.js\":\"a3dd31c772ec7866\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extensions-settings/actions.js\":\"f05862d02b035b75\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extensions-settings/config.js\":\"994c1ec14b816662\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extensions-settings/dataExtension.js\":\"044402a2eb62a608\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extensions-settings/effect.js\":\"f5e2563d4025584c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extensions-settings/index.js\":\"b1993c9fa22badd8\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extensions-settings/propertyEditorOverride.js\":\"45d0d50c10212862\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extensions-settings/useToggleTree.js\":\"fdc9f2d20e27cddc\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extract-type/ExtractTypeDialog.js\":\"ee00889d4d10fb87\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"ed068105e9fbd2aa\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extract-type/PropertyShapePicker.js\":\"8383b3ed3fb6b212\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extract-type/action.js\":\"b6959767fc022557\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extract-type/index.js\":\"2eefcab7db153c91\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/find-replace/FindReplaceDialog.js\":\"48f34c4f43f5ffb3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/find-replace/HeaderItem.js\":\"94d5ebd889756369\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/find-replace/dataExtension.js\":\"4d924c04ab9044dc\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/find-replace/index.js\":\"8ed57f0b0ce4a3cf\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/find-replace/search.js\":\"a4e5cc3cc421d9e4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/find-replace/toggleStore.js\":\"690a12d570e04e4c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/LocationPropertyEditor.js\":\"567bd5834494bfe1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/MapView.js\":\"2141f7551a05d054\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/blockTypes.js\":\"5fd2ab5ef8f238e1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/codeMirrorExtensions.js\":\"d91a8c1a4e1612d7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/createOrFindPlace.js\":\"7578fe0bac71d30a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/currentLocation.js\":\"fecd695aeafcdd4e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/dataExtension.js\":\"bf5f34f70a9950db\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/geoContentDecorator.js\":\"1a5a81870ce0c3a4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/googlePlacesClient.js\":\"4086f57b190a780a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/index.js\":\"dd66b7f36cc66fce\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/locationsPage.js\":\"e1d8fffe774c2b76\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/mapViewport.js\":\"a430897065d1e5fa\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/pickCurrentLocation.js\":\"b1eb432dfb118029\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/placeAutocomplete.js\":\"6fd6a0ffe8a8432b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/placeNameCollision.js\":\"995f31e7563775f4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/properties.js\":\"7bba4e9332b41ed3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/propertyEditorOverrides.js\":\"4b055c8bd3eb085b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/query.js\":\"efca35998019c6f7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/usePlaceSearch.js\":\"7c1769c246cf3862\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"2553ad698b9a6423\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"ba6c64152e5793aa\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"37c04ab11483344f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/grouped-backlinks/config.js\":\"0f475bc10492c27d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/grouped-backlinks/dataExtension.js\":\"47c6d413ee95663f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/grouped-backlinks/facet.js\":\"378757a62c226974\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/grouped-backlinks/grouping.js\":\"ef73ab5b6059d105\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/grouped-backlinks/index.js\":\"b56f184341407bf7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"7291dc7c5bfdd0eb\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/grouped-backlinks/query.js\":\"85630f6950ed36e1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/grouped-backlinks/resolveConfig.js\":\"df41699b3c7dea2f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"b0b12028f2cd9cfa\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"56215d716cf6f957\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/html-document/HtmlDocumentContent.js\":\"0552a7818131b37c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/html-document/HtmlFrame.js\":\"af19642af60126af\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/html-document/actions.js\":\"ce59b921be9f9213\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/html-document/blockType.js\":\"40ab9dcf6b34f0c1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/html-document/confirmRunScripts.js\":\"041514f22081614d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/html-document/dataExtension.js\":\"4719593f73fcacc0\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/html-document/frameAnnotations.js\":\"4175ba24dcdcae95\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/html-document/frameDocument.js\":\"af4d379af31728d1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/html-document/frameTheme.js\":\"a8da2473def292b1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/html-document/index.js\":\"f3fd973d39394a40\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/html-document/scriptConsent.js\":\"58a5ab419f6619ba\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/html-document/sourceMap.js\":\"d7c1ee23924afe44\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/html-document/useDocumentScripts.js\":\"9643f083fe09bb3b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/interaction-metrics/index.js\":\"648a4a999ac9c9b4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/interaction-metrics/record.js\":\"a565a3ce30b77630\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/interaction-metrics/recordStore.js\":\"4d94ecb9653468d1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/interaction-metrics/responsiveness.js\":\"8520ea0e5c96121c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/interaction-metrics/schedule.js\":\"31d3b70e97dc7009\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/interaction-metrics/sessionContext.js\":\"1f6c988cdb8648e5\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"e272d7dbcd27a0d8\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"838e697954521a93\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/keybindings-settings/actions.js\":\"6dde853a2dd327f2\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/keybindings-settings/config.js\":\"cb6694de9b670ee5\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/keybindings-settings/dataExtension.js\":\"2689af5ee07d3f32\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/keybindings-settings/effect.js\":\"d5de3ab2388942fb\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/keybindings-settings/index.js\":\"efc3b0981278db2d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/keybindings-settings/keyCapture.js\":\"bcb00529fc413e83\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/keybindings-settings/overrideStore.js\":\"79c9ac191382427b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"3d6c418cb7e7aea3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/left-sidebar/HeaderItem.js\":\"3a316d8afc4c8a79\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/left-sidebar/LeftSidebar.js\":\"370954be9977c091\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/left-sidebar/actions.js\":\"f6c2c5378a9b15f4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/left-sidebar/facet.js\":\"b4e9811ed9a5503d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/left-sidebar/index.js\":\"bf5f8e4e206c29b6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/left-sidebar/shortcuts.js\":\"4c0c25bbbd6eb9a9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/left-sidebar/toggleStore.js\":\"7cad13387048d4b3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/merge-blocks/MergePicker.js\":\"dfdcd3c89c3fb0ed\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/merge-blocks/index.js\":\"aa841dcdcbd6d599\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/merge-blocks/mergeAction.js\":\"5e92d7fc84248121\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/merge-blocks/strategy.js\":\"da3d2a5559f63e38\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/mobile-bottom-nav/Button.js\":\"06d90f6f4b146c5e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"da89d773959af308\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/mobile-bottom-nav/defaultItems.js\":\"0962698a1234028e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/mobile-bottom-nav/facet.js\":\"df0b6fa45d6860e3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/mobile-bottom-nav/index.js\":\"7f4c7a3a9179f61e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"90549feb61e8176b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/mobile-keyboard-toolbar/actions.js\":\"857253b128a5cb00\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"a9928dfc7294b76d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/mobile-keyboard-toolbar/facet.js\":\"1517ef7fe0455d87\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/mobile-keyboard-toolbar/index.js\":\"7156fcbeca0a2d9a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/move-blocks/MoveDestinationPicker.js\":\"d36f2982b95ffd3a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/move-blocks/blockSubtreeMembership.js\":\"d11e57377bee9e16\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/move-blocks/contextMenuItem.js\":\"0cb6fc9700f6a06b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/move-blocks/index.js\":\"6f08634cca77674e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/move-blocks/moveAction.js\":\"7c4f9d48732c5504\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/move-blocks/moveBlocks.js\":\"6fa3436a0578bae6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/move-blocks/selectionAfterMove.js\":\"7240c9c114df5cf5\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/onboarding/TutorialBanner.js\":\"32dfe71c4437baf2\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/onboarding/action.js\":\"eae0c0796e3dc40c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/onboarding/bannerDismissal.js\":\"83aa1a5183ffd701\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/onboarding/documents/cheatSheet.js\":\"e70f45d9a4ab923e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/onboarding/index.js\":\"d96420b146e8008f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/onboarding/keys.js\":\"d18f85bd6da4c00f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/onboarding/landing.js\":\"823a9f3ea3245fa3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/onboarding/outline.js\":\"6d4e472c47bcdc05\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/onboarding/seed.js\":\"4fb84efe8b9a0345\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/perf-monitor/PerfTrendDialog.js\":\"c220513e274b7411\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/perf-monitor/analyze.js\":\"fe08f5e9a7bb9bcd\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/perf-monitor/diagnosticsSource.js\":\"0bdace381b25654a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/perf-monitor/index.js\":\"7a7cf467d7eb389e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/perf-monitor/load.js\":\"c33529ecaaed8e44\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/perf-monitor/monitorRun.js\":\"16be7479d39df500\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/perf-monitor/schedule.js\":\"a9d21048c5c992c4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/perf-monitor/series.js\":\"49ccefea2e874cd6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/perf-monitor/store.js\":\"4a518a3f5ba2791c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/perf-monitor/trendAction.js\":\"176228c1d2c437d2\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/perf-monitor/verdict.js\":\"0ef97212d9eb7137\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/plain-outliner/clickToEditAction.js\":\"2807a699d140ecd3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/plain-outliner/index.js\":\"2d35c51b68d84847\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/plain-outliner/interactions.js\":\"9e77c20047d52a40\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"69c09952781e2588\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/properties-migration/MigrationGate.js\":\"ab7679f1159e8c7a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/properties-migration/MigrationGateDialog.js\":\"d417e81d56b49a97\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/properties-migration/action.js\":\"fc934ba22b0b88fc\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/properties-migration/index.js\":\"a2f510bb3d4c6c95\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/properties-migration/localRunMessage.js\":\"82fd59d5fc05d38c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/properties-migration/plugin.js\":\"482682cdafae5526\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/properties-migration/progressReport.js\":\"b30e5eb35fcd6a2c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/properties-migration/sweepProgress.js\":\"510263066332a468\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/property-rows/FieldRowRenderer.js\":\"6015d5df426d0ac5\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/property-rows/ValueRowRenderer.js\":\"df72b9306a128bcc\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/property-rows/actions.js\":\"5ee6877382054a52\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/property-rows/autocomplete.js\":\"0e3c7ce0f07745ce\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/property-rows/fieldRow.js\":\"98fec9058cd85298\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/property-rows/index.js\":\"d08a02c6bdaec452\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/property-rows/referenceWarning.js\":\"8608af4657ae88cc\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/property-rows/valueAutocomplete.js\":\"91543479be5426dc\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/property-rows/valueSchema.js\":\"580e3c99a404a25d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/quick-find/HeaderItem.js\":\"b009c946a792a860\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/quick-find/QuickFind.js\":\"bad64a2df36536d9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/quick-find/index.js\":\"176ff94d316667a6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/quick-find/recents.js\":\"ecc24c9f39c8be14\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/quick-find/resultItems.js\":\"212571b484098cec\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/quick-find/selection.js\":\"91a592a96782efba\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/quick-find/toggleStore.js\":\"5ae19d9944c5d100\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/recents/HeaderItem.js\":\"49e8ec9b8baa57d1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/recents/RecentsPageBlockRenderer.js\":\"2d75f12e12c481c6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/recents/grouping.js\":\"f7e8594675611b2a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/recents/index.js\":\"f26513b94ddbadbb\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/recents/target.js\":\"4a2a16b4e43524b2\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/codeMirrorExtensions.js\":\"75dab0e12707f1a8\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/contentPrefill.js\":\"316272798ed77b94\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/dataExtension.js\":\"c625619187fe1839\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/index.js\":\"4944881fde268424\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"3228229413d81fb8\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/invalidation.js\":\"4d8e15f67abea4e7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/localSchema.js\":\"4fc6558ffb974c20\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/markdown/blockrefs/index.js\":\"ba25172e6275b005\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"9c51120f3c93e5d7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/markdown/index.js\":\"48c92e3b56738ad3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/markdown/referenceNode.js\":\"6e4d0e315b95b7e7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/markdown/remark-reference-occurrences.js\":\"d42b4f3b471e09c5\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"434aa986a56258ed\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/markdown/wikilinks/index.js\":\"497ae09c26c27487\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"0f0a7fc73a8f3f57\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"178c6fe13107f220\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/mergeRetargetProcessor.js\":\"b97b826ac91fb21b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/parseFence.js\":\"baa424949bb3eb0b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/referenceParser.js\":\"2ff07cba761a5ca3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/referenceProjection.js\":\"9f8d7644f49b2b42\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/referencesProcessor.js\":\"2351e6890e8885c0\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/renameProcessor.js\":\"3f3803e0ca6a40f9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/spanReplacement.js\":\"170819b30e3b1438\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/rich-paste/htmlToOutline.js\":\"7478496c66bda6cc\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/rich-paste/index.js\":\"dc3a04c6b9b7756c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/rich-paste/normalizeClipboardDom.js\":\"88131c3958e0b843\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/rich-paste/pasteDecision.js\":\"f5be0beed46b1577\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/action.js\":\"af841576ad4d4b34\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/blockIds.js\":\"8549bbc3bbb426e1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/content.js\":\"dbd49a24bb2b6b5f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/effect.js\":\"903eec6d448da79b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/ids.js\":\"9ff8e5733541277d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/import.js\":\"92a61c0f5d298f83\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/index.js\":\"1c3e28624b8c4b69\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/plan.js\":\"076d0791b81d222b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/plugin.js\":\"2c17834719594fb2\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/promotion.js\":\"6a75e634a6b0c531\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/properties.js\":\"37d7ef137eeaaf01\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/references.js\":\"e893a8a2a79e0b49\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/report.js\":\"78a7b1409846c0ef\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/roamMemo.js\":\"9bae4c93375e35ad\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/runtime.js\":\"c5dc1192afaf5a76\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/schemaReconciliation.js\":\"345bf188d43e563b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/srsMarkers.js\":\"71c60b7e7a2ee404\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/todo.js\":\"208d43f71aba5bea\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/typeCandidates.js\":\"cc843b6c53484b95\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/types.js\":\"8402355f4bca7bdf\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/search-health/index.js\":\"1af5ac90d7590495\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/search-health/store.js\":\"cfb1fa9916482ed3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/shortcut-help/HeaderItem.js\":\"b8c06b19a03ad2e5\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"b3ebf1a7f2de9a09\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/shortcut-help/index.js\":\"beb1c26eda49d32a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/shortcut-help/model.js\":\"9aa4249e8bd9bf38\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/shortcut-help/toggleStore.js\":\"f6d750408fd03870\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/shortcut-help/useKeyInspector.js\":\"42cf8e4b31c3c7dc\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"0e1a93d9cb1d4660\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/spatial-navigation/ShellDecorator.js\":\"62955f9757c09d6f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/spatial-navigation/actions.js\":\"ee41674706a13d3e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/spatial-navigation/exclusionsFacet.js\":\"918f229dfdae19f1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/spatial-navigation/index.js\":\"fbfd1619d7aadecb\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/spatial-navigation/shell.js\":\"e832b12718c7e05e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/spatial-navigation/surface.js\":\"2fec972c3893e721\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/spatial-navigation/walker.js\":\"502a634a24f5c1af\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-rescheduling/RescheduleToast.js\":\"fd1f713305eaf754\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-rescheduling/dataExtension.js\":\"4f4035582ba84f79\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-rescheduling/index.js\":\"9f4651974ea8ce66\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-rescheduling/indicator.js\":\"bdd8fd52c762e115\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-rescheduling/moveSrsState.js\":\"fea341b31e4bfa23\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"27b7ccdc53ee675d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-rescheduling/scheduler.js\":\"5de40669bf8def18\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-rescheduling/schema.js\":\"bf31613c907700fc\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"9ce8f2ec2d597bc1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-rescheduling/srsClipboard.js\":\"f85cff5b2efb1974\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"76367391439a7ee6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/DailyNoteReviewHint.js\":\"39e72c69499b86ee\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/DeckPicker.js\":\"7d27f28968d5ace1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/ReviewControls.js\":\"9a7c72720f7e2878\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/ReviewDeckRenderer.js\":\"7303a65d1df936a3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/ReviewSession.js\":\"b0494b7257b37c52\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/actions.js\":\"92245e595c592797\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/archive.js\":\"c2a2673461351df2\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/dataExtension.js\":\"f4ecafa305edeaeb\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/deck.js\":\"2ebd6fcf167199a3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/dueQuery.js\":\"90f3971df1f1308d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/gradeDecision.js\":\"1824027d3774f283\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/index.js\":\"2c0d6c63f6a64368\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/keyHints.js\":\"cf034c0f422edb38\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/reviewCardLayout.js\":\"d401cff81a69df48\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/reviewProgress.js\":\"3dd24ba6b796d88c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/schema.js\":\"3c8050e388599d45\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/useDueCards.js\":\"f1ab778c63187b90\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/startup-metrics/index.js\":\"278638b37d18671b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/startup-metrics/record.js\":\"8d1e33c28edc60db\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/storage-persistence/index.js\":\"9640cd973588e15a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/storage-persistence/persistenceStatus.js\":\"ca902aa0864c27c4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/storage-persistence/requestAction.js\":\"ea41ef257cf30d1d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/supertags/TypeChipsDecorator.js\":\"f6145d499eafa6cb\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/supertags/codeMirrorExtensions.js\":\"a65618843f6c769c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/supertags/index.js\":\"02798c9f4b86796b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/supertags/typeAutocomplete.js\":\"75ee889f7e819f58\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"edc816633aa1beb3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/swipe-quick-actions/actions.js\":\"2bf3a7e00c227ccd\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/swipe-quick-actions/anchor.js\":\"cafd2efcaa4c64da\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/swipe-quick-actions/events.js\":\"3b8e5b4701ec853f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/swipe-quick-actions/gestureActions.js\":\"1543f5eae09b9d98\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/swipe-quick-actions/index.js\":\"d522f8ffbcf35109\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"9b6c4385e136ae45\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/sync-metrics/collect.js\":\"749f8041283516eb\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/sync-metrics/index.js\":\"8c035ff442a094a3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/sync-metrics/record.js\":\"875595ff8037348d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/system-status/RejectionDialog.js\":\"d34f246e2e817b00\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/system-status/SystemStatusHeaderItem.js\":\"e1cbcf1884b3957a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/system-status/index.js\":\"2796733c369f09d0\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/system-status/model.js\":\"fa087e303aeb6abf\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/system-status/queueCounts.js\":\"042ccbb630aaad4b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/system-status/rejectedHelpers.js\":\"bba1967941cbf96d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/system-status/rematerializeAction.js\":\"84928a3ab8f2de0f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/system-status/useHysteresis.js\":\"2972b36df0e98175\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/ColumnHeaders.js\":\"28f1e56d2a5befa2\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/QueryUi.js\":\"38c2ce3b47c7e195\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/TableLayout.js\":\"f163cd84469a6eb3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/actions.js\":\"61c125b10648d43f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/cellEdits.js\":\"d97e52e828ede3c8\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/childrenViews.js\":\"8c6a63f8553ad995\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/columns.js\":\"c3dc0514c6ce720a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/controller.js\":\"df29888086454db9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/convert.js\":\"19e61cdaff0ec641\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/dataExtension.js\":\"e2b3b757a9e70481\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/index.js\":\"a02771d61412d2f3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/keys.js\":\"ec84b51381a386fb\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/model.js\":\"8f9d6d01e657c663\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/query/QueryText.js\":\"7bed268c4a592116\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/query/backfill.js\":\"4652e6d0b46383e1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/query/completion.js\":\"8a02b3f1991a6a62\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/query/format.js\":\"f9582dee889a122b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/query/parse.js\":\"d9f46c478a43c86c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/query/queryValue.js\":\"6dc4b35b52cb4851\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/query/registrations.js\":\"d8f7c146d5a0e161\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/query/source.js\":\"c6f23a089bd72809\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/registry.js\":\"740c8e0978ab9bbe\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/rowGutter.js\":\"703bbab635078b36\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/rowVerbs.js\":\"a898fa550a6f5b07\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/schema.js\":\"952c75a1768dcf7e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/sort.js\":\"bc3d6f19b70c55e5\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/theme-toggle/effect.js\":\"d9a62a256c1f64d0\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/theme-toggle/index.js\":\"3aa29c47acfdd112\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/theme-toggle/theme.js\":\"27162104da4fdeb9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/todo/actions.js\":\"55102f3a4d1e9bf5\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/todo/dataExtension.js\":\"5e96b5a4acfafbc2\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/todo/index.js\":\"536450d5f504a8ac\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/todo/schema.js\":\"10a520f778ec7b61\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/touch-selection/TouchSelectionLayer.js\":\"22ccce7b0dac7573\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/touch-selection/actions.js\":\"759c176499c34d76\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/touch-selection/defaultItems.js\":\"b449694ee61cc669\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/touch-selection/facet.js\":\"5dd55ea21e527cfe\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/touch-selection/holdRecognizer.js\":\"9b4a22a91d2f8476\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/touch-selection/index.js\":\"f532a273c4165ea8\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/update-indicator/UpdateIndicator.js\":\"5529afc548e2766c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/update-indicator/index.js\":\"76ca882633893545\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/update-indicator/loadTimes.js\":\"587bcda45b2aaa1b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/video-player/VideoNotesRenderer.js\":\"b796e7945180cf9e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/video-player/VideoPlayerRenderer.js\":\"5301623e6c93a64b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/video-player/VideoTimeStamp.js\":\"d5d55d95034c3398\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/video-player/actions.js\":\"dd4f203be632750f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/video-player/index.js\":\"75a8fd4b13ab8a13\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/video-player/markdown.js\":\"f3edf418367743f2\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/video-player/notes.js\":\"9b682766b777e674\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/video-player/registry.js\":\"8df66dfd11ab047b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/video-player/remark-timestamps.js\":\"54c920a97140c88c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/video-player/view.js\":\"12fbaff285128fa9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/vim-link-hints/LinkHints.js\":\"8f4c75af1aa047d4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/vim-link-hints/index.js\":\"9b10a409e50dbb04\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/vim-link-hints/model.js\":\"2a7e16b9db6ffc4d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/vim-link-hints/settings.js\":\"7afb51526b3243a7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/vim-normal-mode/actions.js\":\"36815084a084c27e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/vim-normal-mode/index.js\":\"9f42c47a50b6f678\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/vim-normal-mode/interactions.js\":\"5ffdd3e3e2fb7a18\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/workspace-header/index.js\":\"86d24f43118fb3fc\",\"/knowledge-medium/pr-preview/pr-1954/src/registerServiceWorker.js\":\"085c47ee95b8fedc\",\"/knowledge-medium/pr-preview/pr-1954/src/requestPersistentStorage.js\":\"6cfa7405d1f80afd\",\"/knowledge-medium/pr-preview/pr-1954/src/services/authRequestDeadline.js\":\"323d08a7854ac338\",\"/knowledge-medium/pr-preview/pr-1954/src/services/authStorage.js\":\"8f992389e6169944\",\"/knowledge-medium/pr-preview/pr-1954/src/services/powersync.js\":\"356a357f99c5e933\",\"/knowledge-medium/pr-preview/pr-1954/src/services/supabase.js\":\"e1ce301ad2a610f6\",\"/knowledge-medium/pr-preview/pr-1954/src/services/uploadErrorClassifier.js\":\"5e2cd9dfe293f457\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/ActiveContexts.js\":\"06d2d7cafee14b07\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/HotkeyReconciler.js\":\"e8a330ef4c226b06\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/WipeLocalDataDialog.js\":\"e6ecc27a4dad22c0\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/actionDispatch.js\":\"b69018e635c69544\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/actionKeyHints.js\":\"56afd4769ce4d60b\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/actionRefItems.js\":\"f12ef0f2a915cf77\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/applyKeybindingOverrides.js\":\"d46dc9ffadeb99b9\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/blockActions.js\":\"a79fb34af44ccf40\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/blockMergeGesture.js\":\"f90e45fe18a1bcc6\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/canonicalizeChord.js\":\"192a87eca5b82367\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/defaultContexts.js\":\"26a04000fe8a3d75\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/defaultShortcuts.js\":\"13e8ab9065d6ccb5\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/effectiveActions.js\":\"f6ead63b60ab1351\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/formatChord.js\":\"5f36758a0cffdc11\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/gestureAction.js\":\"5f8018aa06a99674\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/gestureBinding.js\":\"46909332ea740efa\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/holdRegistry.js\":\"bca1641a022c5c75\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/keybindingConflicts.js\":\"7eaef37cdadce4a6\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/keybindingOverrides.js\":\"a1ec8f17e5eeafe9\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/pointerAction.js\":\"a041e8dd5c8c8a7e\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/resolve.js\":\"ddb56e0ee373f249\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/runAction.js\":\"11e1724bc59bd5f3\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/sequenceMatcher.js\":\"44780a439149bbf1\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/types.js\":\"d15b44102358190b\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/useActionContext.js\":\"b8181691984d430e\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/useActionDiscovery.js\":\"899832ef41bd6c24\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/utils.js\":\"3812501ff8e0aa55\",\"/knowledge-medium/pr-preview/pr-1954/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1954/src/sw/bootStore.js\":\"248370243ad61aae\",\"/knowledge-medium/pr-preview/pr-1954/src/sw/previewDatabases.js\":\"b368ccfafeb8b4d1\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/byteTransform.js\":\"9086305494247dee\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/attachmentCleaner.js\":\"1a056abb70c19a6c\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/bundle/attachmentParts.js\":\"fd36ab58a726258b\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/bundle/bundleParts.js\":\"bfb9cd0b24c0ad2a\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/bundle/bundleRecord.js\":\"726a0897b54dfed5\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/bundle/manifest.js\":\"9d46a44fe40daa99\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/bundle/takeBundle.js\":\"e91759b4d76a5f20\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/bundle/verifyBundle.js\":\"a111f8d78ff5302b\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/cleaningStage.js\":\"aed04ea6590990ab\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/conversionKey.js\":\"e34b6c5adceceabf\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/conversionServer.js\":\"a5472552021f4bc6\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/flip.js\":\"901fc0a435763e2e\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/flipAttempts.js\":\"a0f747c46fae3cce\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/pages.js\":\"5a55c76a4087631d\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/preflight.js\":\"8a00c88eea5b1db5\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/reseal.js\":\"9bb4f284b7c51dbc\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/runConversion.js\":\"d54f20ec09586ebc\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/runLock.js\":\"50d2879978033e4b\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/sealing.js\":\"2ce982b097774b52\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/sealingStage.js\":\"c8e43decd6737388\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/stage.js\":\"f77b34c3b6aec31b\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/verifyReseal.js\":\"68dc3b3e203a481e\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/crypto/aad.js\":\"536497f11308ce63\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/crypto/aead.js\":\"7c2c91e0d9234817\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/crypto/base32.js\":\"d00c4ef63f5b3e81\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/crypto/base64url.js\":\"be663c54bb2b01be\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/crypto/binaryEnvelope.js\":\"552755c21800fe1f\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/crypto/byteAead.js\":\"a8ad08c60262297f\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/crypto/canary.js\":\"d935f206e770532f\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/crypto/contentHash.js\":\"58f2608286c05cbd\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/crypto/contentKey.js\":\"bd96075dbf66eff2\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/crypto/derivedIdNamespace.js\":\"402f055fe557012d\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/crypto/envelope.js\":\"fb589f3cb792b994\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/crypto/hex.js\":\"de93235cc191aa96\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/crypto/sha256Hex.js\":\"0c11922606af558f\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/crypto/workspaceKey.js\":\"135c400112bf3587\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/keys/conversionState.js\":\"f034a036a97fb6dd\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/keys/flows/createEncryptedWorkspace.js\":\"84e6dee77506e26c\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/keys/flows/pastedKey.js\":\"1317940f15a81270\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"073b087371fc2444\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/keys/flows/upgradeWorkspacePin.js\":\"1ef5abca20a9164e\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/keys/keyStore.js\":\"190ecb00749f84c5\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/keys/mintWorkspaceKey.js\":\"73f41752bf3845f9\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/keys/modePin.js\":\"d3e3b161af5d9c01\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/keys/openWorkspaceKeys.js\":\"f5177f4a8f4ef451\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/keys/resolveWorkspaceEntry.js\":\"3691df0093fea6bc\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/keys/resolver.js\":\"04480c0a0f9b0547\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/keys/workspaceAccess.js\":\"64451eea7eab2c8c\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/transform.js\":\"2d3fbed0819874d9\",\"/knowledge-medium/pr-preview/pr-1954/src/themeBootDefaults.js\":\"70b900006bfed6c9\",\"/knowledge-medium/pr-preview/pr-1954/src/types.js\":\"b7741b686e20fac0\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/ClientLocalSettings.js\":\"074dd2e56e9ec277\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/abortableSleep.js\":\"ded95ba61530a3af\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/array.js\":\"1cb6441f438f923f\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/backlinkAutocomplete.js\":\"d7aa27e4e5138514\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/blockCrumbs.js\":\"ea13bdfb99665c9d\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/blockrefAutocomplete.js\":\"f9e96261bf347871\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/cadencedIdleJob.js\":\"da63b2c15a36712d\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/callbackSet.js\":\"3b1a76f8d8e1ca2c\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/clientId.js\":\"dd43b3bfd87a4eb8\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/codemirror.js\":\"4e752dd2c7601163\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/codemirrorCompletion.js\":\"ebb714347459be16\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/copy.js\":\"34b6a9f46274814c\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/dailyPage.js\":\"23743e926b9b27a1\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/dbForensics.js\":\"3a75e57a9b56ca30\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/dbForensicsHooks.js\":\"0524b37b1bbe11f6\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/deleteBlockThroughUi.js\":\"2629af50ffb772cb\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/dialogs.js\":\"ac2af024e1ad5786\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/dom.js\":\"6dda43a86dda8748\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/downloadBlob.js\":\"94fbb1142000aacd\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/drawnWalk.js\":\"26080e0a0e30eeb5\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/exportSqliteDb.js\":\"7109ffc4c708aa48\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/fileSystemAccess.js\":\"e5e274bc2d94eb91\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/flipSlide.js\":\"bac0eca98a3f0d68\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/fnv1a.js\":\"7b9af50fde5b97ea\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/formatBytes.js\":\"8a50c90a46d14841\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/fuzzyRank.js\":\"59cd416e72ec7a0e\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/idbKeyedStore.js\":\"eca7980c8b07327e\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/idleCallbackPolyfill.js\":\"0808c5741072f644\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/keyboardAwareScroll.js\":\"f4dba01503cb4e6e\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/keyboardViewport.js\":\"d9860765d887089f\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/lastWorkspace.js\":\"aea1169046693912\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/layoutColumns.js\":\"5ac3ef6b69667a47\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/layoutSessionDom.js\":\"fe26354911231759\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/layoutSessionId.js\":\"0f7e2d805682f62e\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/linkClickGestures.js\":\"321e2e88f1b8551d\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/linkTargetAutocomplete.js\":\"3f7407f3863ff356\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/localDbCorruption.js\":\"caa43787553fd403\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/localDbRecovery.js\":\"41aa9ec44ade7a9f\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/markdownParser.js\":\"23fc19ec2e39e0e8\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/memoize.js\":\"c74a6f4d27296d4a\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/nameFieldCommit.js\":\"e2011a1f423967b4\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/nameList.js\":\"6e6a44583773f1a9\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/navigation.js\":\"42b32b82d1dc3d02\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/omnilinerNamespace.js\":\"68eef17e589d2312\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/opfsPageScan.js\":\"de2b9144d63083ab\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/panelClearance.js\":\"9d808d552101281b\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/panelHistory.js\":\"b816dea5b16f296e\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/panelLanes.js\":\"2cc6de3db84c6875\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/panelLayoutProjection.js\":\"7904f40beb974edf\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/panelScrollAnchor.js\":\"3446e13b06a30c84\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/panelUrlFlags.js\":\"fd472f579a728ac9\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/platform.js\":\"a2ef17c4000c8d7b\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/pluralize.js\":\"c7df8a7005b8d873\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/propertyCreation.js\":\"a2a09fbffd7422e2\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/propertyNavigation.js\":\"028a708e5453f722\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/propertyValueContext.js\":\"876cdc437d2fdd7e\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/react.js\":\"20a87d723913871a\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/relativeDate.js\":\"9d38be4654e18533\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/relativeTime.js\":\"f43be81a7e8e02be\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/renderScope.js\":\"0046a1e31e605ac1\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/resolvedThenable.js\":\"5693dcef11b6490d\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/routing.js\":\"44f74fcdfbeac9d8\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/safeMode.js\":\"b350ced26aa0ab22\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/scheduleIdle.js\":\"bf609b20f7618e55\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/screenWakeLock.js\":\"6c5528eedd48cec6\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/selection.js\":\"b8c5f619386fb022\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/softKeyboardGrab.js\":\"31a7db015e929729\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/startupTimeline.js\":\"6105a24f09160a2b\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/state.js\":\"2136e1c7545fb437\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/string.js\":\"410f741c425ab724\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/surfaceZoom.js\":\"6b1a439ff155aae5\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/time.js\":\"d3365c32cc52c8ee\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/toast.js\":\"9103206b148cb8c0\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/toggleStore.js\":\"fd0e30a8bef54276\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/untilStopped.js\":\"4adfaab3da3bd7fa\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/userActivity.js\":\"98a2525f4cb2388b\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/viewTransition.js\":\"8ceaace73a8c78a9\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/viewport.js\":\"67dead2b354b1436\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/webLock.js\":\"914186e10278061c\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/workspaceRecovery.js\":\"2f1ac928a526dac1\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/workspaceSnapshotStore.js\":\"2af57f6a14021376\",\"/knowledge-medium/pr-preview/pr-1954/src/vendor/react-compiler-runtime.js\":\"1a5eda76b9869daa\",\"/knowledge-medium/pr-preview/pr-1954/src/vendor/react-dom-client.js\":\"5f5d9c89542b8e8f\",\"/knowledge-medium/pr-preview/pr-1954/src/vendor/react-dom-server-edge.js\":\"5c7b960d41b9621f\",\"/knowledge-medium/pr-preview/pr-1954/src/vendor/react-dom-server.js\":\"df48c8e8d823327a\",\"/knowledge-medium/pr-preview/pr-1954/src/vendor/react-dom-static-edge.js\":\"8a9da8d71e5ac67e\",\"/knowledge-medium/pr-preview/pr-1954/src/vendor/react-dom-static.js\":\"968ecb6bd079edb4\",\"/knowledge-medium/pr-preview/pr-1954/src/vendor/react-dom-test-utils.js\":\"d4ed81d96062db08\",\"/knowledge-medium/pr-preview/pr-1954/src/vendor/react-dom.js\":\"f3fa7e4b30962250\",\"/knowledge-medium/pr-preview/pr-1954/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1954/src/vendor/react-jsx-runtime.js\":\"1d3c39295a9e5e29\",\"/knowledge-medium/pr-preview/pr-1954/src/vendor/react.js\":\"c4284a0632d1d1ee\",\"/knowledge-medium/pr-preview/pr-1954/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1954/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1954/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

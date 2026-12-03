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
		buildId: "100e1b436461-24052eaa",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1954/\":\"3128f1bcdcf6124d\",\"/knowledge-medium/pr-preview/pr-1954/index.html\":\"3128f1bcdcf6124d\",\"/knowledge-medium/pr-preview/pr-1954/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1954/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1954/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1954/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1954/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1954/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1954/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1954/assets/FacadeVFS-TOBNzVtf.js\":\"74543871b9d80fe9\",\"/knowledge-medium/pr-preview/pr-1954/assets/OPFSCoopSyncVFS-B7ifu23w.js\":\"33f5354e00b161be\",\"/knowledge-medium/pr-preview/pr-1954/assets/OPFSWriteAheadVFS-DgXegs9J.js\":\"9448196e214c7236\",\"/knowledge-medium/pr-preview/pr-1954/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1954/assets/wa-sqlite-CuF5IFtC.js\":\"ebed1d7cb89e0ed5\",\"/knowledge-medium/pr-preview/pr-1954/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1954/assets/wa-sqlite-async-C2cD1tST.js\":\"659b6714bd14cbf8\",\"/knowledge-medium/pr-preview/pr-1954/assets/worker-CHexBhsY.js\":\"cdbfe0ec7ed9db3f\",\"/knowledge-medium/pr-preview/pr-1954/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1954/chunks/app-Davg8Y_w.js\":\"da2ddcb40fa9c429\",\"/knowledge-medium/pr-preview/pr-1954/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1954/index.js\":\"ee7f6b2acb23ea30\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1954/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1954/assets/AccessHandlePoolVFS-CVXj_7u_.js\":\"64a619ed426bce47\",\"/knowledge-medium/pr-preview/pr-1954/assets/IDBBatchAtomicVFS-BLI_Xrr0.js\":\"d80ddd61df607915\",\"/knowledge-medium/pr-preview/pr-1954/assets/MemoryVFS-BWmlPnGP.js\":\"4addcd19c43e0b67\",\"/knowledge-medium/pr-preview/pr-1954/assets/SimpleOpfsFileSystem-CiAOpIXB.js\":\"a0eabb7aeaf2570f\",\"/knowledge-medium/pr-preview/pr-1954/assets/mc-wa-sqlite-CTeZvm6n.js\":\"d06deb183d7ffb35\",\"/knowledge-medium/pr-preview/pr-1954/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1954/assets/mc-wa-sqlite-async-CM1CiIX8.js\":\"5c5be968db128a15\",\"/knowledge-medium/pr-preview/pr-1954/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1954/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1954/chunks/AccessHandlePoolVFS-tkRsVWhO.js\":\"b09e2a7b002561ef\",\"/knowledge-medium/pr-preview/pr-1954/chunks/FacadeVFS-ZW7gG8Sv.js\":\"f5b9710748c674fa\",\"/knowledge-medium/pr-preview/pr-1954/chunks/IDBBatchAtomicVFS-CEUVA5TM.js\":\"67af02a4dafc03e1\",\"/knowledge-medium/pr-preview/pr-1954/chunks/MemoryVFS-B60i7RHs.js\":\"72afcca855d28beb\",\"/knowledge-medium/pr-preview/pr-1954/chunks/OPFSCoopSyncVFS-aaXTouF3.js\":\"c3c7bf39e6ca6f50\",\"/knowledge-medium/pr-preview/pr-1954/chunks/OPFSWriteAheadVFS-PRLcNFP1.js\":\"2674e9545d557317\",\"/knowledge-medium/pr-preview/pr-1954/chunks/Preview-CMyxjhd5.js\":\"fb081dcc726825b4\",\"/knowledge-medium/pr-preview/pr-1954/chunks/SimpleOpfsFileSystem-B3Ri9wG6.js\":\"276e02d84c6ea2f1\",\"/knowledge-medium/pr-preview/pr-1954/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1954/chunks/card-D6taT52V.js\":\"257ed8a3b39c1e79\",\"/knowledge-medium/pr-preview/pr-1954/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1954/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1954/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1954/chunks/dist-wRtKbSKS.js\":\"8b968ddd0287a4ef\",\"/knowledge-medium/pr-preview/pr-1954/chunks/freezeExtensionImports-HddPTMp1.js\":\"eefdd0c2c7393ea2\",\"/knowledge-medium/pr-preview/pr-1954/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1954/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1954/chunks/mc-wa-sqlite-BRqkzMnc.js\":\"ac458db723067c83\",\"/knowledge-medium/pr-preview/pr-1954/chunks/mc-wa-sqlite-async-ChggoQGt.js\":\"c7f0a9abb0bbc796\",\"/knowledge-medium/pr-preview/pr-1954/chunks/react-BQwWY6o0.js\":\"25fd6faf7ea0b02a\",\"/knowledge-medium/pr-preview/pr-1954/chunks/react-CTbTctwE.js\":\"4033c51862072340\",\"/knowledge-medium/pr-preview/pr-1954/chunks/react-Cm_Qek-x.js\":\"b5ee16553f454ac1\",\"/knowledge-medium/pr-preview/pr-1954/chunks/react-DjJKgk2Z.js\":\"1c768009dc9e9495\",\"/knowledge-medium/pr-preview/pr-1954/chunks/react-LHrWEKm8.js\":\"691a9115c2dec0f5\",\"/knowledge-medium/pr-preview/pr-1954/chunks/react-P0icqWcB.js\":\"c16c2d6c35c46f13\",\"/knowledge-medium/pr-preview/pr-1954/chunks/react-WaZZn2Mw.js\":\"55444b2fb743c3aa\",\"/knowledge-medium/pr-preview/pr-1954/chunks/react-dnFDV7NJ.js\":\"0399ac85c6cfb192\",\"/knowledge-medium/pr-preview/pr-1954/chunks/react-dom-server-legacy.browser.production-BPt1Sz_I.js\":\"1a56b08dba283a11\",\"/knowledge-medium/pr-preview/pr-1954/chunks/react-dom-server.browser.production-BXoWI2tJ.js\":\"8fe1238a338e5992\",\"/knowledge-medium/pr-preview/pr-1954/chunks/react-dom-server.edge.production-BmkNqoyU.js\":\"ca2179aa4107c4d9\",\"/knowledge-medium/pr-preview/pr-1954/chunks/server.browser-Dqrnw9Zw.js\":\"b3f01ed1b6b69c1a\",\"/knowledge-medium/pr-preview/pr-1954/chunks/textarea-DXHH3O_C.js\":\"7ccc49d1f47051ec\",\"/knowledge-medium/pr-preview/pr-1954/chunks/ui-CdBlrc1f.js\":\"a5c8f3e36b3a4495\",\"/knowledge-medium/pr-preview/pr-1954/chunks/wa-sqlite-async-BxgV1dzV.js\":\"342deb81459367f5\",\"/knowledge-medium/pr-preview/pr-1954/chunks/wa-sqlite-iJEHRyJp.js\":\"7a86eaa25496f713\",\"/knowledge-medium/pr-preview/pr-1954/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1954/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1954/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1954/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1954/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1954/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1954/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1954/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1954/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1954/src/App.js\":\"01802b940bfcdf65\",\"/knowledge-medium/pr-preview/pr-1954/src/appUpdate.js\":\"510439673bf5aaf3\",\"/knowledge-medium/pr-preview/pr-1954/src/appVersion.js\":\"84a91301079fedec\",\"/knowledge-medium/pr-preview/pr-1954/src/bootstrap/initialLayout.js\":\"72666a690b60f6a0\",\"/knowledge-medium/pr-preview/pr-1954/src/bootstrap/openWorkspaceData.js\":\"4c3c05680696a4c1\",\"/knowledge-medium/pr-preview/pr-1954/src/bootstrap/resolveWorkspace.js\":\"c4bd5d4354f07cd6\",\"/knowledge-medium/pr-preview/pr-1954/src/bootstrap/workspaceBootstrap.js\":\"8ef0e5c9f64a7cae\",\"/knowledge-medium/pr-preview/pr-1954/src/components/BlockComponent.js\":\"e9809a44b056a394\",\"/knowledge-medium/pr-preview/pr-1954/src/components/BlockCrumbs.js\":\"0ca0d243f78a43ed\",\"/knowledge-medium/pr-preview/pr-1954/src/components/BlockEditor.js\":\"f678363b568fe426\",\"/knowledge-medium/pr-preview/pr-1954/src/components/BlockLoadingPlaceholder.js\":\"8f7a869802419556\",\"/knowledge-medium/pr-preview/pr-1954/src/components/BlockProperties.js\":\"e79c974c628c5538\",\"/knowledge-medium/pr-preview/pr-1954/src/components/BlockSearchPicker.js\":\"0f8579fa1168b6cf\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ConfirmBulkDeleteDialog.js\":\"f36a50b75bef6936\",\"/knowledge-medium/pr-preview/pr-1954/src/components/DividerHandle.js\":\"e29fefdeab255b2e\",\"/knowledge-medium/pr-preview/pr-1954/src/components/DraftEditor.js\":\"aa2814a05b82e270\",\"/knowledge-medium/pr-preview/pr-1954/src/components/GutterPill.js\":\"abd76fe5f7f6087d\",\"/knowledge-medium/pr-preview/pr-1954/src/components/Header.js\":\"782b29fe84d811ac\",\"/knowledge-medium/pr-preview/pr-1954/src/components/LazyBlockComponent.js\":\"706b4e5b85633da5\",\"/knowledge-medium/pr-preview/pr-1954/src/components/Login.js\":\"6e1d0ff98be85025\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ZoomableSurface.js\":\"020353550e7fe7ed\",\"/knowledge-medium/pr-preview/pr-1954/src/components/editModeKeepalive.js\":\"fc28e288245bcc50\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyDisplay/PropertyDisplayScope.js\":\"3a56667287f77683\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"9621da9549c51f41\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyEditors/RefPropertyEditor.js\":\"8f50a6f5a6f4221b\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyEditors/RefTargetTypePicker.js\":\"1fc9d222808e975b\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyEditors/SelectPropertyEditor.js\":\"c60e385f85a8971a\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyEditors/TypesPropertyEditor.js\":\"e255bba95325da7d\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyEditors/defaults.js\":\"c60576d25f76c5f2\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyEditors/kernelValuePresets.js\":\"349fe37d6fd582bb\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyEditors/selectablePresets.js\":\"20b11aa9bdac38d4\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyEditors/typesPropertyUi.js\":\"269486e6a5ba6ca5\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyPanel/AddPropertyForm.js\":\"2e6a053fe5a4b3a7\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyPanel/PropertyPicker.js\":\"8f742857ab9abdb4\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyPanel/PropertyRow.js\":\"79379dcae8d0e3a8\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyPanel/Rows.js\":\"21fe3f44dfbedb7b\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyPanel/actions.js\":\"56f717cc7496ca50\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyPanel/declarationOnly.js\":\"3294fbf9dc34bb09\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyPanel/layout.js\":\"a49471ec7a506c69\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyPanel/model.js\":\"c1fad3a36da7ee41\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyPanel/shapeUi.js\":\"28900a9921d095d4\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyPanel/shapes.js\":\"ad87a370bc4f1c64\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyPanel/usePropertyEditingActivation.js\":\"d48122393421d9bf\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyPanel/visibility.js\":\"e8b672738a61ccf7\",\"/knowledge-medium/pr-preview/pr-1954/src/components/propertyPanelSections.js\":\"1f547513c8fb3a51\",\"/knowledge-medium/pr-preview/pr-1954/src/components/references/BlockEmbed.js\":\"6b1f8a347a1279ee\",\"/knowledge-medium/pr-preview/pr-1954/src/components/references/BlockLink.js\":\"20a9a341b15bbae6\",\"/knowledge-medium/pr-preview/pr-1954/src/components/references/BlockRef.js\":\"48f59e63e2315d19\",\"/knowledge-medium/pr-preview/pr-1954/src/components/references/CompactReferenceLink.js\":\"ed2c2061f5b580bf\",\"/knowledge-medium/pr-preview/pr-1954/src/components/references/ReferenceLink.js\":\"2e95701ca98190aa\",\"/knowledge-medium/pr-preview/pr-1954/src/components/references/cycleGuard.js\":\"6cc0dde5bd6e3bde\",\"/knowledge-medium/pr-preview/pr-1954/src/components/references/cycleGuardContext.js\":\"952d9f19387cf702\",\"/knowledge-medium/pr-preview/pr-1954/src/components/references/linkInteraction.js\":\"5652d4f03adfbd10\",\"/knowledge-medium/pr-preview/pr-1954/src/components/references/referenceLayout.js\":\"ca1eb3ff22ca2a2b\",\"/knowledge-medium/pr-preview/pr-1954/src/components/references/useBlockRefAncestors.js\":\"d84514d9a304f24d\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/BlockGutter.js\":\"0779cb4bfeda7db0\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/BlockInfoDialog.js\":\"74c67df695a0bbc9\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/BlockReadText.js\":\"8b4f7c516fc49b37\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/BlockTypeBlockRenderer.js\":\"2bab59c9c81c2057\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/BulletHoverCard.js\":\"dadf0c6aa16b5818\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/CodeMirrorContentRenderer.js\":\"510e7c031832586b\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"1e72ddb3727f1f19\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/ColumnResizeHandles.js\":\"069e0a6d6471cc66\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"e9e456a1179f9879\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/DefaultBlockRenderer.js\":\"fe1242b1be451a8e\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/LayoutRenderer.js\":\"3e91bccec649f7a8\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/MarkdownContentRenderer.js\":\"75b4d14b4f480250\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/MissingDataRenderer.js\":\"c60a78d78c2e7106\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/PanelRenderer.js\":\"7af01628509336d0\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/PropertySchemaBlockRenderer.js\":\"1c82c852658f75a1\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/TopLevelRenderer.js\":\"f1f5b17c2e1774e4\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/blockGutterMode.js\":\"29c50d26fc3b7f8d\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/blockTitleText.js\":\"6cce1c75773d1af0\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/fieldCreationKeydown.js\":\"e11ed34c50c9a85f\",\"/knowledge-medium/pr-preview/pr-1954/src/components/renderer/layoutRootContext.js\":\"0726e47800717c59\",\"/knowledge-medium/pr-preview/pr-1954/src/components/typeChip/TypeChip.js\":\"155dac6b41c1da89\",\"/knowledge-medium/pr-preview/pr-1954/src/components/typeChip/chipStyle.js\":\"c478f4b43a481c41\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/anchored-floating.js\":\"e0ed40a0d246d1a4\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/button.js\":\"7ec1d45eb187fb22\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/card.js\":\"1ea2414921c300be\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/checkbox.js\":\"eaacb8b1bc5d56c1\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/collapsible.js\":\"055b34f6eb574770\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/command.js\":\"72ca7e5ead81fdd7\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/context-menu.js\":\"84714506f30355da\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/dialog.js\":\"3c8617d4e3a3c4c8\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/dropdown-menu.js\":\"9c9d51c261830ddf\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/floating-listbox.js\":\"7a8da66f8e848a25\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/index.js\":\"573a791795d07bd9\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/input.js\":\"9a8491f78e117c33\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/kbd.js\":\"659a1646b67bbf5f\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/label.js\":\"ff79a9d025d357a8\",\"/knowledge-medium/pr-preview/pr-1954/src/components/ui/textarea.js\":\"0b39ebc8e568291a\",\"/knowledge-medium/pr-preview/pr-1954/src/components/useEditModeYieldKeepalive.js\":\"e57ca4c8a645a7cc\",\"/knowledge-medium/pr-preview/pr-1954/src/components/util/BootFallback.js\":\"02f998c7c599cb33\",\"/knowledge-medium/pr-preview/pr-1954/src/components/util/FocusedRowLazyMount.js\":\"901c7fa221d67b0b\",\"/knowledge-medium/pr-preview/pr-1954/src/components/util/LazyViewportMount.js\":\"c898aa124d63f9c6\",\"/knowledge-medium/pr-preview/pr-1954/src/components/util/LocalDbCorruptionFallback.js\":\"28a6e23d3f53656b\",\"/knowledge-medium/pr-preview/pr-1954/src/components/util/error.js\":\"d2044023fe6d8be2\",\"/knowledge-medium/pr-preview/pr-1954/src/components/util/lazyMountRegistry.js\":\"8cb24a9d0c8e1909\",\"/knowledge-medium/pr-preview/pr-1954/src/components/util/suspense.js\":\"aabecee947c70403\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/CreateWorkspaceDialog.js\":\"0cb98a9f0476c2a7\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/PendingInvitations.js\":\"323500ce3e7b3669\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/SyncProgress.js\":\"c3aadb2168b00fcf\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/UnlockProgress.js\":\"f51a65fa6bda7d1b\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/WorkspaceKeyGate.js\":\"bb793742590adf91\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/WorkspaceSettingsDialog.js\":\"bc62212ff42832a1\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/WorkspaceSwitcher.js\":\"0024908a8416831f\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/WorkspaceSyncGate.js\":\"c1456a992dbd8392\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/conversion/ConversionFlow.js\":\"b73fa9de7277aa3c\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/conversion/ConversionFlowHost.js\":\"4c6c442638d35e6f\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/conversion/EncryptionSection.js\":\"ddc202d95c6f8ca3\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/conversion/attachmentPrompts.js\":\"c87e35154bd116a3\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/conversion/bundleFolderPrompts.js\":\"8ae9c5e5b38b7219\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/conversion/conversionFlowDeps.js\":\"c6705ebdeb3e51f3\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/conversion/conversionFlowStore.js\":\"bb736cd6f553a9bc\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/conversion/flowUi.js\":\"3331820fdb739af9\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/conversion/useConversionRun.js\":\"54a927dee1fff135\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/keyUi.js\":\"94cdee946abcd288\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/useCloseOnKeyLoss.js\":\"1f8c5f16ce0b9149\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/useCloseOnServerE2ee.js\":\"998b6c0974455ad5\",\"/knowledge-medium/pr-preview/pr-1954/src/components/workspace/workspaceUnlocked.js\":\"4f36df031f2dc925\",\"/knowledge-medium/pr-preview/pr-1954/src/context/backgroundSubtree.js\":\"b02c746a8301ae99\",\"/knowledge-medium/pr-preview/pr-1954/src/context/block.js\":\"27c30a450b4b76bb\",\"/knowledge-medium/pr-preview/pr-1954/src/context/layoutWsContext.js\":\"8de43cc61fb1efba\",\"/knowledge-medium/pr-preview/pr-1954/src/context/propertyDisplay.js\":\"b29c7f62b477271e\",\"/knowledge-medium/pr-preview/pr-1954/src/context/repo.js\":\"a6f11bdcdb2b7555\",\"/knowledge-medium/pr-preview/pr-1954/src/data/aliasClaim.js\":\"b7d912b66c2a2d23\",\"/knowledge-medium/pr-preview/pr-1954/src/data/aliasSeatNamespace.js\":\"57be998588dfba78\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/blockData.js\":\"d3ac84b34c3d5509\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/blockType.js\":\"7eb877e774e66eb0\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/changeScope.js\":\"c3015225edb7f054\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/codecs.js\":\"03170da911cffd0f\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/derivedData.js\":\"c6ea7c5e40511d5e\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/errors.js\":\"c2e6dce34ce75b68\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/events.js\":\"8f16a403fe026dec\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/handle.js\":\"9b912d1c923a98f8\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/index.js\":\"52ec2f13de0e8380\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/mutator.js\":\"465d2fee35e6d84e\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/processor.js\":\"d7d0d86d143654a2\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/propertySchema.js\":\"f0fc4cd635952e3f\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/query.js\":\"5e96a0491b45789d\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/sameTxProcessor.js\":\"460c3e66db36ca30\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/schema.js\":\"9b912d1c923a98f8\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/tx.js\":\"9b912d1c923a98f8\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/typedBlockQuery.js\":\"4588ea46af4e98c8\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/user.js\":\"4111f3db47e75de8\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/valuePresetCore.js\":\"b060971ea80269fb\",\"/knowledge-medium/pr-preview/pr-1954/src/data/api/valuePresets.js\":\"5f8fb7c49d7e0166\",\"/knowledge-medium/pr-preview/pr-1954/src/data/attachmentCleanerIOVerb.js\":\"970374ef25481412\",\"/knowledge-medium/pr-preview/pr-1954/src/data/block.js\":\"9304830fcb53fe63\",\"/knowledge-medium/pr-preview/pr-1954/src/data/blockCache.js\":\"e8163786d5c4340c\",\"/knowledge-medium/pr-preview/pr-1954/src/data/blockId.js\":\"759f1060d4475bb7\",\"/knowledge-medium/pr-preview/pr-1954/src/data/blockLiveness.js\":\"d4c177eaa4b4f5d6\",\"/knowledge-medium/pr-preview/pr-1954/src/data/blockMerge.js\":\"a2651670f338d0ad\",\"/knowledge-medium/pr-preview/pr-1954/src/data/blockSchema.js\":\"046059873c9d6eb6\",\"/knowledge-medium/pr-preview/pr-1954/src/data/blockTypeLookup.js\":\"ebea561ebe966b7b\",\"/knowledge-medium/pr-preview/pr-1954/src/data/blockTypes.js\":\"0791ce36d6a97d9e\",\"/knowledge-medium/pr-preview/pr-1954/src/data/childrenView.js\":\"127e4f41fd699c94\",\"/knowledge-medium/pr-preview/pr-1954/src/data/clientContext.js\":\"10e2a27838c7e623\",\"/knowledge-medium/pr-preview/pr-1954/src/data/dbFileSiblings.js\":\"b12bdb0e8d401c08\",\"/knowledge-medium/pr-preview/pr-1954/src/data/definitionSeeds.js\":\"96a6e204399be869\",\"/knowledge-medium/pr-preview/pr-1954/src/data/derivedIds.js\":\"636153c95005225c\",\"/knowledge-medium/pr-preview/pr-1954/src/data/drawnSubtree.js\":\"7b7dcc1e3c951b18\",\"/knowledge-medium/pr-preview/pr-1954/src/data/facetBridge.js\":\"1adb8e6e826c34ae\",\"/knowledge-medium/pr-preview/pr-1954/src/data/facets.js\":\"8f378160032d6404\",\"/knowledge-medium/pr-preview/pr-1954/src/data/globalState.js\":\"c8408c86073d955f\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/aliasClaimRederiveProcessor.js\":\"4a8ac9cfec747def\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/ancestorBatch.js\":\"93c4a09eee410757\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/blockTypeTypeifyProcessor.js\":\"fc47876db9a03768\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/clientSchema.js\":\"b886ef0819dfc72f\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/commitPipeline.js\":\"78076e5acdf59436\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/devAssertions.js\":\"6e670cde9c895e2c\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/firstSync.js\":\"e5b197a0b4c6cc6f\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/freshInitialLoad.js\":\"b27153bf6aca4c1d\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/graphBackfillClaim.js\":\"89dc0795987499ad\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/handleStore.js\":\"2ddd938e032d6a7c\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/idleMarkerJobs.js\":\"3f30bb627c244d3d\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/initialDownload.js\":\"b6c6d44d4999821c\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/initializeClientDatabase.js\":\"3eb31dc20fa9409a\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/jsonCanonical.js\":\"4b06d6c8d411006f\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/kernelInvalidation.js\":\"4a724a8367fda075\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/kernelProcessors.js\":\"662aacbf25ad12e8\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/kernelQueries.js\":\"04e96223a924a4e4\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/mergeTypeMembershipProcessor.js\":\"410731ce05df8a6e\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/normalizeReferencesProcessor.js\":\"dec6845b14b696cd\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/poolInstrumentation.js\":\"8764f3c9415ac666\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/processorRunner.js\":\"a09b3f98d19dbfe0\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/propertyCellBackfill.js\":\"84bdd5076a7f1b56\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/propertyChildMint.js\":\"c1af523d44389497\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/propertyChildrenProcessor.js\":\"2030576e605bc282\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/propertyDefinitionChangeProcessor.js\":\"292798e2c4dae1f7\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/propertyDefinitionSynthesis.js\":\"8dfde0fdf018ae29\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/propertyKeyScan.js\":\"b58b52e669ea2f43\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/propertySchemaResolution.js\":\"521898f2fe1c1f6d\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/propertyValueEdits.js\":\"1944596ffd8cce5f\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/raiseProtocol.js\":\"793dde15a98855bf\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/readBatch.js\":\"d99362410af1dd9c\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/readerCatchUp.js\":\"8ca226c667547847\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/refProjection.js\":\"26e62922d2f43ce3\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/referenceTargetLookups.js\":\"b42ded2ee6bb6041\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/referenceTargetProcessor.js\":\"32808ef3d06df8f6\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/replayMerge.js\":\"50128f7fafe22e69\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/sqlBinds.js\":\"2879a1466687b92a\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"b0aef5f26585a579\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/syncObserver/arrivalProcessors.js\":\"19709a917efb2f24\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/syncObserver/invalidate.js\":\"48804dbdb45186eb\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/syncObserver/materialize.js\":\"ece40e8c92cab350\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/syncObserver/observer.js\":\"cab92a9f0df76939\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/syncObserver/reconcile.js\":\"cbeef58de415b53d\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/timingMetrics.js\":\"c5378ff61fabfadc\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/treeQueries.js\":\"56a7ffa7180f03ef\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/txEngine.js\":\"8058465770ec1e4d\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/txSnapshots.js\":\"aed6dfe4c769e529\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/typedBlockQuery.js\":\"c0a58572ca4ad04e\",\"/knowledge-medium/pr-preview/pr-1954/src/data/internals/undoManager.js\":\"169c9470667bc2ab\",\"/knowledge-medium/pr-preview/pr-1954/src/data/invalidation.js\":\"5af402596e7875c1\",\"/knowledge-medium/pr-preview/pr-1954/src/data/kernelDataExtension.js\":\"d4a470bf39a2d74e\",\"/knowledge-medium/pr-preview/pr-1954/src/data/kernelPage.js\":\"2f1444366304db3e\",\"/knowledge-medium/pr-preview/pr-1954/src/data/kernelValuePresetCores.js\":\"dfa55c9aba4f3af3\",\"/knowledge-medium/pr-preview/pr-1954/src/data/localDbCorruptionSignal.js\":\"225428a4801da31f\",\"/knowledge-medium/pr-preview/pr-1954/src/data/localDbStorage.js\":\"f7acd80f9f96b61a\",\"/knowledge-medium/pr-preview/pr-1954/src/data/localDbVfs.js\":\"f63c2e154ec2244c\",\"/knowledge-medium/pr-preview/pr-1954/src/data/localSchema.js\":\"bb7e1827eecc779c\",\"/knowledge-medium/pr-preview/pr-1954/src/data/maintenance.js\":\"807bc1a41d89116f\",\"/knowledge-medium/pr-preview/pr-1954/src/data/mergeProperties.js\":\"39c731aa12c15e5d\",\"/knowledge-medium/pr-preview/pr-1954/src/data/metricsConsoleHook.js\":\"13cb63f3f701400c\",\"/knowledge-medium/pr-preview/pr-1954/src/data/migrationsPage.js\":\"45379b907e5a1e29\",\"/knowledge-medium/pr-preview/pr-1954/src/data/mutators.js\":\"c6a0fdc44df6452b\",\"/knowledge-medium/pr-preview/pr-1954/src/data/orderKey.js\":\"3f84073cf0b81636\",\"/knowledge-medium/pr-preview/pr-1954/src/data/orderKeyPlacement.js\":\"49886b04529c581b\",\"/knowledge-medium/pr-preview/pr-1954/src/data/outlineSurface.js\":\"e23e022b98caa02b\",\"/knowledge-medium/pr-preview/pr-1954/src/data/pendingEditorContent.js\":\"0f20e37956952b7d\",\"/knowledge-medium/pr-preview/pr-1954/src/data/pendingUploadsSql.js\":\"4e5608f2caba4a22\",\"/knowledge-medium/pr-preview/pr-1954/src/data/pluginStateExtensions.js\":\"e29550cfc60d8f07\",\"/knowledge-medium/pr-preview/pr-1954/src/data/powerSyncLogger.js\":\"53cdff3b53e817f3\",\"/knowledge-medium/pr-preview/pr-1954/src/data/projectorRuntime.js\":\"2d81cffac5aef2b5\",\"/knowledge-medium/pr-preview/pr-1954/src/data/properties.js\":\"5b5b9da9a9c5d1ba\",\"/knowledge-medium/pr-preview/pr-1954/src/data/propertiesPage.js\":\"1e68eb894be53886\",\"/knowledge-medium/pr-preview/pr-1954/src/data/propertyChildren.js\":\"a5d76962bdda22a1\",\"/knowledge-medium/pr-preview/pr-1954/src/data/propertyDefinitionFanout.js\":\"5c191d78075f3554\",\"/knowledge-medium/pr-preview/pr-1954/src/data/propertyDefinitionMetadata.js\":\"167195c07152f923\",\"/knowledge-medium/pr-preview/pr-1954/src/data/propertyDefinitionRegistry.js\":\"f071eb891b9d854f\",\"/knowledge-medium/pr-preview/pr-1954/src/data/propertyDisplayMode.js\":\"f8fde038c77023c7\",\"/knowledge-medium/pr-preview/pr-1954/src/data/propertyRowCreation.js\":\"0d3afd6c6918fcfc\",\"/knowledge-medium/pr-preview/pr-1954/src/data/propertySchemaCreation.js\":\"47f5babc918dfecd\",\"/knowledge-medium/pr-preview/pr-1954/src/data/propertySeeds.js\":\"4b124f0937b32404\",\"/knowledge-medium/pr-preview/pr-1954/src/data/recentsPage.js\":\"0adbe5d327794f7a\",\"/knowledge-medium/pr-preview/pr-1954/src/data/refTargetComparableProperty.js\":\"de4229832b4c0b85\",\"/knowledge-medium/pr-preview/pr-1954/src/data/referenceBlock.js\":\"3bce5e14799231a1\",\"/knowledge-medium/pr-preview/pr-1954/src/data/rejectedUploads.js\":\"cca3b5a53d6e261e\",\"/knowledge-medium/pr-preview/pr-1954/src/data/releasePowerSyncConnection.js\":\"8964c375da9b0f9e\",\"/knowledge-medium/pr-preview/pr-1954/src/data/repo.js\":\"620c1542a63d8d7e\",\"/knowledge-medium/pr-preview/pr-1954/src/data/repoProvider.js\":\"b221b513cbe8d469\",\"/knowledge-medium/pr-preview/pr-1954/src/data/rowProperty.js\":\"ddb79a60afa724f9\",\"/knowledge-medium/pr-preview/pr-1954/src/data/searchFilter.js\":\"4afec7f765a3c3f4\",\"/knowledge-medium/pr-preview/pr-1954/src/data/seedIdentityLedger.js\":\"299607c70ad8c89c\",\"/knowledge-medium/pr-preview/pr-1954/src/data/stateBlocks.js\":\"6167edda0fb27c42\",\"/knowledge-medium/pr-preview/pr-1954/src/data/structuralEditPolicy.js\":\"e2c13c533d01a27f\",\"/knowledge-medium/pr-preview/pr-1954/src/data/structuralInsert.js\":\"8a3dc7616d6693ef\",\"/knowledge-medium/pr-preview/pr-1954/src/data/subtreeDelete.js\":\"04588331bbe422f4\",\"/knowledge-medium/pr-preview/pr-1954/src/data/syncStreamLock.js\":\"847062f2880dad22\",\"/knowledge-medium/pr-preview/pr-1954/src/data/syncedTableSqlRecognizer.js\":\"2d388dd77093d8c0\",\"/knowledge-medium/pr-preview/pr-1954/src/data/syncedTableWriteGuard.js\":\"6eb79691a9fa2349\",\"/knowledge-medium/pr-preview/pr-1954/src/data/targets.js\":\"c91dcc8e2d88015f\",\"/knowledge-medium/pr-preview/pr-1954/src/data/typeColors.js\":\"f9290767c9d61710\",\"/knowledge-medium/pr-preview/pr-1954/src/data/typeDefinitionMetadata.js\":\"2cf0c0f650273f4a\",\"/knowledge-medium/pr-preview/pr-1954/src/data/typeDefinitionRegistry.js\":\"dbc25727690140e5\",\"/knowledge-medium/pr-preview/pr-1954/src/data/typeExtraction.js\":\"790b488a61f2c704\",\"/knowledge-medium/pr-preview/pr-1954/src/data/typeInitialValues.js\":\"fc2e4ebb36083129\",\"/knowledge-medium/pr-preview/pr-1954/src/data/typePropertyGroups.js\":\"f81ebda3b9b4d9c9\",\"/knowledge-medium/pr-preview/pr-1954/src/data/typeSeeds.js\":\"e01105132308dff5\",\"/knowledge-medium/pr-preview/pr-1954/src/data/typeTagger.js\":\"43e50eb7d7009a4a\",\"/knowledge-medium/pr-preview/pr-1954/src/data/typedRecords.js\":\"044d966a75ec645a\",\"/knowledge-medium/pr-preview/pr-1954/src/data/typesPage.js\":\"61913f84015cfcfc\",\"/knowledge-medium/pr-preview/pr-1954/src/data/userPrefs.js\":\"9a4a080fc836c1e8\",\"/knowledge-medium/pr-preview/pr-1954/src/data/userSchemasService.js\":\"fb7dc809af56844a\",\"/knowledge-medium/pr-preview/pr-1954/src/data/userTypesService.js\":\"ebba0868227fe22d\",\"/knowledge-medium/pr-preview/pr-1954/src/data/valuePresetRegistry.js\":\"c797a7929a51ae59\",\"/knowledge-medium/pr-preview/pr-1954/src/data/visibleChildren.js\":\"ad251cd6fd165513\",\"/knowledge-medium/pr-preview/pr-1954/src/data/workspaceConversion.js\":\"80cb4ad02db48d9b\",\"/knowledge-medium/pr-preview/pr-1954/src/data/workspaceFirstSync.js\":\"39050d2711a90be3\",\"/knowledge-medium/pr-preview/pr-1954/src/data/workspaceIdNamespace.js\":\"7d1e0fac2e0058c8\",\"/knowledge-medium/pr-preview/pr-1954/src/data/workspaceSchema.js\":\"a5c2400dfb7aaebb\",\"/knowledge-medium/pr-preview/pr-1954/src/data/workspaces.js\":\"c1334a5f4ed5fdf7\",\"/knowledge-medium/pr-preview/pr-1954/src/data/writeAheadLog.js\":\"6b6523a824987b82\",\"/knowledge-medium/pr-preview/pr-1954/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1954/src/editor/BlockPasteShellDecorator.js\":\"4aea63f5d9476447\",\"/knowledge-medium/pr-preview/pr-1954/src/editor/atTrigger.js\":\"ee99facf4b5d9a41\",\"/knowledge-medium/pr-preview/pr-1954/src/editor/autocomplete.js\":\"0aa996b10fcdd24e\",\"/knowledge-medium/pr-preview/pr-1954/src/editor/codeMirrorExtensions.js\":\"8d5739f5c31202db\",\"/knowledge-medium/pr-preview/pr-1954/src/editor/contentFlush.js\":\"fadffc119ef565d4\",\"/knowledge-medium/pr-preview/pr-1954/src/editor/defaultInteractions.js\":\"0b435f7f77d03424\",\"/knowledge-medium/pr-preview/pr-1954/src/editor/editSettleSignal.js\":\"a70306ce5a2bba1b\",\"/knowledge-medium/pr-preview/pr-1954/src/editor/insertImage.js\":\"e6367e7e3e37d31e\",\"/knowledge-medium/pr-preview/pr-1954/src/editor/referenceCompletionRange.js\":\"f67acb69fca78c6c\",\"/knowledge-medium/pr-preview/pr-1954/src/editor/referenceTargetTypes.js\":\"0c345d241ebc1fcd\",\"/knowledge-medium/pr-preview/pr-1954/src/editor/syntaxContext.js\":\"e3a9a26447363835\",\"/knowledge-medium/pr-preview/pr-1954/src/editor/triggerMatch.js\":\"61641322452f1962\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/AppRuntimeProvider.js\":\"49e3667bdf436b5a\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/BlockFocusShellDecorator.js\":\"7874a46603f741a1\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/ExtensionRenderBoundary.js\":\"d3f7e18d0a600bf3\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/PanelContentRecovery.js\":\"96c302fcd19af425\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/apiCatalog.js\":\"d49e6d3f46ef3cc6\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/appRuntimeController.js\":\"80e89d886bf55ece\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/approveExtensionHere.js\":\"e224e2c6fceb1119\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/armedCutAppMount.js\":\"6a8abface831169c\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/batchableKeyedStore.js\":\"9d82500a25b943e5\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/blockInteraction.js\":\"c4f6a1fb38bafe72\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/blockSelectionAction.js\":\"d5f7d070244b1c1a\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/buildApprovalRecord.js\":\"3a37cc38fb30e65c\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/compileExtensionModule.js\":\"da9f14e91b2cd90b\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/compiledModuleCache.js\":\"444ce9919ed6de65\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/continuousGestures.js\":\"af118afdc56cadf4\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/core.js\":\"09e4b9acefba630e\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/defaultRenderers.js\":\"98ef798f9c8d073a\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/definitionFanoutAppMount.js\":\"9677998d0d4d91d5\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/dialogAppMount.js\":\"d6ea480609caa335\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/dynamicExtensionSeeds.js\":\"f9bd394b4b20e401\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/dynamicExtensions.js\":\"af5931bca0e8028f\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/exampleExtensions.js\":\"ba95389d770d8fa5\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/extensionApprovalStatus.js\":\"a2242c014be74d4e\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/extensionImportPolicy.js\":\"6350e33870f1258c\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/extensionLoadErrorToast.js\":\"f85794d8ec372e1c\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/extensionLoadErrors.js\":\"8ce323622e64be3e\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/extensionLookup.js\":\"c84403cf11875c17\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/extensionToggles.js\":\"86015188a5e0d4e6\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/extensionUtilitiesCss.js\":\"d3f2880898d5a5d0\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/kernelPageDeletionGuard.js\":\"e28966881587f29c\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/liveRuntime.js\":\"16d2df50f84c7191\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/normalizeExtensionSource.js\":\"1234692e8caf2225\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/openExtensionsSettings.js\":\"ac1b74375c80c484\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/overridesCache.js\":\"02a53353ac732163\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/pluginIds.js\":\"5ad74a772c12be50\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/processorRejectionToast.js\":\"28458c972a85bcd5\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/runtimeActions.js\":\"4cc3fb43a87d5736\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/runtimeContext.js\":\"be1ff96c238c2ce9\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/staticAppExtensions.js\":\"fb3e7616a7f5b9f0\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/staticDataExtensions.js\":\"2251d6fa3f718817\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/toastAppMount.js\":\"866e319589391c04\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/transpileExtension.js\":\"c6426c853a838c66\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/useOverrides.js\":\"af33c854c85557cc\",\"/knowledge-medium/pr-preview/pr-1954/src/extensions/useShortcutSurfaceActivations.js\":\"ff2616fa00589520\",\"/knowledge-medium/pr-preview/pr-1954/src/facets/discoverToggleTree.js\":\"408255bac8f816a2\",\"/knowledge-medium/pr-preview/pr-1954/src/facets/facet.js\":\"d4a9a1c612b94cbd\",\"/knowledge-medium/pr-preview/pr-1954/src/facets/resolveAppRuntime.js\":\"b7394d26953dc44d\",\"/knowledge-medium/pr-preview/pr-1954/src/facets/runtimeEvents.js\":\"4a602f7f2110fb6e\",\"/knowledge-medium/pr-preview/pr-1954/src/facets/togglable.js\":\"65f948501d1ca3c8\",\"/knowledge-medium/pr-preview/pr-1954/src/facets/variantFacet.js\":\"c519adbe044e3e24\",\"/knowledge-medium/pr-preview/pr-1954/src/facets/verbFacet.js\":\"656596c02f117bc3\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/block.js\":\"7237a87284a812dc\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/focusedChild.js\":\"9b87ced78f99d567\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/propertySchemas.js\":\"515a16e4d349b8c2\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/typeRegistry.js\":\"2ede0a0bcbf26ca3\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/useAncestorCrumbs.js\":\"f06a22c5d33dc3e6\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/useAutocompleteListbox.js\":\"ed629e6faa97b106\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/useDebouncedSearch.js\":\"916bd6c8ff8ecbf6\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/useDebouncedValue.js\":\"00303eb4b08cbaf8\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/useFacetValue.js\":\"5c311d994bac8da9\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/useIsFocalRender.js\":\"88b6faec4621970b\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/useIsReadOnly.js\":\"62ae135189299203\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/useMaterializeBacklog.js\":\"95e905c2c0fc4c19\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/useMinuteClock.js\":\"7cd4701043abe984\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/usePanelLayoutProjection.js\":\"4e4b785485eb3abb\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/usePendingInvitations.js\":\"fdb37b6d447dc817\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/useRendererRegistry.js\":\"2ceb14f8fb5ef1ab\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/useRetainedFieldRows.js\":\"5ec28b6d5ceded52\",\"/knowledge-medium/pr-preview/pr-1954/src/hooks/useWorkspaces.js\":\"9c1e2d3af2013e33\",\"/knowledge-medium/pr-preview/pr-1954/src/lib/utils.js\":\"65330ed3e21bf507\",\"/knowledge-medium/pr-preview/pr-1954/src/main.js\":\"e8f3604d50548fdd\",\"/knowledge-medium/pr-preview/pr-1954/src/markdown/MarkdownImage.js\":\"e58f43d925b613ba\",\"/knowledge-medium/pr-preview/pr-1954/src/markdown/blockSeparators.js\":\"48ee09933e272ccb\",\"/knowledge-medium/pr-preview/pr-1954/src/markdown/context.js\":\"553d3efea35bdbef\",\"/knowledge-medium/pr-preview/pr-1954/src/markdown/defaultMarkdownExtension.js\":\"80004db3119abf76\",\"/knowledge-medium/pr-preview/pr-1954/src/markdown/extensions.js\":\"c35b897ea98974b8\",\"/knowledge-medium/pr-preview/pr-1954/src/markdown/renderMarkdownHtml.js\":\"4bb57abe5f9a8cc4\",\"/knowledge-medium/pr-preview/pr-1954/src/minimal-editor.js\":\"a546a34b9f5d450a\",\"/knowledge-medium/pr-preview/pr-1954/src/paste/armedCut.js\":\"f40254ea63b10d94\",\"/knowledge-medium/pr-preview/pr-1954/src/paste/captureMediaVerb.js\":\"2140374d5d9901ed\",\"/knowledge-medium/pr-preview/pr-1954/src/paste/clipboard.js\":\"a65632797150cc36\",\"/knowledge-medium/pr-preview/pr-1954/src/paste/decision.js\":\"38d20f80b0f97f3d\",\"/knowledge-medium/pr-preview/pr-1954/src/paste/operations.js\":\"e16cd33a5c107efd\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/account-header/AccountHeaderItem.js\":\"6c84e8ab8dc6ee89\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/account-header/index.js\":\"39f0c9e50c85ac22\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"dda875b0daf08939\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-dispatch-companion/askAgent.js\":\"2aa0da91a0247ba8\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-dispatch-companion/askedStore.js\":\"aa9f662c99e084c0\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"57fd1f0f5b7dbb14\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-dispatch-companion/chipState.js\":\"8a18edd770326249\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-dispatch-companion/dataExtension.js\":\"5e2877b562c42520\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-dispatch-companion/index.js\":\"052aba832e455f34\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"1bee5ed1ee73a45d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-dispatch-companion/retryAgent.js\":\"eadb8f25544101d1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-dispatch-companion/schema.js\":\"44ba2993f1d8d1cf\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/AgentTokensDialog.js\":\"672a9db6e9c3863f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/BridgePairingDialog.js\":\"10cfdfd34d2e9eb2\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/addMedia.js\":\"7daad5e55e2234cc\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/agentViews/backlinks.js\":\"9b0599cc149e3576\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/agentViews/block.js\":\"bb35d230f5ec1201\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/agentViews/context.js\":\"29e88c1a7d9bc62a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/agentViews/displayIds.js\":\"aabd42df662a12e4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/agentViews/index.js\":\"dac10b0985b5719d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/agentViews/outline.js\":\"23dc34df0ee608d3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/agentViews/properties.js\":\"3392a7a331024bd7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/agentViews/refs.js\":\"bc6e1221666617b5\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"e413b21c0110cfe6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/agentViews/search.js\":\"f3f20761205bf3b9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/agentViews/shared.js\":\"a416d7f7ad5a1690\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"d6abe5440ea196a5\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/agentViews/text.js\":\"7fc6f19335c19640\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/agentWrites.js\":\"34e340b78bbab2b1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/authoringCatalog.js\":\"652aeb06df0a71d6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/blockRefTargets.js\":\"4af1eeaa22089e3a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/bridge.js\":\"3020d127e1ee123c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/bridgeLoop.js\":\"ad1a527c388679a8\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/changeHistory.js\":\"6bd5ddddc9cb7b6b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/commands.js\":\"6e424449c976b8d5\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/commentsCommands.js\":\"81d6378385a685a1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/dataExtension.js\":\"c5caa1df776ea1f5\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/dataModelGuide.js\":\"88483c497116ae47\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/dayPropertyInputs.js\":\"6e144283aad48990\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/describeRuntime.js\":\"0fb5f936db7b5534\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/extensionLint.js\":\"2a880a22eccb7d60\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/grainAudit.js\":\"69949c9248258ca3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/healthCommand.js\":\"80330c02173de25c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/index.js\":\"609efaba1b49121b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/presetIdentity.js\":\"fde184c069a531dd\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"9c2d04e9d689fd0b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/readMedia.js\":\"89c8b1f7e3d0dc42\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/schema.js\":\"8182c0dede6ab870\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/serialization.js\":\"63db5df379939e63\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/targets.js\":\"02f9e8f5bbcf4f69\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/tokens.js\":\"28703054d8a1a94b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/watchEvents.js\":\"ffbbbca707bb5ad4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/workspaceGuard.js\":\"0d75bf6fa128c131\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/agent-runtime/writeCommands.js\":\"ad26deaec6dfcd0f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/alias/AliasCollisionToast.js\":\"6674354eb0e6bdd3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/alias/DuplicateNameBanner.js\":\"3420dcab2607a615\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/alias/collisionMerge.js\":\"7b61fae94f8149a3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/alias/dataExtension.js\":\"65d82af3b2f2bb27\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/alias/index.js\":\"34b65e081d2965bd\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/alias/mergeCollisionAction.js\":\"6eabc9b5cb052ad6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/alias/pageStyling.js\":\"6cc51f257c79eaaf\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/alias/rejectionToast.js\":\"63988b0bf69c331f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/alias/syncProcessor.js\":\"f42455129a04321a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/actions.js\":\"06b8fd02336850be\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/addComment.js\":\"d93e036449146309\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/anchor.js\":\"f8836fba389f13d3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/anchorState.js\":\"9862749d86ef43aa\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/commentCard.js\":\"fa50ae9a8a995a2a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/commentLinks.js\":\"c2a90954884de2ac\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/commentMoveActions.js\":\"4c2c526d5a759a7f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/commentTargetPicker.js\":\"fcae6d3d7f89a952\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/confirmThreadDeletion.js\":\"ef838a56cfaff78a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/container.js\":\"4f32e24b697f8fe9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/dataExtension.js\":\"50f30bf61648a49d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/deleteComment.js\":\"0db6e1f0af440d74\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/highlights.js\":\"369009d17f0cc3b5\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/index.js\":\"59b3076de7faa7cd\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/linkedCommentsPill.js\":\"1854999d640723fd\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/margin.js\":\"f49314831c34294e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/marginAnchorLinks.js\":\"ce547844a8fce7e8\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/marginSchema.js\":\"d9c4b2c60782698e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/newComment.js\":\"3c7b247399a0bdc7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/placement.js\":\"16a5a22ab61e4527\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/queries.js\":\"ea03d25b1a01d71a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/quotePosition.js\":\"8cf72a46652c7f14\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/quotedIn.js\":\"e38ae3d43f8bdce4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/quotedRange.js\":\"645312243b1d875b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/rangeRefs.js\":\"ac50ea0f3890e2ae\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/readHighlights.js\":\"0fe30375cc9163a9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/readSelection.js\":\"1b4396da4836188d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/readSelectionUi.js\":\"7d1d868a8a8a5ec0\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/reanchor.js\":\"a3d00977a2e14419\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/schema.js\":\"844ace51dadef4d9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/scope.js\":\"66398c30c529fbb9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/scopeThreads.js\":\"7eedf16b715185e0\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/splitRetarget.js\":\"d6e6ae518e24b34b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/suggestionCard.js\":\"6ccd5cc669473e62\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/suggestions.js\":\"33972714c692ac56\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/summaries.js\":\"4c623ce7df45c1cc\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/summaryBatch.js\":\"7af65c9a78ae4bab\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/surface.js\":\"149067411a69e362\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/threadNavigation.js\":\"a318b76a5eb4ce20\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/threads.js\":\"ba50ace98e89dfa1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/ui.js\":\"a44607b8e4b30cce\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/annotations/uiStore.js\":\"405c03a2958a2a6c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/app-intents/appIntents.js\":\"2a4993b9fa1e6ad8\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/app-intents/index.js\":\"e0a71f1396ab1aa8\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/app-update-prompt/index.js\":\"d7a660588428f479\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/app-update-prompt/status.js\":\"7e28f5164ab43a8b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"4a929ad68038f79b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/MediaBlockRenderer.js\":\"365a3800337b9e38\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/MediaDownLaneReplicator.js\":\"6bdee97d11e9f5bd\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/MediaUploadReconciler.js\":\"3718d81f476eb2ec\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/assetDownLane.js\":\"4270e470a5327169\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/assetResolver.js\":\"009db19c34becf4e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/assetUpload.js\":\"34552457d6faffd2\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/attachmentCleanerIO.js\":\"65d8c8e82721b245\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/audit/supabaseAuditIO.js\":\"dc68c8ec0504950c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/blobStore.js\":\"72c87ac104cfc294\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/browserMedia.js\":\"0553f9d5f381d711\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/byteStore.js\":\"c25a8df6b68f36bb\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/cleanerIO.js\":\"37cc3cf8dd9a83a6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/cleanupAttachments.js\":\"ec2ca4aaa240ea5d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/dataExtension.js\":\"3e4947984082d281\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/downLane.js\":\"f02f62786caaec3c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/index.js\":\"9a89493cedfad031\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/insertImageContribution.js\":\"5a93c31ea17c119e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/laneArming.js\":\"2182b95918ebf5c4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/laneLock.js\":\"131a3df8dafec08f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/mediaBlock.js\":\"588b2a24e527973b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/mediaCapture.js\":\"df9c8257f3ce6124\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/mediaLanes.js\":\"c3f37027d5b45104\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/mediaViewers.js\":\"018c7e4e638ab7a2\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/mediaViewersFacet.js\":\"4738e1dd223b2acf\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/pasteCapture.js\":\"cce8df3598af0ec0\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/resolver.js\":\"c2d6d4daec0309de\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/retryUploadsAction.js\":\"8a7af342a87b76b5\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/storagePaths.js\":\"b247f499911d98c5\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/uploadDrain.js\":\"d777a9effc3c26fc\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/uploadLaneStatus.js\":\"4d5dd23794990ddd\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/uploadReconcile.js\":\"ea552e9b83b191f3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/uploadRecovery.js\":\"4fc166d28e7288d6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/uploadStore.js\":\"a1b5d577b414b4a0\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/attachments/useAssetObjectUrl.js\":\"65cb18b8b4997768\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"08c47ce33c3adc78\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks-view/BacklinksViewSection.js\":\"f2407364f2f0926b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks-view/facet.js\":\"47f3e4a4bd9a9fea\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks-view/index.js\":\"dcce2efeaf943f90\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks-view/prop.js\":\"fe59e2e33e01ed80\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/BacklinkFilters.js\":\"d8e982a8697c9165\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"5c7401b9fe03bdd7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/BlockEntry.js\":\"9116476b404f89cf\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/LinkedReferences.js\":\"77f874183237eab4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"01dd00c998ddc70e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/dailyNoteDefaults.js\":\"93a0eba168704fda\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/dataExtension.js\":\"66e5ee13181a40d7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/edgeExclusions.js\":\"22c5909f770303dd\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/filterProperty.js\":\"09ce818335994895\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/index.js\":\"224332edba071180\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"9f23dbb4395dffb9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/inline-counts/applies.js\":\"ed62db49837b827f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/inline-counts/countQuery.js\":\"76afe7c828e8966c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/inline-counts/expansionStore.js\":\"5096317d6bf43717\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/inline-counts/index.js\":\"dd27cf81f87e1f0b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"7a65412481111922\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/presentationInvalidation.js\":\"5d31e7824af82969\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/propertyEditorOverride.js\":\"277e5cb9fde0aec5\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/propertyFilter.js\":\"3e734f1e8deb05ab\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/query.js\":\"ea9bed24f88c4953\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/resolveFilter.js\":\"f270743e8ecca750\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/sourceBatch.js\":\"ff9043de6e64390b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/sources.js\":\"0f2fe7d38ac52116\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/useBacklinks.js\":\"45f801e027efd431\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"2ae160d04c94b9b8\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/birthday/BirthdayCelebration.js\":\"dbb570df2bda3101\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/birthday/BirthdayOverlay.js\":\"37b356f1b7ff43ca\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/birthday/gate.js\":\"38d7476268da424e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/birthday/index.js\":\"b83dbce983f3cebd\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/birthday/wolfTheme.js\":\"6cbc5977fc21fc93\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-drag/BlockDragLayer.js\":\"52c6feade4e7d789\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-drag/dragController.js\":\"ff33dbdde847e9a5\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-drag/dropTarget.js\":\"a63d0de8b253e1ea\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-drag/index.js\":\"78ddccf43877a006\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-drag/projection.js\":\"629cc726b4523939\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-info/BlockMetaCard.js\":\"69faf1948a0a3c5b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-info/index.js\":\"ce3170e0ff0b26e1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-tagging/AddTagDialog.js\":\"93b361c14cb08d90\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"9c96c2654485d4b4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-tagging/TagNameIssueHint.js\":\"c322b6b543fb31b1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-tagging/addTagAction.js\":\"ae6b198c4e92c6c8\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-tagging/appendTag.js\":\"97133ee26367b1a1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-tagging/config.js\":\"755ac18076ef6d3a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-tagging/dataExtension.js\":\"07577693824733b8\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-tagging/index.js\":\"6118598b3d757c99\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/block-tagging/propertyEditorOverride.js\":\"7c79203397471cd9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/breadcrumbs/BreadcrumbList.js\":\"b202d1d21549e067\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"3168ffed80b091a3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/breadcrumbs/Breadcrumbs.js\":\"71fb007a751c9824\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"056757621306e486\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"bfe054890e7df59b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/breadcrumbs/index.js\":\"3412d801ed654fb4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"455732b8dc748b01\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/character-counter/CharacterCountItem.js\":\"68eb9c2a003f94e4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/character-counter/ProfilePropertyEditor.js\":\"83018bca08db92ea\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/character-counter/actions.js\":\"0d43ada4326057dd\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/character-counter/blockType.js\":\"18dfcb43488a6f37\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/character-counter/charCount.js\":\"5919ca3afddbccbb\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/character-counter/dataExtension.js\":\"7350aef088adaae3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/character-counter/index.js\":\"599fa8d19ce41222\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/character-counter/profiles.js\":\"099234193aeb0cb1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/character-counter/properties.js\":\"94b46a745a8dd8a6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/character-counter/subtree.js\":\"13c3d827343e051e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/character-counter/textCounts.js\":\"33650bc3d141c23e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/colemak-keybindings/index.js\":\"cc408e69a4a97852\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/command-palette/CommandPalette.js\":\"c9b3e5035bbad7d2\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/command-palette/HeaderItem.js\":\"7aeec6a350d2da05\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/command-palette/context.js\":\"d02f259ff06cb86a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/command-palette/index.js\":\"1582ec4266089f15\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/command-palette/selection.js\":\"6ddb7d18f98638c0\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/command-palette/toggleStore.js\":\"37da98c6bf9ca520\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/command-palette/useCommandPaletteActions.js\":\"2c2a6ab932f67c97\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/contributors/ContributorBadges.js\":\"919e799e0323c3f8\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/contributors/ProfilePicture.js\":\"ee1d1d5080823bd6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/contributors/author.js\":\"6f4deb9db7cb6601\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/contributors/codeMirrorExtensions.js\":\"b271d38b6f417977\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/contributors/dataExtension.js\":\"9e00bbfa5e25183c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/contributors/index.js\":\"77cd1c507dc7ae6b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/contributors/mentionAutocomplete.js\":\"3c51a70e51662e5e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/contributors/processor.js\":\"1b0490ccffb570b9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/contributors/profiles.js\":\"9b4aad8552cff2fe\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/contributors/queries.js\":\"3285166f956e41a4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/contributors/schema.js\":\"ec181141c2782f01\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/contributors/useCommentAuthor.js\":\"f18b4209369d3ca3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"b2ef7ac7e19d46f8\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/cursor-follows-scroll/followOrigin.js\":\"15f9b2f9d042064f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/cursor-follows-scroll/index.js\":\"f8f66d7d01458da3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"2982b319dd82a10f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"5547f1fc89616f3f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/CalendarGrid.js\":\"c6d8946eaedc796c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/DailyNotePicker.js\":\"4e9e8c22aab2c956\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"6342c88a0dbc4152\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/DateNavDecorator.js\":\"f5ae0e4d38434f98\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/DateScrubOverlay.js\":\"183df273d136211d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/DayPropertyControl.js\":\"f4edbb523203ac80\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/DayValueReferenceControl.js\":\"feb8d5d03771e143\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/HeaderItem.js\":\"2f3cfc85d230910f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/ReschedulePicker.js\":\"cb98f83eef9c16c0\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/SpreadDatesDialog.js\":\"53659440880da27e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/actions.js\":\"da97750eeee4fd93\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/blockDateAdapter.js\":\"26d747f40e980d52\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/calendar.js\":\"8c8dca34f151fada\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/dailyNotes.js\":\"dd9b8dba93dd26fe\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/dataExtension.js\":\"fb4f4754af01d76c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/dateScrubActions.js\":\"d592bb78a32ecdb0\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/dateScrubGesture.js\":\"de0de661e8b068d5\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/dateScrubGestureActions.js\":\"f3cbf69a22f510ad\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/dateScrubRecognizer.js\":\"98124a33206798af\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/dayProperty.js\":\"df15bef6ded41aa0\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"c2e27277e573ea1d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/deletionGuard.js\":\"890eebe93e12b012\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/dueQuery.js\":\"dd1b314c1753c96a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/index.js\":\"ca98eed67ecf5cd8\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/landing.js\":\"c8a335810c9455e9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/localSchema.js\":\"48fdc2d8513b704a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/referenceDateAdapter.js\":\"5c0136f4368be1e6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/rescheduleAction.js\":\"32336ce422872f40\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/schema.js\":\"68ef18359752c1c6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/spreadBlockDates.js\":\"b6333436f6ab197a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/spreadDatesAction.js\":\"96cd511af237cf19\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/today.js\":\"024667bd6cf97b7f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"ac407e19e153e1ec\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"94519b562cb1c473\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/data-integrity/audit.js\":\"3d7c495bac855c41\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/data-integrity/auditAction.js\":\"876ebc11919be608\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/data-integrity/auditRanges.js\":\"c0846c17ade43da7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/data-integrity/diagnosticsSource.js\":\"c9a5e44336c367d6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/data-integrity/divergenceScan.js\":\"95d603a2c0307346\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/data-integrity/index.js\":\"64a9f074a011c39f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/data-integrity/propertyChildrenChecks.js\":\"b8878c6bb51658a3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/data-integrity/referencesMirror.js\":\"885135974135bd7f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/data-integrity/rowJson.js\":\"0f242a0182170554\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/data-integrity/schedule.js\":\"f276c83fd69846f1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/data-integrity/store.js\":\"77b55ab4eb4c82a1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-maintenance/action.js\":\"c9b4835b3d40ab07\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-maintenance/index.js\":\"769a44ca094c0000\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-maintenance/plugin.js\":\"a4319a265ecc798e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"aae79c298f809f35\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-mirror/actions.js\":\"1e378b48c97d5c16\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-mirror/changeMarker.js\":\"fe5c44a93b0c3239\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-mirror/diagnostics.js\":\"71bc03ad70a7716c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-mirror/fileSystemAccess.js\":\"8aaf860e96bfcc81\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-mirror/filenames.js\":\"b6425fd62963d5ba\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-mirror/index.js\":\"34e6affb643a2eab\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-mirror/mirror.js\":\"0d92d237bdb8599e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-mirror/runLock.js\":\"70a52d912280db09\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-mirror/runtimeHealth.js\":\"e77f2e9164bea0e8\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-mirror/schedule.js\":\"d9cb767f4eaf5c5d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/db-mirror/store.js\":\"2e57d230e8c7bb4f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/default-themes/index.js\":\"c0d3790c0818ead6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/default-themes/themes.js\":\"f009705c39118cbf\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/diagnostics/facet.js\":\"876caba514065d47\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/diagnostics/useDiagnostics.js\":\"64334007e44cfed9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extension-prompts/dismissals.js\":\"5a30bf2fca37bb02\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extension-prompts/index.js\":\"c874bdf6a94224fa\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extension-prompts/status.js\":\"5203db6238612d23\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extension-prompts/store.js\":\"b4a83f09181cedc5\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"2cc0a372a7a01f86\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extensions-settings/ExtensionsSettings.js\":\"41fddee867a9353e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extensions-settings/actions.js\":\"dbf9772fde1ea016\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extensions-settings/config.js\":\"47b48d23034cddbc\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extensions-settings/dataExtension.js\":\"014c81e45cd4fdb2\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extensions-settings/effect.js\":\"8fccc5d7ce1b8f40\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extensions-settings/index.js\":\"b9a4c84c089823ca\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extensions-settings/propertyEditorOverride.js\":\"bf7b6835341e3544\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extensions-settings/useToggleTree.js\":\"78a0de6e758ea7c8\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extract-type/ExtractTypeDialog.js\":\"38b12b3bb311c7b8\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"8283fb2b75c37ff0\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extract-type/PropertyShapePicker.js\":\"1e5db02eeabc7bce\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extract-type/action.js\":\"815e3b5dc2f4cce6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/extract-type/index.js\":\"085907130717f4c1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/find-replace/FindReplaceDialog.js\":\"cf5f63d77d62ac25\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/find-replace/HeaderItem.js\":\"fdf01b57c9c99348\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/find-replace/dataExtension.js\":\"270b0a85782f93bc\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/find-replace/index.js\":\"7db0e10493986385\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/find-replace/search.js\":\"8e7f43d709c0cbbe\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/find-replace/toggleStore.js\":\"16075c81301f5e4a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/LocationPropertyEditor.js\":\"79b7f194c255d9f7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/MapView.js\":\"b773d8eeb539002e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/blockTypes.js\":\"fabd8f6720290f5f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/codeMirrorExtensions.js\":\"6d5831a5468958ef\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/createOrFindPlace.js\":\"2cad6bf98b86fc9f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/currentLocation.js\":\"5b46a8369fb04afa\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/dataExtension.js\":\"d7f68f8d01cf4c28\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/geoContentDecorator.js\":\"b8c1398e0c357a5e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/googlePlacesClient.js\":\"2b98357173c6413c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/index.js\":\"5a4bb2e8c34bbc84\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/locationsPage.js\":\"90307de178e2b6d0\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/mapViewport.js\":\"eb1f34600e05d6fc\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/pickCurrentLocation.js\":\"5a323816d6127d07\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/placeAutocomplete.js\":\"56205d7fb0896b1a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/placeNameCollision.js\":\"29e2b79dd35dce3d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/properties.js\":\"a5686185546d5f22\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/propertyEditorOverrides.js\":\"7db2994b1059d513\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/query.js\":\"9839e5dbeff35cd7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/geo/usePlaceSearch.js\":\"a527c5809644cc54\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"144b11f3292530e3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"82a06535782eb903\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"f5cbe7e8d7d0a439\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/grouped-backlinks/config.js\":\"7bfdfeec92a8a6a6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/grouped-backlinks/dataExtension.js\":\"499d435253d8b874\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/grouped-backlinks/facet.js\":\"a097847be0506f35\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/grouped-backlinks/grouping.js\":\"7cf9d874fd99885a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/grouped-backlinks/index.js\":\"acb9ab8b1ef281f4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"0e894ddc713f2883\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/grouped-backlinks/query.js\":\"cc6168cfa05d730a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/grouped-backlinks/resolveConfig.js\":\"f327b009823eaecc\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"dfe30a3fbf9c706f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"0851ef1dbf390c98\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/html-document/HtmlDocumentContent.js\":\"dc90ad315bd181f9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/html-document/HtmlFrame.js\":\"339accbacc3ce068\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/html-document/actions.js\":\"c1c7e7123cecd0d6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/html-document/blockType.js\":\"c98116e4088f13c9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/html-document/confirmRunScripts.js\":\"0bba382c219bf07a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/html-document/dataExtension.js\":\"93d06d3709b79cbb\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/html-document/frameAnnotations.js\":\"d88ec5048e29399f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/html-document/frameDocument.js\":\"c5289e121d7d6786\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/html-document/frameTheme.js\":\"6bdf406ddbf69237\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/html-document/index.js\":\"bd563cda85510bdb\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/html-document/scriptConsent.js\":\"adf41a73683befd4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/html-document/sourceMap.js\":\"d903a26e80b5a2d4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/html-document/useDocumentScripts.js\":\"403ddf354547172f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/interaction-metrics/index.js\":\"744ca82f68fc78a9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/interaction-metrics/record.js\":\"43716e227e5453e7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/interaction-metrics/recordStore.js\":\"e7906db9370a8d79\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/interaction-metrics/responsiveness.js\":\"f5aa9e864598c0b1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/interaction-metrics/schedule.js\":\"4f6a42b4ab2a10a2\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/interaction-metrics/sessionContext.js\":\"b8d36bc2e66bbad3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"2ba19292ad42b957\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"b1be33f3b589c1f9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/keybindings-settings/actions.js\":\"374cf51a59ea71ce\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/keybindings-settings/config.js\":\"26b562d22faaa202\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/keybindings-settings/dataExtension.js\":\"fea2fb24b0e2729c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/keybindings-settings/effect.js\":\"265b37ff56f6d42d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/keybindings-settings/index.js\":\"06451a36557e57cd\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/keybindings-settings/keyCapture.js\":\"4db797f9fa7d808a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/keybindings-settings/overrideStore.js\":\"bebf255b41cac13e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"2c5198ad0197bea7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/left-sidebar/HeaderItem.js\":\"1c1b292f80ca34ac\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/left-sidebar/LeftSidebar.js\":\"957d9846bf40ed70\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/left-sidebar/actions.js\":\"804308ed8ed0db24\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/left-sidebar/facet.js\":\"39cc1f9603164c26\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/left-sidebar/index.js\":\"89f564caee2f86b6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/left-sidebar/shortcuts.js\":\"f8b3326bb6a3bc61\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/left-sidebar/toggleStore.js\":\"34d715d3c176d701\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/merge-blocks/MergePicker.js\":\"529e5361ac0d2ef1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/merge-blocks/index.js\":\"6b5ff9af04e7b185\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/merge-blocks/mergeAction.js\":\"f42886227c2fc33c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/merge-blocks/strategy.js\":\"69bffd653ec68bf7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/mobile-bottom-nav/Button.js\":\"e7052577bca3fc1a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"4ade89af0c566423\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/mobile-bottom-nav/defaultItems.js\":\"4c919f62df9ed744\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/mobile-bottom-nav/facet.js\":\"1898baae591eece3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/mobile-bottom-nav/index.js\":\"1c7d52be8e8acc81\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"1ed4a6eeef3fc3d9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/mobile-keyboard-toolbar/actions.js\":\"1fdb1e832520394a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"e4654e5de81a48aa\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/mobile-keyboard-toolbar/facet.js\":\"cd6bb6d2b969af34\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/mobile-keyboard-toolbar/index.js\":\"06ce492e0b22c636\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/move-blocks/MoveDestinationPicker.js\":\"94f7d5b0549f6949\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/move-blocks/blockSubtreeMembership.js\":\"11567cf8543a1572\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/move-blocks/contextMenuItem.js\":\"b84c7c440591ee5b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/move-blocks/index.js\":\"a4b9df33b7728305\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/move-blocks/moveAction.js\":\"53290178cbb21590\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/move-blocks/moveBlocks.js\":\"04cf95ab85c5d297\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/move-blocks/selectionAfterMove.js\":\"2c142a669121d145\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/onboarding/TutorialBanner.js\":\"75ac6ef9b3f741eb\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/onboarding/action.js\":\"6c19ffd50f775144\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/onboarding/bannerDismissal.js\":\"26a71dde85c4c0bc\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/onboarding/documents/cheatSheet.js\":\"50b6e60032a5848f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/onboarding/index.js\":\"77359e8e359ae772\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/onboarding/keys.js\":\"c9738fe0e216ae82\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/onboarding/landing.js\":\"85bfb29692103465\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/onboarding/outline.js\":\"31a116bf50f750ff\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/onboarding/seed.js\":\"2bfdb30e8e8edf19\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/perf-monitor/PerfTrendDialog.js\":\"a50a59d619c6045d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/perf-monitor/analyze.js\":\"d778ba89fb890d72\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/perf-monitor/diagnosticsSource.js\":\"8e959dc0565c7363\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/perf-monitor/index.js\":\"88b613ac6f6dd16f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/perf-monitor/load.js\":\"83f999fc36f6ec6c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/perf-monitor/monitorRun.js\":\"ee0aa19e83829486\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/perf-monitor/schedule.js\":\"fb0de347c6ef01ee\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/perf-monitor/series.js\":\"cde19a2f68ebaae6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/perf-monitor/store.js\":\"53a2d520b57f3091\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/perf-monitor/trendAction.js\":\"19a6880be5a6353a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/perf-monitor/verdict.js\":\"42b274035ab5a0d6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/plain-outliner/clickToEditAction.js\":\"19b1fe7653736072\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/plain-outliner/index.js\":\"8dff3483df081b55\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/plain-outliner/interactions.js\":\"28b73ca4200984ea\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"7e8f3bf3489e14c2\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/properties-migration/MigrationGate.js\":\"ccff9042537c2ad3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/properties-migration/MigrationGateDialog.js\":\"2469175e5efa03d1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/properties-migration/action.js\":\"1e0c4ebab55821bb\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/properties-migration/index.js\":\"6e63da09d25a3185\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/properties-migration/localRunMessage.js\":\"4043dc8efa786865\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/properties-migration/plugin.js\":\"2ea6c7e3c3a87584\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/properties-migration/progressReport.js\":\"d6b2e263547514a4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/properties-migration/sweepProgress.js\":\"071bf410844597f6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/property-rows/FieldRowRenderer.js\":\"e5c7114de7d37e17\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/property-rows/ValueRowRenderer.js\":\"27b6127749e1c385\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/property-rows/actions.js\":\"93fe0e9df1b41e0d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/property-rows/autocomplete.js\":\"5bdea0ce858b22d1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/property-rows/fieldRow.js\":\"165b9073bd650a9f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/property-rows/index.js\":\"7ec599691f0331d4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/property-rows/referenceWarning.js\":\"40119723bd139ebb\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/property-rows/valueAutocomplete.js\":\"253de18c5461b9a2\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/property-rows/valueSchema.js\":\"8ddb6e8999c56d5a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/quick-find/HeaderItem.js\":\"ea95f1e3cd17f522\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/quick-find/QuickFind.js\":\"41c85954b2fec048\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/quick-find/index.js\":\"7aa0e509ddebc3be\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/quick-find/recents.js\":\"0d43fcf1e461174f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/quick-find/resultItems.js\":\"4650829329363622\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/quick-find/selection.js\":\"0777414b9c4cfbd6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/quick-find/toggleStore.js\":\"fb4e1121e118e671\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/recents/HeaderItem.js\":\"0f86667cf4ef2a6e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/recents/RecentsPageBlockRenderer.js\":\"51a80c9dff602a24\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/recents/grouping.js\":\"81a8df7c45ac9d0a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/recents/index.js\":\"01cf930e82216b6b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/recents/target.js\":\"9d797a0ac09b847e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/codeMirrorExtensions.js\":\"c6a3c8c360e23fa4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/contentPrefill.js\":\"42279d5ce8bd8522\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/dataExtension.js\":\"b8769d1e4e54fab9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/index.js\":\"49bdc3ed18b30840\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"9692e5e1ac50b509\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/invalidation.js\":\"f066a12cf78a0c68\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/localSchema.js\":\"389cc42caba16049\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/markdown/blockrefs/index.js\":\"647e2ed2a670ccbc\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"1086d380d76455ab\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/markdown/index.js\":\"61eceb068f7d0f64\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/markdown/referenceNode.js\":\"347edcf594555b4b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/markdown/remark-reference-occurrences.js\":\"6d4110ffd30acd62\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"19f541e9ecb34f62\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/markdown/wikilinks/index.js\":\"78e0a0e234154aef\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"dc2db5ac15a42cdc\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"9e448d211c0e5e62\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/mergeRetargetProcessor.js\":\"7968909cb67fd2ac\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/parseFence.js\":\"43cc737bf68f3e27\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/referenceParser.js\":\"bed2ae7374740fe5\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/referenceProjection.js\":\"48c06cea0b047a91\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/referencesProcessor.js\":\"b589ed3639ed27c4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/renameProcessor.js\":\"380a29da0fc04120\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/references/spanReplacement.js\":\"1c0b748771b4d877\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/rich-paste/htmlToOutline.js\":\"c135187b46157bb7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/rich-paste/index.js\":\"b4042daa346a490d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/rich-paste/normalizeClipboardDom.js\":\"449dbbe4d4632240\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/rich-paste/pasteDecision.js\":\"6ef088b51e8d2730\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/action.js\":\"deece3d02637a179\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/blockIds.js\":\"de9d033689b8f35a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/content.js\":\"fb60308c7364a177\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/effect.js\":\"bb222b997b0109e6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/ids.js\":\"b9a446b05e298885\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/import.js\":\"40a1e64f9e04631d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/index.js\":\"8cb5f29bb56862f3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/plan.js\":\"13affe98c90e40e6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/plugin.js\":\"f9c8b47204978d78\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/promotion.js\":\"6df691db44d8041e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/properties.js\":\"d03b1d13489b177e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/references.js\":\"642e3574ff9b900e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/report.js\":\"00da2c70154aa376\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/roamMemo.js\":\"8cacde7e1ead95a6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/runtime.js\":\"0ecf4959e0bcb41b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/schemaReconciliation.js\":\"eccad828888dde06\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/srsMarkers.js\":\"1fab9b3d000d791e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/todo.js\":\"567c3beb80e7eb86\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/typeCandidates.js\":\"7fd916e458d168f9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/roam-import/types.js\":\"35a10f8b13d9ecf1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/search-health/index.js\":\"a85b09229b2da2d3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/search-health/store.js\":\"431825ed5f5fa2af\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/shortcut-help/HeaderItem.js\":\"75107c8ab30016f8\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"df64a5e22ca67944\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/shortcut-help/index.js\":\"e141d7bb8f04c406\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/shortcut-help/model.js\":\"b25c5783749aa47a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/shortcut-help/toggleStore.js\":\"82e737619f7d8be4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/shortcut-help/useKeyInspector.js\":\"3a608ba62c2badd8\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"465d39de8b6c7ee7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/spatial-navigation/ShellDecorator.js\":\"50eecc94d5c38d9a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/spatial-navigation/actions.js\":\"529ca1dc849f70cb\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/spatial-navigation/exclusionsFacet.js\":\"fcc6e74e10294c8a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/spatial-navigation/index.js\":\"1962788a8d7820bd\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/spatial-navigation/shell.js\":\"a0273ef358bc4196\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/spatial-navigation/surface.js\":\"e5b629f06f61f74a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/spatial-navigation/walker.js\":\"157d1091436539fd\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-rescheduling/RescheduleToast.js\":\"c53593ca65c255c0\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-rescheduling/dataExtension.js\":\"458fac0f1f262cb3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-rescheduling/index.js\":\"2d8e22ca5d9f7613\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-rescheduling/indicator.js\":\"104b09091a7c941a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-rescheduling/moveSrsState.js\":\"b14ab5fff3ec042a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"74578e60ce830f6a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-rescheduling/scheduler.js\":\"e4e2173abe6c8e88\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-rescheduling/schema.js\":\"54e7d73d9f5a0387\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"a603bba87b31b839\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-rescheduling/srsClipboard.js\":\"bfae76b4b70671b0\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"1ca4b77741cf31a1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/DailyNoteReviewHint.js\":\"c0a48bfb2f2c9906\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/DeckPicker.js\":\"9aad5f3dd33eec22\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/ReviewControls.js\":\"bb4e2aeafeb54ce9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/ReviewDeckRenderer.js\":\"f55446e370381d1b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/ReviewSession.js\":\"049d5fc24e8f3a07\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/actions.js\":\"25525b00f9e2bfe9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/archive.js\":\"83fffdcb93da59ca\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/dataExtension.js\":\"d7f8315455a2022e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/deck.js\":\"9d7b1f7b5cf7d4f6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/dueQuery.js\":\"d4d56809591340ac\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/gradeDecision.js\":\"5df285c08307279a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/index.js\":\"f53cca499238642e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/keyHints.js\":\"2d87e4b24a0b14f2\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/reviewCardLayout.js\":\"2afd6ea3eba4eafd\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/reviewProgress.js\":\"92bbd75689ee1ae1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/schema.js\":\"c4883f466ccaa729\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/srs-review/useDueCards.js\":\"6f2f211263e89fce\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/startup-metrics/index.js\":\"9860f1a1b48a5603\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/startup-metrics/record.js\":\"9ceddd0fabbbacf7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/storage-persistence/index.js\":\"ff4b040fe084aabe\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/storage-persistence/persistenceStatus.js\":\"ecef30c39f823781\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/storage-persistence/requestAction.js\":\"213fd6aa880e1780\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/supertags/TypeChipsDecorator.js\":\"a003d7844c55ad30\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/supertags/codeMirrorExtensions.js\":\"c69005a1a47dcc47\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/supertags/index.js\":\"56bd1165629eb490\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/supertags/typeAutocomplete.js\":\"68f69e26dc440d19\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"86238c06ddf3297e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/swipe-quick-actions/actions.js\":\"8ff10e592090f931\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/swipe-quick-actions/anchor.js\":\"4962c96806803c68\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/swipe-quick-actions/events.js\":\"bc6ac0a120295b2c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/swipe-quick-actions/gestureActions.js\":\"b195bf062613afbc\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/swipe-quick-actions/index.js\":\"2640f465b3d3febe\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"76d18ce86943752e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/sync-metrics/collect.js\":\"64854ec65cc8100e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/sync-metrics/index.js\":\"3c03503e0fd2437f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/sync-metrics/record.js\":\"9e0c8588264cf7f4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/system-status/RejectionDialog.js\":\"4a87b98e37cc4a75\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/system-status/SystemStatusHeaderItem.js\":\"c8cd496279ef2a31\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/system-status/index.js\":\"354654f4cbaae21d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/system-status/model.js\":\"99115e46f3ed1da9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/system-status/queueCounts.js\":\"10f05f943067a1bb\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/system-status/rejectedHelpers.js\":\"a63e6485af7627f2\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/system-status/rematerializeAction.js\":\"ff89e94ed4b07e53\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/system-status/useHysteresis.js\":\"40b31aa405aa4b36\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/ColumnHeaders.js\":\"71ac5abe4a09e260\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/QueryUi.js\":\"ef812e40e28705f4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/TableLayout.js\":\"593e6386af2c71b0\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/actions.js\":\"d0098ecfc1a8dbe2\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/cellEdits.js\":\"10612cd3df7f04e4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/childrenViews.js\":\"2f2965987701f3e5\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/columns.js\":\"2001c39246b77daf\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/controller.js\":\"fa2b5258d73b8803\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/convert.js\":\"c1c4bceb6e308ac2\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/dataExtension.js\":\"5bd302121c4432e8\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/index.js\":\"b0ef04dce813ff51\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/keys.js\":\"914240a55f82dcc2\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/model.js\":\"9700669b438c2fd3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/query/QueryText.js\":\"70ad661680c8cca9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/query/backfill.js\":\"fd38724a62848045\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/query/completion.js\":\"6c30d81c4c88d24f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/query/format.js\":\"914c17a6d36bb0c6\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/query/parse.js\":\"75f6a6521dc3837e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/query/queryValue.js\":\"15a0e652a3859d08\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/query/registrations.js\":\"d212f1522f76b79b\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/query/source.js\":\"aace8141c80a1bf4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/registry.js\":\"01375db11567f5d9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/rowGutter.js\":\"b617d8f76ea516ac\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/rowVerbs.js\":\"1006d25aa781935f\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/schema.js\":\"45386897b14a209c\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/tables/sort.js\":\"01e14d0b0d2b8ce4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/theme-toggle/effect.js\":\"0c046f04e1683491\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/theme-toggle/index.js\":\"016bf0f7881798c9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/theme-toggle/theme.js\":\"7a15ab92b323623d\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/todo/actions.js\":\"20f9a72b4605daa0\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/todo/dataExtension.js\":\"e6c4653708db57f1\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/todo/index.js\":\"e0c41d79d347b4ff\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/todo/schema.js\":\"456b2d49daaabe28\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/touch-selection/TouchSelectionLayer.js\":\"6653e769e9c183ea\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/touch-selection/actions.js\":\"bb1e59c4a6d8e116\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/touch-selection/defaultItems.js\":\"38db56360e912659\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/touch-selection/facet.js\":\"c490c7b547a9328e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/touch-selection/holdRecognizer.js\":\"71ae67ff144419ad\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/touch-selection/index.js\":\"5b4c1233b4bacf2a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/update-indicator/UpdateIndicator.js\":\"e74c87b2fc260b80\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/update-indicator/index.js\":\"91b17da7b28a40b7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/update-indicator/loadTimes.js\":\"00a1c8b9a01218ad\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/video-player/VideoNotesRenderer.js\":\"5aa71adbcbe70bcf\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/video-player/VideoPlayerRenderer.js\":\"7ad3cb53ebb76bd7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/video-player/VideoTimeStamp.js\":\"b6345ff7971e919a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/video-player/actions.js\":\"d751db1721fe8cf9\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/video-player/index.js\":\"9dfbaa5fd190c15a\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/video-player/markdown.js\":\"567a10cb84a0fc7e\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/video-player/notes.js\":\"75c70507fabcb7dc\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/video-player/registry.js\":\"78bc44f5406effdf\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/video-player/remark-timestamps.js\":\"93d316bdb1677ca4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/video-player/view.js\":\"55aba03f4841b9e4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/vim-link-hints/LinkHints.js\":\"f4db24cd987896c7\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/vim-link-hints/index.js\":\"c17965cc8fef16b0\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/vim-link-hints/model.js\":\"aa1d218dd7df7b77\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/vim-link-hints/settings.js\":\"0c90a2063f9ce3b3\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/vim-normal-mode/actions.js\":\"6722d5bafdf39efc\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/vim-normal-mode/index.js\":\"8500cb865454f0c4\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/vim-normal-mode/interactions.js\":\"6d6fa0fd75fd9887\",\"/knowledge-medium/pr-preview/pr-1954/src/plugins/workspace-header/index.js\":\"3a0ce228efea1cb3\",\"/knowledge-medium/pr-preview/pr-1954/src/registerServiceWorker.js\":\"f9229e5dac31a267\",\"/knowledge-medium/pr-preview/pr-1954/src/requestPersistentStorage.js\":\"30385702f80779d9\",\"/knowledge-medium/pr-preview/pr-1954/src/services/authRequestDeadline.js\":\"82281459d51e4c96\",\"/knowledge-medium/pr-preview/pr-1954/src/services/authStorage.js\":\"2ab16e520c0f7a31\",\"/knowledge-medium/pr-preview/pr-1954/src/services/powersync.js\":\"ec48fe98a0529438\",\"/knowledge-medium/pr-preview/pr-1954/src/services/supabase.js\":\"05385e631c560afb\",\"/knowledge-medium/pr-preview/pr-1954/src/services/uploadErrorClassifier.js\":\"87420fd42aa2266f\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/ActiveContexts.js\":\"357babc972fddb3b\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/HotkeyReconciler.js\":\"102717e7c92f1c2c\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/WipeLocalDataDialog.js\":\"09c6b125d0cc9a1a\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/actionDispatch.js\":\"d793484c6a41fb04\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/actionKeyHints.js\":\"7176daa3c1da5f36\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/actionRefItems.js\":\"eb568abeb18e25ff\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/applyKeybindingOverrides.js\":\"2041a05bffa76885\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/blockActions.js\":\"3961c61611618768\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/blockMergeGesture.js\":\"664ce10f09c6316c\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/canonicalizeChord.js\":\"3b66dc4686e54ad8\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/defaultContexts.js\":\"75cc634bcec76801\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/defaultShortcuts.js\":\"4745d3e9b10762e8\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/effectiveActions.js\":\"64b94094949723a1\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/formatChord.js\":\"8a7b4a10d62a5791\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/gestureAction.js\":\"1e8fadf3486ace9a\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/gestureBinding.js\":\"e256ce9372579ee6\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/holdRegistry.js\":\"5e384a75b5845672\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/keybindingConflicts.js\":\"51b19e3029d147a4\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/keybindingOverrides.js\":\"139a728aa82669a9\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/pointerAction.js\":\"e20740b7f25ad793\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/resolve.js\":\"ed2c3a8743e692d4\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/runAction.js\":\"22e29e3f1209d9ee\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/sequenceMatcher.js\":\"186fc149f2db8f19\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/types.js\":\"d726ebd954c2ca21\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/useActionContext.js\":\"d40b9825c5adfeec\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/useActionDiscovery.js\":\"4dd7584e458376b0\",\"/knowledge-medium/pr-preview/pr-1954/src/shortcuts/utils.js\":\"dfc9cdcc1e3cebb3\",\"/knowledge-medium/pr-preview/pr-1954/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1954/src/sw/bootStore.js\":\"6425f6f3fa746e3a\",\"/knowledge-medium/pr-preview/pr-1954/src/sw/previewDatabases.js\":\"49cf2a5fdb4181b3\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/byteTransform.js\":\"e91e92f5fe763a78\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/attachmentCleaner.js\":\"aa393ce7a9911237\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/bundle/attachmentParts.js\":\"d56d9ef48e2e4d29\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/bundle/bundleParts.js\":\"c255212dcbf2bbf7\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/bundle/bundleRecord.js\":\"9fa9ffa903459ff8\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/bundle/manifest.js\":\"b93e47000609d8a7\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/bundle/takeBundle.js\":\"13aa1e789eeb2a29\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/bundle/verifyBundle.js\":\"7d31570358df3a1e\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/cleaningStage.js\":\"f1b22de898a03257\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/conversionKey.js\":\"ab1d4ed2af4112a9\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/conversionServer.js\":\"3236256f6ed88a10\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/flip.js\":\"3e61ad2485e402b8\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/flipAttempts.js\":\"995ff4f9bf832d84\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/pages.js\":\"ddb5c672fb2d2700\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/preflight.js\":\"da74b9605323b68f\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/reseal.js\":\"486d8d925d63d0c9\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/runConversion.js\":\"bc5fa924c1ce70c9\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/runLock.js\":\"047aca29d3f21c64\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/sealing.js\":\"99eb2b7d9ce2ab3b\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/sealingStage.js\":\"42adbf0e78fd4fa8\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/stage.js\":\"4352667eba8cc9d2\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/conversion/verifyReseal.js\":\"1155c0119f453b32\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/crypto/aad.js\":\"bd325fac7b33338d\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/crypto/aead.js\":\"5045bf690bd53a26\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/crypto/base32.js\":\"57f7988bc3f81739\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/crypto/base64url.js\":\"d3561d1425e9a321\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/crypto/binaryEnvelope.js\":\"35abce98776874f7\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/crypto/byteAead.js\":\"642351801d743bff\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/crypto/canary.js\":\"1ebbb80dd6e106b0\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/crypto/contentHash.js\":\"ec533d2fd5e8cd83\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/crypto/contentKey.js\":\"2953c97fbd9d3aab\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/crypto/derivedIdNamespace.js\":\"c18bf1980d0b1078\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/crypto/envelope.js\":\"7f26d558a2070a67\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/crypto/hex.js\":\"e77841057c19a9d0\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/crypto/sha256Hex.js\":\"4513c6e2e295a8cf\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/crypto/workspaceKey.js\":\"2a353a875bcc030a\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/keys/conversionState.js\":\"c2399ef3f7fc772b\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/keys/flows/createEncryptedWorkspace.js\":\"397a069d4b8f62b7\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/keys/flows/pastedKey.js\":\"09c8dfb31fca938c\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"e2b67cc4de70abfa\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/keys/flows/upgradeWorkspacePin.js\":\"b10ca264a1abbc67\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/keys/keyStore.js\":\"1d87876120508b1f\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/keys/mintWorkspaceKey.js\":\"b1e1c3fb0e23835a\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/keys/modePin.js\":\"aec51beb31474602\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/keys/openWorkspaceKeys.js\":\"6e62837fe8fc5e58\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/keys/resolveWorkspaceEntry.js\":\"bc778e728eb9a550\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/keys/resolver.js\":\"f987cec396061547\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/keys/workspaceAccess.js\":\"e1ac67edc88e71e9\",\"/knowledge-medium/pr-preview/pr-1954/src/sync/transform.js\":\"6f0daf036a280e39\",\"/knowledge-medium/pr-preview/pr-1954/src/themeBootDefaults.js\":\"a65fa783c11593fa\",\"/knowledge-medium/pr-preview/pr-1954/src/types.js\":\"195e950b23a8bb62\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/ClientLocalSettings.js\":\"f63a03fda1e5bb50\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/abortableSleep.js\":\"1dd5f96ce1c6569b\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/array.js\":\"87f3942425aa93c2\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/backlinkAutocomplete.js\":\"81962c6318451d26\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/blockCrumbs.js\":\"751b9814ee5b31e7\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/blockrefAutocomplete.js\":\"49dbe04703b0b2be\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/cadencedIdleJob.js\":\"7050ae0514bf14a2\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/callbackSet.js\":\"3bc418ea3279d93b\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/clientId.js\":\"b086fcead99e64e0\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/codemirror.js\":\"48189b3ed5788cdc\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/codemirrorCompletion.js\":\"32624bc5e5044334\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/copy.js\":\"8def5b4e92634135\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/dailyPage.js\":\"dbdf1a068952fc15\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/dbForensics.js\":\"af501ba669a900be\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/dbForensicsHooks.js\":\"a227624820a7c2b6\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/deleteBlockThroughUi.js\":\"da3150217f084c8f\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/dialogs.js\":\"e532df9084f646a8\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/dom.js\":\"c9d0edf19d313e22\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/downloadBlob.js\":\"b8e0bb86b57156b1\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/drawnWalk.js\":\"4e85bd4c40f579e4\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/exportSqliteDb.js\":\"6dbebd7a99509c97\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/fileSystemAccess.js\":\"38c356d818eda5bc\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/flipSlide.js\":\"c808b3bdd1c47cae\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/fnv1a.js\":\"fd545c486acbbe17\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/formatBytes.js\":\"76430cd6baad826f\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/fuzzyRank.js\":\"daf54907d27fea98\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/idbKeyedStore.js\":\"16f89f31b7d274a0\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/idleCallbackPolyfill.js\":\"f7f0742ea0b13cf7\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/keyboardAwareScroll.js\":\"9e9c459142178212\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/keyboardViewport.js\":\"558449e861320e27\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/lastWorkspace.js\":\"78cfdf0cd908893f\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/layoutColumns.js\":\"e1baf62b3331714c\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/layoutSessionDom.js\":\"1ec3684a858dced3\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/layoutSessionId.js\":\"6696e20657f9c054\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/linkClickGestures.js\":\"cb62a60d5dc7af62\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/linkTargetAutocomplete.js\":\"bd7f5f99870fb485\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/localDbCorruption.js\":\"5b927c605636ad0b\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/localDbRecovery.js\":\"540e3709deb4d9f4\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/markdownParser.js\":\"1108f59efc6de65e\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/memoize.js\":\"a631ca86f6f0c821\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/nameFieldCommit.js\":\"c43ac9945cc62a77\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/nameList.js\":\"3d5934a9354b511a\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/navigation.js\":\"3fdc1b8b6f873ee1\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/omnilinerNamespace.js\":\"b9e44ffd2c671a0c\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/opfsPageScan.js\":\"5a6e2cc3f8e72785\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/panelClearance.js\":\"097ca6d627d9e661\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/panelHistory.js\":\"52704709affdb094\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/panelLanes.js\":\"3e862565b58dd1fa\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/panelLayoutProjection.js\":\"8a26ddc674b8c733\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/panelScrollAnchor.js\":\"d19c8611038d4a38\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/panelUrlFlags.js\":\"a5c602e3905e72a5\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/platform.js\":\"66b0a48dce423a3a\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/pluralize.js\":\"2af7ff2770e4a160\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/propertyCreation.js\":\"4601cac368f153c3\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/propertyNavigation.js\":\"f78a8e135d2ffb97\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/propertyValueContext.js\":\"c0072c7290d04ed9\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/react.js\":\"de7d1a84008b287a\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/relativeDate.js\":\"a4f7d7542db377f7\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/relativeTime.js\":\"d90a5a9c93cca10b\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/renderScope.js\":\"c2f53a1fe03f7302\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/resolvedThenable.js\":\"d436f001c3a9ef55\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/routing.js\":\"c1e2876bdfc572a6\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/safeMode.js\":\"f025e822c641ca43\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/scheduleIdle.js\":\"f4a4cb9778d31c3a\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/screenWakeLock.js\":\"54d2d8518df71f53\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/selection.js\":\"59a5b9779db1f1a4\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/softKeyboardGrab.js\":\"c174e25a9a7d637e\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/startupTimeline.js\":\"d47d50df02e93e16\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/state.js\":\"857d477e9d51563f\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/string.js\":\"4a86a55a08f57c10\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/surfaceZoom.js\":\"62c63991fdf2d753\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/time.js\":\"df7b3f94bef2ed98\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/toast.js\":\"f0ecb0ed85ce56d9\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/toggleStore.js\":\"02192a74fbcd5cbb\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/untilStopped.js\":\"cdf6b0e7d76b038a\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/userActivity.js\":\"82ea06c5534fbd0f\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/viewTransition.js\":\"6f0b4d87cdcd6f73\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/viewport.js\":\"767224a80a4abc5d\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/webLock.js\":\"17f168efcc335e3c\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/workspaceRecovery.js\":\"a54d1d3b1dcebf74\",\"/knowledge-medium/pr-preview/pr-1954/src/utils/workspaceSnapshotStore.js\":\"a1263e5f4cf556aa\",\"/knowledge-medium/pr-preview/pr-1954/src/vendor/react-compiler-runtime.js\":\"b4d84693a88162a4\",\"/knowledge-medium/pr-preview/pr-1954/src/vendor/react-dom-client.js\":\"b3ce02a4c57c3a58\",\"/knowledge-medium/pr-preview/pr-1954/src/vendor/react-dom-server-edge.js\":\"ce2973feb1299990\",\"/knowledge-medium/pr-preview/pr-1954/src/vendor/react-dom-server.js\":\"356a08cd308dc3e8\",\"/knowledge-medium/pr-preview/pr-1954/src/vendor/react-dom-static-edge.js\":\"063c9da1323ac38a\",\"/knowledge-medium/pr-preview/pr-1954/src/vendor/react-dom-static.js\":\"f2867f13841f32d3\",\"/knowledge-medium/pr-preview/pr-1954/src/vendor/react-dom-test-utils.js\":\"6728706e7b0f2277\",\"/knowledge-medium/pr-preview/pr-1954/src/vendor/react-dom.js\":\"51713f3d6a5e5ae4\",\"/knowledge-medium/pr-preview/pr-1954/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1954/src/vendor/react-jsx-runtime.js\":\"f1f5c58e23829466\",\"/knowledge-medium/pr-preview/pr-1954/src/vendor/react.js\":\"87fb5bb153cba56d\",\"/knowledge-medium/pr-preview/pr-1954/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1954/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1954/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

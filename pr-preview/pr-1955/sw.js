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
		buildId: "58b6f57bfc27-39a4c7ec",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1955/\":\"d82654e4f56d9d38\",\"/knowledge-medium/pr-preview/pr-1955/index.html\":\"d82654e4f56d9d38\",\"/knowledge-medium/pr-preview/pr-1955/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1955/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1955/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1955/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1955/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1955/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1955/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1955/assets/FacadeVFS-4alvSUK5.js\":\"90e7bb63d5dfdeb1\",\"/knowledge-medium/pr-preview/pr-1955/assets/OPFSCoopSyncVFS-G8jFAtXk.js\":\"346816d86b1d5bd2\",\"/knowledge-medium/pr-preview/pr-1955/assets/OPFSWriteAheadVFS-W60CSc1A.js\":\"aa1b2d68f27ff8c2\",\"/knowledge-medium/pr-preview/pr-1955/assets/wa-sqlite-Cc8Q_oi_.js\":\"2d7ac8a7e3b99992\",\"/knowledge-medium/pr-preview/pr-1955/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1955/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1955/assets/wa-sqlite-async-DXULz27w.js\":\"28910a48c9e8e791\",\"/knowledge-medium/pr-preview/pr-1955/assets/worker-C7Uo_NT0.js\":\"15b56c6b93994bd4\",\"/knowledge-medium/pr-preview/pr-1955/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1955/chunks/app-jRFHNZE0.js\":\"f27d9df0dc5380f1\",\"/knowledge-medium/pr-preview/pr-1955/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1955/index.js\":\"52e9a6112860c492\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1955/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1955/assets/AccessHandlePoolVFS-DnDBzYgy.js\":\"aa1e77a19c9f798d\",\"/knowledge-medium/pr-preview/pr-1955/assets/IDBBatchAtomicVFS-DhqaVH7n.js\":\"e2da31a7c3051613\",\"/knowledge-medium/pr-preview/pr-1955/assets/MemoryVFS-DHhQ8AGN.js\":\"b2bb51c33ae1c174\",\"/knowledge-medium/pr-preview/pr-1955/assets/SimpleOpfsFileSystem-CO9SOVX6.js\":\"b18c06b05a386bce\",\"/knowledge-medium/pr-preview/pr-1955/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1955/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1955/assets/mc-wa-sqlite-async-kQdFj0OH.js\":\"048de2dfd2822c00\",\"/knowledge-medium/pr-preview/pr-1955/assets/mc-wa-sqlite-qhi2N3Rc.js\":\"7387c989bf455ce8\",\"/knowledge-medium/pr-preview/pr-1955/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1955/chunks/AccessHandlePoolVFS-BbMGStpa.js\":\"bb1afe56adc6e040\",\"/knowledge-medium/pr-preview/pr-1955/chunks/FacadeVFS-CNsDqYxb.js\":\"8211faae06fa81d0\",\"/knowledge-medium/pr-preview/pr-1955/chunks/IDBBatchAtomicVFS-CbnFwfzT.js\":\"f443f2d2781572b1\",\"/knowledge-medium/pr-preview/pr-1955/chunks/MemoryVFS-dPF2ooOM.js\":\"73b6459ecfddb320\",\"/knowledge-medium/pr-preview/pr-1955/chunks/OPFSCoopSyncVFS-KLZf02b5.js\":\"e9df25e809428f8c\",\"/knowledge-medium/pr-preview/pr-1955/chunks/OPFSWriteAheadVFS-CXpEIxOG.js\":\"f33feed468890a7d\",\"/knowledge-medium/pr-preview/pr-1955/chunks/Preview-BH7O-Kb_.js\":\"0e1c8ba11bed812b\",\"/knowledge-medium/pr-preview/pr-1955/chunks/SimpleOpfsFileSystem-CBdx4z0g.js\":\"3b7908f7482952af\",\"/knowledge-medium/pr-preview/pr-1955/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1955/chunks/card-z1PcuGKB.js\":\"c1a3d2798be73876\",\"/knowledge-medium/pr-preview/pr-1955/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1955/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1955/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1955/chunks/dist-gKLX8uui.js\":\"a6c2b85bded0dfb2\",\"/knowledge-medium/pr-preview/pr-1955/chunks/freezeExtensionImports-BDaVqkYT.js\":\"4cd273b3d71d22ef\",\"/knowledge-medium/pr-preview/pr-1955/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1955/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1955/chunks/mc-wa-sqlite-async-DgR_NeM0.js\":\"d95cedde5f9538eb\",\"/knowledge-medium/pr-preview/pr-1955/chunks/mc-wa-sqlite-k1OYeBn1.js\":\"f252093c889ee102\",\"/knowledge-medium/pr-preview/pr-1955/chunks/react-B7Uge5aH.js\":\"a98c8a535ff1732d\",\"/knowledge-medium/pr-preview/pr-1955/chunks/react-BOsYD_mP.js\":\"4627e3eb9d9864ab\",\"/knowledge-medium/pr-preview/pr-1955/chunks/react-BV2QLZKZ.js\":\"c19593151be4cd36\",\"/knowledge-medium/pr-preview/pr-1955/chunks/react-BimkY16w.js\":\"29307de8b02fa11f\",\"/knowledge-medium/pr-preview/pr-1955/chunks/react-BzJ4MiOn.js\":\"03252e7cb6341f61\",\"/knowledge-medium/pr-preview/pr-1955/chunks/react-DH2pPZaw.js\":\"464220ee7659f06d\",\"/knowledge-medium/pr-preview/pr-1955/chunks/react-DcHYiE-w.js\":\"086eae1e91a8de82\",\"/knowledge-medium/pr-preview/pr-1955/chunks/react-Dmc5DCHl.js\":\"c97565338bef79a5\",\"/knowledge-medium/pr-preview/pr-1955/chunks/react-dom-server-legacy.browser.production-sA_KXfEJ.js\":\"1a613e91e76abe41\",\"/knowledge-medium/pr-preview/pr-1955/chunks/react-dom-server.browser.production-DaPB45BI.js\":\"fccc437763781da9\",\"/knowledge-medium/pr-preview/pr-1955/chunks/react-dom-server.edge.production-Be3D00mu.js\":\"b3cda180e7e6d666\",\"/knowledge-medium/pr-preview/pr-1955/chunks/server.browser-BNitsjh7.js\":\"6dd04ce019775ae9\",\"/knowledge-medium/pr-preview/pr-1955/chunks/textarea-B4ahoJ59.js\":\"01096b9230ca9eb0\",\"/knowledge-medium/pr-preview/pr-1955/chunks/ui-CvkoYoWC.js\":\"81cc69064778c457\",\"/knowledge-medium/pr-preview/pr-1955/chunks/wa-sqlite-Ij5ONxdT.js\":\"e90329edb76d68e8\",\"/knowledge-medium/pr-preview/pr-1955/chunks/wa-sqlite-async-jr6iAxMr.js\":\"90fc3ad74c94246a\",\"/knowledge-medium/pr-preview/pr-1955/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1955/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1955/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1955/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1955/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1955/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1955/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1955/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1955/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1955/src/App.js\":\"fec857a5be98d6d1\",\"/knowledge-medium/pr-preview/pr-1955/src/appUpdate.js\":\"bac2ce9d3a558d3c\",\"/knowledge-medium/pr-preview/pr-1955/src/appVersion.js\":\"0d45d1f254c5d2b0\",\"/knowledge-medium/pr-preview/pr-1955/src/bootstrap/initialLayout.js\":\"0b3a0dba98a09efc\",\"/knowledge-medium/pr-preview/pr-1955/src/bootstrap/openWorkspaceData.js\":\"d09d365584946086\",\"/knowledge-medium/pr-preview/pr-1955/src/bootstrap/resolveWorkspace.js\":\"53ecf13bbe529b64\",\"/knowledge-medium/pr-preview/pr-1955/src/bootstrap/workspaceBootstrap.js\":\"1755ca8d3a9b3e7b\",\"/knowledge-medium/pr-preview/pr-1955/src/components/BlockComponent.js\":\"7a36005654a80986\",\"/knowledge-medium/pr-preview/pr-1955/src/components/BlockCrumbs.js\":\"d8d0ececf54b9368\",\"/knowledge-medium/pr-preview/pr-1955/src/components/BlockEditor.js\":\"6cf3dc2ba8b76c79\",\"/knowledge-medium/pr-preview/pr-1955/src/components/BlockLoadingPlaceholder.js\":\"b2bd5ca4d299e71d\",\"/knowledge-medium/pr-preview/pr-1955/src/components/BlockProperties.js\":\"b01bfb495234971e\",\"/knowledge-medium/pr-preview/pr-1955/src/components/BlockSearchPicker.js\":\"3613a79a6d5fd1bf\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ConfirmBulkDeleteDialog.js\":\"a12263969337dd86\",\"/knowledge-medium/pr-preview/pr-1955/src/components/DividerHandle.js\":\"052a44c6be8b4198\",\"/knowledge-medium/pr-preview/pr-1955/src/components/DraftEditor.js\":\"ede5f6f35aba4423\",\"/knowledge-medium/pr-preview/pr-1955/src/components/GutterPill.js\":\"a900ab53d00d06c1\",\"/knowledge-medium/pr-preview/pr-1955/src/components/Header.js\":\"0edfadce74371e7e\",\"/knowledge-medium/pr-preview/pr-1955/src/components/LazyBlockComponent.js\":\"05eb2c6c0d05f68f\",\"/knowledge-medium/pr-preview/pr-1955/src/components/Login.js\":\"d0f638ccb3107528\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ZoomableSurface.js\":\"e9242dcdff2d4808\",\"/knowledge-medium/pr-preview/pr-1955/src/components/editModeKeepalive.js\":\"4cdabc18cfe9baf5\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyDisplay/PropertyDisplayScope.js\":\"2ac1753a3196c5e5\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"a69469f5ee076145\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyEditors/RefPropertyEditor.js\":\"4eb27462c405c11e\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyEditors/RefTargetTypePicker.js\":\"33d108dac6c08c5e\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyEditors/SelectPropertyEditor.js\":\"71954a48e8392bea\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyEditors/TypesPropertyEditor.js\":\"f8665f3c081c8d19\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyEditors/defaults.js\":\"99781a527c74b778\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyEditors/kernelValuePresets.js\":\"38abd9e72db68417\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyEditors/selectablePresets.js\":\"ae452dc885be3e8f\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyEditors/typesPropertyUi.js\":\"0f6229d0ff9068d3\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyPanel/AddPropertyForm.js\":\"90269647545948de\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyPanel/PropertyPicker.js\":\"3d3d105decb086c4\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyPanel/PropertyRow.js\":\"7a109a2520d74ae7\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyPanel/Rows.js\":\"295287922b2e353d\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyPanel/actions.js\":\"8fa54c5f5fb8745d\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyPanel/declarationOnly.js\":\"6d4e080a0f256745\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyPanel/layout.js\":\"3db882c980d9ae65\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyPanel/model.js\":\"98a9cccb23ee86ff\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyPanel/shapeUi.js\":\"9fda2a4d7b959935\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyPanel/shapes.js\":\"883cd618f896ee72\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyPanel/usePropertyEditingActivation.js\":\"e024f40392406b47\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyPanel/visibility.js\":\"26acf8237e194883\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyPanelSections.js\":\"2b52c66d33a1fc64\",\"/knowledge-medium/pr-preview/pr-1955/src/components/references/BlockEmbed.js\":\"db9af428b173e65c\",\"/knowledge-medium/pr-preview/pr-1955/src/components/references/BlockLink.js\":\"510b023c83c0969e\",\"/knowledge-medium/pr-preview/pr-1955/src/components/references/BlockRef.js\":\"1e588da3dda10507\",\"/knowledge-medium/pr-preview/pr-1955/src/components/references/CompactReferenceLink.js\":\"b390112aebf8e66e\",\"/knowledge-medium/pr-preview/pr-1955/src/components/references/ReferenceLink.js\":\"2ab36f271a2798e3\",\"/knowledge-medium/pr-preview/pr-1955/src/components/references/cycleGuard.js\":\"9bbeda80bb1b8b3f\",\"/knowledge-medium/pr-preview/pr-1955/src/components/references/cycleGuardContext.js\":\"64d4778b7402643e\",\"/knowledge-medium/pr-preview/pr-1955/src/components/references/linkInteraction.js\":\"c88a6c08f0507a7d\",\"/knowledge-medium/pr-preview/pr-1955/src/components/references/referenceLayout.js\":\"b20b183ef4c95271\",\"/knowledge-medium/pr-preview/pr-1955/src/components/references/useBlockRefAncestors.js\":\"3fcc48f5488f9d8e\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/BlockGutter.js\":\"99d27c2cc39d3177\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/BlockInfoDialog.js\":\"8cb8aa72f232d5b4\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/BlockReadText.js\":\"896e5e9e65b768c1\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/BlockTypeBlockRenderer.js\":\"de216258e07d7d9f\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/BulletHoverCard.js\":\"42cda666f7b3cad1\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/CodeMirrorContentRenderer.js\":\"7d088a0a285b7fba\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"fe16e597a09f3fed\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/ColumnResizeHandles.js\":\"a9c5b6d012dfe872\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"2d5a27c658f9ed26\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/DefaultBlockRenderer.js\":\"5b27ee2a912a16ec\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/LayoutRenderer.js\":\"8c1c67b5e635c8a3\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/MarkdownContentRenderer.js\":\"77fa48592fdf70fc\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/MissingDataRenderer.js\":\"7a854b8092dbf32c\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/PanelRenderer.js\":\"b7ef961b36b87ab5\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/PropertySchemaBlockRenderer.js\":\"4af35408d291ac13\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/TopLevelRenderer.js\":\"9ffc3c621a546285\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/blockGutterMode.js\":\"8675ac2511ef29c9\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/blockTitleText.js\":\"0f9b1d435d7c2482\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/fieldCreationKeydown.js\":\"2522894286c7c5f3\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/layoutRootContext.js\":\"fc73250ef68499fe\",\"/knowledge-medium/pr-preview/pr-1955/src/components/typeChip/TypeChip.js\":\"296c6de5a217da1f\",\"/knowledge-medium/pr-preview/pr-1955/src/components/typeChip/chipStyle.js\":\"c5a89d50ace7f5fb\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/anchored-floating.js\":\"719e062b1f64c327\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/button.js\":\"19f21ef509f36270\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/card.js\":\"e3394f5397393151\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/checkbox.js\":\"df35313d75463d12\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/collapsible.js\":\"203e2590ed1195d1\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/command.js\":\"7c7fcf425a6304be\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/context-menu.js\":\"f1e6f93e3ed33e97\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/dialog.js\":\"3924fdd9b02bfd16\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/dropdown-menu.js\":\"ed1f6d6bab0503e6\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/floating-listbox.js\":\"08c681a9bb13fd3f\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/index.js\":\"b53ff23c34da5805\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/input.js\":\"55fa7fa840904da3\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/kbd.js\":\"7e0e36d58ce8a452\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/label.js\":\"2a60c2b0d51bd9fb\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/textarea.js\":\"840dffd47aea04b1\",\"/knowledge-medium/pr-preview/pr-1955/src/components/useEditModeYieldKeepalive.js\":\"9197fb1604fdf04b\",\"/knowledge-medium/pr-preview/pr-1955/src/components/util/BootFallback.js\":\"51b1c6a396fff0b4\",\"/knowledge-medium/pr-preview/pr-1955/src/components/util/FocusedRowLazyMount.js\":\"ca81e6c195a4f49e\",\"/knowledge-medium/pr-preview/pr-1955/src/components/util/LazyViewportMount.js\":\"55f3a5ad639847a9\",\"/knowledge-medium/pr-preview/pr-1955/src/components/util/LocalDbCorruptionFallback.js\":\"df2c549cd68ef26b\",\"/knowledge-medium/pr-preview/pr-1955/src/components/util/error.js\":\"5fa30997ced0aba9\",\"/knowledge-medium/pr-preview/pr-1955/src/components/util/lazyMountRegistry.js\":\"d006181c12606c9f\",\"/knowledge-medium/pr-preview/pr-1955/src/components/util/suspense.js\":\"86be24a8127a404b\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/CreateWorkspaceDialog.js\":\"45b698293797a12d\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/PendingInvitations.js\":\"b72b18c42fc3f7f7\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/SyncProgress.js\":\"c1bd21029bf77106\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/UnlockProgress.js\":\"70f2981173d0de4c\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/WorkspaceKeyGate.js\":\"a90e931d0dea92b7\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/WorkspaceSettingsDialog.js\":\"978b7929c4108087\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/WorkspaceSwitcher.js\":\"7e1568f1d343bb86\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/WorkspaceSyncGate.js\":\"b931d07beb7648a4\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/conversion/ConversionFlow.js\":\"b6cb43cedde4bd93\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/conversion/ConversionFlowHost.js\":\"9d8d63cfea24d1d1\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/conversion/EncryptionSection.js\":\"99abf2a382e4f0ad\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/conversion/attachmentPrompts.js\":\"a75d2d2ccba9e27b\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/conversion/bundleFolderPrompts.js\":\"a499e1cace6a3e4d\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/conversion/conversionFlowDeps.js\":\"cc90b3de70c9e9c9\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/conversion/conversionFlowStore.js\":\"047f800015a18773\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/conversion/flowUi.js\":\"d62567e5767a6025\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/conversion/useConversionRun.js\":\"e24b0ccf219497e7\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/keyUi.js\":\"8ceb43b849488b78\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/useCloseOnKeyLoss.js\":\"2cc075baf5aaab26\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/useCloseOnServerE2ee.js\":\"d7a81a8a4214d23f\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/workspaceUnlocked.js\":\"9afb3713b4171973\",\"/knowledge-medium/pr-preview/pr-1955/src/context/backgroundSubtree.js\":\"eb4e14a036c3a8f7\",\"/knowledge-medium/pr-preview/pr-1955/src/context/block.js\":\"3421344ea79c45f9\",\"/knowledge-medium/pr-preview/pr-1955/src/context/layoutWsContext.js\":\"90c4c7b65809b5b2\",\"/knowledge-medium/pr-preview/pr-1955/src/context/propertyDisplay.js\":\"77e6e513faa4e645\",\"/knowledge-medium/pr-preview/pr-1955/src/context/repo.js\":\"ac91a4c9335b021a\",\"/knowledge-medium/pr-preview/pr-1955/src/data/aliasClaim.js\":\"db0f22298d7d0517\",\"/knowledge-medium/pr-preview/pr-1955/src/data/aliasSeatNamespace.js\":\"aaf0b4fbea5c3c43\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/blockData.js\":\"e334e4ceaf3f8e22\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/blockType.js\":\"cea8d12627e67e39\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/changeScope.js\":\"5d375483a3ec52aa\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/codecs.js\":\"6abb1139533648ca\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/derivedData.js\":\"acf79dc18c3eb89e\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/errors.js\":\"097308eb86e4d32c\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/events.js\":\"4677c9d0d0c67041\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/handle.js\":\"0f404d5f42e13265\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/index.js\":\"985a28c16d9f5a9b\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/mutator.js\":\"e7251864b5d6ce19\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/processor.js\":\"9a38bf7b335d66a2\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/propertySchema.js\":\"8171ca8eed3530a6\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/query.js\":\"9d378c8e5c61fb58\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/sameTxProcessor.js\":\"fa8a3222eb6c84f0\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/schema.js\":\"0f404d5f42e13265\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/tx.js\":\"0f404d5f42e13265\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/typedBlockQuery.js\":\"a42912a86c22cb59\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/user.js\":\"f509d82fb336f548\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/valuePresetCore.js\":\"5d25e7ccb69c84fc\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/valuePresets.js\":\"9f9af866c90b421b\",\"/knowledge-medium/pr-preview/pr-1955/src/data/attachmentCleanerIOVerb.js\":\"30bcf2acb1c9d3e9\",\"/knowledge-medium/pr-preview/pr-1955/src/data/block.js\":\"2d96bcb311cb7d58\",\"/knowledge-medium/pr-preview/pr-1955/src/data/blockCache.js\":\"f632b58ba01d1c6e\",\"/knowledge-medium/pr-preview/pr-1955/src/data/blockId.js\":\"8ade63eb7dbb2447\",\"/knowledge-medium/pr-preview/pr-1955/src/data/blockLiveness.js\":\"c6ab29586e54d210\",\"/knowledge-medium/pr-preview/pr-1955/src/data/blockMerge.js\":\"88dfa75154b861c7\",\"/knowledge-medium/pr-preview/pr-1955/src/data/blockSchema.js\":\"a06b02037bfd27cb\",\"/knowledge-medium/pr-preview/pr-1955/src/data/blockTypeLookup.js\":\"c2122f4d5c589eb2\",\"/knowledge-medium/pr-preview/pr-1955/src/data/blockTypes.js\":\"8a263748183d1a8f\",\"/knowledge-medium/pr-preview/pr-1955/src/data/childrenView.js\":\"374c120a3c616a8b\",\"/knowledge-medium/pr-preview/pr-1955/src/data/clientContext.js\":\"0fdf95be658df7ff\",\"/knowledge-medium/pr-preview/pr-1955/src/data/dbFileSiblings.js\":\"6681fc19b856534c\",\"/knowledge-medium/pr-preview/pr-1955/src/data/definitionSeeds.js\":\"fe0cde5ebcfccb07\",\"/knowledge-medium/pr-preview/pr-1955/src/data/derivedIds.js\":\"22be26973e47b92c\",\"/knowledge-medium/pr-preview/pr-1955/src/data/drawnSubtree.js\":\"a2a30aa704dd2773\",\"/knowledge-medium/pr-preview/pr-1955/src/data/facetBridge.js\":\"a70934449ead7cd6\",\"/knowledge-medium/pr-preview/pr-1955/src/data/facets.js\":\"3dc7cfdb147315ae\",\"/knowledge-medium/pr-preview/pr-1955/src/data/globalState.js\":\"15d13244a988db7b\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/aliasClaimRederiveProcessor.js\":\"dd3a8fcf28ae21c9\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/ancestorBatch.js\":\"a81c0f865c063043\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/blockTypeTypeifyProcessor.js\":\"0311c2dc28063548\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/clientSchema.js\":\"5a791c6702d1884b\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/commitPipeline.js\":\"771114a036599dc9\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/devAssertions.js\":\"1a54828a9d80a338\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/firstSync.js\":\"a29a9fa17e3cbbc4\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/freshInitialLoad.js\":\"70719442b842b6ee\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/graphBackfillClaim.js\":\"99905deef00fa4f5\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/handleStore.js\":\"089d16ad415d15f0\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/idleMarkerJobs.js\":\"7bdac36eb4d83d98\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/initialDownload.js\":\"4f206e20dedb2595\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/initializeClientDatabase.js\":\"18ffdc2e8cf6d561\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/jsonCanonical.js\":\"9e19206ba63784d7\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/kernelInvalidation.js\":\"c65b3d23b56b2565\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/kernelProcessors.js\":\"5c785ae413b40796\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/kernelQueries.js\":\"0d235a0d969e6512\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/mergeTypeMembershipProcessor.js\":\"743bdabebc4e7692\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/normalizeReferencesProcessor.js\":\"0f7ba147a0423dd8\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/poolInstrumentation.js\":\"1d8cae5a833d726e\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/processorRunner.js\":\"c9e4c85a240ad1a4\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/propertyCellBackfill.js\":\"dd108f5a756e0b5c\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/propertyChildMint.js\":\"93566484a2f03166\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/propertyChildrenProcessor.js\":\"b44d443200652a1f\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/propertyDefinitionChangeProcessor.js\":\"5e8b1bbc280bddeb\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/propertyDefinitionSynthesis.js\":\"e1b86c5d50fa9a7f\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/propertyKeyScan.js\":\"4fc1d41fa3d29ad7\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/propertySchemaResolution.js\":\"f5d6be429b1a6580\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/propertyValueEdits.js\":\"1d74dfae9a441b61\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/raiseProtocol.js\":\"a3f8fb2144b4dd9b\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/readBatch.js\":\"bfe438ec8b764615\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/readerCatchUp.js\":\"9734252d0bc8e924\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/refProjection.js\":\"cf004c4329e3aaba\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/referenceTargetLookups.js\":\"945dca41d5b492b5\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/referenceTargetProcessor.js\":\"bcf6355a2d2cf5a9\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/replayMerge.js\":\"d886d9ef2db31a45\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/sqlBinds.js\":\"c40a462be0f83124\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"7a8017c209599835\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/syncObserver/arrivalProcessors.js\":\"de95bf83dd6ab62b\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/syncObserver/invalidate.js\":\"5db0f9a9198603f2\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/syncObserver/materialize.js\":\"f3ed76d2f4a8a82d\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/syncObserver/observer.js\":\"fe06f3f8aa65da71\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/syncObserver/reconcile.js\":\"01d198734879e798\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/timingMetrics.js\":\"b7c052cb554ec0ea\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/treeQueries.js\":\"aeacc7cf0db8959f\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/txEngine.js\":\"f4360c6ffcf09538\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/txSnapshots.js\":\"2b9208b2496ca58c\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/typedBlockQuery.js\":\"d7be77394a6a952e\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/undoManager.js\":\"84652d85cc95b11f\",\"/knowledge-medium/pr-preview/pr-1955/src/data/invalidation.js\":\"b0c19525d1326b2d\",\"/knowledge-medium/pr-preview/pr-1955/src/data/kernelDataExtension.js\":\"84e04bfc67f037b9\",\"/knowledge-medium/pr-preview/pr-1955/src/data/kernelPage.js\":\"c3150c339cad5ee6\",\"/knowledge-medium/pr-preview/pr-1955/src/data/kernelValuePresetCores.js\":\"c958df9a9aaab000\",\"/knowledge-medium/pr-preview/pr-1955/src/data/localDbCorruptionSignal.js\":\"17750e1bdac2424d\",\"/knowledge-medium/pr-preview/pr-1955/src/data/localDbStorage.js\":\"0b9a59cf025a59c2\",\"/knowledge-medium/pr-preview/pr-1955/src/data/localDbVfs.js\":\"dff1894815e397e3\",\"/knowledge-medium/pr-preview/pr-1955/src/data/localSchema.js\":\"04d806986c900881\",\"/knowledge-medium/pr-preview/pr-1955/src/data/maintenance.js\":\"023358004c7f8ba5\",\"/knowledge-medium/pr-preview/pr-1955/src/data/mergeProperties.js\":\"c9c82fe6a4287a17\",\"/knowledge-medium/pr-preview/pr-1955/src/data/metricsConsoleHook.js\":\"fb0e8e2aada296ec\",\"/knowledge-medium/pr-preview/pr-1955/src/data/migrationsPage.js\":\"1f415eab89b25b25\",\"/knowledge-medium/pr-preview/pr-1955/src/data/mutators.js\":\"ad955ff76bd59280\",\"/knowledge-medium/pr-preview/pr-1955/src/data/orderKey.js\":\"baeb87cbf188304a\",\"/knowledge-medium/pr-preview/pr-1955/src/data/orderKeyPlacement.js\":\"0da416012df3c818\",\"/knowledge-medium/pr-preview/pr-1955/src/data/outlineSurface.js\":\"92efbee57a71ca7a\",\"/knowledge-medium/pr-preview/pr-1955/src/data/pendingEditorContent.js\":\"8245f25725794ab3\",\"/knowledge-medium/pr-preview/pr-1955/src/data/pendingUploadsSql.js\":\"d2b23a8d0e5fad35\",\"/knowledge-medium/pr-preview/pr-1955/src/data/pluginStateExtensions.js\":\"cdef3556408643f6\",\"/knowledge-medium/pr-preview/pr-1955/src/data/powerSyncLogger.js\":\"4d7451bf44d43133\",\"/knowledge-medium/pr-preview/pr-1955/src/data/projectorRuntime.js\":\"15934551f212b651\",\"/knowledge-medium/pr-preview/pr-1955/src/data/properties.js\":\"5e002060d574a00b\",\"/knowledge-medium/pr-preview/pr-1955/src/data/propertiesPage.js\":\"4c67ef00dc4bcdb5\",\"/knowledge-medium/pr-preview/pr-1955/src/data/propertyChildren.js\":\"c70940f268926ffa\",\"/knowledge-medium/pr-preview/pr-1955/src/data/propertyDefinitionFanout.js\":\"f839a58a03849f15\",\"/knowledge-medium/pr-preview/pr-1955/src/data/propertyDefinitionMetadata.js\":\"fd007d136f209593\",\"/knowledge-medium/pr-preview/pr-1955/src/data/propertyDefinitionRegistry.js\":\"1591b5b8524d6785\",\"/knowledge-medium/pr-preview/pr-1955/src/data/propertyDisplayMode.js\":\"a6f43fac4bfc132b\",\"/knowledge-medium/pr-preview/pr-1955/src/data/propertyRowCreation.js\":\"3789e64d5faf4dab\",\"/knowledge-medium/pr-preview/pr-1955/src/data/propertySchemaCreation.js\":\"a88e3aff918cbed3\",\"/knowledge-medium/pr-preview/pr-1955/src/data/propertySeeds.js\":\"5f0e9139a5ade17e\",\"/knowledge-medium/pr-preview/pr-1955/src/data/recentsPage.js\":\"b2953126b1ac26bf\",\"/knowledge-medium/pr-preview/pr-1955/src/data/refTargetComparableProperty.js\":\"785f84f6e4fcbd0f\",\"/knowledge-medium/pr-preview/pr-1955/src/data/referenceBlock.js\":\"508a3ca0e1be29d1\",\"/knowledge-medium/pr-preview/pr-1955/src/data/rejectedUploads.js\":\"6793d5c0e0e896ed\",\"/knowledge-medium/pr-preview/pr-1955/src/data/releasePowerSyncConnection.js\":\"45635e3edf53f3b9\",\"/knowledge-medium/pr-preview/pr-1955/src/data/repo.js\":\"26433a60b6fb019b\",\"/knowledge-medium/pr-preview/pr-1955/src/data/repoProvider.js\":\"a8f96b9a8104771b\",\"/knowledge-medium/pr-preview/pr-1955/src/data/rowProperty.js\":\"285eb88b29fc6ffc\",\"/knowledge-medium/pr-preview/pr-1955/src/data/searchFilter.js\":\"1fe5624bf5f436bd\",\"/knowledge-medium/pr-preview/pr-1955/src/data/seedIdentityLedger.js\":\"d49df43be7a6504c\",\"/knowledge-medium/pr-preview/pr-1955/src/data/stateBlocks.js\":\"4c8355500e6b8167\",\"/knowledge-medium/pr-preview/pr-1955/src/data/structuralEditPolicy.js\":\"987407398c775943\",\"/knowledge-medium/pr-preview/pr-1955/src/data/structuralInsert.js\":\"691b51f431eb289d\",\"/knowledge-medium/pr-preview/pr-1955/src/data/subtreeDelete.js\":\"ce7e32d87dedfc7c\",\"/knowledge-medium/pr-preview/pr-1955/src/data/syncStreamLock.js\":\"ae41ee96f68574c7\",\"/knowledge-medium/pr-preview/pr-1955/src/data/syncedTableSqlRecognizer.js\":\"b9722f1c1f1063b0\",\"/knowledge-medium/pr-preview/pr-1955/src/data/syncedTableWriteGuard.js\":\"ea086e62a8f419ed\",\"/knowledge-medium/pr-preview/pr-1955/src/data/targets.js\":\"095be71fcc308c47\",\"/knowledge-medium/pr-preview/pr-1955/src/data/typeColors.js\":\"e97313bc7dbbd12f\",\"/knowledge-medium/pr-preview/pr-1955/src/data/typeDefinitionMetadata.js\":\"b43d5b6d20173bca\",\"/knowledge-medium/pr-preview/pr-1955/src/data/typeDefinitionRegistry.js\":\"3f874caba4f2f4f2\",\"/knowledge-medium/pr-preview/pr-1955/src/data/typeExtraction.js\":\"f3eb1aaada334543\",\"/knowledge-medium/pr-preview/pr-1955/src/data/typeInitialValues.js\":\"b6f528c7451bb7e8\",\"/knowledge-medium/pr-preview/pr-1955/src/data/typePropertyGroups.js\":\"bafba3268ea52239\",\"/knowledge-medium/pr-preview/pr-1955/src/data/typeSeeds.js\":\"36d81060d38e3992\",\"/knowledge-medium/pr-preview/pr-1955/src/data/typeTagger.js\":\"51ba077b7c345f15\",\"/knowledge-medium/pr-preview/pr-1955/src/data/typedRecords.js\":\"4b7177ebcc34071b\",\"/knowledge-medium/pr-preview/pr-1955/src/data/typesPage.js\":\"09a7067012f14d1e\",\"/knowledge-medium/pr-preview/pr-1955/src/data/userPrefs.js\":\"d9d43ac12cbc04c3\",\"/knowledge-medium/pr-preview/pr-1955/src/data/userSchemasService.js\":\"6c14481b1876ef5f\",\"/knowledge-medium/pr-preview/pr-1955/src/data/userTypesService.js\":\"6cd2747856909afb\",\"/knowledge-medium/pr-preview/pr-1955/src/data/valuePresetRegistry.js\":\"5636d46d731c9ac2\",\"/knowledge-medium/pr-preview/pr-1955/src/data/visibleChildren.js\":\"3eb0fa26369173f6\",\"/knowledge-medium/pr-preview/pr-1955/src/data/workspaceConversion.js\":\"755648344585daf9\",\"/knowledge-medium/pr-preview/pr-1955/src/data/workspaceFirstSync.js\":\"6cc94e946c4b0e27\",\"/knowledge-medium/pr-preview/pr-1955/src/data/workspaceIdNamespace.js\":\"883fa7ee8a4ec707\",\"/knowledge-medium/pr-preview/pr-1955/src/data/workspaceSchema.js\":\"66de610d070f0841\",\"/knowledge-medium/pr-preview/pr-1955/src/data/workspaces.js\":\"44d51a0862eb73c6\",\"/knowledge-medium/pr-preview/pr-1955/src/data/writeAheadLog.js\":\"58e06c9436f8aeb3\",\"/knowledge-medium/pr-preview/pr-1955/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1955/src/editor/BlockPasteShellDecorator.js\":\"a6b2d9ede8642b9a\",\"/knowledge-medium/pr-preview/pr-1955/src/editor/atTrigger.js\":\"0d5a605b3250da4a\",\"/knowledge-medium/pr-preview/pr-1955/src/editor/autocomplete.js\":\"cc9dec68e3ca771f\",\"/knowledge-medium/pr-preview/pr-1955/src/editor/codeMirrorExtensions.js\":\"e41eaf585212f48f\",\"/knowledge-medium/pr-preview/pr-1955/src/editor/contentFlush.js\":\"e07327e774425139\",\"/knowledge-medium/pr-preview/pr-1955/src/editor/defaultInteractions.js\":\"62f9fa9c01bdf705\",\"/knowledge-medium/pr-preview/pr-1955/src/editor/editSettleSignal.js\":\"5d19dc011c1ba4c0\",\"/knowledge-medium/pr-preview/pr-1955/src/editor/insertImage.js\":\"8d4f2209fb83350e\",\"/knowledge-medium/pr-preview/pr-1955/src/editor/referenceCompletionRange.js\":\"75d8d95567d9f4b2\",\"/knowledge-medium/pr-preview/pr-1955/src/editor/referenceTargetTypes.js\":\"fc6c6f83e2b63c97\",\"/knowledge-medium/pr-preview/pr-1955/src/editor/syntaxContext.js\":\"c8c2a0be534a14f3\",\"/knowledge-medium/pr-preview/pr-1955/src/editor/triggerMatch.js\":\"cfa8d93e178228ae\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/AppRuntimeProvider.js\":\"97d07408835e1123\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/BlockFocusShellDecorator.js\":\"c78b3f13b96ee5c7\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/ExtensionRenderBoundary.js\":\"8d7d92d6764d87b7\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/PanelContentRecovery.js\":\"7e65f5177cd46664\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/apiCatalog.js\":\"d1e1752bc8294850\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/appRuntimeController.js\":\"314c4cb5064b4155\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/approveExtensionHere.js\":\"59341f0eedaf1f31\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/armedCutAppMount.js\":\"3ba73fc4c8b57a06\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/batchableKeyedStore.js\":\"3a2015c5cd5b241a\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/blockInteraction.js\":\"5476a18eb12c7dc5\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/blockSelectionAction.js\":\"52229f46ce889d1a\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/buildApprovalRecord.js\":\"c23c2f000d50eb41\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/compileExtensionModule.js\":\"837464e56e7396d0\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/compiledModuleCache.js\":\"7b9bc758d7d9a456\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/continuousGestures.js\":\"7b956353fb65120b\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/core.js\":\"21b61de710983542\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/defaultRenderers.js\":\"7d178c1d8f729fcb\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/definitionFanoutAppMount.js\":\"f200271da8f10463\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/dialogAppMount.js\":\"3ddf97f14ade76e1\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/dynamicExtensionSeeds.js\":\"9978dd3de5ee87a8\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/dynamicExtensions.js\":\"e868c150b351463b\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/exampleExtensions.js\":\"08cec8c3f01e0689\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/extensionApprovalStatus.js\":\"10147316b7ae2c69\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/extensionImportPolicy.js\":\"f9e657e0e13d4e89\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/extensionLoadErrorToast.js\":\"dc50c5d2286e07c9\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/extensionLoadErrors.js\":\"85168ec198d22538\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/extensionLookup.js\":\"2b27dc1598887970\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/extensionToggles.js\":\"0395ed0d9b66e7f1\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/extensionUtilitiesCss.js\":\"79232a951894e910\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/kernelPageDeletionGuard.js\":\"cca52565bed9fa3d\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/liveRuntime.js\":\"f846c8a2ca33f238\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/normalizeExtensionSource.js\":\"382e9a8ad7909a50\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/openExtensionsSettings.js\":\"0e24f971210d6c8b\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/overridesCache.js\":\"5b4a06352596c690\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/pluginIds.js\":\"3a680afd3c5a8e51\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/processorRejectionToast.js\":\"86d0b2f03aa00688\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/runtimeActions.js\":\"9b47341d36b2c1b3\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/runtimeContext.js\":\"d64642cee002b37d\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/staticAppExtensions.js\":\"82d3f4bfc4b9f062\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/staticDataExtensions.js\":\"bdca7e634574fe6b\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/toastAppMount.js\":\"2242bd50a5f70b8e\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/transpileExtension.js\":\"cefd80a54548aca6\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/useOverrides.js\":\"de47a7730d91386b\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/useShortcutSurfaceActivations.js\":\"83d91993c90bd6e7\",\"/knowledge-medium/pr-preview/pr-1955/src/facets/discoverToggleTree.js\":\"771dc4577becd854\",\"/knowledge-medium/pr-preview/pr-1955/src/facets/facet.js\":\"2c04acad4587335c\",\"/knowledge-medium/pr-preview/pr-1955/src/facets/resolveAppRuntime.js\":\"3acb1d61ede45071\",\"/knowledge-medium/pr-preview/pr-1955/src/facets/runtimeEvents.js\":\"01689bee8214ca04\",\"/knowledge-medium/pr-preview/pr-1955/src/facets/togglable.js\":\"48d8461d4d47ce41\",\"/knowledge-medium/pr-preview/pr-1955/src/facets/variantFacet.js\":\"cd5636c33503e07c\",\"/knowledge-medium/pr-preview/pr-1955/src/facets/verbFacet.js\":\"e4a538b4c95a9e81\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/block.js\":\"7a024c2af0463c0a\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/focusedChild.js\":\"6cd172c3c061a3be\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/propertySchemas.js\":\"2b7770d7f97d2ade\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/typeRegistry.js\":\"91bfde3852b83daf\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/useAncestorCrumbs.js\":\"64874a8807447a88\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/useAutocompleteListbox.js\":\"731d2d0203b1c8d8\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/useDebouncedSearch.js\":\"4903865a547f3e12\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/useDebouncedValue.js\":\"e9ad8aa99b1495b4\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/useFacetValue.js\":\"d3e905c256ae8620\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/useIsFocalRender.js\":\"485a3c4665b3887b\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/useIsReadOnly.js\":\"5cfbd26cd9cfc129\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/useMaterializeBacklog.js\":\"140ec88a34674b20\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/useMinuteClock.js\":\"736fc84441fc24dd\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/usePanelLayoutProjection.js\":\"2532b9d5766c90de\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/usePendingInvitations.js\":\"553ea4d5dd463e84\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/useRendererRegistry.js\":\"6b202e4d94968cd4\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/useRetainedFieldRows.js\":\"68ee964f82806f32\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/useWorkspaces.js\":\"0600a10614ebc653\",\"/knowledge-medium/pr-preview/pr-1955/src/lib/utils.js\":\"57237f904de8f5e6\",\"/knowledge-medium/pr-preview/pr-1955/src/main.js\":\"bcb9e6a3816dce54\",\"/knowledge-medium/pr-preview/pr-1955/src/markdown/MarkdownImage.js\":\"b8183eb860971a29\",\"/knowledge-medium/pr-preview/pr-1955/src/markdown/blockSeparators.js\":\"755e4eebfd29a204\",\"/knowledge-medium/pr-preview/pr-1955/src/markdown/context.js\":\"d756416dd8c69ca8\",\"/knowledge-medium/pr-preview/pr-1955/src/markdown/defaultMarkdownExtension.js\":\"c82f0990e8eee641\",\"/knowledge-medium/pr-preview/pr-1955/src/markdown/extensions.js\":\"6184506338b6766b\",\"/knowledge-medium/pr-preview/pr-1955/src/markdown/renderMarkdownHtml.js\":\"05abc0956eeb5c1b\",\"/knowledge-medium/pr-preview/pr-1955/src/minimal-editor.js\":\"61f88469ca9b02d9\",\"/knowledge-medium/pr-preview/pr-1955/src/paste/armedCut.js\":\"7a15aa817b540b25\",\"/knowledge-medium/pr-preview/pr-1955/src/paste/captureMediaVerb.js\":\"b357b4446eb1aee4\",\"/knowledge-medium/pr-preview/pr-1955/src/paste/clipboard.js\":\"4738d5f49e90dbd3\",\"/knowledge-medium/pr-preview/pr-1955/src/paste/decision.js\":\"49c076623d7ea3b0\",\"/knowledge-medium/pr-preview/pr-1955/src/paste/operations.js\":\"ff1efad1480f33e5\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/account-header/AccountHeaderItem.js\":\"be58af71ea86bb33\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/account-header/index.js\":\"8f0b85d62ffd613c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"1392968a2d36e432\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-dispatch-companion/askAgent.js\":\"980e4b545c2252f2\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-dispatch-companion/askedStore.js\":\"318ea21d0fdd5864\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"66392b0252cbd3b4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-dispatch-companion/chipState.js\":\"dc82507f23f1f30b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-dispatch-companion/dataExtension.js\":\"49ebddf35b9b26b6\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-dispatch-companion/index.js\":\"782b02eac9813887\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"6fc207691483c4b5\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-dispatch-companion/retryAgent.js\":\"1b9cbc1ea8adcf8c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-dispatch-companion/schema.js\":\"040c20fdd8876e88\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/AgentTokensDialog.js\":\"0cf481453cc70bd7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/BridgePairingDialog.js\":\"4ff72b110a05f529\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/addMedia.js\":\"0a9a79675dbad815\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/agentViews/backlinks.js\":\"7223c8bcd1224d50\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/agentViews/block.js\":\"813630f73cf31e76\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/agentViews/context.js\":\"b04ac496e684f294\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/agentViews/displayIds.js\":\"7d0526ef67676277\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/agentViews/index.js\":\"891261149f292706\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/agentViews/outline.js\":\"5f8b13f88840052d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/agentViews/properties.js\":\"828bd7269c532238\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/agentViews/refs.js\":\"b6896f89124cb008\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"70a3751f7cd80c96\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/agentViews/search.js\":\"2b24b0816588e65e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/agentViews/shared.js\":\"341508a896c5614c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"233375de45a480c4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/agentViews/text.js\":\"a45ad7101725cecb\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/agentWrites.js\":\"569a779ea9a2412d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/authoringCatalog.js\":\"f84cdc9e35db8b43\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/blockRefTargets.js\":\"e6b8033bf5b828a2\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/bridge.js\":\"852fe436f17b4f89\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/bridgeLoop.js\":\"63046410374f1b87\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/changeHistory.js\":\"baefa1be0501b453\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/commands.js\":\"cec0d035a2589e73\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/commentsCommands.js\":\"17bbc56add3b755b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/dataExtension.js\":\"b49ce1b5e96582fd\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/dataModelGuide.js\":\"34035ffdce99fa6a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/dayPropertyInputs.js\":\"67e8005e1d0831be\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/describeRuntime.js\":\"d07d4d1d01f89e4b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/extensionLint.js\":\"2c716367c22bc151\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/foreignUserPageGuard.js\":\"0d9e3b2e4276df3e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/grainAudit.js\":\"f9052f98564f599f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/healthCommand.js\":\"2dc771478d6b1158\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/index.js\":\"a6e6b3dff0915164\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/presetIdentity.js\":\"3141acc055d7b9bc\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"83c01ea75bddb067\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/readMedia.js\":\"8f72a9ab91d29396\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/schema.js\":\"b9c03c7fd616568a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/serialization.js\":\"ca95f38c88bb251e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/targets.js\":\"950d551a5c90565e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/tokens.js\":\"c9f0fef8a55ce9a2\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/watchEvents.js\":\"64b688d912522af9\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/workspaceGuard.js\":\"b74611bf5139e742\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/writeCommands.js\":\"a69c17d80821cf18\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/alias/AliasCollisionToast.js\":\"f84ad40866535a3a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/alias/DuplicateNameBanner.js\":\"800d71d515113ba8\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/alias/collisionMerge.js\":\"378545b2f2c2fd0e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/alias/dataExtension.js\":\"dab2a5e4b174ec98\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/alias/index.js\":\"56a3a9317f078d43\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/alias/mergeCollisionAction.js\":\"7c2cff1195bfd781\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/alias/pageStyling.js\":\"6f8bdf95ef958d23\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/alias/rejectionToast.js\":\"2dcc88652594df08\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/alias/syncProcessor.js\":\"f70917f1bc65befe\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/actions.js\":\"ae44006cf3c97bfa\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/addComment.js\":\"820904b2568da64f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/anchor.js\":\"0c51a36cf9fbe11c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/anchorState.js\":\"69735d36fe8baba6\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/commentCard.js\":\"5da683b8cdda5da1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/commentLinks.js\":\"32c63da905070267\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/commentMoveActions.js\":\"173502ff32b03581\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/commentTargetPicker.js\":\"8a0f9944f326cdce\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/confirmThreadDeletion.js\":\"924945bf88c3e5dc\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/container.js\":\"56bc8b0f1253163e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/dataExtension.js\":\"64f2e1c41a51a711\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/deleteComment.js\":\"e8117b15ec982b15\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/highlights.js\":\"a3741ead0b5e4123\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/index.js\":\"f3355e5c0f0b77f8\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/linkedCommentsPill.js\":\"d67c9e66785e8ce3\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/margin.js\":\"f6f9d82a861e275c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/marginAnchorLinks.js\":\"acc37bfa661482e4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/marginSchema.js\":\"dacb9c8784d8c400\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/newComment.js\":\"a3565e2504afdab7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/placement.js\":\"b9a383094f49c7b8\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/queries.js\":\"edadfd90da6dec57\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/quotePosition.js\":\"6fc185df1b3c065d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/quotedIn.js\":\"b0f8ccf04e7c400a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/quotedRange.js\":\"01496a517648175f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/rangeRefs.js\":\"f03cc35620ef4042\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/readHighlights.js\":\"99af58b2171bd356\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/readSelection.js\":\"6746fb956ce5e097\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/readSelectionUi.js\":\"5d6c344a66049d4a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/reanchor.js\":\"147c9a5cc9648870\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/schema.js\":\"86ecb53894155987\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/scope.js\":\"05df52353faa5cf9\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/scopeThreads.js\":\"85b49ca3e69ffd17\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/splitRetarget.js\":\"61e8986222bade3b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/suggestionCard.js\":\"07e2ff0429d59d83\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/suggestions.js\":\"b752c549e83f6e23\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/summaries.js\":\"55ae33021f02e4b7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/summaryBatch.js\":\"710cf345bfdd561e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/surface.js\":\"a36bdadfa9257339\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/threadNavigation.js\":\"292e0b6f6053c56f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/threads.js\":\"e6e40c2be0cc8758\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/ui.js\":\"c776068e5cb3245f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/uiStore.js\":\"5df05bfd2d03257e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/app-intents/appIntents.js\":\"d4f0d9b098f652e7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/app-intents/index.js\":\"93ed6b08b6104cb0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/app-update-prompt/index.js\":\"6c46b26b6898580a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/app-update-prompt/status.js\":\"1cdd384484f33e24\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"8da8383c1281430a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/MediaBlockRenderer.js\":\"18ecdd189af25879\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/MediaDownLaneReplicator.js\":\"f8e49f30ed37c34e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/MediaUploadReconciler.js\":\"6f31ee21785b8ccf\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/assetDownLane.js\":\"0361c04502409d48\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/assetResolver.js\":\"d7c41ff893cdfeb9\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/assetUpload.js\":\"2e74eb84bfa13a0c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/attachmentCleanerIO.js\":\"ba4fc12bb716e216\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/audit/supabaseAuditIO.js\":\"692777b6781a7820\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/blobStore.js\":\"2952d4d896735ab0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/browserMedia.js\":\"309077c6d1ba4bf8\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/byteStore.js\":\"64eb144e6736645d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/cleanerIO.js\":\"500acd35a2498037\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/cleanupAttachments.js\":\"16eec9e9e288f8dc\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/dataExtension.js\":\"0bc47ea36a2db7f9\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/downLane.js\":\"e2ca7248fad57edc\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/index.js\":\"9138e9884f908f59\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/insertImageContribution.js\":\"60f8d6befce0ce97\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/laneArming.js\":\"6d9be6ef582bf76b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/laneLock.js\":\"6dfa0a96112bedd0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/mediaBlock.js\":\"9efea96e9202a729\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/mediaCapture.js\":\"3918c665a9593e9c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/mediaLanes.js\":\"302ca2bc1d03ddde\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/mediaViewers.js\":\"b2f7c381dbae558b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/mediaViewersFacet.js\":\"8b10b9290fcde38a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/pasteCapture.js\":\"1c6c522e93409fca\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/resolver.js\":\"bb53f06fdccafe50\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/retryUploadsAction.js\":\"18fd16d120ff6aa7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/storagePaths.js\":\"74f9f8a8f2aa1c10\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/uploadDrain.js\":\"c59108d99d516590\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/uploadLaneStatus.js\":\"4407b2f760542a27\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/uploadReconcile.js\":\"2c452ff94a59273d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/uploadRecovery.js\":\"f54e3588ecf5b6ce\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/uploadStore.js\":\"055a9a2b9d969e19\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/useAssetObjectUrl.js\":\"758a1befb087ebc9\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"2b317c14277cc5f1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks-view/BacklinksViewSection.js\":\"27cfe7c68a0b21bc\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks-view/facet.js\":\"a085c9098687d1bc\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks-view/index.js\":\"e2656d399982ca44\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks-view/prop.js\":\"e73fc09a83ca8dd0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/BacklinkFilters.js\":\"92e5fa931ef2ac28\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"5e330b8755354422\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/BlockEntry.js\":\"7f295e8038dff169\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/LinkedReferences.js\":\"e9a48716571071c9\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"54f1d83946218ef2\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/dailyNoteDefaults.js\":\"6df8ab3dbd20d793\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/dataExtension.js\":\"2ac0c78319532acc\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/edgeExclusions.js\":\"7f31bf271336ba4d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/filterProperty.js\":\"bc073c9f1e9689fb\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/index.js\":\"90378c1a313bb961\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"2659c49e10bde934\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/inline-counts/applies.js\":\"838d88b769ff0d5d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/inline-counts/countQuery.js\":\"7782d52e59d85ce7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/inline-counts/expansionStore.js\":\"169c172ac980dc7a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/inline-counts/index.js\":\"da94defeceac5e1b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"7e3aa2e369dc84fb\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/presentationInvalidation.js\":\"ffe611b095b60f63\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/propertyEditorOverride.js\":\"9d008ab9708e17cd\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/propertyFilter.js\":\"0085efd59d77e623\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/query.js\":\"1e8ef0841a0301e9\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/resolveFilter.js\":\"e193ff9da3d66898\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/sourceBatch.js\":\"24c879535a15fb36\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/sources.js\":\"8c1d6cfde711a2ac\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/useBacklinks.js\":\"5de7d2e502a8d43a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"4f00fa6d43c877ed\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/birthday/BirthdayCelebration.js\":\"d6dc7edfffe9eb2a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/birthday/BirthdayOverlay.js\":\"c94892a79802c6b7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/birthday/gate.js\":\"cceacbf6600e91fe\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/birthday/index.js\":\"a832eb553d73971d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/birthday/wolfTheme.js\":\"92109e36a766550a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-drag/BlockDragLayer.js\":\"a1b2b9195f9a6bcc\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-drag/dragController.js\":\"3d8acff8d7136948\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-drag/dropTarget.js\":\"40ffb9ac85ee565a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-drag/index.js\":\"587be1366ba23ffd\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-drag/projection.js\":\"93680d79cbf9957d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-info/BlockMetaCard.js\":\"04ecc3ef291b1bd7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-info/index.js\":\"cafc069b1da2a158\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-tagging/AddTagDialog.js\":\"e19509baa6ae8826\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"39ab038011cae3bf\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-tagging/TagNameIssueHint.js\":\"3602fe10c745313a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-tagging/addTagAction.js\":\"3cb81fc1216456d2\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-tagging/appendTag.js\":\"ca6a9e1bc6206e0b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-tagging/config.js\":\"024eac0796a3849c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-tagging/dataExtension.js\":\"757a872f7e0d606b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-tagging/index.js\":\"500b045bb5945205\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-tagging/propertyEditorOverride.js\":\"1537e60dabcf36b6\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/breadcrumbs/BreadcrumbList.js\":\"a186afe325dba718\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"d13454ff2f2317f2\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/breadcrumbs/Breadcrumbs.js\":\"4d78890ba7942e3e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"4e264e191561726d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"d82d8ca1d6d05fb5\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/breadcrumbs/index.js\":\"8855414d2b995e9c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"31928e722da1520a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/character-counter/CharacterCountItem.js\":\"0696ddae902c1eb8\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/character-counter/ProfilePropertyEditor.js\":\"248cb38483c3e157\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/character-counter/actions.js\":\"c4756a5d83af48e5\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/character-counter/blockType.js\":\"75d0fc9d9a7514a5\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/character-counter/charCount.js\":\"f7b01dd1094c00e2\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/character-counter/dataExtension.js\":\"1bcfa9a1ed0d66cf\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/character-counter/index.js\":\"d0e80d2ea79a9c61\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/character-counter/profiles.js\":\"9d85e1403f57f89a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/character-counter/properties.js\":\"0a252ffa88fd2c84\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/character-counter/subtree.js\":\"b86afde359276661\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/character-counter/textCounts.js\":\"b209e28f53f31009\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/colemak-keybindings/index.js\":\"ea221f23a1183a58\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/command-palette/CommandPalette.js\":\"0e68c9a2317eb3f7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/command-palette/HeaderItem.js\":\"f232362dc8724fd1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/command-palette/context.js\":\"ae91874b8c2a6218\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/command-palette/index.js\":\"d799d2da472c5436\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/command-palette/selection.js\":\"fb9c4cba72ec44c3\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/command-palette/toggleStore.js\":\"def1a50421785d38\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/command-palette/useCommandPaletteActions.js\":\"1dd3f10612c6cb37\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/contributors/ContributorBadges.js\":\"2a9d31f2d3ebaa3a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/contributors/ProfilePicture.js\":\"d76f71862498dd7d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/contributors/author.js\":\"a35d84f19f44c950\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/contributors/codeMirrorExtensions.js\":\"69c1ad16a038391b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/contributors/dataExtension.js\":\"535cba1e601adca4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/contributors/index.js\":\"286cc407ac548617\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/contributors/mentionAutocomplete.js\":\"1f5fcdbc22afa40e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/contributors/processor.js\":\"261f7ccb0b9b8ecd\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/contributors/profiles.js\":\"4d50e0df87300e97\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/contributors/queries.js\":\"c833c61cd57184e4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/contributors/schema.js\":\"e4a5c7f0448a4a86\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/contributors/useCommentAuthor.js\":\"e6ce70d92e791676\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"8160fdd1df250d09\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/cursor-follows-scroll/followOrigin.js\":\"b2b4933ac1844e73\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/cursor-follows-scroll/index.js\":\"7a88da0549e12196\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"a3a3c6857748d690\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"c8f5ac43bbfc2134\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/CalendarGrid.js\":\"bab065c82207b0fe\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/DailyNotePicker.js\":\"d2efe20bab2ca88a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"283e20dc3e1e1462\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/DateNavDecorator.js\":\"0731eb5b746e046c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/DateScrubOverlay.js\":\"61b92389adeec81a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/DayPropertyControl.js\":\"10566c06bc078e57\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/DayValueReferenceControl.js\":\"51df04670e04f364\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/HeaderItem.js\":\"707ac878cabd2f9e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/ReschedulePicker.js\":\"5624e537f0db41fe\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/SpreadDatesDialog.js\":\"43201d9387c1cfb6\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/actions.js\":\"fd5eb34f077d6a57\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/blockDateAdapter.js\":\"3f9ecbe9cb9d6c18\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/calendar.js\":\"7de1c3119603b583\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/dailyNotes.js\":\"d488647119731a5b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/dataExtension.js\":\"4401387cee52761c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/dateScrubActions.js\":\"878e2b6a8162bb30\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/dateScrubGesture.js\":\"6858e057bdd0d698\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/dateScrubGestureActions.js\":\"328ee39b56827fb5\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/dateScrubRecognizer.js\":\"e64ee88af3bdfd09\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/dayProperty.js\":\"99ae398d75b66c61\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"ae84e63cc6d51baa\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/deletionGuard.js\":\"0504207c7abf86a6\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/dueQuery.js\":\"3653342ab3291ff9\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/index.js\":\"1264a56d8a00fa0c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/landing.js\":\"cf16ab4a4fd0f751\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/localSchema.js\":\"1d8863c11438b668\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/referenceDateAdapter.js\":\"a9dd03a5e4187b29\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/rescheduleAction.js\":\"c843ddf8bb948721\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/schema.js\":\"21d86741b3be6c53\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/spreadBlockDates.js\":\"6a2b891e33e40790\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/spreadDatesAction.js\":\"4de2437f8aa08c2b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/today.js\":\"5103cfce2749f470\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"dc4fe75621f54c70\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"01e306194791b1f6\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/data-integrity/audit.js\":\"30660c818af68e65\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/data-integrity/auditAction.js\":\"b53750ba8598edbb\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/data-integrity/auditRanges.js\":\"c3e485dd20a2b4f3\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/data-integrity/diagnosticsSource.js\":\"4b6898eece0dcef8\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/data-integrity/divergenceScan.js\":\"fc52181cb0f9009f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/data-integrity/index.js\":\"f259cd9b85251490\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/data-integrity/propertyChildrenChecks.js\":\"e39cfd0796cb081c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/data-integrity/referencesMirror.js\":\"1c7a22e2c0d0ff0c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/data-integrity/rowJson.js\":\"00e9b2f32f18b619\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/data-integrity/schedule.js\":\"794c651c02246bdf\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/data-integrity/store.js\":\"d831949efd0fa1bb\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-maintenance/action.js\":\"3a072567ead735ad\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-maintenance/index.js\":\"79df4f6a89182847\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-maintenance/plugin.js\":\"39ee0c1dc43ad0e8\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"b09a6ca7391f4271\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-mirror/actions.js\":\"2aa53dca63bd38c7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-mirror/changeMarker.js\":\"9b1191c2caeb3b94\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-mirror/diagnostics.js\":\"4ec95d2f65c91046\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-mirror/fileSystemAccess.js\":\"57dda759ccec876a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-mirror/filenames.js\":\"63506852ef557764\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-mirror/index.js\":\"da11532861df29f4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-mirror/mirror.js\":\"471fe121309cc477\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-mirror/runLock.js\":\"8e16859a9df64752\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-mirror/runtimeHealth.js\":\"df26a0d768ef0196\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-mirror/schedule.js\":\"8cfdee70874809c7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-mirror/store.js\":\"0d55a243a0d02949\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/default-themes/index.js\":\"35646b014374fde2\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/default-themes/themes.js\":\"66a0857ce357fa58\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/diagnostics/facet.js\":\"56b466ef94874249\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/diagnostics/useDiagnostics.js\":\"c41f68a222cfa9c3\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extension-prompts/dismissals.js\":\"e6d1c4c11d71c577\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extension-prompts/index.js\":\"2555a83fa0a6293b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extension-prompts/status.js\":\"918589e39da16bfa\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extension-prompts/store.js\":\"d525eec20f5421ee\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"63a8decd868246a9\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extensions-settings/ExtensionsSettings.js\":\"dda7f3251b9350b0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extensions-settings/actions.js\":\"234038a4d3656589\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extensions-settings/config.js\":\"9157b6782f160def\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extensions-settings/dataExtension.js\":\"c962123400a34be0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extensions-settings/effect.js\":\"b9665ae6229f2274\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extensions-settings/index.js\":\"28a207bda58d9ce7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extensions-settings/propertyEditorOverride.js\":\"42298c2d101f1c54\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extensions-settings/useToggleTree.js\":\"071828889f15046f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extract-type/ExtractTypeDialog.js\":\"9442a7bb64256d5d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"6617af66c8b12fd0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extract-type/PropertyShapePicker.js\":\"38d61a80568142c0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extract-type/action.js\":\"1ebb35fbd1d57f70\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extract-type/index.js\":\"eec9e86d04f98020\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/find-replace/FindReplaceDialog.js\":\"0736aecb43f6ee3b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/find-replace/HeaderItem.js\":\"73536bbb7705c7b0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/find-replace/dataExtension.js\":\"944bd341e93d5943\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/find-replace/index.js\":\"ba8eecb75921be48\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/find-replace/search.js\":\"573fefadad27672d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/find-replace/toggleStore.js\":\"cd2b01aa60b319ac\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/LocationPropertyEditor.js\":\"f5ab2d0604cae68e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/MapView.js\":\"01cb31e59e0af417\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/blockTypes.js\":\"afca4bdb60b8dbeb\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/codeMirrorExtensions.js\":\"f2db3572a0fa1d7f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/createOrFindPlace.js\":\"a48865bbe67448af\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/currentLocation.js\":\"eef98e5ebfe471da\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/dataExtension.js\":\"1e3ad8f4d575620e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/geoContentDecorator.js\":\"504778549cbede5d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/googlePlacesClient.js\":\"13f777b4cf85751f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/index.js\":\"34f78f943ad2c69d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/locationsPage.js\":\"e6dc239e0687f6b6\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/mapViewport.js\":\"e03d10ee81c56867\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/pickCurrentLocation.js\":\"418374269c5994ef\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/placeAutocomplete.js\":\"8788d6ccc45bc51d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/placeNameCollision.js\":\"af6c3688ade0403d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/properties.js\":\"efe5cd92b3b7b6ed\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/propertyEditorOverrides.js\":\"13417fee12d8bbd9\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/query.js\":\"ce53eb4f6f002f94\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/usePlaceSearch.js\":\"26723d7b8f887887\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"53d1b7e57af93d82\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"8cc30d90f90336fc\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"b9fb4bc990549a12\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/grouped-backlinks/config.js\":\"610c1879f29dda40\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/grouped-backlinks/dataExtension.js\":\"cc261034fce7f3d8\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/grouped-backlinks/facet.js\":\"62477bce1a36f521\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/grouped-backlinks/grouping.js\":\"a0ab55bf48bd3be8\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/grouped-backlinks/index.js\":\"691bd91e4d44731d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"e3478bb69755ca52\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/grouped-backlinks/query.js\":\"afbd929d082a305f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/grouped-backlinks/resolveConfig.js\":\"ef2bb920d016faa6\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"3aee6f92b5b4adf4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"d0e7158ab6d83180\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/html-document/HtmlDocumentContent.js\":\"fc8f8fec28f8813b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/html-document/HtmlFrame.js\":\"a8a28fd6ab8afb73\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/html-document/actions.js\":\"9b9573230c0fcfa1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/html-document/blockType.js\":\"1a840a2312c0537e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/html-document/confirmRunScripts.js\":\"f3dffcb18974fb1e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/html-document/dataExtension.js\":\"0c1513e58445ee33\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/html-document/frameAnnotations.js\":\"096e5b88ce3d0126\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/html-document/frameDocument.js\":\"56567696c3b1aab5\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/html-document/frameTheme.js\":\"3dfc93c6224a046d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/html-document/index.js\":\"50a4653e4cee4176\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/html-document/scriptConsent.js\":\"a05e7274ac4241f8\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/html-document/sourceMap.js\":\"4da24dc00d14577a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/html-document/useDocumentScripts.js\":\"f83ea72c14792150\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/interaction-metrics/index.js\":\"e654c35323716355\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/interaction-metrics/record.js\":\"1da534509a9b359c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/interaction-metrics/recordStore.js\":\"20e5ad33091dfce5\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/interaction-metrics/responsiveness.js\":\"ef0129e384068642\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/interaction-metrics/schedule.js\":\"267a56242f6a5bb5\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/interaction-metrics/sessionContext.js\":\"4564bc4c7401a7d8\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"16c98a013ae321f2\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"686f0b498ecd4be0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/keybindings-settings/actions.js\":\"d77510cd2368fe06\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/keybindings-settings/config.js\":\"069c6ce9fe097ba5\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/keybindings-settings/dataExtension.js\":\"7271c51297eceff4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/keybindings-settings/effect.js\":\"4e9d60415cd513b2\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/keybindings-settings/index.js\":\"3c194dcc889abd87\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/keybindings-settings/keyCapture.js\":\"bccd3e013b16de55\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/keybindings-settings/overrideStore.js\":\"05a62299ea0eaa7f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"3f92b9c9e07c57fa\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/left-sidebar/HeaderItem.js\":\"36227ea58cf92c71\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/left-sidebar/LeftSidebar.js\":\"063891a304490e8e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/left-sidebar/actions.js\":\"affd32521ef369c8\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/left-sidebar/facet.js\":\"f257af2f8cc2a8dd\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/left-sidebar/index.js\":\"a58d115c6e9896c7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/left-sidebar/shortcuts.js\":\"e0eebb07584cc040\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/left-sidebar/toggleStore.js\":\"3a440f147c4ba9e0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/merge-blocks/MergePicker.js\":\"2e0c47db99c828f0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/merge-blocks/index.js\":\"7af3d0b50a4586f8\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/merge-blocks/mergeAction.js\":\"9acc6dfa81ffc80b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/merge-blocks/strategy.js\":\"144f01e5eba407e4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/mobile-bottom-nav/Button.js\":\"8843209f9ba1fd6e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"3b186097ff77299a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/mobile-bottom-nav/defaultItems.js\":\"f4dfc5c25405299a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/mobile-bottom-nav/facet.js\":\"44e3159f5ccf7c4f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/mobile-bottom-nav/index.js\":\"7751e425e9c9f65d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"fd7d3c0f889f7e2e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/mobile-keyboard-toolbar/actions.js\":\"f785dc9757addccf\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"ecc42744d155cf01\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/mobile-keyboard-toolbar/facet.js\":\"60de9ee0b584a46d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/mobile-keyboard-toolbar/index.js\":\"280da7b67ac62827\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/move-blocks/MoveDestinationPicker.js\":\"682d735ec4a1aee9\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/move-blocks/blockSubtreeMembership.js\":\"e826f47cc7799afc\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/move-blocks/contextMenuItem.js\":\"ff7dd13f62923d1c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/move-blocks/index.js\":\"d3d9b88c6aa4a03f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/move-blocks/moveAction.js\":\"6f4b0e81e48debc0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/move-blocks/moveBlocks.js\":\"088fb213b5232984\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/move-blocks/selectionAfterMove.js\":\"a802284acb9338aa\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/onboarding/TutorialBanner.js\":\"ad5c426f0165dc0e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/onboarding/action.js\":\"5464ea03f818a466\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/onboarding/bannerDismissal.js\":\"b77d6fdd73747cd1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/onboarding/documents/cheatSheet.js\":\"527fa00fe8a5e52a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/onboarding/index.js\":\"1a3d8df73bd752d8\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/onboarding/keys.js\":\"d5c02647ba2f8521\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/onboarding/landing.js\":\"7af1f21e6fc26efb\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/onboarding/outline.js\":\"31ac94b81d840e14\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/onboarding/seed.js\":\"9fe9aa87137b4155\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/perf-monitor/PerfTrendDialog.js\":\"9113787e46c99477\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/perf-monitor/analyze.js\":\"71e314ca68f4030a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/perf-monitor/diagnosticsSource.js\":\"d15354e78d037035\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/perf-monitor/index.js\":\"b699c90377e46dd1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/perf-monitor/load.js\":\"df0fb30a8f8ea049\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/perf-monitor/monitorRun.js\":\"2ffa48d571f11031\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/perf-monitor/schedule.js\":\"292e72b4b0fd1982\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/perf-monitor/series.js\":\"477119a90f436a66\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/perf-monitor/store.js\":\"73433f8cf96bf034\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/perf-monitor/trendAction.js\":\"37b6e0a18fca540c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/perf-monitor/verdict.js\":\"f3386ac662c43b0b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/plain-outliner/clickToEditAction.js\":\"8d36775743ba329c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/plain-outliner/index.js\":\"1cf2e27c6d2a791b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/plain-outliner/interactions.js\":\"e3ddbf5e5710481a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"4b945b82e9c47f02\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/properties-migration/MigrationGate.js\":\"3e026edbc45097aa\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/properties-migration/MigrationGateDialog.js\":\"d7517bd6e72f90fc\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/properties-migration/action.js\":\"30c9d63a6a8f1009\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/properties-migration/index.js\":\"21ff4e1cd65a13aa\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/properties-migration/localRunMessage.js\":\"86eda25b0500f834\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/properties-migration/plugin.js\":\"5fe8422f85b3be66\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/properties-migration/progressReport.js\":\"75aef5b976deb712\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/properties-migration/sweepProgress.js\":\"dc6f112bfadc0845\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/property-rows/FieldRowRenderer.js\":\"ca762dc43ed210a8\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/property-rows/ValueRowRenderer.js\":\"f91e8f8aa09c2861\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/property-rows/actions.js\":\"e88b5546d6d5bdb0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/property-rows/autocomplete.js\":\"ff855ecb896736fe\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/property-rows/fieldRow.js\":\"d5b32321ab51f12d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/property-rows/index.js\":\"28d2506808c14f4c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/property-rows/referenceWarning.js\":\"559801557d1a8bd3\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/property-rows/valueAutocomplete.js\":\"6aa248889d7619dc\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/property-rows/valueSchema.js\":\"205f186890381d87\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/quick-find/HeaderItem.js\":\"a4e3d905def1b43f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/quick-find/QuickFind.js\":\"da79616545d6cf03\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/quick-find/index.js\":\"9b95558b163fab27\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/quick-find/recents.js\":\"989d733d5b400324\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/quick-find/resultItems.js\":\"a6d947c6f2a7c750\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/quick-find/selection.js\":\"33397f83c132bd3d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/quick-find/toggleStore.js\":\"d99faf4f925f492c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/recents/HeaderItem.js\":\"4c04248740cb8749\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/recents/RecentsPageBlockRenderer.js\":\"069fbe1000380c0c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/recents/grouping.js\":\"5407ddc2fb4a1ce7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/recents/index.js\":\"1c644505102c0c1b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/recents/target.js\":\"8d947fe07d1a230a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/codeMirrorExtensions.js\":\"b39d285e17a39dff\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/contentPrefill.js\":\"656677fd43b3de95\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/dataExtension.js\":\"3040047445b6cfd2\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/index.js\":\"800b6f270d605006\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"3d159d436e9dc121\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/invalidation.js\":\"b8d3bf553d378293\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/localSchema.js\":\"6373137515865cd3\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/markdown/blockrefs/index.js\":\"beccbd236c95a4e0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"116344799fb4c4bb\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/markdown/index.js\":\"b1e624842e215948\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/markdown/referenceNode.js\":\"ecdf922b20bc0638\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/markdown/remark-reference-occurrences.js\":\"751788162ca605c8\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"72b89af3b2bb0d6e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/markdown/wikilinks/index.js\":\"fc43979572b95d88\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"63d383c341632295\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"b970c87f9f78357a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/mergeRetargetProcessor.js\":\"e39a0b1a3ec42dae\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/parseFence.js\":\"c02ef4ad609ba868\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/referenceParser.js\":\"d8bea245c8c30599\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/referenceProjection.js\":\"6f6a482c362790ec\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/referencesProcessor.js\":\"5731f3fdeffa018d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/renameProcessor.js\":\"3931162715643c71\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/spanReplacement.js\":\"6286c5768cc9d6cc\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/rich-paste/htmlToOutline.js\":\"746e350b0bfa449a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/rich-paste/index.js\":\"e26511068ecbee4d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/rich-paste/normalizeClipboardDom.js\":\"4af585763d13fa46\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/rich-paste/pasteDecision.js\":\"a78324fac25a8d77\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/action.js\":\"f9c9c833d9c9f568\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/blockIds.js\":\"0b3849d4b7685481\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/content.js\":\"8006c2778e57a726\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/effect.js\":\"99291c1b7dba9dd7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/ids.js\":\"6c85465a7090d074\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/import.js\":\"7772b14f151c8fb8\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/index.js\":\"436aec5972d30b52\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/plan.js\":\"dd7e855998a26834\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/plugin.js\":\"e715b98343e9942c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/promotion.js\":\"59c908cb76dbdd12\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/properties.js\":\"5708cbf0add0e58d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/references.js\":\"6a63ac92f62c8e8d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/report.js\":\"674c1ed8f1db81a7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/roamMemo.js\":\"b2b8540c189c3238\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/runtime.js\":\"5d605855fbec96ea\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/schemaReconciliation.js\":\"cf9b6e3f88190ff9\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/srsMarkers.js\":\"5098d34d961cc84a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/todo.js\":\"779b3aec634a2543\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/typeCandidates.js\":\"9db76b305599e172\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/types.js\":\"8dddd7181aea5790\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/search-health/index.js\":\"d88f184f72b281a4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/search-health/store.js\":\"04317a2fb64fe30b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/shortcut-help/HeaderItem.js\":\"d6f5199fc9129bb8\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"de3449bda4c8dce1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/shortcut-help/index.js\":\"12a5ecd560226e36\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/shortcut-help/model.js\":\"97f41c00e1bc0668\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/shortcut-help/toggleStore.js\":\"7cff42dd8e6f120d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/shortcut-help/useKeyInspector.js\":\"9bfc99220bd814b3\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"2f789a29dbc5be14\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/spatial-navigation/ShellDecorator.js\":\"12be982219c3dcde\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/spatial-navigation/actions.js\":\"53501226bd75c765\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/spatial-navigation/exclusionsFacet.js\":\"dd65ad357fbfa5fa\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/spatial-navigation/index.js\":\"802b7319b550aeb4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/spatial-navigation/shell.js\":\"5dd27ab972a49e31\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/spatial-navigation/surface.js\":\"5e74f5093169519b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/spatial-navigation/walker.js\":\"cc60245a32043a35\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-rescheduling/RescheduleToast.js\":\"de7faf5f6d3e37c5\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-rescheduling/dataExtension.js\":\"635878be778cae85\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-rescheduling/index.js\":\"4490521e11e7263a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-rescheduling/indicator.js\":\"1e4605bd7a5f8dbc\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-rescheduling/moveSrsState.js\":\"06913ba4dbba43c0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"28c7331dfdfc2a29\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-rescheduling/scheduler.js\":\"61d35214f9356ddb\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-rescheduling/schema.js\":\"5874da1f2f805fd0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"e65df0d1472bb01a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-rescheduling/srsClipboard.js\":\"0788a9e742ca58eb\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"4aa956980cedc0a6\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/DailyNoteReviewHint.js\":\"6062ef2b71951d89\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/DeckPicker.js\":\"31fc8f75f9049cba\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/ReviewControls.js\":\"b4d708a2c8636948\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/ReviewDeckRenderer.js\":\"582d82f6d7e1a492\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/ReviewSession.js\":\"870a66b13ae025cf\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/actions.js\":\"d4d2a09fed9b97e1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/archive.js\":\"486845489fd6b7cd\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/dataExtension.js\":\"a8c92388b4f3bc5b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/deck.js\":\"c6f02142b377b009\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/dueQuery.js\":\"fbecbc89382466bd\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/gradeDecision.js\":\"47cb8d846d0b1726\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/index.js\":\"9d5c262be5dab138\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/keyHints.js\":\"214924871d3090c4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/reviewCardLayout.js\":\"ad54b28969055e1e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/reviewProgress.js\":\"5900791298e9664a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/schema.js\":\"4589049b4215bc2c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/useDueCards.js\":\"164de69aa3ac6272\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/startup-metrics/index.js\":\"2d5f72228aa247ae\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/startup-metrics/record.js\":\"e857e4393bfef6cb\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/storage-persistence/index.js\":\"9fabdc778c2d0af9\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/storage-persistence/persistenceStatus.js\":\"8845e4053c51ee82\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/storage-persistence/requestAction.js\":\"91df3d56ab43bc8f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/supertags/TypeChipsDecorator.js\":\"89f991f14557b92c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/supertags/codeMirrorExtensions.js\":\"e1d7a3a8d40adf75\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/supertags/index.js\":\"90c13e98b748cb08\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/supertags/typeAutocomplete.js\":\"abf3b73c18e9a0f2\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"fa46d556c442ea5c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/swipe-quick-actions/actions.js\":\"849b5eb08957a223\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/swipe-quick-actions/anchor.js\":\"0f97afae3a27f5f5\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/swipe-quick-actions/events.js\":\"319a6fba585f440a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/swipe-quick-actions/gestureActions.js\":\"3af2c0cc47ead2ea\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/swipe-quick-actions/index.js\":\"09b4d4cea596bcc0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"3c1e52de1c01f7ab\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/sync-metrics/collect.js\":\"616e66685b087db1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/sync-metrics/index.js\":\"4573f20f3649b87e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/sync-metrics/record.js\":\"232235a1c7c9a049\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/system-status/RejectionDialog.js\":\"9985ff96fd6b2e5f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/system-status/SystemStatusHeaderItem.js\":\"cae28bb630747d69\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/system-status/index.js\":\"33364e933bcf7cb9\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/system-status/model.js\":\"c052d48ec2b388be\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/system-status/queueCounts.js\":\"de7bfef3236860aa\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/system-status/rejectedHelpers.js\":\"5dc3c3c63f1ac918\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/system-status/rematerializeAction.js\":\"662a38490b9c38e7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/system-status/useHysteresis.js\":\"107ddf476bb2291a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/ColumnHeaders.js\":\"8e79b8a38acb63e5\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/QueryUi.js\":\"24034f3405b882a1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/TableLayout.js\":\"d47fd883da6e7eab\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/actions.js\":\"f994d168b9ad2d33\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/cellEdits.js\":\"6e442022d126b2cf\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/childrenViews.js\":\"25428569e77dbda6\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/columns.js\":\"254c421147034fde\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/controller.js\":\"6cf47e04c9f2f016\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/convert.js\":\"63b16060fcd37fbc\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/dataExtension.js\":\"e1ea2a3c048eb35b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/index.js\":\"cd3c36f402aed900\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/keys.js\":\"132652de5b537771\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/model.js\":\"bcc8446a990b3646\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/query/QueryText.js\":\"1d75ca769cc8a80a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/query/backfill.js\":\"2d19ff6cbca39120\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/query/completion.js\":\"508f8d55eb357203\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/query/format.js\":\"576911fc0c356da4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/query/parse.js\":\"37a380429d421584\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/query/queryValue.js\":\"46dbd31ebcdc2bf4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/query/registrations.js\":\"1134af36e00d9065\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/query/source.js\":\"0b54a76eb62e588a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/registry.js\":\"3f9d4b3052a8c13c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/rowGutter.js\":\"ed1abafa49442096\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/rowVerbs.js\":\"2584063fded04663\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/schema.js\":\"df4998ec4b06f847\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/sort.js\":\"682fbbb8274b0c52\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/theme-toggle/effect.js\":\"92d987dc98422eeb\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/theme-toggle/index.js\":\"dc3d226ea1247a9c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/theme-toggle/theme.js\":\"7193610063264c02\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/todo/actions.js\":\"db34b58cf15a0dd8\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/todo/dataExtension.js\":\"a4d55f41144db75a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/todo/index.js\":\"babd4c840ef9e096\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/todo/schema.js\":\"eecf9a50487e1b64\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/touch-selection/TouchSelectionLayer.js\":\"969ccf16aaa16f30\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/touch-selection/actions.js\":\"be351384ee4aa1b6\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/touch-selection/defaultItems.js\":\"c20689feb09bbd0d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/touch-selection/facet.js\":\"fd14e810a062a918\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/touch-selection/holdRecognizer.js\":\"2fc1483e599ba98b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/touch-selection/index.js\":\"ecab2ec2505b0152\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/update-indicator/UpdateIndicator.js\":\"c8a8bc1e290b20e4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/update-indicator/index.js\":\"73f6252483223f1e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/update-indicator/loadTimes.js\":\"3b019c4edf886e78\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/video-player/VideoNotesRenderer.js\":\"bb0a125abfed9fd0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/video-player/VideoPlayerRenderer.js\":\"c55306bd48290d5e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/video-player/VideoTimeStamp.js\":\"9cc16e8ec15237fa\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/video-player/actions.js\":\"e4138a18eb568163\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/video-player/index.js\":\"798197657003b77a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/video-player/markdown.js\":\"ff064615ac98f52f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/video-player/notes.js\":\"b6ec4c07da1ea5a7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/video-player/registry.js\":\"a5ffe5ad046dd456\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/video-player/remark-timestamps.js\":\"7a9d9e1dfc88a762\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/video-player/view.js\":\"7ea6e61098585b46\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/vim-link-hints/LinkHints.js\":\"5c66b40224633896\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/vim-link-hints/index.js\":\"bca1fdd123981903\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/vim-link-hints/model.js\":\"5998ecf63cfee652\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/vim-link-hints/settings.js\":\"f4200cb8fa8d6d56\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/vim-normal-mode/actions.js\":\"534180bd33ca773c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/vim-normal-mode/index.js\":\"e3628da74ae9fbf2\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/vim-normal-mode/interactions.js\":\"970694c7597e27d7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/workspace-header/index.js\":\"3de0de8d579ff782\",\"/knowledge-medium/pr-preview/pr-1955/src/registerServiceWorker.js\":\"1956cf6282fb5c65\",\"/knowledge-medium/pr-preview/pr-1955/src/requestPersistentStorage.js\":\"f6983d2c4ffbebec\",\"/knowledge-medium/pr-preview/pr-1955/src/services/authRequestDeadline.js\":\"ee2d3c89445a8693\",\"/knowledge-medium/pr-preview/pr-1955/src/services/authStorage.js\":\"6b2c8e2ca2e458b0\",\"/knowledge-medium/pr-preview/pr-1955/src/services/powersync.js\":\"18da4c0fe21dcebb\",\"/knowledge-medium/pr-preview/pr-1955/src/services/supabase.js\":\"d60443a426091a69\",\"/knowledge-medium/pr-preview/pr-1955/src/services/uploadErrorClassifier.js\":\"672175a277db9287\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/ActiveContexts.js\":\"596d52be721ee0f5\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/HotkeyReconciler.js\":\"733af7b069e2932a\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/WipeLocalDataDialog.js\":\"d71a610334d571b6\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/actionDispatch.js\":\"de4b8865ac7f9e37\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/actionKeyHints.js\":\"330129e3e5e2aa02\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/actionRefItems.js\":\"7153318e67bfe5c1\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/applyKeybindingOverrides.js\":\"238a6ac9adcd92df\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/blockActions.js\":\"9bb2ed8a0deb87b7\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/blockMergeGesture.js\":\"c750589e4950b43c\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/canonicalizeChord.js\":\"683015179ae04e0c\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/defaultContexts.js\":\"a2e632390a1e1160\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/defaultShortcuts.js\":\"fd583e77c9918e04\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/effectiveActions.js\":\"4eb7e6014fcd0148\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/formatChord.js\":\"4d0c08d37c134791\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/gestureAction.js\":\"80bc781651fad21d\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/gestureBinding.js\":\"3b4782e3cdbbe309\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/holdRegistry.js\":\"4978b4c404df8112\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/keybindingConflicts.js\":\"b001a8c4105d3819\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/keybindingOverrides.js\":\"2f9ce3f3bc3fd725\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/pointerAction.js\":\"8757f6776e3e2787\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/resolve.js\":\"602b24193c2e7cf9\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/runAction.js\":\"6a77bfbd0a58e173\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/sequenceMatcher.js\":\"a277c3373a337221\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/types.js\":\"2d9efdd403016455\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/useActionContext.js\":\"aefbc4192f64c537\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/useActionDiscovery.js\":\"f5bba115b6c7a773\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/utils.js\":\"9b03296957bf8fbe\",\"/knowledge-medium/pr-preview/pr-1955/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1955/src/sw/bootStore.js\":\"f22f3e558a77cb1a\",\"/knowledge-medium/pr-preview/pr-1955/src/sw/previewDatabases.js\":\"063abd4bcf1637eb\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/byteTransform.js\":\"21a2b6d9cf67dda7\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/attachmentCleaner.js\":\"c598703648d0a917\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/bundle/attachmentParts.js\":\"84bb100262a3de15\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/bundle/bundleParts.js\":\"453c9073bbe0f0be\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/bundle/bundleRecord.js\":\"6965c0fac65aa56b\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/bundle/manifest.js\":\"bb6d5a925ebe1ca3\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/bundle/takeBundle.js\":\"d0a3a4f96379ae8a\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/bundle/verifyBundle.js\":\"f43883d1d117d5b4\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/cleaningStage.js\":\"273aa8d3035bb41d\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/conversionKey.js\":\"1c9d1be8405b2bc8\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/conversionServer.js\":\"7f27014ecde7bcf0\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/flip.js\":\"30bb7c5301207e4e\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/flipAttempts.js\":\"f2bdb7fe1bedef0b\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/pages.js\":\"e6b4ce331247876d\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/preflight.js\":\"d9af1313ca2e35ee\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/reseal.js\":\"2a0351ea0afb9d5c\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/runConversion.js\":\"b393e8f5dcdc0080\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/runLock.js\":\"d5a21d6b0bc65c6f\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/sealing.js\":\"ed2d6f4c4741f99e\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/sealingStage.js\":\"7bbf3600d635e1b5\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/stage.js\":\"a356ead706e8721c\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/verifyReseal.js\":\"3fb400d3faf5b3eb\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/crypto/aad.js\":\"973b5fd69139fbad\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/crypto/aead.js\":\"2d1c2937be652ea0\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/crypto/base32.js\":\"d8d92db13f5d3863\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/crypto/base64url.js\":\"3e6eff9b30121d8b\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/crypto/binaryEnvelope.js\":\"6be1867794f12201\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/crypto/byteAead.js\":\"96723569ef08cd32\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/crypto/canary.js\":\"444bad632a83b8fe\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/crypto/contentHash.js\":\"45e6cbc6988fa36e\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/crypto/contentKey.js\":\"e18b30ada68e648e\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/crypto/derivedIdNamespace.js\":\"86d82b12b8b98ce9\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/crypto/envelope.js\":\"14739b45841eff00\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/crypto/hex.js\":\"00948034f6f2e847\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/crypto/sha256Hex.js\":\"fb6e293cabf6b10c\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/crypto/workspaceKey.js\":\"436cf1b7e3c68f91\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/keys/conversionState.js\":\"435a509ea1a19647\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/keys/flows/createEncryptedWorkspace.js\":\"0ea9cd2055541af4\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/keys/flows/pastedKey.js\":\"558dbb2c4aab770d\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"dac34dadff096062\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/keys/flows/upgradeWorkspacePin.js\":\"f8d768fcf3327a17\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/keys/keyStore.js\":\"7dd9efeefb0e17ad\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/keys/mintWorkspaceKey.js\":\"be61b4c5e7b084fb\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/keys/modePin.js\":\"14bc9dab0c455176\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/keys/openWorkspaceKeys.js\":\"faa779a63fd47dd6\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/keys/resolveWorkspaceEntry.js\":\"752e5233c123e967\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/keys/resolver.js\":\"5685b29de434bc6d\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/keys/workspaceAccess.js\":\"1182ebfbbb4f002b\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/transform.js\":\"c3da0dd4cf52f28f\",\"/knowledge-medium/pr-preview/pr-1955/src/themeBootDefaults.js\":\"38d1105a9befc90f\",\"/knowledge-medium/pr-preview/pr-1955/src/types.js\":\"13463e3e8de853be\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/ClientLocalSettings.js\":\"c0a0a3988bc74645\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/abortableSleep.js\":\"d0bd08fbcd109bb0\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/array.js\":\"681b2c5e71338d1e\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/backlinkAutocomplete.js\":\"f8874f9ae60ddc72\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/blockCrumbs.js\":\"b56787ab2c87918f\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/blockrefAutocomplete.js\":\"b8344e95c82214d0\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/cadencedIdleJob.js\":\"44e3dc654ff3d50d\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/callbackSet.js\":\"d2f72350d9e3822f\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/clientId.js\":\"03a57e6823885a5a\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/codemirror.js\":\"e9cf5d48c6a3793f\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/codemirrorCompletion.js\":\"706a5f6c3c14a173\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/copy.js\":\"5a7d3f179e421988\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/dailyPage.js\":\"8c84584c2c6ec15a\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/dbForensics.js\":\"931e03ae679a8796\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/dbForensicsHooks.js\":\"6e535533a6c47103\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/deleteBlockThroughUi.js\":\"77a2e96115ac2275\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/dialogs.js\":\"2e61d4f09713a1fc\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/dom.js\":\"fed63799cec73664\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/downloadBlob.js\":\"60a49ee120ccc9a6\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/drawnWalk.js\":\"a4cf05f9d0c4428f\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/exportSqliteDb.js\":\"f67566824a4864ac\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/fileSystemAccess.js\":\"5d4587f5ccc1d3c2\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/flipSlide.js\":\"3d487ad1cb0f5e57\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/fnv1a.js\":\"90de9c914f5e5f19\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/formatBytes.js\":\"6a979c9905b4d0de\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/fuzzyRank.js\":\"c10693423c4ce22d\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/idbKeyedStore.js\":\"2dece9639e4758ab\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/idleCallbackPolyfill.js\":\"411c290c013d6176\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/keyboardAwareScroll.js\":\"e316295f9abaee17\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/keyboardViewport.js\":\"45d507cf7c06b4ce\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/lastWorkspace.js\":\"99620a94a8b3ed26\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/layoutColumns.js\":\"49b11472086e0a57\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/layoutSessionDom.js\":\"e32ff2b33b0d5c0c\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/layoutSessionId.js\":\"1d9c62f91fda2b60\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/linkClickGestures.js\":\"c84271e12497ca60\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/linkTargetAutocomplete.js\":\"0f1cbdf7c817e329\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/localDbCorruption.js\":\"dd763e3fb88b7902\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/localDbRecovery.js\":\"cc8c5e64d9ebbc38\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/markdownParser.js\":\"5cb1b4c434878870\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/memoize.js\":\"e8612c7dfcd47b49\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/nameFieldCommit.js\":\"dd2f3507579f92c6\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/nameList.js\":\"1870e6c3b632477d\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/navigation.js\":\"534efa27d7ed784f\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/omnilinerNamespace.js\":\"406c70ad9637f9b0\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/opfsPageScan.js\":\"7dbe431315adccce\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/panelClearance.js\":\"5d5a7e5e5f0cd860\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/panelHistory.js\":\"8b5652b8ed6af670\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/panelLanes.js\":\"8e52daea6e5042a1\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/panelLayoutProjection.js\":\"591aa3f0f0b290e2\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/panelScrollAnchor.js\":\"9a0019ae86403ed6\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/panelUrlFlags.js\":\"a50835633ed147db\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/platform.js\":\"b84b249eb7061ed2\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/pluralize.js\":\"602346d7f504af7e\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/propertyCreation.js\":\"57bf97d318ee8ef0\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/propertyNavigation.js\":\"070b55f499e32434\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/propertyValueContext.js\":\"09c8500499729543\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/react.js\":\"361de7184cfe52b9\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/relativeDate.js\":\"ad054270a41f4be5\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/relativeTime.js\":\"8314f92055496068\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/renderScope.js\":\"ead05ce33e7c9bce\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/resolvedThenable.js\":\"4427daea0369a099\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/routing.js\":\"92e9cbf34d7eb976\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/safeMode.js\":\"175a769ab0f6ebe3\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/scheduleIdle.js\":\"f370a6fe8b10afc2\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/screenWakeLock.js\":\"c63c718f06e36b3b\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/selection.js\":\"0a923407e645a8e7\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/softKeyboardGrab.js\":\"dfeac36a1ec941fe\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/startupTimeline.js\":\"af1de92d93689065\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/state.js\":\"3c05fce3506dcd99\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/string.js\":\"8d308d5b6cb1b899\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/surfaceZoom.js\":\"06e73973167a172a\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/time.js\":\"c17c37540d381da6\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/toast.js\":\"a4b49d09b6ee5a0e\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/toggleStore.js\":\"d66bae1356a6e2ac\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/untilStopped.js\":\"c58ed2ec45012ab4\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/userActivity.js\":\"d2be26cf187e6400\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/viewTransition.js\":\"2aa02aafe9490754\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/viewport.js\":\"48c7b8e42772060f\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/webLock.js\":\"0d0fec786c7701d8\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/workspaceRecovery.js\":\"fca73e6654db6f01\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/workspaceSnapshotStore.js\":\"ef976b8b120e97c4\",\"/knowledge-medium/pr-preview/pr-1955/src/vendor/react-compiler-runtime.js\":\"a449f8cc22e5d92f\",\"/knowledge-medium/pr-preview/pr-1955/src/vendor/react-dom-client.js\":\"3e3640009985d26e\",\"/knowledge-medium/pr-preview/pr-1955/src/vendor/react-dom-server-edge.js\":\"4761b6c55d258768\",\"/knowledge-medium/pr-preview/pr-1955/src/vendor/react-dom-server.js\":\"5d9db616f79880be\",\"/knowledge-medium/pr-preview/pr-1955/src/vendor/react-dom-static-edge.js\":\"3649443659f81c28\",\"/knowledge-medium/pr-preview/pr-1955/src/vendor/react-dom-static.js\":\"239afe8c8ba553b0\",\"/knowledge-medium/pr-preview/pr-1955/src/vendor/react-dom-test-utils.js\":\"f9fa9d2a8b07dacb\",\"/knowledge-medium/pr-preview/pr-1955/src/vendor/react-dom.js\":\"bf1dea462b510018\",\"/knowledge-medium/pr-preview/pr-1955/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1955/src/vendor/react-jsx-runtime.js\":\"c54599a0d639c542\",\"/knowledge-medium/pr-preview/pr-1955/src/vendor/react.js\":\"8df2ba8da785ca50\",\"/knowledge-medium/pr-preview/pr-1955/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1955/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1955/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

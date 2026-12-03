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
		buildId: "4fbe85d0c97d-8dfbc77a",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1955/\":\"fb2a2bff5f48ed0b\",\"/knowledge-medium/pr-preview/pr-1955/index.html\":\"fb2a2bff5f48ed0b\",\"/knowledge-medium/pr-preview/pr-1955/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1955/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1955/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1955/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1955/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1955/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1955/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1955/assets/FacadeVFS-4alvSUK5.js\":\"90e7bb63d5dfdeb1\",\"/knowledge-medium/pr-preview/pr-1955/assets/OPFSCoopSyncVFS-G8jFAtXk.js\":\"346816d86b1d5bd2\",\"/knowledge-medium/pr-preview/pr-1955/assets/OPFSWriteAheadVFS-W60CSc1A.js\":\"aa1b2d68f27ff8c2\",\"/knowledge-medium/pr-preview/pr-1955/assets/wa-sqlite-Cc8Q_oi_.js\":\"2d7ac8a7e3b99992\",\"/knowledge-medium/pr-preview/pr-1955/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1955/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1955/assets/wa-sqlite-async-DXULz27w.js\":\"28910a48c9e8e791\",\"/knowledge-medium/pr-preview/pr-1955/assets/worker-C7Uo_NT0.js\":\"15b56c6b93994bd4\",\"/knowledge-medium/pr-preview/pr-1955/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1955/chunks/app-BO1Gdv7M.js\":\"203e701330e8475b\",\"/knowledge-medium/pr-preview/pr-1955/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1955/index.js\":\"24d3b0c16fd7170c\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1955/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1955/assets/AccessHandlePoolVFS-DnDBzYgy.js\":\"aa1e77a19c9f798d\",\"/knowledge-medium/pr-preview/pr-1955/assets/IDBBatchAtomicVFS-DhqaVH7n.js\":\"e2da31a7c3051613\",\"/knowledge-medium/pr-preview/pr-1955/assets/MemoryVFS-DHhQ8AGN.js\":\"b2bb51c33ae1c174\",\"/knowledge-medium/pr-preview/pr-1955/assets/SimpleOpfsFileSystem-CO9SOVX6.js\":\"b18c06b05a386bce\",\"/knowledge-medium/pr-preview/pr-1955/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1955/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1955/assets/mc-wa-sqlite-async-kQdFj0OH.js\":\"048de2dfd2822c00\",\"/knowledge-medium/pr-preview/pr-1955/assets/mc-wa-sqlite-qhi2N3Rc.js\":\"7387c989bf455ce8\",\"/knowledge-medium/pr-preview/pr-1955/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1955/chunks/AccessHandlePoolVFS-CeA-LreA.js\":\"ffbb26cf2c9c251a\",\"/knowledge-medium/pr-preview/pr-1955/chunks/FacadeVFS-DJDh3S-k.js\":\"eeff70802c75921e\",\"/knowledge-medium/pr-preview/pr-1955/chunks/IDBBatchAtomicVFS-5QGlfMmd.js\":\"a6bfdeae7ef7ef08\",\"/knowledge-medium/pr-preview/pr-1955/chunks/MemoryVFS-V3CoP-tR.js\":\"eb2b321768c01a83\",\"/knowledge-medium/pr-preview/pr-1955/chunks/OPFSCoopSyncVFS-gPxFa8wB.js\":\"c63d4b0b61373545\",\"/knowledge-medium/pr-preview/pr-1955/chunks/OPFSWriteAheadVFS-C-Z2JCOe.js\":\"fe10c4a929b31ef5\",\"/knowledge-medium/pr-preview/pr-1955/chunks/Preview-DPCNoXJg.js\":\"8b36c74f73f2bd08\",\"/knowledge-medium/pr-preview/pr-1955/chunks/SimpleOpfsFileSystem-7L8TNCxu.js\":\"0c0c557ad0f2cbe8\",\"/knowledge-medium/pr-preview/pr-1955/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1955/chunks/card-Dht0CwBy.js\":\"3f6e2a3fc42c1d27\",\"/knowledge-medium/pr-preview/pr-1955/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1955/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1955/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1955/chunks/dist-Dx5cmfqE.js\":\"1963ba75a6d6fbdd\",\"/knowledge-medium/pr-preview/pr-1955/chunks/freezeExtensionImports-GMx-rvGG.js\":\"a30eb5c4f56686b5\",\"/knowledge-medium/pr-preview/pr-1955/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1955/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1955/chunks/mc-wa-sqlite-async-DgR_NeM0.js\":\"d95cedde5f9538eb\",\"/knowledge-medium/pr-preview/pr-1955/chunks/mc-wa-sqlite-k1OYeBn1.js\":\"f252093c889ee102\",\"/knowledge-medium/pr-preview/pr-1955/chunks/react-8aBLal2W.js\":\"453d787516493cab\",\"/knowledge-medium/pr-preview/pr-1955/chunks/react-B2vyALki.js\":\"2be79434de52db65\",\"/knowledge-medium/pr-preview/pr-1955/chunks/react-BOj9Ro3_.js\":\"e4dc708f5fc5ac36\",\"/knowledge-medium/pr-preview/pr-1955/chunks/react-Bao9M0sh.js\":\"39cf8d79d3ac597e\",\"/knowledge-medium/pr-preview/pr-1955/chunks/react-CYjqsHlO.js\":\"690d598ab8aa5712\",\"/knowledge-medium/pr-preview/pr-1955/chunks/react-CeFqSKjP.js\":\"8bce5bae9dac728a\",\"/knowledge-medium/pr-preview/pr-1955/chunks/react-DsH_WJ-_.js\":\"04eb66a7e9d4fd0c\",\"/knowledge-medium/pr-preview/pr-1955/chunks/react-dV4Dfaew.js\":\"87e15130d97bc8b7\",\"/knowledge-medium/pr-preview/pr-1955/chunks/react-dom-server-legacy.browser.production-Q5MWJhHD.js\":\"4e59bae7b821928e\",\"/knowledge-medium/pr-preview/pr-1955/chunks/react-dom-server.browser.production-DUguymbr.js\":\"6c528e8876906988\",\"/knowledge-medium/pr-preview/pr-1955/chunks/react-dom-server.edge.production-Y8dDzVyP.js\":\"6f6ffb089927e1e0\",\"/knowledge-medium/pr-preview/pr-1955/chunks/server.browser-C4zHFlVX.js\":\"836ea38be782402e\",\"/knowledge-medium/pr-preview/pr-1955/chunks/textarea-D8Febc6p.js\":\"683c5db786ed0d60\",\"/knowledge-medium/pr-preview/pr-1955/chunks/ui-KaKly5hs.js\":\"be0a3f3d456d5cc2\",\"/knowledge-medium/pr-preview/pr-1955/chunks/wa-sqlite-Ij5ONxdT.js\":\"e90329edb76d68e8\",\"/knowledge-medium/pr-preview/pr-1955/chunks/wa-sqlite-async-jr6iAxMr.js\":\"90fc3ad74c94246a\",\"/knowledge-medium/pr-preview/pr-1955/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1955/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1955/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1955/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1955/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1955/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1955/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1955/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1955/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1955/src/App.js\":\"12e96675338fcd03\",\"/knowledge-medium/pr-preview/pr-1955/src/appUpdate.js\":\"cede6b8aa3890cd3\",\"/knowledge-medium/pr-preview/pr-1955/src/appVersion.js\":\"bb832ebba30dc3d3\",\"/knowledge-medium/pr-preview/pr-1955/src/bootstrap/initialLayout.js\":\"2283ea62f7f33960\",\"/knowledge-medium/pr-preview/pr-1955/src/bootstrap/openWorkspaceData.js\":\"6f853f27e2fd98f2\",\"/knowledge-medium/pr-preview/pr-1955/src/bootstrap/resolveWorkspace.js\":\"3e462bf9f64d6c3c\",\"/knowledge-medium/pr-preview/pr-1955/src/bootstrap/workspaceBootstrap.js\":\"5b4a6096b80eee7f\",\"/knowledge-medium/pr-preview/pr-1955/src/components/BlockComponent.js\":\"8be54845cff1f076\",\"/knowledge-medium/pr-preview/pr-1955/src/components/BlockCrumbs.js\":\"0976551beb35fd8d\",\"/knowledge-medium/pr-preview/pr-1955/src/components/BlockEditor.js\":\"a69686c72a519534\",\"/knowledge-medium/pr-preview/pr-1955/src/components/BlockLoadingPlaceholder.js\":\"d8f3528e667dbaaf\",\"/knowledge-medium/pr-preview/pr-1955/src/components/BlockProperties.js\":\"b689831063b2470e\",\"/knowledge-medium/pr-preview/pr-1955/src/components/BlockSearchPicker.js\":\"3967eece4f9fc093\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ConfirmBulkDeleteDialog.js\":\"0be9d690b3a5f213\",\"/knowledge-medium/pr-preview/pr-1955/src/components/DividerHandle.js\":\"6187c9a9f31afefd\",\"/knowledge-medium/pr-preview/pr-1955/src/components/DraftEditor.js\":\"efc7a27ec934d812\",\"/knowledge-medium/pr-preview/pr-1955/src/components/GutterPill.js\":\"6edca2c2c2a96961\",\"/knowledge-medium/pr-preview/pr-1955/src/components/Header.js\":\"76875050a73de3a7\",\"/knowledge-medium/pr-preview/pr-1955/src/components/LazyBlockComponent.js\":\"4e03320843e55757\",\"/knowledge-medium/pr-preview/pr-1955/src/components/Login.js\":\"3a861527a7302a6c\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ZoomableSurface.js\":\"d95fd1eac7c67ed8\",\"/knowledge-medium/pr-preview/pr-1955/src/components/editModeKeepalive.js\":\"69bffe6f2c73516e\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyDisplay/PropertyDisplayScope.js\":\"19f0369b8f9be354\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"ec192be86996ed3c\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyEditors/RefPropertyEditor.js\":\"b9f7d0945f36cb9a\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyEditors/RefTargetTypePicker.js\":\"e174513cd63ce3df\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyEditors/SelectPropertyEditor.js\":\"ef4fb1d10ad4b914\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyEditors/TypesPropertyEditor.js\":\"60487cc926b4ad34\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyEditors/defaults.js\":\"abb2dfa3cf01e7e2\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyEditors/kernelValuePresets.js\":\"69411dbb1799c4fa\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyEditors/selectablePresets.js\":\"3bf51aafa3dcd836\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyEditors/typesPropertyUi.js\":\"f14ee848fefc509a\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyPanel/AddPropertyForm.js\":\"ddd25da8a1d1a6a8\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyPanel/PropertyPicker.js\":\"1b43cb8ad7352e91\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyPanel/PropertyRow.js\":\"f769e194a64f44ed\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyPanel/Rows.js\":\"fb3966a61716d9f1\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyPanel/actions.js\":\"8a75722fa5db5296\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyPanel/declarationOnly.js\":\"3c32e12d7eac3852\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyPanel/layout.js\":\"403477cb40aacf04\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyPanel/model.js\":\"c7417faf2c5de909\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyPanel/shapeUi.js\":\"2e64cb851a5eb671\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyPanel/shapes.js\":\"85d9d2d8d9d99c69\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyPanel/usePropertyEditingActivation.js\":\"4b4d0d6b0eeee21b\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyPanel/visibility.js\":\"d9a77729b874f865\",\"/knowledge-medium/pr-preview/pr-1955/src/components/propertyPanelSections.js\":\"5c1e09887a8e3f10\",\"/knowledge-medium/pr-preview/pr-1955/src/components/references/BlockEmbed.js\":\"dbacc0b3a125236b\",\"/knowledge-medium/pr-preview/pr-1955/src/components/references/BlockLink.js\":\"557ee40703c43004\",\"/knowledge-medium/pr-preview/pr-1955/src/components/references/BlockRef.js\":\"a8ac87045bd40ff1\",\"/knowledge-medium/pr-preview/pr-1955/src/components/references/CompactReferenceLink.js\":\"dc712b4506382020\",\"/knowledge-medium/pr-preview/pr-1955/src/components/references/ReferenceLink.js\":\"3f53638e16c85060\",\"/knowledge-medium/pr-preview/pr-1955/src/components/references/cycleGuard.js\":\"b5b360a4442eba68\",\"/knowledge-medium/pr-preview/pr-1955/src/components/references/cycleGuardContext.js\":\"476a950e23cc4b3b\",\"/knowledge-medium/pr-preview/pr-1955/src/components/references/linkInteraction.js\":\"17f3f3e272b0096d\",\"/knowledge-medium/pr-preview/pr-1955/src/components/references/referenceLayout.js\":\"d60e720e26164c17\",\"/knowledge-medium/pr-preview/pr-1955/src/components/references/useBlockRefAncestors.js\":\"1b16ee92df8f4c23\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/BlockGutter.js\":\"8cc83378c8779f56\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/BlockInfoDialog.js\":\"0caf26ecd167cef7\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/BlockReadText.js\":\"e8a73b55ab5b937b\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/BlockTypeBlockRenderer.js\":\"2d6b2298e3c977b3\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/BulletHoverCard.js\":\"7bcd80cc3ccd34e0\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/CodeMirrorContentRenderer.js\":\"d0058ddd8e07324c\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"b27940a043178522\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/ColumnResizeHandles.js\":\"5c3dc3073b3990e4\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"cb0f468c1946882c\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/DefaultBlockRenderer.js\":\"0390c841f6ccddfa\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/LayoutRenderer.js\":\"78f059f1725e8939\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/MarkdownContentRenderer.js\":\"eb7adb3ed9d20686\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/MissingDataRenderer.js\":\"829b370c045399d8\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/PanelRenderer.js\":\"1f519ac701a83280\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/PropertySchemaBlockRenderer.js\":\"b407b9f2e462343b\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/TopLevelRenderer.js\":\"84c20ff9e2118df6\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/blockGutterMode.js\":\"bbb3a70d6770c38c\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/blockTitleText.js\":\"5af94df9f877ecb3\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/fieldCreationKeydown.js\":\"fe463cd3fe9aa9d3\",\"/knowledge-medium/pr-preview/pr-1955/src/components/renderer/layoutRootContext.js\":\"a96a84a54a891750\",\"/knowledge-medium/pr-preview/pr-1955/src/components/typeChip/TypeChip.js\":\"010aeaab7225145e\",\"/knowledge-medium/pr-preview/pr-1955/src/components/typeChip/chipStyle.js\":\"f42479c9e6ed879b\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/anchored-floating.js\":\"b7f46a7a4093a901\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/button.js\":\"0814ab3601f82fab\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/card.js\":\"2cba1472fb0d75db\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/checkbox.js\":\"1b8888447217ec10\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/collapsible.js\":\"f793c4889331ec04\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/command.js\":\"8a3d4acd2e96bfcc\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/context-menu.js\":\"eaf97a204913bcf9\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/dialog.js\":\"4baa290a5e8e7fd4\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/dropdown-menu.js\":\"e8c6616428d34976\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/floating-listbox.js\":\"d1149c4cda032229\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/index.js\":\"e5b66e1b76f005a3\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/input.js\":\"acd9e8dbb8688fc6\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/kbd.js\":\"390d8b652fd797a1\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/label.js\":\"1773b56527664c2f\",\"/knowledge-medium/pr-preview/pr-1955/src/components/ui/textarea.js\":\"250cdbc6386ebbdd\",\"/knowledge-medium/pr-preview/pr-1955/src/components/useEditModeYieldKeepalive.js\":\"46f5d3d5723a273d\",\"/knowledge-medium/pr-preview/pr-1955/src/components/util/BootFallback.js\":\"c6ebd7fec9cd77c5\",\"/knowledge-medium/pr-preview/pr-1955/src/components/util/FocusedRowLazyMount.js\":\"c391cd5097bf470f\",\"/knowledge-medium/pr-preview/pr-1955/src/components/util/LazyViewportMount.js\":\"709b72b8065e106b\",\"/knowledge-medium/pr-preview/pr-1955/src/components/util/LocalDbCorruptionFallback.js\":\"fab3713fdf172b7e\",\"/knowledge-medium/pr-preview/pr-1955/src/components/util/error.js\":\"16b6f395888d6165\",\"/knowledge-medium/pr-preview/pr-1955/src/components/util/lazyMountRegistry.js\":\"2d69b06a5c31bf27\",\"/knowledge-medium/pr-preview/pr-1955/src/components/util/suspense.js\":\"6f1bd15228943562\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/CreateWorkspaceDialog.js\":\"2151d08ac6599cca\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/PendingInvitations.js\":\"742466dba5ae295d\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/SyncProgress.js\":\"3214edaba293d34a\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/UnlockProgress.js\":\"ae35d604d14648ec\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/WorkspaceKeyGate.js\":\"59692520673c20d3\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/WorkspaceSettingsDialog.js\":\"c43266d65cb1fc08\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/WorkspaceSwitcher.js\":\"67c09010d8978472\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/WorkspaceSyncGate.js\":\"c40c695612da26a6\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/conversion/ConversionFlow.js\":\"29d985a74e5a4d12\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/conversion/ConversionFlowHost.js\":\"1ca861c722742ac6\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/conversion/EncryptionSection.js\":\"736e9b1d11830dc2\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/conversion/attachmentPrompts.js\":\"2ca75d44114d1f9d\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/conversion/bundleFolderPrompts.js\":\"20e812bad61a7065\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/conversion/conversionFlowDeps.js\":\"f16704f152edcd60\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/conversion/conversionFlowStore.js\":\"e511664049b2da07\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/conversion/flowUi.js\":\"abccbed62cb5409c\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/conversion/useConversionRun.js\":\"c53116f34d3e6b3d\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/keyUi.js\":\"0a6706eb37e3f415\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/useCloseOnKeyLoss.js\":\"c52176312a10693d\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/useCloseOnServerE2ee.js\":\"0cd98f5449426d3a\",\"/knowledge-medium/pr-preview/pr-1955/src/components/workspace/workspaceUnlocked.js\":\"91c310ef0e8038eb\",\"/knowledge-medium/pr-preview/pr-1955/src/context/backgroundSubtree.js\":\"b556fdea042f377d\",\"/knowledge-medium/pr-preview/pr-1955/src/context/block.js\":\"6b5f5de2bb19ce07\",\"/knowledge-medium/pr-preview/pr-1955/src/context/layoutWsContext.js\":\"273a29ed00ae54c0\",\"/knowledge-medium/pr-preview/pr-1955/src/context/propertyDisplay.js\":\"f42aeff2c2f8144a\",\"/knowledge-medium/pr-preview/pr-1955/src/context/repo.js\":\"b3095e1ee12fcdb8\",\"/knowledge-medium/pr-preview/pr-1955/src/data/aliasClaim.js\":\"514ebe329a36ea07\",\"/knowledge-medium/pr-preview/pr-1955/src/data/aliasSeatNamespace.js\":\"afb0dfe62c052872\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/blockData.js\":\"fb581e11c9141a6c\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/blockType.js\":\"c5bd2c5d4efbc8c2\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/changeScope.js\":\"f1adf67c6bf164e5\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/codecs.js\":\"edafe44f3a999dac\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/derivedData.js\":\"0f038a2e96ce5325\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/errors.js\":\"6fd36c500c4e8951\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/events.js\":\"b608469d83b00fe4\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/handle.js\":\"3bb54e7d428981da\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/index.js\":\"c852cb3e7e13b2fb\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/mutator.js\":\"c1a68f5ce850b5c5\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/processor.js\":\"97b31e7318da7863\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/propertySchema.js\":\"740ba4e204119b0c\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/query.js\":\"5edbab618161906b\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/sameTxProcessor.js\":\"b61fc5f3c67bd9cb\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/schema.js\":\"3bb54e7d428981da\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/tx.js\":\"3bb54e7d428981da\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/typedBlockQuery.js\":\"8b9d1a258caec7e6\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/user.js\":\"348864af980d4151\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/valuePresetCore.js\":\"f16bc1f8672aa8f9\",\"/knowledge-medium/pr-preview/pr-1955/src/data/api/valuePresets.js\":\"740b3e6bb7458766\",\"/knowledge-medium/pr-preview/pr-1955/src/data/attachmentCleanerIOVerb.js\":\"df0692a94190b834\",\"/knowledge-medium/pr-preview/pr-1955/src/data/block.js\":\"ebe16ceb609cbe79\",\"/knowledge-medium/pr-preview/pr-1955/src/data/blockCache.js\":\"aef9461b250feb62\",\"/knowledge-medium/pr-preview/pr-1955/src/data/blockId.js\":\"b47a5073abb68425\",\"/knowledge-medium/pr-preview/pr-1955/src/data/blockLiveness.js\":\"6ed3c9b7da6da004\",\"/knowledge-medium/pr-preview/pr-1955/src/data/blockMerge.js\":\"8f49ab1caac5c0f9\",\"/knowledge-medium/pr-preview/pr-1955/src/data/blockSchema.js\":\"2c50a6acf4469a22\",\"/knowledge-medium/pr-preview/pr-1955/src/data/blockTypeLookup.js\":\"4a67667b11e601d9\",\"/knowledge-medium/pr-preview/pr-1955/src/data/blockTypes.js\":\"3e3fc5aa9d378da5\",\"/knowledge-medium/pr-preview/pr-1955/src/data/childrenView.js\":\"bf97a2bc50c04c2c\",\"/knowledge-medium/pr-preview/pr-1955/src/data/clientContext.js\":\"1e53c5a6cc8baeec\",\"/knowledge-medium/pr-preview/pr-1955/src/data/dbFileSiblings.js\":\"165c11c234ffe3de\",\"/knowledge-medium/pr-preview/pr-1955/src/data/definitionSeeds.js\":\"e67791d9d59274e3\",\"/knowledge-medium/pr-preview/pr-1955/src/data/derivedIds.js\":\"6b563412c4897b55\",\"/knowledge-medium/pr-preview/pr-1955/src/data/drawnSubtree.js\":\"13863eb07c6f8a95\",\"/knowledge-medium/pr-preview/pr-1955/src/data/facetBridge.js\":\"c666bd6993c0897d\",\"/knowledge-medium/pr-preview/pr-1955/src/data/facets.js\":\"4708e7118e1d9833\",\"/knowledge-medium/pr-preview/pr-1955/src/data/globalState.js\":\"1ed298b621c260af\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/aliasClaimRederiveProcessor.js\":\"7c12c10217814521\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/ancestorBatch.js\":\"2c4c0c67f8858f07\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/blockTypeTypeifyProcessor.js\":\"7e98ef8325681fc7\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/clientSchema.js\":\"c6de69b268b89025\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/commitPipeline.js\":\"a1f1d245ce5ae021\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/devAssertions.js\":\"dfafb6ebae30b737\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/firstSync.js\":\"5ffeec1028819450\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/freshInitialLoad.js\":\"47c752e91ebb401f\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/graphBackfillClaim.js\":\"90f9d14837e34a78\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/handleStore.js\":\"6a76bf36396bd63e\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/idleMarkerJobs.js\":\"aa5d789eecdec966\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/initialDownload.js\":\"27f27e0feb61b3ab\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/initializeClientDatabase.js\":\"5584a116cd7b5563\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/jsonCanonical.js\":\"829e5ff7bfece42f\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/kernelInvalidation.js\":\"d42ab9d5befbfc93\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/kernelProcessors.js\":\"e9a7d64917da9df0\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/kernelQueries.js\":\"73cf05b1dd4a8a9a\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/mergeTypeMembershipProcessor.js\":\"30a3d8cafd3068a9\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/normalizeReferencesProcessor.js\":\"0136c7f2ad6b7397\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/poolInstrumentation.js\":\"bd54876892490301\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/processorRunner.js\":\"6af890305adbc0ff\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/propertyCellBackfill.js\":\"ab5daf195ed13d41\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/propertyChildMint.js\":\"be86e99966b98c31\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/propertyChildrenProcessor.js\":\"a443dadb932ffe42\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/propertyDefinitionChangeProcessor.js\":\"b42dea6e417c04fa\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/propertyDefinitionSynthesis.js\":\"d8b785324a583ea9\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/propertyKeyScan.js\":\"df6b945e67d79b5b\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/propertySchemaResolution.js\":\"61ea544223571d4e\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/propertyValueEdits.js\":\"4447f3c3d1b19187\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/raiseProtocol.js\":\"880eee6e79f10a8c\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/readBatch.js\":\"ba7edf4d5bebca20\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/readerCatchUp.js\":\"66d41eec04bcc149\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/refProjection.js\":\"20414c488f6e24c2\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/referenceTargetLookups.js\":\"21558346988ef8a7\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/referenceTargetProcessor.js\":\"1ef94d447ad89698\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/replayMerge.js\":\"0ad3a09cd3c22208\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/sqlBinds.js\":\"9fa46225828296a2\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"429e22907b6738cd\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/syncObserver/arrivalProcessors.js\":\"f4ff1b7d8d331095\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/syncObserver/invalidate.js\":\"b6bf33241adab22c\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/syncObserver/materialize.js\":\"f97c4aafb2fe6e38\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/syncObserver/observer.js\":\"cd64c956e043b3f3\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/syncObserver/reconcile.js\":\"41bdfd21d6ba0772\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/timingMetrics.js\":\"59f8026c82e39ca0\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/treeQueries.js\":\"e3b67090d00252ca\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/txEngine.js\":\"f7e1bee6540f73c9\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/txSnapshots.js\":\"f2dbe877ae5f062b\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/typedBlockQuery.js\":\"f2621d8ccfcfd103\",\"/knowledge-medium/pr-preview/pr-1955/src/data/internals/undoManager.js\":\"db6353b59593fdf7\",\"/knowledge-medium/pr-preview/pr-1955/src/data/invalidation.js\":\"2a6030cf97a0df6f\",\"/knowledge-medium/pr-preview/pr-1955/src/data/kernelDataExtension.js\":\"6b28c1aa3f7874a7\",\"/knowledge-medium/pr-preview/pr-1955/src/data/kernelPage.js\":\"dbb60d68ff5ff28d\",\"/knowledge-medium/pr-preview/pr-1955/src/data/kernelValuePresetCores.js\":\"3a6d8f98b5a04fa1\",\"/knowledge-medium/pr-preview/pr-1955/src/data/localDbCorruptionSignal.js\":\"366ca6a59c485fa4\",\"/knowledge-medium/pr-preview/pr-1955/src/data/localDbStorage.js\":\"bd5c73136b8ae7c5\",\"/knowledge-medium/pr-preview/pr-1955/src/data/localDbVfs.js\":\"a79b7334c5772fb4\",\"/knowledge-medium/pr-preview/pr-1955/src/data/localSchema.js\":\"8990e2755f19083f\",\"/knowledge-medium/pr-preview/pr-1955/src/data/maintenance.js\":\"16ffb57be8dff140\",\"/knowledge-medium/pr-preview/pr-1955/src/data/mergeProperties.js\":\"a63928b2ba85edbf\",\"/knowledge-medium/pr-preview/pr-1955/src/data/metricsConsoleHook.js\":\"cfd30cb90d1ee121\",\"/knowledge-medium/pr-preview/pr-1955/src/data/migrationsPage.js\":\"fa93f2f13f28ffb9\",\"/knowledge-medium/pr-preview/pr-1955/src/data/mutators.js\":\"e0d02c868e4b78ab\",\"/knowledge-medium/pr-preview/pr-1955/src/data/orderKey.js\":\"f7582497c77b4a54\",\"/knowledge-medium/pr-preview/pr-1955/src/data/orderKeyPlacement.js\":\"aba43006bc4fed25\",\"/knowledge-medium/pr-preview/pr-1955/src/data/outlineSurface.js\":\"2c79f57cdcd6b412\",\"/knowledge-medium/pr-preview/pr-1955/src/data/pendingEditorContent.js\":\"fd7be501ea0448f8\",\"/knowledge-medium/pr-preview/pr-1955/src/data/pendingUploadsSql.js\":\"c632cc851c3cc289\",\"/knowledge-medium/pr-preview/pr-1955/src/data/pluginStateExtensions.js\":\"56274fa8c1dcbe29\",\"/knowledge-medium/pr-preview/pr-1955/src/data/powerSyncLogger.js\":\"6527ae222ebb75a1\",\"/knowledge-medium/pr-preview/pr-1955/src/data/projectorRuntime.js\":\"0963bbf79d36e4ee\",\"/knowledge-medium/pr-preview/pr-1955/src/data/properties.js\":\"4217f3433a532b33\",\"/knowledge-medium/pr-preview/pr-1955/src/data/propertiesPage.js\":\"8ad2b20315fe3e19\",\"/knowledge-medium/pr-preview/pr-1955/src/data/propertyChildren.js\":\"123be67d0fdfefd0\",\"/knowledge-medium/pr-preview/pr-1955/src/data/propertyDefinitionFanout.js\":\"60691678f533e937\",\"/knowledge-medium/pr-preview/pr-1955/src/data/propertyDefinitionMetadata.js\":\"82546a990d886791\",\"/knowledge-medium/pr-preview/pr-1955/src/data/propertyDefinitionRegistry.js\":\"7ddfdf1911bf44fc\",\"/knowledge-medium/pr-preview/pr-1955/src/data/propertyDisplayMode.js\":\"ca76cc27d23db5dd\",\"/knowledge-medium/pr-preview/pr-1955/src/data/propertyRowCreation.js\":\"9f84aced99cb9d4d\",\"/knowledge-medium/pr-preview/pr-1955/src/data/propertySchemaCreation.js\":\"1f4f78bebc25f9e3\",\"/knowledge-medium/pr-preview/pr-1955/src/data/propertySeeds.js\":\"96540ff5e2f24660\",\"/knowledge-medium/pr-preview/pr-1955/src/data/recentsPage.js\":\"8cb5d859faa592b3\",\"/knowledge-medium/pr-preview/pr-1955/src/data/refTargetComparableProperty.js\":\"6c2cfb65ad529b00\",\"/knowledge-medium/pr-preview/pr-1955/src/data/referenceBlock.js\":\"40fdb30de51502a4\",\"/knowledge-medium/pr-preview/pr-1955/src/data/rejectedUploads.js\":\"bccbaa2b85d2c0d1\",\"/knowledge-medium/pr-preview/pr-1955/src/data/releasePowerSyncConnection.js\":\"84dc1e0acc7ce7c8\",\"/knowledge-medium/pr-preview/pr-1955/src/data/repo.js\":\"5328cbd0f76ac276\",\"/knowledge-medium/pr-preview/pr-1955/src/data/repoProvider.js\":\"6915acb9c4646b97\",\"/knowledge-medium/pr-preview/pr-1955/src/data/rowProperty.js\":\"cd74bf8253d78475\",\"/knowledge-medium/pr-preview/pr-1955/src/data/searchFilter.js\":\"b7eb5efcbd265e63\",\"/knowledge-medium/pr-preview/pr-1955/src/data/seedIdentityLedger.js\":\"b0c9a6d2bb0f5613\",\"/knowledge-medium/pr-preview/pr-1955/src/data/stateBlocks.js\":\"d9937f83cacd5154\",\"/knowledge-medium/pr-preview/pr-1955/src/data/structuralEditPolicy.js\":\"a60eb7adbbf5589a\",\"/knowledge-medium/pr-preview/pr-1955/src/data/structuralInsert.js\":\"89b039adc428842c\",\"/knowledge-medium/pr-preview/pr-1955/src/data/subtreeDelete.js\":\"8dec91d92ad2dfe4\",\"/knowledge-medium/pr-preview/pr-1955/src/data/syncStreamLock.js\":\"f1b1fcab10e0a75d\",\"/knowledge-medium/pr-preview/pr-1955/src/data/syncedTableSqlRecognizer.js\":\"9b223c1c9775c1ff\",\"/knowledge-medium/pr-preview/pr-1955/src/data/syncedTableWriteGuard.js\":\"bde2ab85d1d0e71c\",\"/knowledge-medium/pr-preview/pr-1955/src/data/targets.js\":\"ae3925b210ce88c1\",\"/knowledge-medium/pr-preview/pr-1955/src/data/typeColors.js\":\"210abf1f9faf4d6f\",\"/knowledge-medium/pr-preview/pr-1955/src/data/typeDefinitionMetadata.js\":\"96f778e826125cfd\",\"/knowledge-medium/pr-preview/pr-1955/src/data/typeDefinitionRegistry.js\":\"2169784c9121c00c\",\"/knowledge-medium/pr-preview/pr-1955/src/data/typeExtraction.js\":\"c7ca1401b62481c3\",\"/knowledge-medium/pr-preview/pr-1955/src/data/typeInitialValues.js\":\"7f4dd4a7a1dbf9f0\",\"/knowledge-medium/pr-preview/pr-1955/src/data/typePropertyGroups.js\":\"a1e7b0d0f7d0f59c\",\"/knowledge-medium/pr-preview/pr-1955/src/data/typeSeeds.js\":\"4162f29512818fa8\",\"/knowledge-medium/pr-preview/pr-1955/src/data/typeTagger.js\":\"32aaed1f2c2aab6c\",\"/knowledge-medium/pr-preview/pr-1955/src/data/typedRecords.js\":\"32d67c9dde13d7e0\",\"/knowledge-medium/pr-preview/pr-1955/src/data/typesPage.js\":\"93ab360a8e930e05\",\"/knowledge-medium/pr-preview/pr-1955/src/data/userPrefs.js\":\"691ee52e5114c5fe\",\"/knowledge-medium/pr-preview/pr-1955/src/data/userSchemasService.js\":\"beae0a1f72c0a441\",\"/knowledge-medium/pr-preview/pr-1955/src/data/userTypesService.js\":\"4eed074f72308d3d\",\"/knowledge-medium/pr-preview/pr-1955/src/data/valuePresetRegistry.js\":\"a6533b383a593aea\",\"/knowledge-medium/pr-preview/pr-1955/src/data/visibleChildren.js\":\"b8f7becd627672c1\",\"/knowledge-medium/pr-preview/pr-1955/src/data/workspaceConversion.js\":\"2d0dfa083156610f\",\"/knowledge-medium/pr-preview/pr-1955/src/data/workspaceFirstSync.js\":\"9a55577a1890941b\",\"/knowledge-medium/pr-preview/pr-1955/src/data/workspaceIdNamespace.js\":\"941a94d82faa65d7\",\"/knowledge-medium/pr-preview/pr-1955/src/data/workspaceSchema.js\":\"71646ccddb8f2b53\",\"/knowledge-medium/pr-preview/pr-1955/src/data/workspaces.js\":\"241606532914c962\",\"/knowledge-medium/pr-preview/pr-1955/src/data/writeAheadLog.js\":\"35881f57fd344536\",\"/knowledge-medium/pr-preview/pr-1955/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1955/src/editor/BlockPasteShellDecorator.js\":\"9c6ae481af30d7ea\",\"/knowledge-medium/pr-preview/pr-1955/src/editor/atTrigger.js\":\"bb6b3bc4c40a92de\",\"/knowledge-medium/pr-preview/pr-1955/src/editor/autocomplete.js\":\"00450cf9e6735ed6\",\"/knowledge-medium/pr-preview/pr-1955/src/editor/codeMirrorExtensions.js\":\"821b56222625aaf5\",\"/knowledge-medium/pr-preview/pr-1955/src/editor/contentFlush.js\":\"fd56d6620be6d399\",\"/knowledge-medium/pr-preview/pr-1955/src/editor/defaultInteractions.js\":\"a92ed7ed33ffea17\",\"/knowledge-medium/pr-preview/pr-1955/src/editor/editSettleSignal.js\":\"c766c1b0db8de270\",\"/knowledge-medium/pr-preview/pr-1955/src/editor/insertImage.js\":\"9476b7cb5f6cb852\",\"/knowledge-medium/pr-preview/pr-1955/src/editor/referenceCompletionRange.js\":\"5666c27d24c679a1\",\"/knowledge-medium/pr-preview/pr-1955/src/editor/referenceTargetTypes.js\":\"12b92d545d0cc2bc\",\"/knowledge-medium/pr-preview/pr-1955/src/editor/syntaxContext.js\":\"b9e1b306a280d4c7\",\"/knowledge-medium/pr-preview/pr-1955/src/editor/triggerMatch.js\":\"689572c8600dae0a\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/AppRuntimeProvider.js\":\"2c18b2b36c55faac\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/BlockFocusShellDecorator.js\":\"e7cc5bc1848eccd3\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/ExtensionRenderBoundary.js\":\"c25003775e7dc58e\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/PanelContentRecovery.js\":\"c13c360262d33aa5\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/apiCatalog.js\":\"bc008bf22dcb6744\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/appRuntimeController.js\":\"7c14ddfb0491c1fd\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/approveExtensionHere.js\":\"6454723d9a6279e4\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/armedCutAppMount.js\":\"23ec35ace252b28d\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/batchableKeyedStore.js\":\"7bb6d90cb35b313b\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/blockInteraction.js\":\"ff1199366ed1fe01\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/blockSelectionAction.js\":\"0da23b4ee0999886\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/buildApprovalRecord.js\":\"dd45e577f8103386\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/compileExtensionModule.js\":\"84e0c6d147d6e8b9\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/compiledModuleCache.js\":\"4a9ffa81c9628862\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/continuousGestures.js\":\"5c3e217950588462\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/core.js\":\"8c86decfae504c34\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/defaultRenderers.js\":\"c4abaedf926792ce\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/definitionFanoutAppMount.js\":\"6c858b5976583d8c\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/dialogAppMount.js\":\"28c3b7d6c9bd6248\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/dynamicExtensionSeeds.js\":\"b94b62bebbe9894a\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/dynamicExtensions.js\":\"ef8e5fe6a2c058a9\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/exampleExtensions.js\":\"a6a9d72a0e6b5c1c\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/extensionApprovalStatus.js\":\"348c102ec8365662\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/extensionImportPolicy.js\":\"12001f4654a0aed6\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/extensionLoadErrorToast.js\":\"49d782157988216d\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/extensionLoadErrors.js\":\"0f73964d1a536b72\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/extensionLookup.js\":\"adee79c50cd05011\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/extensionToggles.js\":\"4f06e61d56ae33bc\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/extensionUtilitiesCss.js\":\"624d63f0d0644925\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/kernelPageDeletionGuard.js\":\"cbd867cbaa03aab3\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/liveRuntime.js\":\"44daea19259498c6\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/normalizeExtensionSource.js\":\"eb6798949f8519a2\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/openExtensionsSettings.js\":\"449a500dab96836e\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/overridesCache.js\":\"efddf710f805ec02\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/pluginIds.js\":\"be39c4fd37d99863\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/processorRejectionToast.js\":\"e599030ae5354f0f\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/runtimeActions.js\":\"315b3affd94589cc\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/runtimeContext.js\":\"7ec10d6ee55ac4d4\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/staticAppExtensions.js\":\"43538be302e650a1\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/staticDataExtensions.js\":\"9a770bd575d6ce8c\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/toastAppMount.js\":\"6abaaaea7e0884a4\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/transpileExtension.js\":\"a4d32f492b15304c\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/useOverrides.js\":\"e9b33897c444302f\",\"/knowledge-medium/pr-preview/pr-1955/src/extensions/useShortcutSurfaceActivations.js\":\"8034ad30588b2e86\",\"/knowledge-medium/pr-preview/pr-1955/src/facets/discoverToggleTree.js\":\"2724567a5390bdd9\",\"/knowledge-medium/pr-preview/pr-1955/src/facets/facet.js\":\"b2493b90ab467de2\",\"/knowledge-medium/pr-preview/pr-1955/src/facets/resolveAppRuntime.js\":\"dea35f815ae382c9\",\"/knowledge-medium/pr-preview/pr-1955/src/facets/runtimeEvents.js\":\"6ee083d03195f94a\",\"/knowledge-medium/pr-preview/pr-1955/src/facets/togglable.js\":\"ebe6a8c428ca8e93\",\"/knowledge-medium/pr-preview/pr-1955/src/facets/variantFacet.js\":\"09707620c81f2e70\",\"/knowledge-medium/pr-preview/pr-1955/src/facets/verbFacet.js\":\"581c1e4bcfeed1ca\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/block.js\":\"e9ced0285906f190\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/focusedChild.js\":\"d2036d15988d24b2\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/propertySchemas.js\":\"878f559bef8e7995\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/typeRegistry.js\":\"1fea9c67ee0a5f4b\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/useAncestorCrumbs.js\":\"ba24262eab47fca7\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/useAutocompleteListbox.js\":\"f45b8f332c2cd0b1\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/useDebouncedSearch.js\":\"bc89692c93f0e1b1\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/useDebouncedValue.js\":\"03bde792d41d6934\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/useFacetValue.js\":\"c8d733ed8fcad35c\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/useIsFocalRender.js\":\"fd322eed3cab2591\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/useIsReadOnly.js\":\"18dfde9e6ce6eed3\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/useMaterializeBacklog.js\":\"d6b5a4ff3ea1674b\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/useMinuteClock.js\":\"d2b037896e442dd2\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/usePanelLayoutProjection.js\":\"e52affd3bb65bd30\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/usePendingInvitations.js\":\"ba5ce58589cc444c\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/useRendererRegistry.js\":\"7dc63429ba7aef50\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/useRetainedFieldRows.js\":\"9db70fe948472715\",\"/knowledge-medium/pr-preview/pr-1955/src/hooks/useWorkspaces.js\":\"4868704313f697ab\",\"/knowledge-medium/pr-preview/pr-1955/src/lib/utils.js\":\"8652dc018f032018\",\"/knowledge-medium/pr-preview/pr-1955/src/main.js\":\"d5ca87938bb9adef\",\"/knowledge-medium/pr-preview/pr-1955/src/markdown/MarkdownImage.js\":\"a0bbf5d418bfe030\",\"/knowledge-medium/pr-preview/pr-1955/src/markdown/blockSeparators.js\":\"724591203614350b\",\"/knowledge-medium/pr-preview/pr-1955/src/markdown/context.js\":\"c24fa4b52b6c0615\",\"/knowledge-medium/pr-preview/pr-1955/src/markdown/defaultMarkdownExtension.js\":\"e576afffd159bd59\",\"/knowledge-medium/pr-preview/pr-1955/src/markdown/extensions.js\":\"8bcbfb37cb055460\",\"/knowledge-medium/pr-preview/pr-1955/src/markdown/renderMarkdownHtml.js\":\"c1b7eb67d50d39b1\",\"/knowledge-medium/pr-preview/pr-1955/src/minimal-editor.js\":\"5963239938de5fc4\",\"/knowledge-medium/pr-preview/pr-1955/src/paste/armedCut.js\":\"2187fd90e68e26e5\",\"/knowledge-medium/pr-preview/pr-1955/src/paste/captureMediaVerb.js\":\"d27107a681f6870f\",\"/knowledge-medium/pr-preview/pr-1955/src/paste/clipboard.js\":\"3a276702a05a151d\",\"/knowledge-medium/pr-preview/pr-1955/src/paste/decision.js\":\"532932629e2e6fbf\",\"/knowledge-medium/pr-preview/pr-1955/src/paste/operations.js\":\"8f008be5e590e169\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/account-header/AccountHeaderItem.js\":\"87d6de84d0e895f3\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/account-header/index.js\":\"59b7df7d3d128434\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"4deb38a335d590b0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-dispatch-companion/askAgent.js\":\"c51f1ca96dd12707\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-dispatch-companion/askedStore.js\":\"fb06b3a2a42ada8a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"f4320ad58ff69025\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-dispatch-companion/chipState.js\":\"600f60a58c559f9b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-dispatch-companion/dataExtension.js\":\"7e21019573e38a61\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-dispatch-companion/index.js\":\"a278052cc6d2688c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"fe557eace96dc878\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-dispatch-companion/retryAgent.js\":\"4055326f0bca1152\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-dispatch-companion/schema.js\":\"0156d69618f3de51\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/AgentTokensDialog.js\":\"10f909e58f9eeeec\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/BridgePairingDialog.js\":\"aad013ce6bfde131\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/addMedia.js\":\"ccd100cdf6b951ea\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/agentViews/backlinks.js\":\"88780e8a845563f1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/agentViews/block.js\":\"80802be3c30b0321\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/agentViews/context.js\":\"f4d94c358069b107\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/agentViews/displayIds.js\":\"99f9c5f302fab1d9\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/agentViews/index.js\":\"f0c7e1ea4cfc6c57\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/agentViews/outline.js\":\"869b6fe791a3d9f3\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/agentViews/properties.js\":\"dfad589cdaa055ba\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/agentViews/refs.js\":\"302bf73e78b6c3cf\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"ebf7759574250004\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/agentViews/search.js\":\"4c80c1b8752ec4c4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/agentViews/shared.js\":\"1ee2314d27fd9c8e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"e0136d2831d22274\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/agentViews/text.js\":\"c3b7c0905125d95d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/agentWrites.js\":\"46d005d552c859d4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/authoringCatalog.js\":\"bf536ec1c17daf57\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/blockRefTargets.js\":\"f5ec3fa123343944\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/bridge.js\":\"0f14bff891595bd8\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/bridgeLoop.js\":\"99a816e23b33276e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/changeHistory.js\":\"a7c9915219fefe7d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/commands.js\":\"4fdbd461cbc31297\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/commentsCommands.js\":\"08d61542ee9aa192\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/dataExtension.js\":\"b12d836f319a9d37\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/dataModelGuide.js\":\"609c7502cc2ab770\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/dayPropertyInputs.js\":\"a41591615134b544\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/describeRuntime.js\":\"a002382bf4789720\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/extensionLint.js\":\"79300feaecf0e0e3\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/foreignUserPageGuard.js\":\"5156d604497ea3c4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/grainAudit.js\":\"8322efb3c7116ace\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/healthCommand.js\":\"3e608c551272e1f5\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/index.js\":\"d9015643b62bd52c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/presetIdentity.js\":\"7d6c09e18643c568\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"356b9bd5237d2616\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/readMedia.js\":\"a2255c09b18172a6\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/schema.js\":\"63cc95143b8d7588\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/serialization.js\":\"3e4faf0e8a7603fb\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/targets.js\":\"6980b48ad8eccc34\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/tokens.js\":\"2e093c648aadd098\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/watchEvents.js\":\"5b9ada9d6546b1db\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/workspaceGuard.js\":\"e76d7c8e277e3239\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/agent-runtime/writeCommands.js\":\"6e54ddeb8901cd8d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/alias/AliasCollisionToast.js\":\"5f297045e1b76ec8\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/alias/DuplicateNameBanner.js\":\"7ba95205a2be0331\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/alias/collisionMerge.js\":\"ffad153dbd86de68\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/alias/dataExtension.js\":\"aa463a105dd14df8\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/alias/index.js\":\"cbf9f442e66a2d68\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/alias/mergeCollisionAction.js\":\"90c5c518095feca4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/alias/pageStyling.js\":\"b2f298a0cc873d92\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/alias/rejectionToast.js\":\"ca290e5ee825cab5\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/alias/syncProcessor.js\":\"1772104ebcd868f2\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/actions.js\":\"5957a0d615379671\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/addComment.js\":\"3181cff2a0c411b2\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/anchor.js\":\"36368f46be497387\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/anchorState.js\":\"2ec851ae85896fd7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/commentCard.js\":\"12f2030dcb00840e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/commentLinks.js\":\"4af4231b7b3a1ae1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/commentMoveActions.js\":\"d191e3adeb942b51\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/commentTargetPicker.js\":\"c267cef684615572\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/confirmThreadDeletion.js\":\"4fe62405360e4d8b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/container.js\":\"f8efc03526385046\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/dataExtension.js\":\"d8d041262762e23a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/deleteComment.js\":\"f4a10c44760490d0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/highlights.js\":\"cd834c6c2c930e0e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/index.js\":\"ec2888308a551a49\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/linkedCommentsPill.js\":\"b7a4f2c341086df6\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/margin.js\":\"dec6f916ded47556\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/marginAnchorLinks.js\":\"7028b33f61090467\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/marginSchema.js\":\"0343a1f7f116cf6e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/newComment.js\":\"d0d3031c9e21a218\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/placement.js\":\"d64a48090c28b548\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/queries.js\":\"49781dcc0b3763fd\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/quotePosition.js\":\"c127b2824cb95ace\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/quotedIn.js\":\"2032f2745c5497fa\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/quotedRange.js\":\"85d966778263ad67\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/rangeRefs.js\":\"54ccb832696d2918\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/readHighlights.js\":\"bf3a17b3d9cde872\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/readSelection.js\":\"e29db719fee6ffba\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/readSelectionUi.js\":\"5f1011e5b3117550\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/reanchor.js\":\"9f829e5e638999bf\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/schema.js\":\"14d58dfc4f798638\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/scope.js\":\"b0c9959b37ba371d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/scopeThreads.js\":\"19c5eeb549a5fe86\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/splitRetarget.js\":\"7b1552eb23dd01c0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/suggestionCard.js\":\"838ad16281131d79\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/suggestions.js\":\"d2ca9b6c5bc51ffd\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/summaries.js\":\"a7f1f896b893e877\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/summaryBatch.js\":\"457884f90129e8ab\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/surface.js\":\"251b7c0786b264ed\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/threadNavigation.js\":\"ae2d3dcc02b1fbc0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/threads.js\":\"074a14a32de679b9\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/ui.js\":\"b389ed3754019979\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/annotations/uiStore.js\":\"c19181436685b860\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/app-intents/appIntents.js\":\"c4af8dbb9767c1ab\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/app-intents/index.js\":\"0093afee51f378a6\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/app-update-prompt/index.js\":\"c7e573af563c170a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/app-update-prompt/status.js\":\"c3bc3447bbf09d28\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"352abcb29c9cf966\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/MediaBlockRenderer.js\":\"cf05c61b5ce29736\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/MediaDownLaneReplicator.js\":\"1132084e17d7fb60\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/MediaUploadReconciler.js\":\"b031b70415af7e67\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/assetDownLane.js\":\"9d95fd77109ae513\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/assetResolver.js\":\"3eae6fd2bfba9489\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/assetUpload.js\":\"1d2dc9120535a717\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/attachmentCleanerIO.js\":\"a9fe61359064707c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/audit/supabaseAuditIO.js\":\"73db0e82458b2d49\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/blobStore.js\":\"a381a9d83ef3fc33\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/browserMedia.js\":\"b16d79e7e47c9497\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/byteStore.js\":\"9d23167ab6ded996\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/cleanerIO.js\":\"7e3671e410db4275\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/cleanupAttachments.js\":\"468bb81733199c9b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/dataExtension.js\":\"b03a65ec0b9c260e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/downLane.js\":\"c6bfbfd88f8b529c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/index.js\":\"84df45771743e7e4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/insertImageContribution.js\":\"d5c0e3a3f81d0940\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/laneArming.js\":\"dbd1000d06904908\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/laneLock.js\":\"67953c4307e99883\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/mediaBlock.js\":\"0024821871497e2b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/mediaCapture.js\":\"eeed8a23d138981e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/mediaLanes.js\":\"ce07f678b18961e6\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/mediaViewers.js\":\"604930b2329c9616\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/mediaViewersFacet.js\":\"ab0560abed8f7c0a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/pasteCapture.js\":\"b3c1c71a351bba26\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/resolver.js\":\"6d08a6ddf6eb116d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/retryUploadsAction.js\":\"ecaa771ea9ce5430\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/storagePaths.js\":\"7b316e250ddcf478\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/uploadDrain.js\":\"2633b47c9d008350\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/uploadLaneStatus.js\":\"54f5feb1ac9427aa\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/uploadReconcile.js\":\"5fc394bcd6dded48\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/uploadRecovery.js\":\"efc31b7f7d291ce5\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/uploadStore.js\":\"04d8c5e9457fe270\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/attachments/useAssetObjectUrl.js\":\"a5085a99a64c9763\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"a0678c47241d37c1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks-view/BacklinksViewSection.js\":\"46b0f471c10290ed\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks-view/facet.js\":\"12548e44cfc68239\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks-view/index.js\":\"9892fcd768cab7ba\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks-view/prop.js\":\"ec09c1c8178578e9\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/BacklinkFilters.js\":\"b337b087765dd90e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"b855f948d4d6c800\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/BlockEntry.js\":\"e7eb7358df0d24aa\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/LinkedReferences.js\":\"4ca0c85627da82e2\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"d55b967f2307ad6c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/dailyNoteDefaults.js\":\"13940a68890a7555\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/dataExtension.js\":\"ef12d581b02d6e64\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/edgeExclusions.js\":\"6c017e97c15296df\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/filterProperty.js\":\"5e94f716571993ed\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/index.js\":\"0c1079a0a6d83ac2\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"208d09b7209a4887\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/inline-counts/applies.js\":\"e7a99872feb0d0c1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/inline-counts/countQuery.js\":\"040d20c6621ae4f1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/inline-counts/expansionStore.js\":\"880023dcadeb1562\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/inline-counts/index.js\":\"6a97117fff018f95\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"1872c77491a02a74\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/presentationInvalidation.js\":\"92de1260239b73d4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/propertyEditorOverride.js\":\"ce11f407f0940467\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/propertyFilter.js\":\"8f2b5a17d5528233\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/query.js\":\"992d2cab9eb6f283\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/resolveFilter.js\":\"a6114be8a42ca217\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/sourceBatch.js\":\"941394ff46e293cc\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/sources.js\":\"72f6d12d2f4c6e1d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/useBacklinks.js\":\"abb6605ccfa88688\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"0e5c47896ac9e272\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/birthday/BirthdayCelebration.js\":\"27a6bc17c1c0ab37\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/birthday/BirthdayOverlay.js\":\"ca2778d111d23e78\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/birthday/gate.js\":\"dcf2476865b3649b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/birthday/index.js\":\"90fb2850da59bf84\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/birthday/wolfTheme.js\":\"5055c616079fcf45\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-drag/BlockDragLayer.js\":\"8e173f4e1af48375\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-drag/dragController.js\":\"cdb7049c45ddc450\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-drag/dropTarget.js\":\"08b35091ed09d8aa\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-drag/index.js\":\"c7876b11dbc174e7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-drag/projection.js\":\"ca93f23df4a1318d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-info/BlockMetaCard.js\":\"979f1ee1ac4ca76f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-info/index.js\":\"a6dcfea6b504cca6\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-tagging/AddTagDialog.js\":\"0000bd9daf26a920\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"a0d814a99755dcf3\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-tagging/TagNameIssueHint.js\":\"805272e5f596c318\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-tagging/addTagAction.js\":\"d347deeae34a7423\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-tagging/appendTag.js\":\"ea13c556c207b13d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-tagging/config.js\":\"1ba0d347e3528ae0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-tagging/dataExtension.js\":\"eb3eda2b3aa76d48\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-tagging/index.js\":\"f42412cd6fa04d17\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/block-tagging/propertyEditorOverride.js\":\"f69e4753d53dbddc\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/breadcrumbs/BreadcrumbList.js\":\"5d188470308218a9\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"829ac42456d236cf\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/breadcrumbs/Breadcrumbs.js\":\"9b8398beee3ec7c6\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"ad58d6456e0aa7e6\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"1dd574cab9d9118a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/breadcrumbs/index.js\":\"2b6ec615785546f3\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"de9ac43f68f5612a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/character-counter/CharacterCountItem.js\":\"321cdf26f164e8d0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/character-counter/ProfilePropertyEditor.js\":\"cf702863fd7f1b6c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/character-counter/actions.js\":\"20d0cc41580dbbce\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/character-counter/blockType.js\":\"3cf5f63c2f1dca7d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/character-counter/charCount.js\":\"090181ac3d61111f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/character-counter/dataExtension.js\":\"75b08b298882694e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/character-counter/index.js\":\"ed164dd86f699dd2\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/character-counter/profiles.js\":\"c2d71b5920008d08\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/character-counter/properties.js\":\"74bc627cb65bacb1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/character-counter/subtree.js\":\"99bcd6c4b69096e4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/character-counter/textCounts.js\":\"466c5876feb5eca5\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/colemak-keybindings/index.js\":\"2ae6c86151da1412\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/command-palette/CommandPalette.js\":\"224f88958ae52c13\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/command-palette/HeaderItem.js\":\"73843e37f1d0b951\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/command-palette/context.js\":\"2005d620339ace8d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/command-palette/index.js\":\"b0180f39cf6bc310\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/command-palette/selection.js\":\"c0e94da305b10b40\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/command-palette/toggleStore.js\":\"5ed36bb8ac191d1f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/command-palette/useCommandPaletteActions.js\":\"b213187eb2e228e5\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/contributors/ContributorBadges.js\":\"c3d75e845c6aebfb\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/contributors/ProfilePicture.js\":\"6c90e15da07c187a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/contributors/author.js\":\"658f0d345f366e1e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/contributors/codeMirrorExtensions.js\":\"decd1193e6b00f4c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/contributors/dataExtension.js\":\"b7590e0f60870d6e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/contributors/index.js\":\"f6057ceec9639a50\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/contributors/mentionAutocomplete.js\":\"757093aef2c8b99d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/contributors/processor.js\":\"7d46fd75ca82364e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/contributors/profiles.js\":\"6330c6e393f05c07\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/contributors/queries.js\":\"27062f3ad7eb8715\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/contributors/schema.js\":\"4349af4236aa0ea7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/contributors/useCommentAuthor.js\":\"2a8b0f7555d6ca60\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"0dbbc00c61c4192d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/cursor-follows-scroll/followOrigin.js\":\"6aa82ee23df3110f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/cursor-follows-scroll/index.js\":\"891ef50c5a2f654f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"d067052ba37d96de\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"0128349ee3f27ed3\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/CalendarGrid.js\":\"54678c6e807a663c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/DailyNotePicker.js\":\"34dbd65c3f011fb9\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"761dbc7184d4fca5\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/DateNavDecorator.js\":\"809de0097f9b33df\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/DateScrubOverlay.js\":\"87162fa4184d26bf\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/DayPropertyControl.js\":\"766c4aaef666a13a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/DayValueReferenceControl.js\":\"f19c1f7d21a0fe81\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/HeaderItem.js\":\"e642de9a8d3b6b4f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/ReschedulePicker.js\":\"7aec4ca064dc4961\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/SpreadDatesDialog.js\":\"4ef6a1868bc21a94\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/actions.js\":\"8346d0747eb1cb84\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/blockDateAdapter.js\":\"340ba13c5d638890\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/calendar.js\":\"31321f22104044ea\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/dailyNotes.js\":\"36801559d0527050\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/dataExtension.js\":\"54fcd479366ecf13\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/dateScrubActions.js\":\"31a3c785c137bd48\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/dateScrubGesture.js\":\"1860f45bb09ac85e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/dateScrubGestureActions.js\":\"1d3e0020dbf6e770\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/dateScrubRecognizer.js\":\"32d20bc2cb62dd4c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/dayProperty.js\":\"f86a98589e758d1f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"3ae3a7a750d7132f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/deletionGuard.js\":\"61cdcb5dec50121e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/dueQuery.js\":\"e69a62d6f80a7b43\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/index.js\":\"1d2fceb4bf3cd1c4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/landing.js\":\"0803debd58742816\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/localSchema.js\":\"fe81d11e7acdcaad\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/referenceDateAdapter.js\":\"1b9d0a511f4cb2a7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/rescheduleAction.js\":\"847d199a3b10ee80\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/schema.js\":\"e1b32e77aa800a3a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/spreadBlockDates.js\":\"7d22b592a0aa8705\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/spreadDatesAction.js\":\"a7d647ea9e406200\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/today.js\":\"a6f69b41a6a0e03a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"5e1e7e0884d1fa8a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"54309e6f56a0a51f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/data-integrity/audit.js\":\"b34bfa424845da0e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/data-integrity/auditAction.js\":\"7b05ae82330b1a85\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/data-integrity/auditRanges.js\":\"239d47709f9401e7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/data-integrity/diagnosticsSource.js\":\"3455b99df0764c85\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/data-integrity/divergenceScan.js\":\"abaae1197c29cfed\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/data-integrity/index.js\":\"a13f2e3b6acb5040\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/data-integrity/propertyChildrenChecks.js\":\"9b9d5230f6ee5659\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/data-integrity/referencesMirror.js\":\"f93157d90d05973c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/data-integrity/rowJson.js\":\"d03b5c6441028f32\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/data-integrity/schedule.js\":\"97295c007232efed\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/data-integrity/store.js\":\"cd631473b4706e8d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-maintenance/action.js\":\"1e8b41e157177185\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-maintenance/index.js\":\"79b12d5f3fac5bf3\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-maintenance/plugin.js\":\"aef92ed5676b5d04\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"9efd851aca671e64\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-mirror/actions.js\":\"0599cda9d3df6618\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-mirror/changeMarker.js\":\"c7ec9443873ae3ff\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-mirror/diagnostics.js\":\"37bef5f64ddb6543\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-mirror/fileSystemAccess.js\":\"e6f945ad10bc984e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-mirror/filenames.js\":\"72f6fdaf8eaf8476\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-mirror/index.js\":\"fa86b7655f6aed9b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-mirror/mirror.js\":\"a9ca537b99bfd130\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-mirror/runLock.js\":\"bffe11a426a44909\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-mirror/runtimeHealth.js\":\"293133086f539fde\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-mirror/schedule.js\":\"ffa8c6a025364c2b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/db-mirror/store.js\":\"a73747cff4b40548\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/default-themes/index.js\":\"cc6980d03e91ad6f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/default-themes/themes.js\":\"d2f25b027dbf9671\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/diagnostics/facet.js\":\"53294f632320f4c3\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/diagnostics/useDiagnostics.js\":\"435c190c54551545\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extension-prompts/dismissals.js\":\"a35c6f2102febc70\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extension-prompts/index.js\":\"07d88ce9f7fb9faa\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extension-prompts/status.js\":\"cdec994306d5e0f5\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extension-prompts/store.js\":\"b46834b2e6cc74ce\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"42fc68444f81d9c5\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extensions-settings/ExtensionsSettings.js\":\"928edc827a6d8414\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extensions-settings/actions.js\":\"d9bbddec36e9f717\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extensions-settings/config.js\":\"08b5e365511ab24c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extensions-settings/dataExtension.js\":\"caa0b9d4a1b7b382\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extensions-settings/effect.js\":\"d6effa162c85f204\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extensions-settings/index.js\":\"7e89f5273adef848\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extensions-settings/propertyEditorOverride.js\":\"e1dfa0b4bd033b31\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extensions-settings/useToggleTree.js\":\"57562e16c441ca64\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extract-type/ExtractTypeDialog.js\":\"09321573b223742e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"03d7b505e91e8ce3\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extract-type/PropertyShapePicker.js\":\"f5d51750d1c91fb8\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extract-type/action.js\":\"420d14c4e5ab420d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/extract-type/index.js\":\"d98d838a3d8c2a52\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/find-replace/FindReplaceDialog.js\":\"52e26b8321b94507\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/find-replace/HeaderItem.js\":\"8d16f197a02f263a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/find-replace/dataExtension.js\":\"1d2137953abff72d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/find-replace/index.js\":\"bd0826ef0ebec757\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/find-replace/search.js\":\"f34b69d9ed2f62b1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/find-replace/toggleStore.js\":\"b2d6f8111758b107\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/LocationPropertyEditor.js\":\"be7fdba9064c6bbf\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/MapView.js\":\"65e922cd447f5453\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/blockTypes.js\":\"650b7738e034ac5c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/codeMirrorExtensions.js\":\"71c17e31c0620074\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/createOrFindPlace.js\":\"57dd6f827f22bfd1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/currentLocation.js\":\"eb5c7e02acbe401e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/dataExtension.js\":\"c40106fa6c210454\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/geoContentDecorator.js\":\"66b7d7751378c059\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/googlePlacesClient.js\":\"752e9be724c76e32\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/index.js\":\"43975322db0a078b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/locationsPage.js\":\"d8957ba561f99131\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/mapViewport.js\":\"99b41df027b753a5\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/pickCurrentLocation.js\":\"e7e071762d3a53e4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/placeAutocomplete.js\":\"08cbb4d99899fd09\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/placeNameCollision.js\":\"44f947148c6f1040\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/properties.js\":\"c08dc749faa5d3d0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/propertyEditorOverrides.js\":\"b6b20c0cf02c3d80\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/query.js\":\"ff5de89509c3472f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/geo/usePlaceSearch.js\":\"67369448c146f7ae\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"51b8b0406e250e21\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"eea7a13cf6e4c876\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"4f51bdba95bd5db7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/grouped-backlinks/config.js\":\"14ad31ee673456cb\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/grouped-backlinks/dataExtension.js\":\"d382f84b3b8733bd\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/grouped-backlinks/facet.js\":\"d9642440cd88b72c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/grouped-backlinks/grouping.js\":\"741b365f60bdc89b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/grouped-backlinks/index.js\":\"2fbff2d45c1d55f0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"5c9e615348aea3df\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/grouped-backlinks/query.js\":\"3654bec91e4f2370\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/grouped-backlinks/resolveConfig.js\":\"2b9a1eb6d7d96898\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"a5243382903836ca\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"f52bcb7a6fd5306f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/html-document/HtmlDocumentContent.js\":\"47285c2a6a066635\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/html-document/HtmlFrame.js\":\"636327d144da3682\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/html-document/actions.js\":\"8850080129843eb6\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/html-document/blockType.js\":\"09ca17c0e6e01423\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/html-document/confirmRunScripts.js\":\"e44a987aec8564a3\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/html-document/dataExtension.js\":\"8ac654b012f6b22f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/html-document/frameAnnotations.js\":\"e2aae941f7fbf0b6\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/html-document/frameDocument.js\":\"05e7eb7f80cc7e73\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/html-document/frameTheme.js\":\"558c2b4e8d7481ca\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/html-document/index.js\":\"797a59627d17e9d3\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/html-document/scriptConsent.js\":\"5ebdb48ef23b6962\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/html-document/sourceMap.js\":\"a8580aa3e42f1e95\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/html-document/useDocumentScripts.js\":\"c599e18724d06232\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/interaction-metrics/index.js\":\"66fb29c7028c6549\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/interaction-metrics/record.js\":\"989a2d5aafee1bc2\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/interaction-metrics/recordStore.js\":\"7399aa009815ee5f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/interaction-metrics/responsiveness.js\":\"dab453f57976e6eb\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/interaction-metrics/schedule.js\":\"009d59ff53025342\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/interaction-metrics/sessionContext.js\":\"01874adb8d450f58\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"a658aa95495c613c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"c304a38a3c6106ad\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/keybindings-settings/actions.js\":\"c1c24983639b83da\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/keybindings-settings/config.js\":\"e4b457eece998615\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/keybindings-settings/dataExtension.js\":\"9648cc2cce4d73eb\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/keybindings-settings/effect.js\":\"8e88e3abd952f6d5\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/keybindings-settings/index.js\":\"d39933c568485cd4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/keybindings-settings/keyCapture.js\":\"058473878830e75a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/keybindings-settings/overrideStore.js\":\"ea9d7138f3f16678\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"a9376bf4976e8892\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/left-sidebar/HeaderItem.js\":\"452b3bec5bc0b241\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/left-sidebar/LeftSidebar.js\":\"c2172c8d7bda96a5\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/left-sidebar/actions.js\":\"886e96df5c2db9f2\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/left-sidebar/facet.js\":\"5cba2ea858ae8262\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/left-sidebar/index.js\":\"929dbe817cb6fa7b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/left-sidebar/shortcuts.js\":\"4086571b1a138d20\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/left-sidebar/toggleStore.js\":\"6c02309f3789c04d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/merge-blocks/MergePicker.js\":\"0b667d88376989bd\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/merge-blocks/index.js\":\"166b268673a589a4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/merge-blocks/mergeAction.js\":\"7059f03cb0347ba4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/merge-blocks/strategy.js\":\"cfc8211f49bd69f1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/mobile-bottom-nav/Button.js\":\"fa5ba7451ee02172\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"ad3c59157a1d80ee\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/mobile-bottom-nav/defaultItems.js\":\"5797f038f0383d13\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/mobile-bottom-nav/facet.js\":\"a11a79df6cff073c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/mobile-bottom-nav/index.js\":\"2333aba349d2660c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"5888a69962196996\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/mobile-keyboard-toolbar/actions.js\":\"7e0449932a230c01\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"60289c4530162686\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/mobile-keyboard-toolbar/facet.js\":\"3e46e989f074063b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/mobile-keyboard-toolbar/index.js\":\"6a7b6ae8e7b78a4d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/move-blocks/MoveDestinationPicker.js\":\"e71e5d90fd760c6c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/move-blocks/blockSubtreeMembership.js\":\"ed23b357b456fd50\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/move-blocks/contextMenuItem.js\":\"6045aa636cce2166\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/move-blocks/index.js\":\"52775fc6d14a59f7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/move-blocks/moveAction.js\":\"8927c4a2ea6a2093\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/move-blocks/moveBlocks.js\":\"1e788ab48483bd45\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/move-blocks/selectionAfterMove.js\":\"c8db7b3ad88867cf\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/onboarding/TutorialBanner.js\":\"34084c9dc851e792\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/onboarding/action.js\":\"fbf5de9f0148a2e6\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/onboarding/bannerDismissal.js\":\"9ddd0f73467d7ba9\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/onboarding/documents/cheatSheet.js\":\"42f77004e609db70\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/onboarding/index.js\":\"724b390d6e52f4e9\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/onboarding/keys.js\":\"70852d2ef6d83b68\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/onboarding/landing.js\":\"82f4330eef226a61\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/onboarding/outline.js\":\"6ef2836e54e214c5\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/onboarding/seed.js\":\"689e9adeffb1780c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/perf-monitor/PerfTrendDialog.js\":\"8bbe26c6fbbe2f78\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/perf-monitor/analyze.js\":\"6da0e3c747686ce1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/perf-monitor/diagnosticsSource.js\":\"12da91eb13c52f28\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/perf-monitor/index.js\":\"202acef37cf6a9ff\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/perf-monitor/load.js\":\"dc9edbf40157172f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/perf-monitor/monitorRun.js\":\"506477234a453df0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/perf-monitor/schedule.js\":\"9b2f4def3693dbfe\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/perf-monitor/series.js\":\"7ce04999d2cb89f9\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/perf-monitor/store.js\":\"88012d332435ecf2\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/perf-monitor/trendAction.js\":\"8a5c2238f8ce8989\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/perf-monitor/verdict.js\":\"e7a04702bdf3cdd1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/plain-outliner/clickToEditAction.js\":\"6c329ff1a2dc0358\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/plain-outliner/index.js\":\"7af020653b93d8d6\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/plain-outliner/interactions.js\":\"ce9a4ffe8c90c2b4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"2014d89cc3157847\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/properties-migration/MigrationGate.js\":\"d62bf7fdfef97e72\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/properties-migration/MigrationGateDialog.js\":\"35940a32fc1760d1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/properties-migration/action.js\":\"a912aa586697a560\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/properties-migration/index.js\":\"4a6f97a1794386d0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/properties-migration/localRunMessage.js\":\"e2706232b2f41c48\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/properties-migration/plugin.js\":\"0a3e2b0a8529bdc0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/properties-migration/progressReport.js\":\"b1402a1df6b3ee9f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/properties-migration/sweepProgress.js\":\"4a6cbd740913184f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/property-rows/FieldRowRenderer.js\":\"d9f258d7fe760816\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/property-rows/ValueRowRenderer.js\":\"53228f2607d24ed8\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/property-rows/actions.js\":\"afdbd41be57ed261\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/property-rows/autocomplete.js\":\"2c1821d78157bcbe\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/property-rows/fieldRow.js\":\"41190c831567e5f1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/property-rows/index.js\":\"2d5e313c86f9a1ff\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/property-rows/referenceWarning.js\":\"e8920d99c14ab053\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/property-rows/valueAutocomplete.js\":\"990c6c84c7328abf\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/property-rows/valueSchema.js\":\"dc896dd412fced07\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/quick-find/HeaderItem.js\":\"e0637634926b26ed\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/quick-find/QuickFind.js\":\"36da814d6d9fd6b1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/quick-find/index.js\":\"c03df59353da6765\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/quick-find/recents.js\":\"c5886bfbc557c4b5\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/quick-find/resultItems.js\":\"586fc1591f22b905\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/quick-find/selection.js\":\"93d46a06174d66f4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/quick-find/toggleStore.js\":\"58dd25c845cf7ac8\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/recents/HeaderItem.js\":\"71e2c453ee9156cb\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/recents/RecentsPageBlockRenderer.js\":\"57df3f09253c05ac\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/recents/grouping.js\":\"c5973376b8d407b2\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/recents/index.js\":\"df676ea309484213\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/recents/target.js\":\"f2162a9ff049f1b2\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/codeMirrorExtensions.js\":\"03bc18306cf382e6\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/contentPrefill.js\":\"933fb230f696c080\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/dataExtension.js\":\"eb050eaf53a4eba6\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/index.js\":\"02e1b995c34a75aa\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"72d378684c02e623\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/invalidation.js\":\"587186d523444c31\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/localSchema.js\":\"5c454bcdea8b42a3\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/markdown/blockrefs/index.js\":\"d235209156dd2de3\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"32388f2098b1e59a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/markdown/index.js\":\"983f37b628e2419f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/markdown/referenceNode.js\":\"a6446b6f4909df29\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/markdown/remark-reference-occurrences.js\":\"0cb3f406c404ceb4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"05a650f8225a759b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/markdown/wikilinks/index.js\":\"2b797f6d17a9a500\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"b909972615ccb2b7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"0c991cecf78ae7c4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/mergeRetargetProcessor.js\":\"d57e71d1e16d9953\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/parseFence.js\":\"c377a9db8c982837\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/referenceParser.js\":\"2d6bcde7a245ba93\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/referenceProjection.js\":\"5dbb4e5f94552545\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/referencesProcessor.js\":\"08700250aff49cdd\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/renameProcessor.js\":\"f27e7aff4ca13a2f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/references/spanReplacement.js\":\"3f570076186a8ecc\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/rich-paste/htmlToOutline.js\":\"e534d5587e643b08\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/rich-paste/index.js\":\"ae15c30c182e0d5f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/rich-paste/normalizeClipboardDom.js\":\"785431552b91ede2\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/rich-paste/pasteDecision.js\":\"12288dd849068652\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/action.js\":\"37e85f76d4faa085\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/blockIds.js\":\"30c1cf74ba21524b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/content.js\":\"8c86eca37fac08a7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/effect.js\":\"3f5a10c09f21021d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/ids.js\":\"9f14586b82d06d57\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/import.js\":\"3feb38ed9f83c719\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/index.js\":\"f3d1262f659041c4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/plan.js\":\"209b80cea259297c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/plugin.js\":\"69daf20ce80ededc\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/promotion.js\":\"65593dbde1cfd065\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/properties.js\":\"a2b883e1d04af8fc\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/references.js\":\"db8c41bc81d53a21\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/report.js\":\"e055a6f301a0bf6b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/roamMemo.js\":\"b021ae83c0732df7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/runtime.js\":\"74860f587432cf21\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/schemaReconciliation.js\":\"46e8ffb61091eb63\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/srsMarkers.js\":\"d1fd2ab3722c9f02\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/todo.js\":\"9be5aaea0ff3b3bd\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/typeCandidates.js\":\"691feb366a850ce6\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/roam-import/types.js\":\"6f73ff2a64dbb9fe\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/search-health/index.js\":\"56e570a5989951ed\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/search-health/store.js\":\"5de9e1ad7d24c79e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/shortcut-help/HeaderItem.js\":\"d83803af420d77bd\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"79c3f62cab6eb96a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/shortcut-help/index.js\":\"97e67c584bd50d76\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/shortcut-help/model.js\":\"3ca928f5171be84c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/shortcut-help/toggleStore.js\":\"233de0e43acdd327\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/shortcut-help/useKeyInspector.js\":\"d7a8e5fb4ccc6054\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"07b9b17aebe8ade7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/spatial-navigation/ShellDecorator.js\":\"28026d1b999ec2dd\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/spatial-navigation/actions.js\":\"093fc700016efbdd\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/spatial-navigation/exclusionsFacet.js\":\"44f4ccdd727464ca\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/spatial-navigation/index.js\":\"4926080ef555597c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/spatial-navigation/shell.js\":\"d7e3abd6a9ab5a46\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/spatial-navigation/surface.js\":\"7ecfbd0534c3fca4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/spatial-navigation/walker.js\":\"2ed1f9e831e13780\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-rescheduling/RescheduleToast.js\":\"35635b80b46e7f66\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-rescheduling/dataExtension.js\":\"c10233663d33e26d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-rescheduling/index.js\":\"2922038eb54fa57b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-rescheduling/indicator.js\":\"27b7cca6202a8f6d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-rescheduling/moveSrsState.js\":\"bdfac4caf9adb22a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"8511ec5b7489e4ec\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-rescheduling/scheduler.js\":\"8beff16ecbd6fc1b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-rescheduling/schema.js\":\"42d78e43a33cc335\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"709548d99986e6e1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-rescheduling/srsClipboard.js\":\"3c74d852da7aa8d0\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"c83cf7c817c043fc\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/DailyNoteReviewHint.js\":\"4c6f8a733248ae1b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/DeckPicker.js\":\"aee8a44d377b531c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/ReviewControls.js\":\"0b66cc0fd9a21854\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/ReviewDeckRenderer.js\":\"2f1f84ba8913d0cb\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/ReviewSession.js\":\"ccbdbcbc12496a6d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/actions.js\":\"f49417ba9c91ef34\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/archive.js\":\"be12a1c96942e34a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/dataExtension.js\":\"54f07946e7b0bef1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/deck.js\":\"102b0ebd29c91ab1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/dueQuery.js\":\"4873792c5bd443ff\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/gradeDecision.js\":\"687adf91567bb276\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/index.js\":\"196520a383b92e08\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/keyHints.js\":\"ac13199240621515\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/reviewCardLayout.js\":\"662e2ecbc403aa61\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/reviewProgress.js\":\"e443f9ed58f65b1b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/schema.js\":\"6adb58646630df69\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/srs-review/useDueCards.js\":\"9073eef3ad8db469\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/startup-metrics/index.js\":\"0030679c2e3e0dbe\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/startup-metrics/record.js\":\"58b118faeb5decb2\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/storage-persistence/index.js\":\"20e9f15695e6e239\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/storage-persistence/persistenceStatus.js\":\"30288e781b855820\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/storage-persistence/requestAction.js\":\"573b6b8db19ecdbd\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/supertags/TypeChipsDecorator.js\":\"479d6d557bbb082d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/supertags/codeMirrorExtensions.js\":\"5dff4ff147f63488\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/supertags/index.js\":\"fa9c432603bd5200\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/supertags/typeAutocomplete.js\":\"bc3e711634553c13\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"77809e53092845fe\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/swipe-quick-actions/actions.js\":\"a732f86d612945ad\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/swipe-quick-actions/anchor.js\":\"c0a014fd7aa49255\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/swipe-quick-actions/events.js\":\"ccdc9ec6e6e3023a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/swipe-quick-actions/gestureActions.js\":\"e762f156ac2339a1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/swipe-quick-actions/index.js\":\"8c1837f6ead8845d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"adade68bf7746675\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/sync-metrics/collect.js\":\"43674afcb4dff8ce\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/sync-metrics/index.js\":\"832bf1b8dc0ecef3\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/sync-metrics/record.js\":\"f83b7036c1de5eb2\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/system-status/RejectionDialog.js\":\"1a1906f62b879ba5\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/system-status/SystemStatusHeaderItem.js\":\"49f4f7ec536b2ac2\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/system-status/index.js\":\"b3e51071ff2d5186\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/system-status/model.js\":\"99472f8cdbc25ba3\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/system-status/queueCounts.js\":\"d200d07064544072\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/system-status/rejectedHelpers.js\":\"83783d4601e08907\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/system-status/rematerializeAction.js\":\"74cc78e54170fd71\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/system-status/useHysteresis.js\":\"e68d251a8c4af05a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/ColumnHeaders.js\":\"1a525c85911f866e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/QueryUi.js\":\"fd8c9d44036029f4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/TableLayout.js\":\"801de4c69c105592\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/actions.js\":\"53e02d9db58e794b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/cellEdits.js\":\"740611419f0f7dbc\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/childrenViews.js\":\"3ebe576a2d31ea17\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/columns.js\":\"6c01f979ab73498f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/controller.js\":\"3fbaf072937bc379\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/convert.js\":\"e006de49dc3f255e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/dataExtension.js\":\"b146cccfd12f0426\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/index.js\":\"8aabe73e4f6d573b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/keys.js\":\"aa5231a3e41891dd\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/model.js\":\"6ba722c045df8bb6\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/query/QueryText.js\":\"6fc4f8cde9c02464\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/query/backfill.js\":\"0520ba7b74bc0ae9\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/query/completion.js\":\"cc60cc848394519c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/query/format.js\":\"6e28d9243725adc8\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/query/parse.js\":\"825174c27490fa5d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/query/queryValue.js\":\"d5612da370f34fbf\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/query/registrations.js\":\"c5d600ed503756bd\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/query/source.js\":\"269f2eaddc9faf52\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/registry.js\":\"a1928697ccd909f4\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/rowGutter.js\":\"9e2dffc71aac8bd5\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/rowVerbs.js\":\"3d171a1835428c1b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/schema.js\":\"290635bd24b06429\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/tables/sort.js\":\"ae31b838bb3b54b9\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/theme-toggle/effect.js\":\"1f425bf64ac4d964\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/theme-toggle/index.js\":\"be2d1afd122a4814\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/theme-toggle/theme.js\":\"80f0d401eeb027f1\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/todo/actions.js\":\"7e5d25c7c8a9b65e\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/todo/dataExtension.js\":\"ccef8db68845cff3\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/todo/index.js\":\"3f10b0ceaf005499\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/todo/schema.js\":\"e7f50bcbb4bb85bb\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/touch-selection/TouchSelectionLayer.js\":\"759c1abdbbcf366c\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/touch-selection/actions.js\":\"21c5bda81ad479c8\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/touch-selection/defaultItems.js\":\"9ec7483d70e66d1b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/touch-selection/facet.js\":\"a1f814bb208f0b2d\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/touch-selection/holdRecognizer.js\":\"4af5711dd4e2b60f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/touch-selection/index.js\":\"fb156edf880cca24\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/update-indicator/UpdateIndicator.js\":\"c52a956cd943dfa7\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/update-indicator/index.js\":\"01a96456990c95df\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/update-indicator/loadTimes.js\":\"7fa99de1b15700cc\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/video-player/VideoNotesRenderer.js\":\"80e55384e4d32bd6\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/video-player/VideoPlayerRenderer.js\":\"4ed563e1c200b8f8\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/video-player/VideoTimeStamp.js\":\"5f5e6510ff43679f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/video-player/actions.js\":\"7e6181f059f0b539\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/video-player/index.js\":\"602c1fd67fbad3e8\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/video-player/markdown.js\":\"ee8534fff8b16eef\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/video-player/notes.js\":\"7d79c2830e4dca0b\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/video-player/registry.js\":\"e878a58282316c4a\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/video-player/remark-timestamps.js\":\"9f090ecde1028a76\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/video-player/view.js\":\"bada7e1e1594fadc\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/vim-link-hints/LinkHints.js\":\"c8715a2ada8ba89f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/vim-link-hints/index.js\":\"d98b6c9a39789c76\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/vim-link-hints/model.js\":\"896084218b3f4876\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/vim-link-hints/settings.js\":\"f143bd98cc67fc3f\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/vim-normal-mode/actions.js\":\"28a99aaa82dc60d3\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/vim-normal-mode/index.js\":\"265760c72da71036\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/vim-normal-mode/interactions.js\":\"a509328e530caa18\",\"/knowledge-medium/pr-preview/pr-1955/src/plugins/workspace-header/index.js\":\"fdb8547f0b15bbfe\",\"/knowledge-medium/pr-preview/pr-1955/src/registerServiceWorker.js\":\"690d590463b96e97\",\"/knowledge-medium/pr-preview/pr-1955/src/requestPersistentStorage.js\":\"24b1e28a244790ed\",\"/knowledge-medium/pr-preview/pr-1955/src/services/authRequestDeadline.js\":\"ea46cb5459d5ef8a\",\"/knowledge-medium/pr-preview/pr-1955/src/services/authStorage.js\":\"06aaa871e86fa4e4\",\"/knowledge-medium/pr-preview/pr-1955/src/services/powersync.js\":\"eb94ef040efd4005\",\"/knowledge-medium/pr-preview/pr-1955/src/services/supabase.js\":\"e2beca8a7f24056c\",\"/knowledge-medium/pr-preview/pr-1955/src/services/uploadErrorClassifier.js\":\"c99bdb84b8b1df4e\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/ActiveContexts.js\":\"ee5111080e3d8f97\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/HotkeyReconciler.js\":\"9b2f26788c1a5197\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/WipeLocalDataDialog.js\":\"0d2be55d8a8970fb\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/actionDispatch.js\":\"ed99bbd419be3f1f\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/actionKeyHints.js\":\"ea9e13811a27cb1c\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/actionRefItems.js\":\"fa5ac9e070c19107\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/applyKeybindingOverrides.js\":\"e2d468788e1473df\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/blockActions.js\":\"146362b85972c37b\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/blockMergeGesture.js\":\"4053861c28e638ee\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/canonicalizeChord.js\":\"f78e8d1c9e15721f\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/defaultContexts.js\":\"9e4b17616429a9d0\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/defaultShortcuts.js\":\"2a6ab80387b11e71\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/effectiveActions.js\":\"7a99fd0791d88016\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/formatChord.js\":\"39909ffa58317565\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/gestureAction.js\":\"dc3b9afe703b2e32\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/gestureBinding.js\":\"646569bade598980\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/holdRegistry.js\":\"04e2a42a72e84ade\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/keybindingConflicts.js\":\"8fe429bd3c0cd60d\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/keybindingOverrides.js\":\"61559a66b42a2f64\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/pointerAction.js\":\"0a09cb72697a6361\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/resolve.js\":\"1a90013fbfef6573\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/runAction.js\":\"376a955774456cc6\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/sequenceMatcher.js\":\"6cbe64c875278034\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/types.js\":\"aa87ee1ae0e4dcac\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/useActionContext.js\":\"682ae3b119c15e4d\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/useActionDiscovery.js\":\"397dd71a89923b8f\",\"/knowledge-medium/pr-preview/pr-1955/src/shortcuts/utils.js\":\"e1fee655a5d32d54\",\"/knowledge-medium/pr-preview/pr-1955/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1955/src/sw/bootStore.js\":\"53de36288a1b4de3\",\"/knowledge-medium/pr-preview/pr-1955/src/sw/previewDatabases.js\":\"1b8947665a6f570c\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/byteTransform.js\":\"4b294e494ab69785\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/attachmentCleaner.js\":\"dcd12d5bd64c152b\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/bundle/attachmentParts.js\":\"850024dc16a1ffb5\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/bundle/bundleParts.js\":\"30a5f4f3cd6761d1\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/bundle/bundleRecord.js\":\"fcea82f9406ce71c\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/bundle/manifest.js\":\"d6ed8248e0ef722d\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/bundle/takeBundle.js\":\"701f6078d6792c32\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/bundle/verifyBundle.js\":\"ce21444a9a1b9962\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/cleaningStage.js\":\"de1377207d99ad25\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/conversionKey.js\":\"1be4f87d8cef3e0e\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/conversionServer.js\":\"967f981a24dd28df\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/flip.js\":\"60f246631aeb3b97\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/flipAttempts.js\":\"5919709166c630fb\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/pages.js\":\"d841b8753c22fe45\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/preflight.js\":\"c6ff3f45d5198fa7\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/reseal.js\":\"f6856876f1b1ec39\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/runConversion.js\":\"8b422780cae271ca\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/runLock.js\":\"37bbf8bc611eda4b\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/sealing.js\":\"e7c5a9d817c7b7c5\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/sealingStage.js\":\"18d1e1e1846d522c\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/stage.js\":\"ea09e09c97fe79b0\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/conversion/verifyReseal.js\":\"da2ad9a490df1781\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/crypto/aad.js\":\"975ccaa807d339ea\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/crypto/aead.js\":\"121f74a42d570788\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/crypto/base32.js\":\"e699a46560db5c4f\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/crypto/base64url.js\":\"2c2a0f19d61d2230\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/crypto/binaryEnvelope.js\":\"eacfb641fb464332\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/crypto/byteAead.js\":\"33a799895a5fb390\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/crypto/canary.js\":\"a1a58bf4086eb71c\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/crypto/contentHash.js\":\"a1742752a220d530\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/crypto/contentKey.js\":\"e2196016fc896024\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/crypto/derivedIdNamespace.js\":\"7883c8613a6aac7c\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/crypto/envelope.js\":\"66293806d9ef9691\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/crypto/hex.js\":\"4d6f3d834c61d6ad\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/crypto/sha256Hex.js\":\"68c371b4d580d01c\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/crypto/workspaceKey.js\":\"a050700c7678c515\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/keys/conversionState.js\":\"89df3974ea0d9563\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/keys/flows/createEncryptedWorkspace.js\":\"bbeab72dc2c83bf0\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/keys/flows/pastedKey.js\":\"e4251d042da00337\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"6b4f88da4d99ba4c\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/keys/flows/upgradeWorkspacePin.js\":\"2997e4a4fd73cfc1\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/keys/keyStore.js\":\"ea6249b6bb306763\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/keys/mintWorkspaceKey.js\":\"569709e743261ca5\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/keys/modePin.js\":\"b90d374560f85daa\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/keys/openWorkspaceKeys.js\":\"5933805f38ef9bf1\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/keys/resolveWorkspaceEntry.js\":\"458e07d39fd8746e\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/keys/resolver.js\":\"a3bc71749df65e4c\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/keys/workspaceAccess.js\":\"9a86442959877e25\",\"/knowledge-medium/pr-preview/pr-1955/src/sync/transform.js\":\"fd3b0319fb452cb7\",\"/knowledge-medium/pr-preview/pr-1955/src/themeBootDefaults.js\":\"2435ef34274cc146\",\"/knowledge-medium/pr-preview/pr-1955/src/types.js\":\"d7151d1144441a00\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/ClientLocalSettings.js\":\"1550bc3635a17023\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/abortableSleep.js\":\"5be08cc91acf3988\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/array.js\":\"f3a67b3ac621e619\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/backlinkAutocomplete.js\":\"171143d5f16951ab\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/blockCrumbs.js\":\"a6dda43df7de8fa2\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/blockrefAutocomplete.js\":\"17fd193b47aad172\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/cadencedIdleJob.js\":\"9bb0901ce6df28e5\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/callbackSet.js\":\"db952e6951982de4\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/clientId.js\":\"68892223d76d17c3\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/codemirror.js\":\"32225da9cc98c92c\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/codemirrorCompletion.js\":\"1d1bfad91a168f9e\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/copy.js\":\"f80acf15c2799b58\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/dailyPage.js\":\"3e500e4c1344a335\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/dbForensics.js\":\"7e34036e70bc6d20\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/dbForensicsHooks.js\":\"27e676430fb33071\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/deleteBlockThroughUi.js\":\"cf8ad322bbca880c\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/dialogs.js\":\"794a3e63adfb5f2e\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/dom.js\":\"d58d534f04a8066d\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/downloadBlob.js\":\"044fb9690b60756b\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/drawnWalk.js\":\"0cd22c29c9495739\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/exportSqliteDb.js\":\"96d0b43c615e7945\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/fileSystemAccess.js\":\"0198c3168de4a691\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/flipSlide.js\":\"8ce24816e276678d\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/fnv1a.js\":\"c389b6e5bcf190d0\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/formatBytes.js\":\"81e9d41ee10cd23c\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/fuzzyRank.js\":\"0b043e68591818e4\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/idbKeyedStore.js\":\"9fdef76e672e26c3\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/idleCallbackPolyfill.js\":\"cd0dc9448110d15c\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/keyboardAwareScroll.js\":\"b38f14f9daa82b71\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/keyboardViewport.js\":\"0c041a97e7dd3f06\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/lastWorkspace.js\":\"f27cc5b816122ada\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/layoutColumns.js\":\"2807ce0a8712bbcb\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/layoutSessionDom.js\":\"f3920a29c7ab212a\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/layoutSessionId.js\":\"5055d238de562342\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/linkClickGestures.js\":\"133c2b451a3b64be\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/linkTargetAutocomplete.js\":\"d5c2340659f45d43\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/localDbCorruption.js\":\"974a38643f2fa6a8\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/localDbRecovery.js\":\"d18e283892ee7494\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/markdownParser.js\":\"5d42a5beefb82471\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/memoize.js\":\"520e04855aceb56d\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/nameFieldCommit.js\":\"6d32a99189b55307\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/nameList.js\":\"acaff634d084367f\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/navigation.js\":\"b49cc9d8bedea569\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/omnilinerNamespace.js\":\"8e1746884735e9f5\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/opfsPageScan.js\":\"6ab4b610bb651a17\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/panelClearance.js\":\"d476803e2876d108\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/panelHistory.js\":\"5bb9a22fa82dc444\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/panelLanes.js\":\"a2ead9416c38ba0e\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/panelLayoutProjection.js\":\"d56927576e100de9\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/panelScrollAnchor.js\":\"71de2b195bb244a4\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/panelUrlFlags.js\":\"dba34c19e6b84f03\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/platform.js\":\"3b8c1b46c37ef865\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/pluralize.js\":\"30d52e3ab239da6f\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/propertyCreation.js\":\"3e752baef251ccd6\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/propertyNavigation.js\":\"e608a318f1632346\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/propertyValueContext.js\":\"2f6988ff5104fc12\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/react.js\":\"0168077d89af94e9\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/relativeDate.js\":\"299fc0e78af00750\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/relativeTime.js\":\"73ce7e139bbb5d67\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/renderScope.js\":\"7777e2a46bf4e9c8\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/resolvedThenable.js\":\"36dc06790d5dc767\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/routing.js\":\"c199e05caf38a496\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/safeMode.js\":\"544ee74c9896cf1f\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/scheduleIdle.js\":\"1599a424dedf6766\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/screenWakeLock.js\":\"a35c685b0a1dd61c\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/selection.js\":\"2fbc223dd8388a5f\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/softKeyboardGrab.js\":\"73aba7ea66bf924d\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/startupTimeline.js\":\"7d61075561ff0b0f\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/state.js\":\"2d1f718860c2a04b\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/string.js\":\"0419d81be4584026\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/surfaceZoom.js\":\"b92ccd24aa36c7c3\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/time.js\":\"7fb9beb9848fd6bd\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/toast.js\":\"fcd2ad8ed514d269\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/toggleStore.js\":\"23d361d08480097f\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/untilStopped.js\":\"31f0ab3bd6fb83be\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/userActivity.js\":\"b95b4b1801c1d02f\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/viewTransition.js\":\"aaa63b971a930a42\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/viewport.js\":\"f20e1a5e198c0483\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/webLock.js\":\"9daefb7bfefa16c2\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/workspaceRecovery.js\":\"4bbce988b3f6ccb1\",\"/knowledge-medium/pr-preview/pr-1955/src/utils/workspaceSnapshotStore.js\":\"e8c3010ac339c266\",\"/knowledge-medium/pr-preview/pr-1955/src/vendor/react-compiler-runtime.js\":\"68e8c1239ec72de0\",\"/knowledge-medium/pr-preview/pr-1955/src/vendor/react-dom-client.js\":\"5815b17ee4db996e\",\"/knowledge-medium/pr-preview/pr-1955/src/vendor/react-dom-server-edge.js\":\"4f822f1513f46d76\",\"/knowledge-medium/pr-preview/pr-1955/src/vendor/react-dom-server.js\":\"901f87ab3f65bb0f\",\"/knowledge-medium/pr-preview/pr-1955/src/vendor/react-dom-static-edge.js\":\"14852e8cfb8a0d16\",\"/knowledge-medium/pr-preview/pr-1955/src/vendor/react-dom-static.js\":\"ebfb36e15b1cbef5\",\"/knowledge-medium/pr-preview/pr-1955/src/vendor/react-dom-test-utils.js\":\"48ac51cf021ee03a\",\"/knowledge-medium/pr-preview/pr-1955/src/vendor/react-dom.js\":\"6bfcb1edf0ce8485\",\"/knowledge-medium/pr-preview/pr-1955/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1955/src/vendor/react-jsx-runtime.js\":\"71274964617b9180\",\"/knowledge-medium/pr-preview/pr-1955/src/vendor/react.js\":\"d35bd70baf1d9d26\",\"/knowledge-medium/pr-preview/pr-1955/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1955/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1955/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

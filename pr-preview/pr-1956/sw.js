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
		buildId: "ca82d8164b8a-11fd19af",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1956/\":\"7f6091b66b5cf6db\",\"/knowledge-medium/pr-preview/pr-1956/index.html\":\"7f6091b66b5cf6db\",\"/knowledge-medium/pr-preview/pr-1956/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1956/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1956/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1956/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1956/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1956/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1956/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1956/assets/FacadeVFS-BxBP9ZMf.js\":\"7296550f148909ec\",\"/knowledge-medium/pr-preview/pr-1956/assets/OPFSCoopSyncVFS-CK0stg45.js\":\"f67cc5cd5ca9c323\",\"/knowledge-medium/pr-preview/pr-1956/assets/OPFSWriteAheadVFS-CyDY-tF7.js\":\"9f2f4d977a411936\",\"/knowledge-medium/pr-preview/pr-1956/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1956/assets/wa-sqlite-DrflIwA7.js\":\"efc0da9ecde3a45f\",\"/knowledge-medium/pr-preview/pr-1956/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1956/assets/wa-sqlite-async-hnkAZGY7.js\":\"f1f589f75966aded\",\"/knowledge-medium/pr-preview/pr-1956/assets/worker-BTYuUIdJ.js\":\"3a204a5cf6b415be\",\"/knowledge-medium/pr-preview/pr-1956/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1956/chunks/app-B8eA6PP_.js\":\"7ae1d831be142d9d\",\"/knowledge-medium/pr-preview/pr-1956/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1956/index.js\":\"97b315c45d8f2de7\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1956/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1956/assets/AccessHandlePoolVFS-DG_tydLV.js\":\"80686dc0e3090200\",\"/knowledge-medium/pr-preview/pr-1956/assets/IDBBatchAtomicVFS-LFVanhTq.js\":\"3b872a557cecd362\",\"/knowledge-medium/pr-preview/pr-1956/assets/MemoryVFS-D6ptPad9.js\":\"d9ebf0825aa72be9\",\"/knowledge-medium/pr-preview/pr-1956/assets/SimpleOpfsFileSystem-B3RMnup9.js\":\"b82b0a3635aba246\",\"/knowledge-medium/pr-preview/pr-1956/assets/mc-wa-sqlite-CR1z_Ewt.js\":\"0f366456db33f4d0\",\"/knowledge-medium/pr-preview/pr-1956/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1956/assets/mc-wa-sqlite-async-BMGFa0Cx.js\":\"dc05733189400c95\",\"/knowledge-medium/pr-preview/pr-1956/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1956/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1956/chunks/AccessHandlePoolVFS-C89yaeJi.js\":\"b726e8cf7a3b61c7\",\"/knowledge-medium/pr-preview/pr-1956/chunks/FacadeVFS-BcK-WphW.js\":\"10c84fa452124898\",\"/knowledge-medium/pr-preview/pr-1956/chunks/IDBBatchAtomicVFS-BMXNvIMl.js\":\"11c51494a5af517d\",\"/knowledge-medium/pr-preview/pr-1956/chunks/MemoryVFS-C0tVJj4A.js\":\"adfaba3ea857f04e\",\"/knowledge-medium/pr-preview/pr-1956/chunks/OPFSCoopSyncVFS-DJPRvYew.js\":\"6d863de4c38765a8\",\"/knowledge-medium/pr-preview/pr-1956/chunks/OPFSWriteAheadVFS-Dye4M9wz.js\":\"e202aea285b4ebda\",\"/knowledge-medium/pr-preview/pr-1956/chunks/Preview-BKkrWYfe.js\":\"d722c20b45f0389e\",\"/knowledge-medium/pr-preview/pr-1956/chunks/SimpleOpfsFileSystem-DcUMPLCd.js\":\"9d4663d4d82a2bcc\",\"/knowledge-medium/pr-preview/pr-1956/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1956/chunks/card-CnqKmBVL.js\":\"93de358275428d17\",\"/knowledge-medium/pr-preview/pr-1956/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1956/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1956/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1956/chunks/dist-Ctcw28-7.js\":\"4aac1820e5f6800f\",\"/knowledge-medium/pr-preview/pr-1956/chunks/freezeExtensionImports-CCyd0P_c.js\":\"9dae46a3383abae3\",\"/knowledge-medium/pr-preview/pr-1956/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1956/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1956/chunks/mc-wa-sqlite-CkopKayn.js\":\"3c00cbba01b9acd6\",\"/knowledge-medium/pr-preview/pr-1956/chunks/mc-wa-sqlite-async-Bb4Zcie2.js\":\"bd23df0707853bfc\",\"/knowledge-medium/pr-preview/pr-1956/chunks/react-BemUgaRo.js\":\"8b67d1b330a01cb5\",\"/knowledge-medium/pr-preview/pr-1956/chunks/react-C0g-Gw7u.js\":\"5632abbcadcefc21\",\"/knowledge-medium/pr-preview/pr-1956/chunks/react-CNWuzl6w.js\":\"a25fde8d6dfc1888\",\"/knowledge-medium/pr-preview/pr-1956/chunks/react-DOu6eH00.js\":\"b478ed847d1f5981\",\"/knowledge-medium/pr-preview/pr-1956/chunks/react-DWclHmWm.js\":\"5f6c9f3dfcb9a883\",\"/knowledge-medium/pr-preview/pr-1956/chunks/react-Dc2EkBG0.js\":\"7f22b5474b94e81a\",\"/knowledge-medium/pr-preview/pr-1956/chunks/react-U066Nin5.js\":\"7f21e7550ca7ed76\",\"/knowledge-medium/pr-preview/pr-1956/chunks/react-dom-server-legacy.browser.production-CTc8TuyL.js\":\"ad3bb7b733710526\",\"/knowledge-medium/pr-preview/pr-1956/chunks/react-dom-server.browser.production-CwGFLZ16.js\":\"fbc4bcb1ead4247c\",\"/knowledge-medium/pr-preview/pr-1956/chunks/react-dom-server.edge.production-DBEqS-7y.js\":\"70a1e4181b9c5537\",\"/knowledge-medium/pr-preview/pr-1956/chunks/react-e3St3O8m.js\":\"7d07ac4747ee7ef9\",\"/knowledge-medium/pr-preview/pr-1956/chunks/server.browser-DmMrd6kS.js\":\"85f07bc589bc4536\",\"/knowledge-medium/pr-preview/pr-1956/chunks/textarea-C6iCRSf9.js\":\"dd079aa07a4a0669\",\"/knowledge-medium/pr-preview/pr-1956/chunks/ui-CKV7zFvf.js\":\"197b273b1135cc7a\",\"/knowledge-medium/pr-preview/pr-1956/chunks/wa-sqlite-CUBYKAGB.js\":\"32f955f8b54285b9\",\"/knowledge-medium/pr-preview/pr-1956/chunks/wa-sqlite-async-WhvsUrG4.js\":\"902e93e9167eca93\",\"/knowledge-medium/pr-preview/pr-1956/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1956/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1956/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1956/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1956/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1956/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1956/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1956/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1956/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1956/src/App.js\":\"508e291fa94eb47f\",\"/knowledge-medium/pr-preview/pr-1956/src/appUpdate.js\":\"05f69f705186f513\",\"/knowledge-medium/pr-preview/pr-1956/src/appVersion.js\":\"01e1562154eac07f\",\"/knowledge-medium/pr-preview/pr-1956/src/bootstrap/initialLayout.js\":\"a8e797a240a82bbc\",\"/knowledge-medium/pr-preview/pr-1956/src/bootstrap/openWorkspaceData.js\":\"1f9aa11f3a015df7\",\"/knowledge-medium/pr-preview/pr-1956/src/bootstrap/resolveWorkspace.js\":\"7db6e240d997e3ec\",\"/knowledge-medium/pr-preview/pr-1956/src/bootstrap/workspaceBootstrap.js\":\"d68c2cc6e187d69c\",\"/knowledge-medium/pr-preview/pr-1956/src/components/BlockComponent.js\":\"55f96ef46b3caeb6\",\"/knowledge-medium/pr-preview/pr-1956/src/components/BlockCrumbs.js\":\"dd393f564ce7b27e\",\"/knowledge-medium/pr-preview/pr-1956/src/components/BlockEditor.js\":\"35f98711a925d3d2\",\"/knowledge-medium/pr-preview/pr-1956/src/components/BlockLoadingPlaceholder.js\":\"d1af811447e48deb\",\"/knowledge-medium/pr-preview/pr-1956/src/components/BlockProperties.js\":\"49c43af36d472c8f\",\"/knowledge-medium/pr-preview/pr-1956/src/components/BlockSearchPicker.js\":\"68fc9da298268036\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ConfirmBulkDeleteDialog.js\":\"6fde6fbae3c45a8f\",\"/knowledge-medium/pr-preview/pr-1956/src/components/DividerHandle.js\":\"bb6a641d833a7449\",\"/knowledge-medium/pr-preview/pr-1956/src/components/DraftEditor.js\":\"adb5f4bc9b91b013\",\"/knowledge-medium/pr-preview/pr-1956/src/components/GutterPill.js\":\"831ebb0d12a52faf\",\"/knowledge-medium/pr-preview/pr-1956/src/components/Header.js\":\"6d6bcafedde54588\",\"/knowledge-medium/pr-preview/pr-1956/src/components/LazyBlockComponent.js\":\"eb2d8502374be6a1\",\"/knowledge-medium/pr-preview/pr-1956/src/components/Login.js\":\"c01238ec3ed2e781\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ZoomableSurface.js\":\"06fec54bcb25ac30\",\"/knowledge-medium/pr-preview/pr-1956/src/components/editModeKeepalive.js\":\"790b9ff59c6a880a\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyDisplay/PropertyDisplayScope.js\":\"31de110420c60435\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"f689a86fb6dd3e9b\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyEditors/RefPropertyEditor.js\":\"65f14525e729281a\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyEditors/RefTargetTypePicker.js\":\"917b3b4936145504\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyEditors/SelectPropertyEditor.js\":\"c36e0dd8fcd5c7bd\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyEditors/TypesPropertyEditor.js\":\"4ebea1f296ebd491\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyEditors/defaults.js\":\"9f169e308094e6eb\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyEditors/kernelValuePresets.js\":\"ed7ebde23a731670\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyEditors/selectablePresets.js\":\"7ab2f65bcb709c08\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyEditors/typesPropertyUi.js\":\"a3f5519cc706020a\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyPanel/AddPropertyForm.js\":\"1c6e8d9589ab3453\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyPanel/PropertyPicker.js\":\"1057814c17d0672c\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyPanel/PropertyRow.js\":\"ee2706c9a9bf40a7\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyPanel/Rows.js\":\"f184aa853ec5f31b\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyPanel/actions.js\":\"058980dde025358f\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyPanel/declarationOnly.js\":\"87012f578615a65f\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyPanel/layout.js\":\"f451f45d8a75ce54\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyPanel/model.js\":\"9a69c5de6a11f41a\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyPanel/shapeUi.js\":\"087099dfd3d0b8b5\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyPanel/shapes.js\":\"fe0c0202469d2f42\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyPanel/usePropertyEditingActivation.js\":\"3359c20e853aea81\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyPanel/visibility.js\":\"98ef881edf5d3c1d\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyPanelSections.js\":\"6764de3bb4d8a4bc\",\"/knowledge-medium/pr-preview/pr-1956/src/components/references/BlockEmbed.js\":\"a00ffa9006140af5\",\"/knowledge-medium/pr-preview/pr-1956/src/components/references/BlockLink.js\":\"47b0d954f41675a9\",\"/knowledge-medium/pr-preview/pr-1956/src/components/references/BlockRef.js\":\"04904743f5588124\",\"/knowledge-medium/pr-preview/pr-1956/src/components/references/CompactReferenceLink.js\":\"df33c22e6b07441d\",\"/knowledge-medium/pr-preview/pr-1956/src/components/references/ReferenceLink.js\":\"9be3888590ed74bb\",\"/knowledge-medium/pr-preview/pr-1956/src/components/references/cycleGuard.js\":\"22dd8403bdd1bc22\",\"/knowledge-medium/pr-preview/pr-1956/src/components/references/cycleGuardContext.js\":\"04b25b3300dd38c1\",\"/knowledge-medium/pr-preview/pr-1956/src/components/references/linkInteraction.js\":\"09477c659830fbfb\",\"/knowledge-medium/pr-preview/pr-1956/src/components/references/referenceLayout.js\":\"75bf65d0ca6a3d33\",\"/knowledge-medium/pr-preview/pr-1956/src/components/references/useBlockRefAncestors.js\":\"94a5f925baed6842\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/BlockGutter.js\":\"02f6a6d9aa831dad\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/BlockInfoDialog.js\":\"00041da6e2a554dd\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/BlockReadText.js\":\"3856d780227b4be2\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/BlockTypeBlockRenderer.js\":\"0a799eb155c246af\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/BulletHoverCard.js\":\"9fd047360dafcf73\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/CodeMirrorContentRenderer.js\":\"1578efcd778a121d\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"8551caaeb7550191\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/ColumnResizeHandles.js\":\"9c8d2b5f307bfe49\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"d5cb7604de442c3e\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/DefaultBlockRenderer.js\":\"e06c785d3842bc76\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/LayoutRenderer.js\":\"7d8e1ea2a1e17c49\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/MarkdownContentRenderer.js\":\"42446da5f7856100\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/MissingDataRenderer.js\":\"7c75ff6bd21912c4\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/PanelRenderer.js\":\"b4b92d27eddad24b\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/PropertySchemaBlockRenderer.js\":\"e5d9294842aac222\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/TopLevelRenderer.js\":\"6176d4c285b83e4d\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/blockGutterMode.js\":\"b2a247af14fba5a6\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/blockTitleText.js\":\"c038d7a300f2e298\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/fieldCreationKeydown.js\":\"aa4e2217f45681a7\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/layoutRootContext.js\":\"8b0386f19fb1dccf\",\"/knowledge-medium/pr-preview/pr-1956/src/components/typeChip/TypeChip.js\":\"2c9cc46a0181e21d\",\"/knowledge-medium/pr-preview/pr-1956/src/components/typeChip/chipStyle.js\":\"930075f0a573df20\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/anchored-floating.js\":\"773d6b468451aa38\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/button.js\":\"8694ede31f590885\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/card.js\":\"9583a2befdc8a91b\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/checkbox.js\":\"565b4ca601a4c025\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/collapsible.js\":\"0a291dddb536e437\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/command.js\":\"d389e5960084b93e\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/context-menu.js\":\"4a291ac32a2a6106\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/dialog.js\":\"23400251486e03df\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/dropdown-menu.js\":\"7c0ee7ebddebbe66\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/floating-listbox.js\":\"93af24596dc5fd4a\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/index.js\":\"d22b5ca5cf8b3144\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/input.js\":\"f64e4b189f38af42\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/kbd.js\":\"922f28ee6e8268de\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/label.js\":\"2f26ea3b56cf9dbf\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/textarea.js\":\"4c5eae182e62856f\",\"/knowledge-medium/pr-preview/pr-1956/src/components/useEditModeYieldKeepalive.js\":\"80659ab2194d2b42\",\"/knowledge-medium/pr-preview/pr-1956/src/components/util/BootFallback.js\":\"53c36d0b0c358772\",\"/knowledge-medium/pr-preview/pr-1956/src/components/util/FocusedRowLazyMount.js\":\"bd0dfe72c0537c4f\",\"/knowledge-medium/pr-preview/pr-1956/src/components/util/LazyViewportMount.js\":\"ed2560aa4d8ab41d\",\"/knowledge-medium/pr-preview/pr-1956/src/components/util/LocalDbCorruptionFallback.js\":\"1b381a250fa1d33a\",\"/knowledge-medium/pr-preview/pr-1956/src/components/util/error.js\":\"76b3202f062864db\",\"/knowledge-medium/pr-preview/pr-1956/src/components/util/lazyMountRegistry.js\":\"38d661c394851bc9\",\"/knowledge-medium/pr-preview/pr-1956/src/components/util/suspense.js\":\"33e76ebbeddac825\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/CreateWorkspaceDialog.js\":\"b2f48c7cbdccb284\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/PendingInvitations.js\":\"8335959d04a78ce3\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/SyncProgress.js\":\"cb099288b8a9417f\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/UnlockProgress.js\":\"63a1ca10116dd395\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/WorkspaceKeyGate.js\":\"01d1c779b425c721\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/WorkspaceSettingsDialog.js\":\"0f37897bc1384646\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/WorkspaceSwitcher.js\":\"e7f8cfca97370fa1\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/WorkspaceSyncGate.js\":\"60f16aa5adaf43cb\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/conversion/ConversionFlow.js\":\"43f52b5a045eac92\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/conversion/ConversionFlowHost.js\":\"d3f0f290da5d741c\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/conversion/EncryptionSection.js\":\"312ee0f764df677e\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/conversion/attachmentPrompts.js\":\"c543c1e3397ba488\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/conversion/bundleFolderPrompts.js\":\"a323ea5e5dc8e649\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/conversion/conversionFlowDeps.js\":\"1d0dacb7b48ed1f6\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/conversion/conversionFlowStore.js\":\"f4c330be5b2bc544\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/conversion/flowUi.js\":\"ad83325fc8305564\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/conversion/useConversionRun.js\":\"564a71764e915802\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/keyUi.js\":\"d9a12bd20e1aae5f\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/useCloseOnKeyLoss.js\":\"cbe5109e7b72d9d8\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/useCloseOnServerE2ee.js\":\"a050b4cef3cc2bf3\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/workspaceUnlocked.js\":\"83f69f81ddc202c0\",\"/knowledge-medium/pr-preview/pr-1956/src/context/backgroundSubtree.js\":\"9cd302c02a0551a9\",\"/knowledge-medium/pr-preview/pr-1956/src/context/block.js\":\"cf57ee89aaa3a04e\",\"/knowledge-medium/pr-preview/pr-1956/src/context/layoutWsContext.js\":\"9e2d442425234e1c\",\"/knowledge-medium/pr-preview/pr-1956/src/context/propertyDisplay.js\":\"8f7cb490a9ed4249\",\"/knowledge-medium/pr-preview/pr-1956/src/context/repo.js\":\"87b515a5b445d324\",\"/knowledge-medium/pr-preview/pr-1956/src/data/aliasClaim.js\":\"8d18aac4adca8a90\",\"/knowledge-medium/pr-preview/pr-1956/src/data/aliasSeatNamespace.js\":\"1f50d501e69c9538\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/blockData.js\":\"ad4170620fb037ae\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/blockType.js\":\"4865ce1589c8f6ee\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/changeScope.js\":\"84e780dd9a3ade74\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/codecs.js\":\"2e7960a5f4dbf958\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/derivedData.js\":\"44501afb08878dd6\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/errors.js\":\"8b85cb70876b9a61\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/events.js\":\"d550f52f309f0a7f\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/handle.js\":\"b97daf1ec8af3f59\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/index.js\":\"0d9bbbc9df7dbeba\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/mutator.js\":\"2590d2fe0ac13ed6\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/processor.js\":\"b75df4ed02f141f8\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/propertySchema.js\":\"133a50f7aa2a9528\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/query.js\":\"106a07dbbd595528\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/sameTxProcessor.js\":\"da37760abfcf59fa\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/schema.js\":\"b97daf1ec8af3f59\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/tx.js\":\"b97daf1ec8af3f59\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/typedBlockQuery.js\":\"423da8df1e1d675a\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/user.js\":\"21cfa69b92fc4c27\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/valuePresetCore.js\":\"f8e0cec5a5a3fccc\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/valuePresets.js\":\"c9a5924564f88ce8\",\"/knowledge-medium/pr-preview/pr-1956/src/data/attachmentCleanerIOVerb.js\":\"1a324aa694714fc8\",\"/knowledge-medium/pr-preview/pr-1956/src/data/block.js\":\"ad65073105b4140a\",\"/knowledge-medium/pr-preview/pr-1956/src/data/blockCache.js\":\"311bd3c37985f18d\",\"/knowledge-medium/pr-preview/pr-1956/src/data/blockId.js\":\"08e1fbd5ed1d28d1\",\"/knowledge-medium/pr-preview/pr-1956/src/data/blockLiveness.js\":\"7d89fa5b6a4b47ce\",\"/knowledge-medium/pr-preview/pr-1956/src/data/blockMerge.js\":\"617cb6333164c6a6\",\"/knowledge-medium/pr-preview/pr-1956/src/data/blockSchema.js\":\"01bf03a2ff83eef4\",\"/knowledge-medium/pr-preview/pr-1956/src/data/blockTypeLookup.js\":\"f6d2700c21b79537\",\"/knowledge-medium/pr-preview/pr-1956/src/data/blockTypes.js\":\"61224ab920bff942\",\"/knowledge-medium/pr-preview/pr-1956/src/data/childrenView.js\":\"4111a80f85e9a4a3\",\"/knowledge-medium/pr-preview/pr-1956/src/data/clientContext.js\":\"f8073b79fb1ca627\",\"/knowledge-medium/pr-preview/pr-1956/src/data/dbFileSiblings.js\":\"dd17758abf14f856\",\"/knowledge-medium/pr-preview/pr-1956/src/data/definitionSeeds.js\":\"493bdbcb6e5d0c60\",\"/knowledge-medium/pr-preview/pr-1956/src/data/derivedIds.js\":\"8b5147f83a937a1a\",\"/knowledge-medium/pr-preview/pr-1956/src/data/drawnSubtree.js\":\"c544fb54d4dfe2ff\",\"/knowledge-medium/pr-preview/pr-1956/src/data/facetBridge.js\":\"d0f57ca14fee59cc\",\"/knowledge-medium/pr-preview/pr-1956/src/data/facets.js\":\"66803ba29b3e504e\",\"/knowledge-medium/pr-preview/pr-1956/src/data/globalState.js\":\"96e32061232c8e3a\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/aliasClaimRederiveProcessor.js\":\"11a81053d0ad8c89\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/ancestorBatch.js\":\"24d116592960d6db\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/blockTypeTypeifyProcessor.js\":\"9aad9f8ace0e59dd\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/clientSchema.js\":\"b1d49493d379302c\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/commitPipeline.js\":\"99e4bedb63ac9553\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/devAssertions.js\":\"8eef1a83e74c9b78\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/firstSync.js\":\"20a81a1a04c09403\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/freshInitialLoad.js\":\"ce62100c45a0acd4\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/graphBackfillClaim.js\":\"8e71122c623e6f68\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/handleStore.js\":\"f083f67c7bffd29f\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/idleMarkerJobs.js\":\"6d9874468e08a2f6\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/initialDownload.js\":\"210eeaf1164d6b3b\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/initializeClientDatabase.js\":\"6dc44a6855a0b808\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/jsonCanonical.js\":\"7647b55b65803ae7\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/kernelInvalidation.js\":\"93bccd28d7bf9555\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/kernelProcessors.js\":\"4438a7cde8e3c783\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/kernelQueries.js\":\"3b0fc9e0d04f72c5\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/mergeTypeMembershipProcessor.js\":\"8c40257ab8a31630\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/normalizeReferencesProcessor.js\":\"bc1ab4f90c7f7cd9\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/poolInstrumentation.js\":\"6cbf6a1d4cec496d\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/processorRunner.js\":\"5abad78271d1c623\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/propertyCellBackfill.js\":\"1e555602406e6c6b\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/propertyChildMint.js\":\"37ce3a6f6b2fe971\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/propertyChildrenProcessor.js\":\"8bbf26c5a3f36471\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/propertyDefinitionChangeProcessor.js\":\"54ed84ff87ea00ba\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/propertyDefinitionSynthesis.js\":\"1e2aed3713f3eb2d\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/propertyKeyScan.js\":\"b6822e0c7b4948fa\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/propertySchemaResolution.js\":\"94ce58a3fd255ef2\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/propertyValueEdits.js\":\"65595b82b2589c52\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/raiseProtocol.js\":\"9000efba8484c556\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/readBatch.js\":\"8be7bd1472f4bf4f\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/readerCatchUp.js\":\"36a89b5883c432be\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/refProjection.js\":\"788aa5f6b41b406e\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/referenceTargetLookups.js\":\"619c691c508572c6\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/referenceTargetProcessor.js\":\"ba04ab03e8746d84\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/replayMerge.js\":\"b31dd4a6f78e3815\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/sqlBinds.js\":\"d0ad91d51356d615\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"2ec2a8a9c0b26d93\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/syncObserver/arrivalProcessors.js\":\"ce55d05257af32cf\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/syncObserver/invalidate.js\":\"dcab819102aff9e5\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/syncObserver/materialize.js\":\"88a5583d7cdbd8e0\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/syncObserver/observer.js\":\"590552bf394cc147\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/syncObserver/reconcile.js\":\"561c4706d9a9774c\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/timingMetrics.js\":\"1a2ebea06888f1ca\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/treeQueries.js\":\"0aee8a3ec5dbcadc\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/txEngine.js\":\"5e7ebfb0c8365f15\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/txSnapshots.js\":\"bb2ca127bd37cdbe\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/typedBlockQuery.js\":\"637283b5848af4a7\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/undoManager.js\":\"f0735d722b65a1e2\",\"/knowledge-medium/pr-preview/pr-1956/src/data/invalidation.js\":\"f4aa185c60f732c6\",\"/knowledge-medium/pr-preview/pr-1956/src/data/kernelDataExtension.js\":\"ee616d7df31a71b0\",\"/knowledge-medium/pr-preview/pr-1956/src/data/kernelPage.js\":\"e34be61f3c0600ca\",\"/knowledge-medium/pr-preview/pr-1956/src/data/kernelValuePresetCores.js\":\"e4b841de77f50c86\",\"/knowledge-medium/pr-preview/pr-1956/src/data/localDbCorruptionSignal.js\":\"1de91e1adcf86b05\",\"/knowledge-medium/pr-preview/pr-1956/src/data/localDbStorage.js\":\"08c7d2ebfc2e39d0\",\"/knowledge-medium/pr-preview/pr-1956/src/data/localDbVfs.js\":\"4514014e6bdb68d3\",\"/knowledge-medium/pr-preview/pr-1956/src/data/localSchema.js\":\"90426d0bf523c7b2\",\"/knowledge-medium/pr-preview/pr-1956/src/data/maintenance.js\":\"a90fc276899325ab\",\"/knowledge-medium/pr-preview/pr-1956/src/data/mergeProperties.js\":\"0e57e71e90d92159\",\"/knowledge-medium/pr-preview/pr-1956/src/data/metricsConsoleHook.js\":\"c0c7ca11fb3bf9f2\",\"/knowledge-medium/pr-preview/pr-1956/src/data/migrationsPage.js\":\"b538eef712fbaf74\",\"/knowledge-medium/pr-preview/pr-1956/src/data/mutators.js\":\"97d05850d4f399f8\",\"/knowledge-medium/pr-preview/pr-1956/src/data/orderKey.js\":\"06afd3d36e6787a1\",\"/knowledge-medium/pr-preview/pr-1956/src/data/orderKeyPlacement.js\":\"19c738319b0de4a8\",\"/knowledge-medium/pr-preview/pr-1956/src/data/outlineSurface.js\":\"a51117ab9a89b08e\",\"/knowledge-medium/pr-preview/pr-1956/src/data/pendingEditorContent.js\":\"d80b656854a9cf56\",\"/knowledge-medium/pr-preview/pr-1956/src/data/pendingUploadsSql.js\":\"99c2514a51bc309a\",\"/knowledge-medium/pr-preview/pr-1956/src/data/pluginStateExtensions.js\":\"6acbb2383121d48e\",\"/knowledge-medium/pr-preview/pr-1956/src/data/powerSyncLogger.js\":\"fbd9b15054bdb261\",\"/knowledge-medium/pr-preview/pr-1956/src/data/projectorRuntime.js\":\"4b6a466589830a8c\",\"/knowledge-medium/pr-preview/pr-1956/src/data/properties.js\":\"35e9b22d03f38988\",\"/knowledge-medium/pr-preview/pr-1956/src/data/propertiesPage.js\":\"b4acbf9629a7eb3e\",\"/knowledge-medium/pr-preview/pr-1956/src/data/propertyChildren.js\":\"e2442252897d6509\",\"/knowledge-medium/pr-preview/pr-1956/src/data/propertyDefinitionFanout.js\":\"65d02a876bbc9535\",\"/knowledge-medium/pr-preview/pr-1956/src/data/propertyDefinitionMetadata.js\":\"b8202a167b09ec61\",\"/knowledge-medium/pr-preview/pr-1956/src/data/propertyDefinitionRegistry.js\":\"527f04ad000c6f7c\",\"/knowledge-medium/pr-preview/pr-1956/src/data/propertyDisplayMode.js\":\"75814e68c6c3c1b9\",\"/knowledge-medium/pr-preview/pr-1956/src/data/propertyRowCreation.js\":\"bddf82227961e30a\",\"/knowledge-medium/pr-preview/pr-1956/src/data/propertySchemaCreation.js\":\"815a140898de098c\",\"/knowledge-medium/pr-preview/pr-1956/src/data/propertySeeds.js\":\"cbc5217fcae26ff0\",\"/knowledge-medium/pr-preview/pr-1956/src/data/recentsPage.js\":\"590aaa3b66ab3cbc\",\"/knowledge-medium/pr-preview/pr-1956/src/data/refTargetComparableProperty.js\":\"a0e5e48c9dabd572\",\"/knowledge-medium/pr-preview/pr-1956/src/data/referenceBlock.js\":\"6c8d3316e98d8879\",\"/knowledge-medium/pr-preview/pr-1956/src/data/rejectedUploads.js\":\"a305642d1f5688b4\",\"/knowledge-medium/pr-preview/pr-1956/src/data/releasePowerSyncConnection.js\":\"35ca6dd9dd0a7f94\",\"/knowledge-medium/pr-preview/pr-1956/src/data/repo.js\":\"e95c289572d0db97\",\"/knowledge-medium/pr-preview/pr-1956/src/data/repoProvider.js\":\"78e16b85d78c55d8\",\"/knowledge-medium/pr-preview/pr-1956/src/data/rowProperty.js\":\"ce302e755ad593a2\",\"/knowledge-medium/pr-preview/pr-1956/src/data/searchFilter.js\":\"86a9d6d7eb0f78ce\",\"/knowledge-medium/pr-preview/pr-1956/src/data/seedIdentityLedger.js\":\"a83a64611b320eaf\",\"/knowledge-medium/pr-preview/pr-1956/src/data/stateBlocks.js\":\"ac6802cdcc21d783\",\"/knowledge-medium/pr-preview/pr-1956/src/data/structuralEditPolicy.js\":\"1f61c3e5ce9d4a52\",\"/knowledge-medium/pr-preview/pr-1956/src/data/structuralInsert.js\":\"049aedfbe5929a03\",\"/knowledge-medium/pr-preview/pr-1956/src/data/subtreeDelete.js\":\"fcd203965f3e568c\",\"/knowledge-medium/pr-preview/pr-1956/src/data/syncStreamLock.js\":\"819a256ee54fce8e\",\"/knowledge-medium/pr-preview/pr-1956/src/data/syncedTableSqlRecognizer.js\":\"7bb49da439a75226\",\"/knowledge-medium/pr-preview/pr-1956/src/data/syncedTableWriteGuard.js\":\"713ef2fedeed31fe\",\"/knowledge-medium/pr-preview/pr-1956/src/data/targets.js\":\"4c4be04d0ad6197d\",\"/knowledge-medium/pr-preview/pr-1956/src/data/typeColors.js\":\"380ff733aa8d3f41\",\"/knowledge-medium/pr-preview/pr-1956/src/data/typeDefinitionMetadata.js\":\"0f0a4d7ffe3eccbc\",\"/knowledge-medium/pr-preview/pr-1956/src/data/typeDefinitionRegistry.js\":\"543671b9ec9cdb01\",\"/knowledge-medium/pr-preview/pr-1956/src/data/typeExtraction.js\":\"f301f1b2a896b43b\",\"/knowledge-medium/pr-preview/pr-1956/src/data/typeInitialValues.js\":\"82a03a03438f2fff\",\"/knowledge-medium/pr-preview/pr-1956/src/data/typePropertyGroups.js\":\"a0259e50da4b1fca\",\"/knowledge-medium/pr-preview/pr-1956/src/data/typeSeeds.js\":\"1c50a9ff20066a23\",\"/knowledge-medium/pr-preview/pr-1956/src/data/typeTagger.js\":\"571eb359d70f11b2\",\"/knowledge-medium/pr-preview/pr-1956/src/data/typedRecords.js\":\"007023f37fa10c50\",\"/knowledge-medium/pr-preview/pr-1956/src/data/typesPage.js\":\"ffc07dbb16470fca\",\"/knowledge-medium/pr-preview/pr-1956/src/data/userPrefs.js\":\"36838c3736f99b1f\",\"/knowledge-medium/pr-preview/pr-1956/src/data/userSchemasService.js\":\"ef7caf1bdce6b087\",\"/knowledge-medium/pr-preview/pr-1956/src/data/userTypesService.js\":\"1b0c9fad6389f500\",\"/knowledge-medium/pr-preview/pr-1956/src/data/valuePresetRegistry.js\":\"d9baaf33ebb82151\",\"/knowledge-medium/pr-preview/pr-1956/src/data/visibleChildren.js\":\"0d25ebb13b6ea513\",\"/knowledge-medium/pr-preview/pr-1956/src/data/workspaceConversion.js\":\"c22948703415d407\",\"/knowledge-medium/pr-preview/pr-1956/src/data/workspaceFirstSync.js\":\"dc4242890a721088\",\"/knowledge-medium/pr-preview/pr-1956/src/data/workspaceIdNamespace.js\":\"e7a6b7253f9b05a9\",\"/knowledge-medium/pr-preview/pr-1956/src/data/workspaceSchema.js\":\"f2e8a690c202840f\",\"/knowledge-medium/pr-preview/pr-1956/src/data/workspaces.js\":\"f6288a76a75936d0\",\"/knowledge-medium/pr-preview/pr-1956/src/data/writeAheadLog.js\":\"3c3b2da1dbb9e1da\",\"/knowledge-medium/pr-preview/pr-1956/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1956/src/editor/BlockPasteShellDecorator.js\":\"7932b89fca57e9d0\",\"/knowledge-medium/pr-preview/pr-1956/src/editor/atTrigger.js\":\"c343698c3fa00fab\",\"/knowledge-medium/pr-preview/pr-1956/src/editor/autocomplete.js\":\"31290554dfb3ef55\",\"/knowledge-medium/pr-preview/pr-1956/src/editor/codeMirrorExtensions.js\":\"54886ab680117249\",\"/knowledge-medium/pr-preview/pr-1956/src/editor/contentFlush.js\":\"947d49f4a6b8f801\",\"/knowledge-medium/pr-preview/pr-1956/src/editor/defaultInteractions.js\":\"4c2edbc37eea9cc2\",\"/knowledge-medium/pr-preview/pr-1956/src/editor/editSettleSignal.js\":\"762eb93a3a60fc84\",\"/knowledge-medium/pr-preview/pr-1956/src/editor/insertImage.js\":\"bf42f09e5e695b52\",\"/knowledge-medium/pr-preview/pr-1956/src/editor/referenceCompletionRange.js\":\"ea104e91dbb54edd\",\"/knowledge-medium/pr-preview/pr-1956/src/editor/referenceTargetTypes.js\":\"7cb57917c173208b\",\"/knowledge-medium/pr-preview/pr-1956/src/editor/syntaxContext.js\":\"e492c898f468125a\",\"/knowledge-medium/pr-preview/pr-1956/src/editor/triggerMatch.js\":\"1f67b95749354433\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/AppRuntimeProvider.js\":\"19060278e0581d11\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/BlockFocusShellDecorator.js\":\"ef755e97fdcb90e5\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/ExtensionRenderBoundary.js\":\"efcd27cfcce69ef4\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/PanelContentRecovery.js\":\"1683bb0f9f7e4684\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/apiCatalog.js\":\"1001df146db71a4d\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/appRuntimeController.js\":\"8190ecfe27259f02\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/approveExtensionHere.js\":\"6c8625b9105a9280\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/armedCutAppMount.js\":\"fcf728402d68bfcf\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/batchableKeyedStore.js\":\"45a6449e0f0171af\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/blockInteraction.js\":\"7658453008758054\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/blockSelectionAction.js\":\"dc5ab20d7c0af8fa\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/buildApprovalRecord.js\":\"6a11ac9c6f01a815\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/compileExtensionModule.js\":\"8589a58002dc3da6\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/compiledModuleCache.js\":\"5360412a7a625cad\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/continuousGestures.js\":\"02d1bcbe31b9f73c\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/core.js\":\"d7157b4be48acde7\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/defaultRenderers.js\":\"90347d5f062b68cb\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/definitionFanoutAppMount.js\":\"f7cfa23bc94fb59a\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/dialogAppMount.js\":\"550985e3130e0cb5\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/dynamicExtensionSeeds.js\":\"8150acaba5ba440d\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/dynamicExtensions.js\":\"466997ed97bc3f0a\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/exampleExtensions.js\":\"9314470ef8777d60\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/extensionApprovalStatus.js\":\"112020fc3caee197\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/extensionImportPolicy.js\":\"7aeed6f777f67e83\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/extensionLoadErrorToast.js\":\"486e952d9b7c894f\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/extensionLoadErrors.js\":\"6d3f6b71bbd924bd\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/extensionLookup.js\":\"eb902464d065ca01\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/extensionToggles.js\":\"e969152f69383a75\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/extensionUtilitiesCss.js\":\"c6b72c7f2c8ccc89\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/kernelPageDeletionGuard.js\":\"986ad5d5f09f4a9f\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/liveRuntime.js\":\"e2c8d42ac1cd9534\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/normalizeExtensionSource.js\":\"a0560141bffc88ea\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/openExtensionsSettings.js\":\"4cfbb5e7d88e23f1\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/overridesCache.js\":\"aef347dd1718969e\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/pluginIds.js\":\"454e3be920b5ecf9\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/processorRejectionToast.js\":\"515023f1ef8377fc\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/runtimeActions.js\":\"d007d100e8e8d90a\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/runtimeContext.js\":\"14850780abacf79d\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/staticAppExtensions.js\":\"664ffff1e49d02a1\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/staticDataExtensions.js\":\"640768d12da1f625\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/toastAppMount.js\":\"cc3ed98e14765338\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/transpileExtension.js\":\"e0d3bd7065128f39\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/useOverrides.js\":\"297d4c374d1bc34b\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/useShortcutSurfaceActivations.js\":\"6a77c8c958ebb27f\",\"/knowledge-medium/pr-preview/pr-1956/src/facets/discoverToggleTree.js\":\"d77c3c3fd9ff693e\",\"/knowledge-medium/pr-preview/pr-1956/src/facets/facet.js\":\"7584d35d0402f1bd\",\"/knowledge-medium/pr-preview/pr-1956/src/facets/resolveAppRuntime.js\":\"66924b5848407ceb\",\"/knowledge-medium/pr-preview/pr-1956/src/facets/runtimeEvents.js\":\"f0dca6ec23441376\",\"/knowledge-medium/pr-preview/pr-1956/src/facets/togglable.js\":\"4a3ee73543b1006f\",\"/knowledge-medium/pr-preview/pr-1956/src/facets/variantFacet.js\":\"a3edd160f08c1361\",\"/knowledge-medium/pr-preview/pr-1956/src/facets/verbFacet.js\":\"77efaaf607cad75a\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/block.js\":\"c8e4a4ce6de3bf59\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/focusedChild.js\":\"88c9278261b2aa9f\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/propertySchemas.js\":\"5f50f83745014df5\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/typeRegistry.js\":\"60a5f8d2587f8b37\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/useAncestorCrumbs.js\":\"c5210e856aeff7af\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/useAutocompleteListbox.js\":\"69f8a04e204e9f8a\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/useDebouncedSearch.js\":\"8e9cd296188fac93\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/useDebouncedValue.js\":\"463bb00e8b3f7525\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/useFacetValue.js\":\"eb04d34ecd254947\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/useIsFocalRender.js\":\"7a13cd5ea18c63f6\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/useIsReadOnly.js\":\"da1348eea67885c8\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/useMaterializeBacklog.js\":\"c951b610461c4d12\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/useMinuteClock.js\":\"b96ebe45e7b673c1\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/usePanelLayoutProjection.js\":\"549c8e6efd490b2d\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/usePendingInvitations.js\":\"1c2a2f602caefaef\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/useRendererRegistry.js\":\"f9dbdd65fefa91b4\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/useRetainedFieldRows.js\":\"1fe4247daecdc4e9\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/useWorkspaces.js\":\"83b0e9b77ee6ff88\",\"/knowledge-medium/pr-preview/pr-1956/src/lib/utils.js\":\"bf845d8479a6a284\",\"/knowledge-medium/pr-preview/pr-1956/src/main.js\":\"d9b68ebde34fb0c0\",\"/knowledge-medium/pr-preview/pr-1956/src/markdown/MarkdownImage.js\":\"f23d0d0d0ea8b1f9\",\"/knowledge-medium/pr-preview/pr-1956/src/markdown/blockSeparators.js\":\"c504d7f9a514e994\",\"/knowledge-medium/pr-preview/pr-1956/src/markdown/context.js\":\"42ffea92730a3b06\",\"/knowledge-medium/pr-preview/pr-1956/src/markdown/defaultMarkdownExtension.js\":\"904f317b81c6643a\",\"/knowledge-medium/pr-preview/pr-1956/src/markdown/extensions.js\":\"8497c7c468cf95de\",\"/knowledge-medium/pr-preview/pr-1956/src/markdown/renderMarkdownHtml.js\":\"4cb27c79d6ab0b86\",\"/knowledge-medium/pr-preview/pr-1956/src/minimal-editor.js\":\"ea73a02005090c0e\",\"/knowledge-medium/pr-preview/pr-1956/src/paste/armedCut.js\":\"c5af56432b86195e\",\"/knowledge-medium/pr-preview/pr-1956/src/paste/captureMediaVerb.js\":\"4d9ce8f97b3ccb72\",\"/knowledge-medium/pr-preview/pr-1956/src/paste/clipboard.js\":\"f041494804b70c3b\",\"/knowledge-medium/pr-preview/pr-1956/src/paste/decision.js\":\"5ead43fd440272b5\",\"/knowledge-medium/pr-preview/pr-1956/src/paste/operations.js\":\"b9b36ec3e93e4a70\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/account-header/AccountHeaderItem.js\":\"24ba894443470949\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/account-header/index.js\":\"e64c42385dfc981d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"744e287e6d820367\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-dispatch-companion/askAgent.js\":\"9dafbb3d4c7c5160\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-dispatch-companion/askedStore.js\":\"92aa55f41cfac446\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"400434b6545e7fcb\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-dispatch-companion/chipState.js\":\"64fbd6f8a8acd878\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-dispatch-companion/dataExtension.js\":\"8a8cbf2cefdb1c3e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-dispatch-companion/index.js\":\"d06ecd013881b771\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"a392727ee4df81bc\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-dispatch-companion/retryAgent.js\":\"7f6c9b775cb9c7cb\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-dispatch-companion/schema.js\":\"fcd54e6caadf2acc\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/AgentTokensDialog.js\":\"8cc4a7dd52ee681f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/BridgePairingDialog.js\":\"b6a9b14f003d5ce3\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/addMedia.js\":\"e04788c2082a5e36\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/agentViews/backlinks.js\":\"daea8cac07f00b32\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/agentViews/block.js\":\"db4e9ccde9fb346b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/agentViews/context.js\":\"23b9ddea223b206a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/agentViews/displayIds.js\":\"087fdfa4c99450fd\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/agentViews/index.js\":\"8a200c8f557c4359\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/agentViews/outline.js\":\"8523668454dd83e4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/agentViews/properties.js\":\"021cd3d7724d3c53\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/agentViews/refs.js\":\"dc60205da3a76835\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"dedd0cd775329223\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/agentViews/search.js\":\"583eeb08eb490297\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/agentViews/shared.js\":\"384db7365c22ec39\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"e887835a07773aad\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/agentViews/text.js\":\"e5bccec021943522\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/agentWrites.js\":\"a71a6008ea46c23b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/authoringCatalog.js\":\"2d4d20d4d4c2e396\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/blockRefTargets.js\":\"7cd0a02c1c9f6a57\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/bridge.js\":\"625a458308018ca3\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/bridgeLoop.js\":\"1ae19659990c5bae\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/changeHistory.js\":\"45ada58d4ec2c519\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/commands.js\":\"958f199df46de77b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/commentsCommands.js\":\"214a36c7b0e26826\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/dataExtension.js\":\"c2087a784749275b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/dataModelGuide.js\":\"734e37ee61ca5263\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/dayPropertyInputs.js\":\"6fa1ba2b9293c604\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/describeRuntime.js\":\"3d03e71c9a9c00c6\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/extensionLint.js\":\"d8de62200c265147\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/grainAudit.js\":\"066628d1d80220ed\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/healthCommand.js\":\"65232f874c564028\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/index.js\":\"15a1c73679b00542\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/presetIdentity.js\":\"e206a611cd72ac14\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"77d4015f55cb3e36\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/readMedia.js\":\"e97f0c60b3d32f7b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/schema.js\":\"8e6c7c242de65500\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/serialization.js\":\"0e4119cd85413ef4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/targets.js\":\"24d6c45caa0d5b1c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/tokens.js\":\"96fae4b67d2a471a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/watchEvents.js\":\"a7a1cb6e7fe45ec9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/workspaceGuard.js\":\"4df7a9a93efe3e2a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/writeCommands.js\":\"ac099b3a2e4a77d1\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/alias/AliasCollisionToast.js\":\"cd26cd2590071733\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/alias/DuplicateNameBanner.js\":\"b0f3ebebff6702fa\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/alias/collisionMerge.js\":\"f2f3bff731fc05f3\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/alias/dataExtension.js\":\"7f08b928c2ec9a8c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/alias/index.js\":\"d91036a90c760d1b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/alias/mergeCollisionAction.js\":\"d61f4f940761820c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/alias/pageStyling.js\":\"2a824b8b7298be62\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/alias/rejectionToast.js\":\"faf1635842ccdc52\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/alias/syncProcessor.js\":\"1910e1ff375cfdfe\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/actions.js\":\"4b2a30da82a53df3\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/addComment.js\":\"2fcf4988760c51b7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/anchor.js\":\"6cd34b0209882d39\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/anchorState.js\":\"e0c19fa80e7df581\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/commentCard.js\":\"63a8f2312e85e0b7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/commentLinks.js\":\"3af91aac753e8d39\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/commentMoveActions.js\":\"e7cb32738e7760ba\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/commentTargetPicker.js\":\"375e4289323dcaa0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/confirmThreadDeletion.js\":\"066ad1d0df51f341\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/container.js\":\"d51afba72adf99b3\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/dataExtension.js\":\"0e3cfbd61b1b4a35\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/deleteComment.js\":\"fdbd8f868900ca7e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/highlights.js\":\"05d1a9dd0359e3b8\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/index.js\":\"bbc51b129758b4b1\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/linkedCommentsPill.js\":\"3ee8b2e6b75e17f5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/margin.js\":\"b1d9b644c818f98a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/marginAnchorLinks.js\":\"5e4d9553f164985c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/marginSchema.js\":\"5925287e11078d42\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/newComment.js\":\"2794d6b7892309c8\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/placement.js\":\"ef43acc489f9861b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/queries.js\":\"1d75e64127654906\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/quotePosition.js\":\"8a4987e03596f80b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/quotedIn.js\":\"cf80ac80a94241b8\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/quotedRange.js\":\"1c5716750d3b38bc\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/rangeRefs.js\":\"38fb0087cf3cffd7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/readHighlights.js\":\"54c2a1c96d3dc40d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/readSelection.js\":\"235edc1996590f65\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/readSelectionUi.js\":\"e478b226d893b2ba\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/reanchor.js\":\"d315ec516f72e254\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/schema.js\":\"36326bd6e34cc51b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/scope.js\":\"17e85abe24fd81d3\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/scopeThreads.js\":\"8d6662715f3076e4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/splitRetarget.js\":\"bc029e81005ec872\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/suggestionCard.js\":\"58c7219996e68a29\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/suggestions.js\":\"7bd4a4162d3f7312\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/summaries.js\":\"66abae5bcbe26af7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/summaryBatch.js\":\"7b0d5a7c19a0881e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/surface.js\":\"4367bfa79096c309\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/threadNavigation.js\":\"097d920749a3f809\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/threads.js\":\"e08e45710b6d6886\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/ui.js\":\"f07c756e48d27f35\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/uiStore.js\":\"3c75cec13bda4953\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/app-intents/appIntents.js\":\"5dee15e7c5b3d4fe\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/app-intents/index.js\":\"7f3c4000a09df6c9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/app-update-prompt/index.js\":\"e96b3981f720f3af\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/app-update-prompt/status.js\":\"94aa5dde005c461e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"2c4e1025f21fd5ca\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/MediaBlockRenderer.js\":\"ea6ad80e27c7edcd\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/MediaDownLaneReplicator.js\":\"d2f44b814430d97a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/MediaUploadReconciler.js\":\"ff369d8a2f76ae4f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/assetDownLane.js\":\"d367c124095327cb\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/assetResolver.js\":\"5199688082b0bba0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/assetUpload.js\":\"3c792c866f9ee64d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/attachmentCleanerIO.js\":\"8d70b66ebcd5043d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/audit/supabaseAuditIO.js\":\"296a95f5a72b3987\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/blobStore.js\":\"f420cc83c898680d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/browserMedia.js\":\"b63c17feebd775d2\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/byteStore.js\":\"46029c3dfd8a13af\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/cleanerIO.js\":\"64c1489dff84515d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/cleanupAttachments.js\":\"417d068747a3ef38\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/dataExtension.js\":\"ba568a6690731005\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/downLane.js\":\"aa6a068da32d6925\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/index.js\":\"7dbb371ab966affc\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/insertImageContribution.js\":\"b2a774416e897223\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/laneArming.js\":\"61f5d7c54f796cc5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/laneLock.js\":\"4b8eec7a16a47f85\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/mediaBlock.js\":\"71b9bc670298efd5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/mediaCapture.js\":\"daddc9bf4e24b24f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/mediaLanes.js\":\"9877d08da07f9e3b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/mediaViewers.js\":\"4c7015f077492cbc\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/mediaViewersFacet.js\":\"b6e123b37e45f3d2\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/pasteCapture.js\":\"c98535c67bb075ee\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/resolver.js\":\"412fea4253edc9ba\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/retryUploadsAction.js\":\"3bb7181279c46487\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/storagePaths.js\":\"54acb2756e7570bd\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/uploadDrain.js\":\"718d9e6343a8b847\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/uploadLaneStatus.js\":\"0c9f112648ed2b28\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/uploadReconcile.js\":\"5b5662d8bd5ae7d3\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/uploadRecovery.js\":\"e36767cfea7672b7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/uploadStore.js\":\"41dd59f3c8a097d9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/useAssetObjectUrl.js\":\"4505a21d1ca3294e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"effca16cd1c13f9d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks-view/BacklinksViewSection.js\":\"623cce12f3d37a50\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks-view/facet.js\":\"0378821121cb07ee\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks-view/index.js\":\"0be0905ff351cb2c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks-view/prop.js\":\"d48531e0c1706def\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/BacklinkFilters.js\":\"74145cf547901bd7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"f34e191578efab1c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/BlockEntry.js\":\"3c0b84787818b8a5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/LinkedReferences.js\":\"83734993d61582cc\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"581c8c2a30769461\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/dailyNoteDefaults.js\":\"0e520b33856da7d5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/dataExtension.js\":\"411f9dfdf37cdee5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/edgeExclusions.js\":\"da6eacc4b445e6b8\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/filterProperty.js\":\"c85b856e2ac99a24\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/index.js\":\"b12c52d4432a79d7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"df710f0ba8812ddd\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/inline-counts/applies.js\":\"5140bebab7657cf0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/inline-counts/countQuery.js\":\"1243ec083d7b2cd0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/inline-counts/expansionStore.js\":\"a662881332cf70ef\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/inline-counts/index.js\":\"08e26f0376cb48aa\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"cc4d0c5f0ac4ac43\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/presentationInvalidation.js\":\"c80e88508867765e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/propertyEditorOverride.js\":\"b17586e4c57a9916\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/propertyFilter.js\":\"407e38c86359e3e7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/query.js\":\"0d5d4f3ba98abbdb\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/resolveFilter.js\":\"a81715194366f683\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/sourceBatch.js\":\"d3c4afff788ff23b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/sources.js\":\"75859d07cd7d1de6\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/useBacklinks.js\":\"8b409493b63ca991\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"d7d5e00a0ee8237e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/birthday/BirthdayCelebration.js\":\"2caa3dd4f20b6f9c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/birthday/BirthdayOverlay.js\":\"16cdf3e3656ac882\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/birthday/gate.js\":\"ce03e81506863512\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/birthday/index.js\":\"330a3f6e12f8a6f7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/birthday/wolfTheme.js\":\"09c54a37b01e7053\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-drag/BlockDragLayer.js\":\"fef7cffe911f2cfc\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-drag/dragController.js\":\"d278b52b467fcf09\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-drag/dropTarget.js\":\"f2bcc6bc0f74a58b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-drag/index.js\":\"bebb680f55e87f45\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-drag/projection.js\":\"d26bdcf816ce0dd7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-info/BlockMetaCard.js\":\"8d7be3a5a87a041d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-info/index.js\":\"ab838f89d03961ee\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-tagging/AddTagDialog.js\":\"bd274b4d9b4bcd66\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"818a2c3fb927b916\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-tagging/TagNameIssueHint.js\":\"e94ab8f897d89d7b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-tagging/addTagAction.js\":\"e80633f8956586da\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-tagging/appendTag.js\":\"aaac4832e80ce0ad\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-tagging/config.js\":\"e5949ddbb2982854\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-tagging/dataExtension.js\":\"3947364394f69eaa\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-tagging/index.js\":\"df7c469910d153bb\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-tagging/propertyEditorOverride.js\":\"b51fa485c3a0edb0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/breadcrumbs/BreadcrumbList.js\":\"d0fbe7d4a4058886\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"a1127e243881fd3c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/breadcrumbs/Breadcrumbs.js\":\"743cfeec97c3c930\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"a5d41e40a51dd815\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"13e60960c2b238ce\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/breadcrumbs/index.js\":\"a62660fc9d76a007\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"b5be6d447b28cee5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/character-counter/CharacterCountItem.js\":\"7a5499aaaa1eacf3\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/character-counter/ProfilePropertyEditor.js\":\"d24babee93d3aad9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/character-counter/actions.js\":\"54e46733f1980cbb\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/character-counter/blockType.js\":\"c2b4f59220985cdd\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/character-counter/charCount.js\":\"f8e2660857cf6baf\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/character-counter/dataExtension.js\":\"651ed4574eb6483e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/character-counter/index.js\":\"4cc5483a493ff046\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/character-counter/profiles.js\":\"909da4908884acdd\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/character-counter/properties.js\":\"88aa983ee42063f7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/character-counter/subtree.js\":\"589fe2ebb28314e7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/character-counter/textCounts.js\":\"3a31f8606e26095a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/colemak-keybindings/index.js\":\"48d6488d99fe710f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/command-palette/CommandPalette.js\":\"27d271ec4e4dddb0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/command-palette/HeaderItem.js\":\"033a0e8b01bb908f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/command-palette/context.js\":\"44d8c7e0ddf26593\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/command-palette/index.js\":\"b9f8f2dd8ec27d68\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/command-palette/selection.js\":\"3e746253482c6ab9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/command-palette/toggleStore.js\":\"fce6f06a6649f48e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/command-palette/useCommandPaletteActions.js\":\"f16b9a3d24de77f9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/contributors/ContributorBadges.js\":\"77461987dc957e98\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/contributors/ProfilePicture.js\":\"782dd0d35e59722f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/contributors/author.js\":\"21913a2d7781ec36\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/contributors/codeMirrorExtensions.js\":\"fe3fe6c32d460579\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/contributors/dataExtension.js\":\"4ce1c69e49f65c45\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/contributors/index.js\":\"e3aa078078bd8f08\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/contributors/mentionAutocomplete.js\":\"c096190f569c6722\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/contributors/processor.js\":\"4f0924d76982f46c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/contributors/profiles.js\":\"de785167f7a0cf59\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/contributors/queries.js\":\"17d1e293f58bfe51\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/contributors/schema.js\":\"d6b9eed2f1be9b64\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/contributors/useCommentAuthor.js\":\"7def222225e1d3da\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"4ed5494e8f85e379\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/cursor-follows-scroll/followOrigin.js\":\"c3d2e2ff1d10dfc4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/cursor-follows-scroll/index.js\":\"01cf1958ee80e4f1\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"530a5e03eb215e90\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"068237a00c0f9948\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/CalendarGrid.js\":\"62e0f1e2ad319a0a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/DailyNotePicker.js\":\"95c8d08319485485\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"624208d9979ac6f6\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/DateNavDecorator.js\":\"0f95add35eb6fb81\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/DateScrubOverlay.js\":\"6e748966b50ff2da\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/DayPropertyControl.js\":\"79f88911e88350e2\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/DayValueReferenceControl.js\":\"9961667e65a49de4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/HeaderItem.js\":\"8d0e9463dfd12327\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/ReschedulePicker.js\":\"9f8aca7bf64db749\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/SpreadDatesDialog.js\":\"ce71c60d2950e265\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/actions.js\":\"0c53bd8dc1b24dd1\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/blockDateAdapter.js\":\"402aa56855856300\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/calendar.js\":\"2a15b25b1ae26142\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/dailyNotes.js\":\"908eefa02a4e8432\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/dataExtension.js\":\"c177e3057a02735c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/dateScrubActions.js\":\"1f40bc8b65a89531\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/dateScrubGesture.js\":\"1cc885963f1e73b2\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/dateScrubGestureActions.js\":\"041bf6046e14798e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/dateScrubRecognizer.js\":\"72551bf5262464f1\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/dayProperty.js\":\"e7356e7f4843324a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"647ce09faecce6fa\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/deletionGuard.js\":\"a7defa0edbbe7b31\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/dueQuery.js\":\"a3527d70d601edd8\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/index.js\":\"f047bab837571ad6\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/landing.js\":\"43b4728b46293f74\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/localSchema.js\":\"5bfd048cbb2dbefc\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/referenceDateAdapter.js\":\"85c6e7069a44bb0b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/rescheduleAction.js\":\"a597da5918928f30\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/schema.js\":\"a5166fdbfa31dd56\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/spreadBlockDates.js\":\"848de266757cc608\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/spreadDatesAction.js\":\"e6c412ab4915fd84\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/today.js\":\"3d8d545603936d8e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"96274cc585a77afb\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"47d0d675d3dc19f2\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/data-integrity/audit.js\":\"896a943068612ed3\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/data-integrity/auditAction.js\":\"d0c88a30324b308c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/data-integrity/auditRanges.js\":\"75319e65013e7a14\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/data-integrity/diagnosticsSource.js\":\"4419bb70f2817cbc\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/data-integrity/divergenceScan.js\":\"50c3406a5910ab46\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/data-integrity/index.js\":\"3d30c2b8f0853c5d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/data-integrity/propertyChildrenChecks.js\":\"34d1eee9e1b8b2f0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/data-integrity/referencesMirror.js\":\"280f50dfbf566b65\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/data-integrity/rowJson.js\":\"c732c983c5f9edc8\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/data-integrity/schedule.js\":\"8cce3b8e5ef1b98b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/data-integrity/store.js\":\"0f4f8c162b2b3e27\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-maintenance/action.js\":\"749d0c91c9e93707\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-maintenance/index.js\":\"b82dc5488b88ab70\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-maintenance/plugin.js\":\"63d7a2f21ee711b4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"6759a0ff3f2da1fb\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-mirror/actions.js\":\"3a5487bae659b815\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-mirror/changeMarker.js\":\"02c7e4c04ff204e5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-mirror/diagnostics.js\":\"33c53b1c2832b211\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-mirror/fileSystemAccess.js\":\"437dd45812fa03bc\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-mirror/filenames.js\":\"4fce9219eea652aa\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-mirror/index.js\":\"ac15f648d1ca677b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-mirror/mirror.js\":\"a26c02165f8e63a6\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-mirror/runLock.js\":\"21d276d7d25f7c44\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-mirror/runtimeHealth.js\":\"b80c170be947f0bc\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-mirror/schedule.js\":\"b9322b7c4de1ef09\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-mirror/store.js\":\"d7d2f4c97c910c44\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/default-themes/index.js\":\"902d020207bfa77a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/default-themes/themes.js\":\"a3f77f69dd12d21c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/diagnostics/facet.js\":\"4b0aaae94c293c7d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/diagnostics/useDiagnostics.js\":\"c34e2f0c8cf917c6\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extension-prompts/dismissals.js\":\"f8eecc63900ed630\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extension-prompts/index.js\":\"973e5d3d88a9b3e2\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extension-prompts/status.js\":\"87133f336d098ec1\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extension-prompts/store.js\":\"e80b575801f64adb\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"6595f49f6aa80c4c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extensions-settings/ExtensionsSettings.js\":\"f63e01b69709a952\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extensions-settings/actions.js\":\"03621932b20f4108\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extensions-settings/config.js\":\"4982fcf85de0f68f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extensions-settings/dataExtension.js\":\"e9d2f6e6e4a43dc3\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extensions-settings/effect.js\":\"68db0bc3a4299caa\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extensions-settings/index.js\":\"9ae3c48739163a91\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extensions-settings/propertyEditorOverride.js\":\"5dc3bd693b4025b5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extensions-settings/useToggleTree.js\":\"18fe9af877f0cdb1\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extract-type/ExtractTypeDialog.js\":\"4b9f003d778022ad\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"99e3d41801e467e5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extract-type/PropertyShapePicker.js\":\"efbc7e76229d5e7c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extract-type/action.js\":\"884c296cb1a6d211\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extract-type/index.js\":\"c792d894ea3ebe73\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/find-replace/FindReplaceDialog.js\":\"cbb83b0f898df717\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/find-replace/HeaderItem.js\":\"20aaa1fa67e6eb10\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/find-replace/dataExtension.js\":\"2ef9c31c1199452a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/find-replace/index.js\":\"c2f6454e89819754\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/find-replace/search.js\":\"b25ec2a01ddbfaab\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/find-replace/toggleStore.js\":\"eaa29405f5ccb561\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/LocationPropertyEditor.js\":\"dcf85e9684aa8a6b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/MapView.js\":\"4736e8a7da4474b6\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/blockTypes.js\":\"93884b1592d51520\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/codeMirrorExtensions.js\":\"1c9021d874bd3982\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/createOrFindPlace.js\":\"79db30316be3d46f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/currentLocation.js\":\"e98e0607ae038158\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/dataExtension.js\":\"e56b2fab35594243\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/geoContentDecorator.js\":\"c173e1286cfdbd5e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/googlePlacesClient.js\":\"eeb9b13b0ad72ed3\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/index.js\":\"551868a032c44f68\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/locationsPage.js\":\"7b72528fbadd9741\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/mapViewport.js\":\"29ac3e3762f61ac3\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/pickCurrentLocation.js\":\"6011a124dd0f0f92\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/placeAutocomplete.js\":\"b5b81d49c4d82bcb\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/placeNameCollision.js\":\"0a139bf968375326\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/properties.js\":\"bb499fe64afbfb4f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/propertyEditorOverrides.js\":\"e52a14cb47f60b47\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/query.js\":\"e3c5bd85b0642271\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/usePlaceSearch.js\":\"1e62a5d1611dc854\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"94bc82fc9875f953\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"9a46a795b220b90f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"30c320fb25a3df7b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/grouped-backlinks/config.js\":\"c6263e65321702dd\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/grouped-backlinks/dataExtension.js\":\"b36f5224e9066e56\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/grouped-backlinks/facet.js\":\"2802de692c525a8f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/grouped-backlinks/grouping.js\":\"d3a2c395f4468777\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/grouped-backlinks/index.js\":\"867bc5ac688a23ad\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"6f9998a67a124b42\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/grouped-backlinks/query.js\":\"45b8e99514a3b33b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/grouped-backlinks/resolveConfig.js\":\"742fdfde54d1cfcf\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"4484fbddee287548\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"8e0faac7d539bb7c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/html-document/HtmlDocumentContent.js\":\"f21877e6083ef8f4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/html-document/HtmlFrame.js\":\"8a46856f3c2368b7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/html-document/actions.js\":\"6b84b68298665d14\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/html-document/blockType.js\":\"7dec8e35716eb200\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/html-document/confirmRunScripts.js\":\"7288f64cf5be03a0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/html-document/dataExtension.js\":\"47ea50c3c6d9e567\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/html-document/frameAnnotations.js\":\"44a408f89c65f732\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/html-document/frameDocument.js\":\"94dc030c5581f931\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/html-document/frameTheme.js\":\"92df87e2d3e2baf7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/html-document/index.js\":\"cf0bb89aa8d88e95\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/html-document/scriptConsent.js\":\"8d387789d4910351\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/html-document/sourceMap.js\":\"15f0966c1221a6ea\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/html-document/useDocumentScripts.js\":\"9dd59279a00c484d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/interaction-metrics/index.js\":\"e60851227b2396d8\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/interaction-metrics/record.js\":\"249c22327729b7e1\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/interaction-metrics/recordStore.js\":\"97fb1eba52934a3b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/interaction-metrics/responsiveness.js\":\"173a5136f21b73cd\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/interaction-metrics/schedule.js\":\"ff6bd588251ca3e5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/interaction-metrics/sessionContext.js\":\"ad5116d1671a343a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"8cf7f8925e24f575\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"7fc3f570fe6c5092\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/keybindings-settings/actions.js\":\"46dc44ed7b22e5e4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/keybindings-settings/config.js\":\"91ad3b85c0322fa9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/keybindings-settings/dataExtension.js\":\"2deb78af68d92c33\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/keybindings-settings/effect.js\":\"fddbe6bafd30383f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/keybindings-settings/index.js\":\"0e255b9ab11a0cc5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/keybindings-settings/keyCapture.js\":\"0c2e489fe5808fae\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/keybindings-settings/overrideStore.js\":\"a4c9ad171408ee6c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"a7e6181721a37228\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/left-sidebar/HeaderItem.js\":\"05731e5f09577e5f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/left-sidebar/LeftSidebar.js\":\"6b9ad3fe93032f18\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/left-sidebar/actions.js\":\"2fac4c2b0ba5b84f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/left-sidebar/facet.js\":\"b0e07e801ca41d64\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/left-sidebar/index.js\":\"5906537f398e5b50\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/left-sidebar/shortcuts.js\":\"30a5d268d93f186d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/left-sidebar/toggleStore.js\":\"ccae1ad4cbe94044\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/merge-blocks/MergePicker.js\":\"7ee694a1217a9fa1\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/merge-blocks/index.js\":\"9db3172f57f06e80\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/merge-blocks/mergeAction.js\":\"5b045e2aeb5d460f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/merge-blocks/strategy.js\":\"a317e591152f6318\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/mobile-bottom-nav/Button.js\":\"272df27a3ca98b39\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"6714f26913e2ce37\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/mobile-bottom-nav/defaultItems.js\":\"4fcdae82c00e0082\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/mobile-bottom-nav/facet.js\":\"aba0e68cb509d489\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/mobile-bottom-nav/index.js\":\"42a3222d4843a0be\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"102ac049864ec45f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/mobile-keyboard-toolbar/actions.js\":\"043e2f0c875296b7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"8c0932dc6493fd02\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/mobile-keyboard-toolbar/facet.js\":\"6ac06e0f1b1a623e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/mobile-keyboard-toolbar/index.js\":\"302d1054daca2134\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/move-blocks/MoveDestinationPicker.js\":\"c63388dc82e57d16\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/move-blocks/blockSubtreeMembership.js\":\"af5c77c4759a8640\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/move-blocks/contextMenuItem.js\":\"e5d838a1fb3d7cc8\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/move-blocks/index.js\":\"4800d5a9ced719b9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/move-blocks/moveAction.js\":\"5aa9fc30e1da64d9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/move-blocks/moveBlocks.js\":\"d1ef8be9150d9dd2\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/move-blocks/selectionAfterMove.js\":\"56e4273a5e4d6d68\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/onboarding/TutorialBanner.js\":\"9b9b9282ed49e0f9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/onboarding/action.js\":\"ef023ec78255d5d3\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/onboarding/bannerDismissal.js\":\"350cf3b430322a10\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/onboarding/documents/cheatSheet.js\":\"b740538b8a79447f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/onboarding/index.js\":\"022d66fca76213fe\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/onboarding/keys.js\":\"87a955d57a2842a6\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/onboarding/landing.js\":\"97df27e38d6e0c9a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/onboarding/outline.js\":\"0cdacdb25e682a51\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/onboarding/seed.js\":\"092fdae970a6c66b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/perf-monitor/PerfTrendDialog.js\":\"b8bfc1560a2bcbde\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/perf-monitor/analyze.js\":\"cf7d71cab73a637a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/perf-monitor/diagnosticsSource.js\":\"acf3ff23f8cf1676\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/perf-monitor/index.js\":\"91e63b7daece5b87\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/perf-monitor/load.js\":\"e2613c908175ed56\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/perf-monitor/monitorRun.js\":\"187eaa60746fe474\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/perf-monitor/schedule.js\":\"d60589487c64dddd\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/perf-monitor/series.js\":\"1ae3b75d005c8d3c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/perf-monitor/store.js\":\"a63c00760760b9d4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/perf-monitor/trendAction.js\":\"d9eafa47cb0a8d52\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/perf-monitor/verdict.js\":\"dcc67ef216555625\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/plain-outliner/clickToEditAction.js\":\"3aead28a14125c70\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/plain-outliner/index.js\":\"1c144b5939f80c55\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/plain-outliner/interactions.js\":\"247633400107c019\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"82c04591ffe1d176\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/properties-migration/MigrationGate.js\":\"2655c4c13a6fcd4a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/properties-migration/MigrationGateDialog.js\":\"bf648d3dabd529f0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/properties-migration/action.js\":\"dd74cbccbcac3433\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/properties-migration/index.js\":\"30a953c01495f44d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/properties-migration/localRunMessage.js\":\"81ba938f455d495a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/properties-migration/plugin.js\":\"25c691f0ce95e2db\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/properties-migration/progressReport.js\":\"1791e7b87dd05706\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/properties-migration/sweepProgress.js\":\"02c8fda078ef5430\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/property-rows/FieldRowRenderer.js\":\"9334a15d11c6e658\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/property-rows/ValueRowRenderer.js\":\"6018febe97129ef5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/property-rows/actions.js\":\"b7a78274bb7b2a14\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/property-rows/autocomplete.js\":\"df341faa13339d5a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/property-rows/fieldRow.js\":\"4a569900c01516fd\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/property-rows/index.js\":\"651edb88876c402a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/property-rows/referenceWarning.js\":\"11d1732668c6c013\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/property-rows/valueAutocomplete.js\":\"16e66b2b151acd47\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/property-rows/valueSchema.js\":\"1f797d8c5b5abeb6\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/quick-find/HeaderItem.js\":\"77d7fff3137a505c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/quick-find/QuickFind.js\":\"cdce8857825f125d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/quick-find/index.js\":\"34d6ea6b73436735\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/quick-find/recents.js\":\"d9e3ba7a0fba959a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/quick-find/resultItems.js\":\"7adae69cdf59a23a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/quick-find/selection.js\":\"01adafd946433d70\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/quick-find/toggleStore.js\":\"c9a5cdbe70b8c49b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/recents/HeaderItem.js\":\"525cc5b049219959\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/recents/RecentsPageBlockRenderer.js\":\"5b098489c09b6299\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/recents/grouping.js\":\"6746147f80b097ba\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/recents/index.js\":\"709e06128ee48cda\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/recents/target.js\":\"9ac607948bb288f5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/codeMirrorExtensions.js\":\"8168e6cca77defcc\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/contentPrefill.js\":\"d3938078edb76de8\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/dataExtension.js\":\"e3e6a46ee01accaf\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/index.js\":\"00ea93bb3213697a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"6bcbb67b0a0cef67\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/invalidation.js\":\"2f61b78e703d3490\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/localSchema.js\":\"1cd0c9a5921c0d1b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/markdown/blockrefs/index.js\":\"b363619e8394eab6\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"b4a2a35c7cd31da6\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/markdown/index.js\":\"a5ef893358d14984\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/markdown/referenceNode.js\":\"65e82da41fba4e86\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/markdown/remark-reference-occurrences.js\":\"45027b02e1b581bc\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"76490d16927a3132\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/markdown/wikilinks/index.js\":\"12a8b6ed9296667a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"7f3a4edd0ef5f64b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"976d1f9a83a7d801\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/mergeRetargetProcessor.js\":\"0214a3e1d95db1ab\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/parseFence.js\":\"b5bb3a6e9776d06d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/referenceParser.js\":\"305985796f4607ca\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/referenceProjection.js\":\"fb5f666140c28299\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/referencesProcessor.js\":\"89e2a49e755b03fd\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/renameProcessor.js\":\"c71d6a98d11e779d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/spanReplacement.js\":\"5b0156b489038e0c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/rich-paste/htmlToOutline.js\":\"c44b00c1cd1309a1\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/rich-paste/index.js\":\"6b4eadec8a06f918\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/rich-paste/normalizeClipboardDom.js\":\"1e723db876b23b78\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/rich-paste/pasteDecision.js\":\"8e372f67bfd7a9d7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/action.js\":\"48d2832555932a4e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/blockIds.js\":\"aeeaf1458bb1a651\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/content.js\":\"ce0fa0e732023708\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/effect.js\":\"2122fbe404ca7fdf\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/ids.js\":\"1d0253d188f9e4e1\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/import.js\":\"0367640ce767da2d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/index.js\":\"0cc94ac576456bb1\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/plan.js\":\"742e3cd0bdc95c89\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/plugin.js\":\"ad30809ad68bb19f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/promotion.js\":\"fa4bba19da22278d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/properties.js\":\"447a8a35afb58d91\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/references.js\":\"ba925ebf9a103fdd\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/report.js\":\"e19e4f848afbf336\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/roamMemo.js\":\"b79cb9183e0bb810\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/runtime.js\":\"bf2ffe0b6755d1a9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/schemaReconciliation.js\":\"43c348d13237364a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/srsMarkers.js\":\"f80e0263b423ea94\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/todo.js\":\"e18627d671b16707\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/typeCandidates.js\":\"2b0f9d59b526a630\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/types.js\":\"eb08857d0a99bdc0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/search-health/index.js\":\"b0a2003a79ce3745\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/search-health/store.js\":\"d39ece2636354f62\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/shortcut-help/HeaderItem.js\":\"92fdab88a7e289e9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"bb8d5cc6ead3a0ae\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/shortcut-help/index.js\":\"efbf2e492beb4cff\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/shortcut-help/model.js\":\"7111ef8596025e20\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/shortcut-help/toggleStore.js\":\"bb59e32b3bc7315d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/shortcut-help/useKeyInspector.js\":\"06b37dd856c3264a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"2ef82a98395be2b8\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/spatial-navigation/ShellDecorator.js\":\"45cbf3bfdcfa640b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/spatial-navigation/actions.js\":\"d16b1c6d4d55dfcc\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/spatial-navigation/exclusionsFacet.js\":\"8a1ffb2f5963ac2f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/spatial-navigation/index.js\":\"884679731eb0838a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/spatial-navigation/shell.js\":\"0824dff397931924\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/spatial-navigation/surface.js\":\"e66f2f90e248fdeb\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/spatial-navigation/walker.js\":\"0f254ba5d8c71610\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-rescheduling/RescheduleToast.js\":\"a52059bda80278a2\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-rescheduling/dataExtension.js\":\"21de9543e56c5542\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-rescheduling/index.js\":\"74fe1286cab52449\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-rescheduling/indicator.js\":\"fd2d55c95ccadf85\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-rescheduling/moveSrsState.js\":\"f428ad3bed1f9f69\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"625aef78dd8b3f7d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-rescheduling/scheduler.js\":\"a019a7305f8bb34d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-rescheduling/schema.js\":\"d65938af7d16912e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"261f5893b4370afc\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-rescheduling/srsClipboard.js\":\"1c41acabf2412bf5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"38c283d1fcd3d1de\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/DailyNoteReviewHint.js\":\"e2e7bf8db6faeb24\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/DeckPicker.js\":\"ed605eeb802e2f6e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/ReviewControls.js\":\"7791791f96632c7c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/ReviewDeckRenderer.js\":\"0ee9c540c05937f4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/ReviewSession.js\":\"7cae9d9ea0e8deab\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/actions.js\":\"c76710e3bc1b23b8\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/archive.js\":\"0d2a27b22a1845db\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/dataExtension.js\":\"a87bcbeba38517cd\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/deck.js\":\"732414418426f848\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/dueQuery.js\":\"ac79af26dc7c4305\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/gradeDecision.js\":\"4ea6003c4a4e0176\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/index.js\":\"6b4b9c005fda3350\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/keyHints.js\":\"00d09a9aaee7351d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/reviewCardLayout.js\":\"60683e56b887f0f0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/reviewProgress.js\":\"82323dca8f56c8e0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/schema.js\":\"f858a7f0e0ce9a1b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/useDueCards.js\":\"b9aae9b3c9cb9bc6\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/startup-metrics/index.js\":\"c90f74ce9528a1e9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/startup-metrics/record.js\":\"1e89924f770878ae\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/storage-persistence/index.js\":\"11c6d2d7464a70a7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/storage-persistence/persistenceStatus.js\":\"4a9250ecb3cc06af\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/storage-persistence/requestAction.js\":\"3462128c2b700be1\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/supertags/TypeChipsDecorator.js\":\"122ca76294ae3ec1\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/supertags/codeMirrorExtensions.js\":\"b6bc8312a782c169\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/supertags/index.js\":\"c8270d038ebd4073\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/supertags/typeAutocomplete.js\":\"e0d231b4fde18594\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"d0865b41ee73a34d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/swipe-quick-actions/actions.js\":\"d49d90cb7390f729\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/swipe-quick-actions/anchor.js\":\"0a14e165904f6ef0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/swipe-quick-actions/events.js\":\"0010c54a24398859\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/swipe-quick-actions/gestureActions.js\":\"3004e7cb42f81986\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/swipe-quick-actions/index.js\":\"886c1f6068965aac\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"1f9b6ba2ebc06dc9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/sync-metrics/collect.js\":\"09078be48c967707\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/sync-metrics/index.js\":\"36231ac9a8a2c111\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/sync-metrics/record.js\":\"f3cd1f31110c8c16\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/system-status/RejectionDialog.js\":\"2267a1118fd98d6f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/system-status/SystemStatusHeaderItem.js\":\"6c6b2d0dee49f269\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/system-status/index.js\":\"03071117e2795f6a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/system-status/model.js\":\"d203e539ee721bf5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/system-status/queueCounts.js\":\"2efb2fb2f89ef33f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/system-status/rejectedHelpers.js\":\"2edce2a219b733da\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/system-status/rematerializeAction.js\":\"7a1fdc7a647edcb4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/system-status/useHysteresis.js\":\"dec65e5d45c8b0cc\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/ColumnHeaders.js\":\"ce3a9f82413ac611\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/QueryUi.js\":\"9608da960c5f7176\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/TableLayout.js\":\"d3933ff74768ce32\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/actions.js\":\"f6b6e0b0e5cfdc0d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/cellEdits.js\":\"2f5175279cfc4cbb\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/childrenViews.js\":\"ad35085139b8a286\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/columns.js\":\"bb01a8a53c985525\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/controller.js\":\"bcfb4acee240e321\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/convert.js\":\"8ecb3b597989eb1c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/dataExtension.js\":\"5bae5fef82510b07\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/index.js\":\"2684ad9cbf5ae552\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/keys.js\":\"ab5b4343eec90013\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/model.js\":\"56b7b9e8e419fe3f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/query/QueryText.js\":\"94ace6af1d1d7538\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/query/backfill.js\":\"8b0826eb055474a2\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/query/completion.js\":\"6a9fa1fe748196ee\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/query/format.js\":\"7bf16cac19ce5782\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/query/parse.js\":\"c3de87924e0f64aa\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/query/queryValue.js\":\"92f7786aac417501\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/query/registrations.js\":\"3c5fb900ef87fad4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/query/source.js\":\"41c7d1bc6b5613d5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/registry.js\":\"8b64a366ea6da494\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/rowGutter.js\":\"7844ebb1e72468f6\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/rowVerbs.js\":\"9e1a7eb925f81344\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/schema.js\":\"4b7a5f828d55618b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/sort.js\":\"0db8b7721bdff3f3\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/theme-toggle/effect.js\":\"3662661e1c7724ab\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/theme-toggle/index.js\":\"e76706d05392f19a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/theme-toggle/theme.js\":\"3e22f1fcc4da2acc\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/todo/actions.js\":\"97e214325d3ce2a2\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/todo/dataExtension.js\":\"f856dfcfcd09341e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/todo/index.js\":\"24a282e2f1ca5de8\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/todo/schema.js\":\"2ecfb82a56643e5d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/touch-selection/TouchSelectionLayer.js\":\"99a1cc29e1b90c74\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/touch-selection/actions.js\":\"88505e97785960c2\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/touch-selection/defaultItems.js\":\"72205ef995daa025\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/touch-selection/facet.js\":\"603d1457420963c2\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/touch-selection/holdRecognizer.js\":\"9b1fe83521a35372\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/touch-selection/index.js\":\"e7dcc5f955cd023f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/update-indicator/UpdateIndicator.js\":\"3da0b9fa60cb421b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/update-indicator/index.js\":\"ce6d1510756f2a9c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/update-indicator/loadTimes.js\":\"bf3178fde30b5fa8\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/video-player/VideoNotesRenderer.js\":\"086f6948ebb980e9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/video-player/VideoPlayerRenderer.js\":\"a9a6624827517714\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/video-player/VideoTimeStamp.js\":\"55d0557124839a3a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/video-player/actions.js\":\"7083aa46936119e7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/video-player/index.js\":\"89e5ee9b3a3a9585\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/video-player/markdown.js\":\"998b217f9062b2db\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/video-player/notes.js\":\"f66bcdc79a626554\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/video-player/registry.js\":\"9061c43b04fa8480\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/video-player/remark-timestamps.js\":\"9eb871898cff2d2c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/video-player/view.js\":\"44b94b45d84fcf83\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/vim-link-hints/LinkHints.js\":\"3bddeba44925ad90\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/vim-link-hints/index.js\":\"9a3445c9a439069f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/vim-link-hints/model.js\":\"81baefdfafe66d06\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/vim-link-hints/settings.js\":\"5b3c2a5b3cc25ede\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/vim-normal-mode/actions.js\":\"72dee8b41b6ab820\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/vim-normal-mode/index.js\":\"cd10529229d69a23\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/vim-normal-mode/interactions.js\":\"eaa32a303f937284\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/workspace-header/index.js\":\"292c96bc9fd444f7\",\"/knowledge-medium/pr-preview/pr-1956/src/registerServiceWorker.js\":\"10d09c6cb9e9d8cf\",\"/knowledge-medium/pr-preview/pr-1956/src/requestPersistentStorage.js\":\"044f31f8a9fe2af3\",\"/knowledge-medium/pr-preview/pr-1956/src/services/authRequestDeadline.js\":\"0d1369a7f6078b52\",\"/knowledge-medium/pr-preview/pr-1956/src/services/authStorage.js\":\"92938a92be4e7bc5\",\"/knowledge-medium/pr-preview/pr-1956/src/services/powersync.js\":\"8499b5481dbbed4e\",\"/knowledge-medium/pr-preview/pr-1956/src/services/supabase.js\":\"1ca1932780fcacd7\",\"/knowledge-medium/pr-preview/pr-1956/src/services/uploadErrorClassifier.js\":\"4f1b7089aef6e664\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/ActiveContexts.js\":\"d238ce1da9009f18\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/HotkeyReconciler.js\":\"ee7bc6ec6d620b6c\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/WipeLocalDataDialog.js\":\"e07362953d8c7890\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/actionDispatch.js\":\"fbf2b3f911376a93\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/actionKeyHints.js\":\"3d831e53674c4690\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/actionRefItems.js\":\"d0e7fb67fd832ef3\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/applyKeybindingOverrides.js\":\"35027f98afccdfbb\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/blockActions.js\":\"779a081a0d0d9ca4\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/blockMergeGesture.js\":\"d0867822fc927c69\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/canonicalizeChord.js\":\"531ffa9e27b81d44\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/defaultContexts.js\":\"e8d7f5c780925c12\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/defaultShortcuts.js\":\"47df3f2bd9911822\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/effectiveActions.js\":\"3012734bb94c7955\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/formatChord.js\":\"6f6ea3886d8dd71d\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/gestureAction.js\":\"e7dee2c9c8b64c27\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/gestureBinding.js\":\"9ae4994c56b4523d\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/holdRegistry.js\":\"706d2e7aba040314\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/keybindingConflicts.js\":\"b687ace16d0ab6f5\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/keybindingOverrides.js\":\"a147f0760ce1dd0f\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/pointerAction.js\":\"59d46e2b27921080\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/resolve.js\":\"128108aa093bbd13\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/runAction.js\":\"29d527b770520cf9\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/sequenceMatcher.js\":\"14679ac37dc6a849\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/types.js\":\"67ae59f4a0b3dd4c\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/useActionContext.js\":\"b05933680881e68c\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/useActionDiscovery.js\":\"aed4da94be190011\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/utils.js\":\"af0e62838579cbff\",\"/knowledge-medium/pr-preview/pr-1956/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1956/src/sw/bootStore.js\":\"f106b23b5a99ecc9\",\"/knowledge-medium/pr-preview/pr-1956/src/sw/previewDatabases.js\":\"540c0565ceb10f58\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/byteTransform.js\":\"dbd984921221712b\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/attachmentCleaner.js\":\"4e68f695efac280a\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/bundle/attachmentParts.js\":\"8806cc3b08d86100\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/bundle/bundleParts.js\":\"7f7404931515062f\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/bundle/bundleRecord.js\":\"5d8c6708d32dc428\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/bundle/manifest.js\":\"c5b529a0a050467b\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/bundle/takeBundle.js\":\"844174fa72fc07cf\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/bundle/verifyBundle.js\":\"01449d0f444b3116\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/cleaningStage.js\":\"8d6a173af444196b\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/conversionKey.js\":\"764221f0736f9388\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/conversionServer.js\":\"5fe3142023988ca5\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/flip.js\":\"3924187f43dbdbbe\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/flipAttempts.js\":\"d62e46253cc8c8e2\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/pages.js\":\"8db425a7ba820407\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/preflight.js\":\"e69e507796a51808\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/reseal.js\":\"95c011482d6ae6bb\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/runConversion.js\":\"1f9524333b3714fd\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/runLock.js\":\"1ec676a975ae6ccd\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/sealing.js\":\"08183ccc7887f8a5\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/sealingStage.js\":\"663345ca6e23752f\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/stage.js\":\"9843daa7fbdc2c15\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/verifyReseal.js\":\"04cdf1f3b8de1e44\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/crypto/aad.js\":\"43d1bea43f639a45\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/crypto/aead.js\":\"79c63798fbd63d6e\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/crypto/base32.js\":\"e76edf2bf0f52829\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/crypto/base64url.js\":\"63456fd6903f5199\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/crypto/binaryEnvelope.js\":\"3cf798316c844785\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/crypto/byteAead.js\":\"f593089abe538220\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/crypto/canary.js\":\"8514befc7cd8bf8d\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/crypto/contentHash.js\":\"316ecb0d9caca9dd\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/crypto/contentKey.js\":\"b069d109ae76b0f0\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/crypto/derivedIdNamespace.js\":\"c2996c118d7cb63d\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/crypto/envelope.js\":\"416f4bf030029f52\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/crypto/hex.js\":\"9c39f073313353fc\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/crypto/sha256Hex.js\":\"41d8ed0f06abd8a6\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/crypto/workspaceKey.js\":\"e5d404375d775a95\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/keys/conversionState.js\":\"ec02d5c951ba5976\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/keys/flows/createEncryptedWorkspace.js\":\"bab69b0aeace6d64\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/keys/flows/pastedKey.js\":\"19ff6e9b105533d1\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"31b58fc316b0bcd6\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/keys/flows/upgradeWorkspacePin.js\":\"94f2c2f757569ddc\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/keys/keyStore.js\":\"7a5f33a7463e18c2\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/keys/mintWorkspaceKey.js\":\"d749c9b283c77901\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/keys/modePin.js\":\"05950282a27589a0\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/keys/openWorkspaceKeys.js\":\"1273afa8f64c49dd\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/keys/resolveWorkspaceEntry.js\":\"45ddbf798b431c5a\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/keys/resolver.js\":\"851c8c1a10cac451\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/keys/workspaceAccess.js\":\"0e189b93f5af3ce9\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/transform.js\":\"0f737a46675462a4\",\"/knowledge-medium/pr-preview/pr-1956/src/themeBootDefaults.js\":\"a3e6cee90fdee554\",\"/knowledge-medium/pr-preview/pr-1956/src/types.js\":\"c95b4ca7182edfcc\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/ClientLocalSettings.js\":\"8a3861be6a0f2bc1\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/abortableSleep.js\":\"ed8079ca530a4310\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/array.js\":\"31c43bb7892c8311\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/backlinkAutocomplete.js\":\"d69714f671099da4\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/blockCrumbs.js\":\"aceac44761d1480a\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/blockrefAutocomplete.js\":\"283b2282449cb2c5\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/cadencedIdleJob.js\":\"04511b60df5a50ba\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/callbackSet.js\":\"7bfc1afec4f2b3d0\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/clientId.js\":\"5403d4a14ef33cf7\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/codemirror.js\":\"a2af60bda301fed5\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/codemirrorCompletion.js\":\"b2eb11ea869652b4\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/copy.js\":\"83999361c4dd0936\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/dailyPage.js\":\"9f59f00f27db8316\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/dbForensics.js\":\"f091ea5fab625274\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/dbForensicsHooks.js\":\"a871b3e9c6878b4d\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/deleteBlockThroughUi.js\":\"d35abd15fdc32fd1\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/dialogs.js\":\"8213b42bc78ff968\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/dom.js\":\"34fc0ce37429a748\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/downloadBlob.js\":\"919e57752699bb0f\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/drawnWalk.js\":\"3fab332828c4ef96\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/exportSqliteDb.js\":\"8331a0202ab1ddcf\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/fileSystemAccess.js\":\"e4e459f1b9b3cebe\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/flipSlide.js\":\"cf8ff4c0ebc97418\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/fnv1a.js\":\"e6c68a8bf962e00b\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/formatBytes.js\":\"6aa36d88a87b4aae\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/fuzzyRank.js\":\"f5e4d41b341e7afc\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/idbKeyedStore.js\":\"915dc43973786799\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/idleCallbackPolyfill.js\":\"816e7cfdb4460af6\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/keyboardAwareScroll.js\":\"2f95e8c36e85a195\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/keyboardViewport.js\":\"a39a951ae6f4be05\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/lastWorkspace.js\":\"a8bd2ecab93155a5\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/layoutColumns.js\":\"e78ebdf5991f6400\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/layoutSessionDom.js\":\"497d9639a8f2bd59\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/layoutSessionId.js\":\"84be9fe6cc273cd6\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/linkClickGestures.js\":\"c24bcd407744508f\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/linkTargetAutocomplete.js\":\"d82f13c79d7095e4\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/localDbCorruption.js\":\"f56d3b294ba21976\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/localDbRecovery.js\":\"91cf52fba3c9534c\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/markdownParser.js\":\"58215de3b1850d3f\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/memoize.js\":\"9a98f65a049fd3c0\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/nameFieldCommit.js\":\"0ac6520d4a6f09ba\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/nameList.js\":\"98128f63466a34c3\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/navigation.js\":\"1aef5ae4a8f729cd\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/omnilinerNamespace.js\":\"303430c3b9b2c85a\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/opfsPageScan.js\":\"37e388981e48245e\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/panelClearance.js\":\"37981bfb7a59b73f\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/panelHistory.js\":\"523b2077d0e3693f\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/panelLanes.js\":\"b18eee9f567ce456\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/panelLayoutProjection.js\":\"18323bc7762525a5\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/panelScrollAnchor.js\":\"057ea5a47f22ca56\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/panelUrlFlags.js\":\"ca122e299023f87c\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/platform.js\":\"b25826111ae902fd\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/pluralize.js\":\"8528a36ad0934bd6\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/propertyCreation.js\":\"e051c87eca333fc3\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/propertyNavigation.js\":\"1b1ff9973d2f008f\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/propertyValueContext.js\":\"b867df36a22ba1d7\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/react.js\":\"4a6d9ffc278495a2\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/relativeDate.js\":\"21e09c21b15cde36\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/relativeTime.js\":\"a890530e7bc17731\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/renderScope.js\":\"cf53ba74ba870c04\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/resolvedThenable.js\":\"2278f45544ac081b\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/routing.js\":\"e99eaae06f2d7fe2\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/safeMode.js\":\"e59c744fba602016\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/scheduleIdle.js\":\"66397630dbc301c5\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/screenWakeLock.js\":\"7631402e59ac630f\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/selection.js\":\"da8e282cd8bf959d\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/softKeyboardGrab.js\":\"11784a73d8c5c100\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/startupTimeline.js\":\"843ba4a0a60ead0d\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/state.js\":\"bc97f72bebc1d7a1\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/string.js\":\"1b95e8d0ea9daaca\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/surfaceZoom.js\":\"426f22f04f25ec3b\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/time.js\":\"dc07f0e2946b9cb5\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/toast.js\":\"f756a09ef9d415a9\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/toggleStore.js\":\"9dddfac7a3c23a3b\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/untilStopped.js\":\"90fab7f806dd13b2\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/userActivity.js\":\"a88903c073488ecb\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/viewTransition.js\":\"ca37c549ee226b7a\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/viewport.js\":\"549b5565dcba2f11\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/webLock.js\":\"012bba95e9490a91\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/workspaceRecovery.js\":\"6da6963c77758838\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/workspaceSnapshotStore.js\":\"77a4d226efd02719\",\"/knowledge-medium/pr-preview/pr-1956/src/vendor/react-compiler-runtime.js\":\"bc5cf9dd4db175e0\",\"/knowledge-medium/pr-preview/pr-1956/src/vendor/react-dom-client.js\":\"4e73a08a92c416e0\",\"/knowledge-medium/pr-preview/pr-1956/src/vendor/react-dom-server-edge.js\":\"353b04ff31f91061\",\"/knowledge-medium/pr-preview/pr-1956/src/vendor/react-dom-server.js\":\"316d6978da571d3f\",\"/knowledge-medium/pr-preview/pr-1956/src/vendor/react-dom-static-edge.js\":\"9d3be738eef597ef\",\"/knowledge-medium/pr-preview/pr-1956/src/vendor/react-dom-static.js\":\"907f98184f0adc5f\",\"/knowledge-medium/pr-preview/pr-1956/src/vendor/react-dom-test-utils.js\":\"14a354437e22fac7\",\"/knowledge-medium/pr-preview/pr-1956/src/vendor/react-dom.js\":\"d0f1b38fd64ef9f9\",\"/knowledge-medium/pr-preview/pr-1956/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1956/src/vendor/react-jsx-runtime.js\":\"a68b48639a4cc634\",\"/knowledge-medium/pr-preview/pr-1956/src/vendor/react.js\":\"477ae7807004e000\",\"/knowledge-medium/pr-preview/pr-1956/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1956/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1956/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

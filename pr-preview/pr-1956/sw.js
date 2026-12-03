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
		buildId: "bec2aee32634-871572e1",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1956/\":\"97e73e67b51189d1\",\"/knowledge-medium/pr-preview/pr-1956/index.html\":\"97e73e67b51189d1\",\"/knowledge-medium/pr-preview/pr-1956/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1956/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1956/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1956/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1956/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1956/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1956/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1956/assets/FacadeVFS-BxBP9ZMf.js\":\"7296550f148909ec\",\"/knowledge-medium/pr-preview/pr-1956/assets/OPFSCoopSyncVFS-CK0stg45.js\":\"f67cc5cd5ca9c323\",\"/knowledge-medium/pr-preview/pr-1956/assets/OPFSWriteAheadVFS-CyDY-tF7.js\":\"9f2f4d977a411936\",\"/knowledge-medium/pr-preview/pr-1956/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1956/assets/wa-sqlite-DrflIwA7.js\":\"efc0da9ecde3a45f\",\"/knowledge-medium/pr-preview/pr-1956/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1956/assets/wa-sqlite-async-hnkAZGY7.js\":\"f1f589f75966aded\",\"/knowledge-medium/pr-preview/pr-1956/assets/worker-BTYuUIdJ.js\":\"3a204a5cf6b415be\",\"/knowledge-medium/pr-preview/pr-1956/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1956/chunks/app-CDtZM6Kt.js\":\"014e55c38e7945c8\",\"/knowledge-medium/pr-preview/pr-1956/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1956/index.js\":\"8047a1c647645b21\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1956/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1956/assets/AccessHandlePoolVFS-DG_tydLV.js\":\"80686dc0e3090200\",\"/knowledge-medium/pr-preview/pr-1956/assets/IDBBatchAtomicVFS-LFVanhTq.js\":\"3b872a557cecd362\",\"/knowledge-medium/pr-preview/pr-1956/assets/MemoryVFS-D6ptPad9.js\":\"d9ebf0825aa72be9\",\"/knowledge-medium/pr-preview/pr-1956/assets/SimpleOpfsFileSystem-B3RMnup9.js\":\"b82b0a3635aba246\",\"/knowledge-medium/pr-preview/pr-1956/assets/mc-wa-sqlite-CR1z_Ewt.js\":\"0f366456db33f4d0\",\"/knowledge-medium/pr-preview/pr-1956/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1956/assets/mc-wa-sqlite-async-BMGFa0Cx.js\":\"dc05733189400c95\",\"/knowledge-medium/pr-preview/pr-1956/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1956/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1956/chunks/AccessHandlePoolVFS-CIFtqY3e.js\":\"1a574f7c0eead4d5\",\"/knowledge-medium/pr-preview/pr-1956/chunks/FacadeVFS-DYhe7wsC.js\":\"1a6c69f967b3288c\",\"/knowledge-medium/pr-preview/pr-1956/chunks/IDBBatchAtomicVFS-CM9LqwNh.js\":\"c0021a51f337d6ce\",\"/knowledge-medium/pr-preview/pr-1956/chunks/MemoryVFS-DcxJ9DGU.js\":\"1a45f4e824675323\",\"/knowledge-medium/pr-preview/pr-1956/chunks/OPFSCoopSyncVFS-wO2i3osl.js\":\"67aaa26aff976c75\",\"/knowledge-medium/pr-preview/pr-1956/chunks/OPFSWriteAheadVFS-NKO6U3kQ.js\":\"72b4b3a155a55be9\",\"/knowledge-medium/pr-preview/pr-1956/chunks/Preview-CfajCbxj.js\":\"6c982ffcddce408b\",\"/knowledge-medium/pr-preview/pr-1956/chunks/SimpleOpfsFileSystem-DPL2460W.js\":\"a757bc426ec3caac\",\"/knowledge-medium/pr-preview/pr-1956/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1956/chunks/card-AP9uCmVe.js\":\"c4431c88e47b302e\",\"/knowledge-medium/pr-preview/pr-1956/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1956/chunks/dist-7C0K_w4D.js\":\"427275f267a0d6b4\",\"/knowledge-medium/pr-preview/pr-1956/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1956/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1956/chunks/freezeExtensionImports-MCUiIbY6.js\":\"c62848d3ca4d6ed7\",\"/knowledge-medium/pr-preview/pr-1956/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1956/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1956/chunks/mc-wa-sqlite-CkopKayn.js\":\"3c00cbba01b9acd6\",\"/knowledge-medium/pr-preview/pr-1956/chunks/mc-wa-sqlite-async-Bb4Zcie2.js\":\"bd23df0707853bfc\",\"/knowledge-medium/pr-preview/pr-1956/chunks/react-0uhCxygx.js\":\"613628a71c15c5c8\",\"/knowledge-medium/pr-preview/pr-1956/chunks/react-B1S1K3_r.js\":\"e6f71b5d131f3581\",\"/knowledge-medium/pr-preview/pr-1956/chunks/react-BZ7F7z65.js\":\"ba9ae72e5c1a3ab6\",\"/knowledge-medium/pr-preview/pr-1956/chunks/react-D5nOBQSe.js\":\"2cb1f185e59f6509\",\"/knowledge-medium/pr-preview/pr-1956/chunks/react-D71zYpF-.js\":\"45beb522121ce6d1\",\"/knowledge-medium/pr-preview/pr-1956/chunks/react-DDNEMQMG.js\":\"eefdfa14d2ae63bd\",\"/knowledge-medium/pr-preview/pr-1956/chunks/react-dom-server-legacy.browser.production-Dx0gX7ad.js\":\"0edf712630bd218e\",\"/knowledge-medium/pr-preview/pr-1956/chunks/react-dom-server.browser.production-BWpp5NUE.js\":\"c47a126a0913740e\",\"/knowledge-medium/pr-preview/pr-1956/chunks/react-dom-server.edge.production-au6KsnmK.js\":\"675b8787f8fbb566\",\"/knowledge-medium/pr-preview/pr-1956/chunks/react-l0Wce4sf.js\":\"f9688e030cfaa499\",\"/knowledge-medium/pr-preview/pr-1956/chunks/react-yuZh04yv.js\":\"76856d8e188c14ba\",\"/knowledge-medium/pr-preview/pr-1956/chunks/server.browser-DX-2V54r.js\":\"8b50f586522fda6c\",\"/knowledge-medium/pr-preview/pr-1956/chunks/textarea-CVXagufM.js\":\"091132ee93c3b979\",\"/knowledge-medium/pr-preview/pr-1956/chunks/ui-Cbc6jBQf.js\":\"439156cd036d1c1f\",\"/knowledge-medium/pr-preview/pr-1956/chunks/wa-sqlite-CUBYKAGB.js\":\"32f955f8b54285b9\",\"/knowledge-medium/pr-preview/pr-1956/chunks/wa-sqlite-async-WhvsUrG4.js\":\"902e93e9167eca93\",\"/knowledge-medium/pr-preview/pr-1956/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1956/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1956/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1956/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1956/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1956/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1956/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1956/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1956/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1956/src/App.js\":\"0b0839e95b630615\",\"/knowledge-medium/pr-preview/pr-1956/src/appUpdate.js\":\"3728251129d48375\",\"/knowledge-medium/pr-preview/pr-1956/src/appVersion.js\":\"fd4bd54856d1e3ce\",\"/knowledge-medium/pr-preview/pr-1956/src/bootstrap/initialLayout.js\":\"be5c91d318a93093\",\"/knowledge-medium/pr-preview/pr-1956/src/bootstrap/openWorkspaceData.js\":\"93d3e471e468dcf6\",\"/knowledge-medium/pr-preview/pr-1956/src/bootstrap/resolveWorkspace.js\":\"fb433a3aa4b89cdd\",\"/knowledge-medium/pr-preview/pr-1956/src/bootstrap/workspaceBootstrap.js\":\"64ca8ffbbdb9c8c8\",\"/knowledge-medium/pr-preview/pr-1956/src/components/BlockComponent.js\":\"ee6fd4bafdb3858f\",\"/knowledge-medium/pr-preview/pr-1956/src/components/BlockCrumbs.js\":\"7719d4f1777ab1e8\",\"/knowledge-medium/pr-preview/pr-1956/src/components/BlockEditor.js\":\"0c3a9ea54b31514c\",\"/knowledge-medium/pr-preview/pr-1956/src/components/BlockLoadingPlaceholder.js\":\"35157ec59823de20\",\"/knowledge-medium/pr-preview/pr-1956/src/components/BlockProperties.js\":\"56a5e48eec19d9c7\",\"/knowledge-medium/pr-preview/pr-1956/src/components/BlockSearchPicker.js\":\"d44670b191c5e1f8\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ConfirmBulkDeleteDialog.js\":\"2b9997bfde7829a4\",\"/knowledge-medium/pr-preview/pr-1956/src/components/DividerHandle.js\":\"05a8adc9d3c963a0\",\"/knowledge-medium/pr-preview/pr-1956/src/components/DraftEditor.js\":\"65c272b6df602007\",\"/knowledge-medium/pr-preview/pr-1956/src/components/GutterPill.js\":\"25de429d943df94f\",\"/knowledge-medium/pr-preview/pr-1956/src/components/Header.js\":\"c05f2ef96f2f7ff9\",\"/knowledge-medium/pr-preview/pr-1956/src/components/LazyBlockComponent.js\":\"389b89f35093571b\",\"/knowledge-medium/pr-preview/pr-1956/src/components/Login.js\":\"3ac25a27b5734341\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ZoomableSurface.js\":\"ac2a8a98646cbbc4\",\"/knowledge-medium/pr-preview/pr-1956/src/components/editModeKeepalive.js\":\"23181c4536b3db48\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyDisplay/PropertyDisplayScope.js\":\"9f2b3afbdbff42f4\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"6ca28b78cee44f50\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyEditors/RefPropertyEditor.js\":\"f6b812f7fc89299f\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyEditors/RefTargetTypePicker.js\":\"7373c536a77ff4f3\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyEditors/SelectPropertyEditor.js\":\"f172d32d13446a11\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyEditors/TypesPropertyEditor.js\":\"bbff85c63b474823\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyEditors/defaults.js\":\"db5a82a6ed5d9365\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyEditors/kernelValuePresets.js\":\"0961b4f267f7eed0\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyEditors/selectablePresets.js\":\"8274d86a2e6f98ad\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyEditors/typesPropertyUi.js\":\"4eb46c5421ab6b56\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyPanel/AddPropertyForm.js\":\"5d6f6a5ea364e3e6\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyPanel/PropertyPicker.js\":\"073e921e63b0446b\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyPanel/PropertyRow.js\":\"8c1bef4fbdb81231\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyPanel/Rows.js\":\"0b4e6e5695a1f20e\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyPanel/actions.js\":\"b5aa3dc0ad5d3f12\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyPanel/declarationOnly.js\":\"3182c1c363443b3a\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyPanel/layout.js\":\"a2d580482202408d\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyPanel/model.js\":\"5add73369de07bf8\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyPanel/shapeUi.js\":\"4a420d447b06d090\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyPanel/shapes.js\":\"420415736f77e290\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyPanel/usePropertyEditingActivation.js\":\"97e4896d03b46511\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyPanel/visibility.js\":\"a151838f4540e50e\",\"/knowledge-medium/pr-preview/pr-1956/src/components/propertyPanelSections.js\":\"dffea5bf8ee7f3cc\",\"/knowledge-medium/pr-preview/pr-1956/src/components/references/BlockEmbed.js\":\"265937af8b12c353\",\"/knowledge-medium/pr-preview/pr-1956/src/components/references/BlockLink.js\":\"3c25aa244564bd55\",\"/knowledge-medium/pr-preview/pr-1956/src/components/references/BlockRef.js\":\"a861b5510e269c22\",\"/knowledge-medium/pr-preview/pr-1956/src/components/references/CompactReferenceLink.js\":\"bfe489bdffa1850e\",\"/knowledge-medium/pr-preview/pr-1956/src/components/references/ReferenceLink.js\":\"edaf7fb2c4ce3983\",\"/knowledge-medium/pr-preview/pr-1956/src/components/references/cycleGuard.js\":\"6b176a9e0886b6a0\",\"/knowledge-medium/pr-preview/pr-1956/src/components/references/cycleGuardContext.js\":\"dbd02cb6090019c3\",\"/knowledge-medium/pr-preview/pr-1956/src/components/references/linkInteraction.js\":\"76e67dc9cf7f499f\",\"/knowledge-medium/pr-preview/pr-1956/src/components/references/referenceLayout.js\":\"2ac409f01b946e84\",\"/knowledge-medium/pr-preview/pr-1956/src/components/references/useBlockRefAncestors.js\":\"75ac68844c53af0a\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/BlockGutter.js\":\"2aa16c16c458a8e4\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/BlockInfoDialog.js\":\"6647b756cd202c5a\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/BlockReadText.js\":\"d78d72800d08675d\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/BlockTypeBlockRenderer.js\":\"06db45c28928a8fd\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/BulletHoverCard.js\":\"491412b774109c7a\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/CodeMirrorContentRenderer.js\":\"ea4767fa9a733547\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"5e75dbf95e767ea1\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/ColumnResizeHandles.js\":\"149e45ff5e10f8e7\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"8d46351d8f5b956a\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/DefaultBlockRenderer.js\":\"770326a701c2942a\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/LayoutRenderer.js\":\"34ce9b6ae4dcb657\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/MarkdownContentRenderer.js\":\"0432fc43c396620a\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/MissingDataRenderer.js\":\"9b6b8c24c8c78df1\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/PanelRenderer.js\":\"e41c8599f86354e3\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/PropertySchemaBlockRenderer.js\":\"480131246a880158\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/TopLevelRenderer.js\":\"bd450989a69c4109\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/blockGutterMode.js\":\"c06f78d5505ef84a\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/blockTitleText.js\":\"a195f8b6bf54145c\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/fieldCreationKeydown.js\":\"337b62be3a1f2e2e\",\"/knowledge-medium/pr-preview/pr-1956/src/components/renderer/layoutRootContext.js\":\"62526ef19bb76ee7\",\"/knowledge-medium/pr-preview/pr-1956/src/components/typeChip/TypeChip.js\":\"dc071bcd9baa08c9\",\"/knowledge-medium/pr-preview/pr-1956/src/components/typeChip/chipStyle.js\":\"04bcf8cdf01f6ba0\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/anchored-floating.js\":\"71bd36e774636b0d\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/button.js\":\"99d0d71cc01c2dda\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/card.js\":\"1dd82a9c8859061f\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/checkbox.js\":\"4a8054b62c97323d\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/collapsible.js\":\"9febed64ce4ba5ad\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/command.js\":\"1a080ce8e33e4695\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/context-menu.js\":\"5b973f764b25f97b\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/dialog.js\":\"5a5385e84bcded9e\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/dropdown-menu.js\":\"1e4734e39026e01d\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/floating-listbox.js\":\"95606cd6e58f3885\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/index.js\":\"5e65df72e06916d8\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/input.js\":\"84790e3269428315\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/kbd.js\":\"5b33e6c54fb42c91\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/label.js\":\"dcd5521065fd8bc5\",\"/knowledge-medium/pr-preview/pr-1956/src/components/ui/textarea.js\":\"f2296b4c7a75ac52\",\"/knowledge-medium/pr-preview/pr-1956/src/components/useEditModeYieldKeepalive.js\":\"db52ff44f748f825\",\"/knowledge-medium/pr-preview/pr-1956/src/components/util/BootFallback.js\":\"24b1b65ce5d890bc\",\"/knowledge-medium/pr-preview/pr-1956/src/components/util/FocusedRowLazyMount.js\":\"dac88d31825e405b\",\"/knowledge-medium/pr-preview/pr-1956/src/components/util/LazyViewportMount.js\":\"79bb6fe7a4969f4d\",\"/knowledge-medium/pr-preview/pr-1956/src/components/util/LocalDbCorruptionFallback.js\":\"7d37aab49c7d444e\",\"/knowledge-medium/pr-preview/pr-1956/src/components/util/error.js\":\"97194e9957134260\",\"/knowledge-medium/pr-preview/pr-1956/src/components/util/lazyMountRegistry.js\":\"6d0f98c6a8321320\",\"/knowledge-medium/pr-preview/pr-1956/src/components/util/suspense.js\":\"7f5c474177ef5742\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/CreateWorkspaceDialog.js\":\"a323a366560a6a37\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/PendingInvitations.js\":\"c99d02422f5705ab\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/SyncProgress.js\":\"79eaa15386a407f5\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/UnlockProgress.js\":\"e92f044f23d6cc7b\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/WorkspaceKeyGate.js\":\"518e64d6768911a1\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/WorkspaceSettingsDialog.js\":\"d90948fe0dbd76cb\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/WorkspaceSwitcher.js\":\"eabfb36f69ef667e\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/WorkspaceSyncGate.js\":\"36d6aebf272e534f\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/conversion/ConversionFlow.js\":\"ddc7b0234f8e6ed5\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/conversion/ConversionFlowHost.js\":\"08241836907dea5b\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/conversion/EncryptionSection.js\":\"7202381de3087158\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/conversion/attachmentPrompts.js\":\"50f340e694106f8d\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/conversion/bundleFolderPrompts.js\":\"a9ed7dc84cba0438\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/conversion/conversionFlowDeps.js\":\"193e95f06e7077b0\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/conversion/conversionFlowStore.js\":\"9db3b08045563505\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/conversion/flowUi.js\":\"8d35bdda18826c13\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/conversion/useConversionRun.js\":\"43ae2383a52ace98\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/keyUi.js\":\"432f397dbd2d7eca\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/useCloseOnKeyLoss.js\":\"0a3ce255e9fe1c20\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/useCloseOnServerE2ee.js\":\"dccede915b5f1d58\",\"/knowledge-medium/pr-preview/pr-1956/src/components/workspace/workspaceUnlocked.js\":\"ad2f90b896536fee\",\"/knowledge-medium/pr-preview/pr-1956/src/context/backgroundSubtree.js\":\"0ddcbaa7b74e7a98\",\"/knowledge-medium/pr-preview/pr-1956/src/context/block.js\":\"5d0052424fb5b911\",\"/knowledge-medium/pr-preview/pr-1956/src/context/layoutWsContext.js\":\"be008ee276976ec1\",\"/knowledge-medium/pr-preview/pr-1956/src/context/propertyDisplay.js\":\"037701141c475840\",\"/knowledge-medium/pr-preview/pr-1956/src/context/repo.js\":\"703f042827c0f528\",\"/knowledge-medium/pr-preview/pr-1956/src/data/aliasClaim.js\":\"c2b47b3089fc38cb\",\"/knowledge-medium/pr-preview/pr-1956/src/data/aliasSeatNamespace.js\":\"9194536651be9478\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/blockData.js\":\"4c6c07a31c2974f4\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/blockType.js\":\"ebf1ac6d72486976\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/changeScope.js\":\"fa1d30db7fa6de73\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/codecs.js\":\"f3e1a7a8122a7331\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/derivedData.js\":\"3e830edd6ff1fe33\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/errors.js\":\"483216b737aa697e\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/events.js\":\"dc46e4ba4b12da40\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/handle.js\":\"166bce2037dee48a\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/index.js\":\"044ba0eb4a201e6d\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/mutator.js\":\"73a9c70eee67bf15\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/processor.js\":\"00d267ff66b7b2f6\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/propertySchema.js\":\"d634b6d3216ca572\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/query.js\":\"d0ccf9d51a2ab257\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/sameTxProcessor.js\":\"7ed24b48d029f52d\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/schema.js\":\"166bce2037dee48a\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/tx.js\":\"166bce2037dee48a\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/typedBlockQuery.js\":\"4cb921a1bee2d19c\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/user.js\":\"652acdeefe132391\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/valuePresetCore.js\":\"c5af91f1fbfdfd58\",\"/knowledge-medium/pr-preview/pr-1956/src/data/api/valuePresets.js\":\"193ff19ec530d849\",\"/knowledge-medium/pr-preview/pr-1956/src/data/attachmentCleanerIOVerb.js\":\"0c6c81639fdb8026\",\"/knowledge-medium/pr-preview/pr-1956/src/data/block.js\":\"1c445831b660f050\",\"/knowledge-medium/pr-preview/pr-1956/src/data/blockCache.js\":\"41f839c85e84a00f\",\"/knowledge-medium/pr-preview/pr-1956/src/data/blockId.js\":\"2513e2747b3fee21\",\"/knowledge-medium/pr-preview/pr-1956/src/data/blockLiveness.js\":\"df8766316a6588c2\",\"/knowledge-medium/pr-preview/pr-1956/src/data/blockMerge.js\":\"e889281808874a2d\",\"/knowledge-medium/pr-preview/pr-1956/src/data/blockSchema.js\":\"f5340c18f180f386\",\"/knowledge-medium/pr-preview/pr-1956/src/data/blockTypeLookup.js\":\"e4313e5613745457\",\"/knowledge-medium/pr-preview/pr-1956/src/data/blockTypes.js\":\"2ffb12ce9d2152c6\",\"/knowledge-medium/pr-preview/pr-1956/src/data/childrenView.js\":\"05004929cf4ebad1\",\"/knowledge-medium/pr-preview/pr-1956/src/data/clientContext.js\":\"e4f973c1936284e0\",\"/knowledge-medium/pr-preview/pr-1956/src/data/dbFileSiblings.js\":\"211080f707afffbd\",\"/knowledge-medium/pr-preview/pr-1956/src/data/definitionSeeds.js\":\"4d0ce92eb4b035ef\",\"/knowledge-medium/pr-preview/pr-1956/src/data/derivedIds.js\":\"484e25869e2ff2d7\",\"/knowledge-medium/pr-preview/pr-1956/src/data/drawnSubtree.js\":\"82dbe9e5823a4da2\",\"/knowledge-medium/pr-preview/pr-1956/src/data/facetBridge.js\":\"81ba35e7cb0e6952\",\"/knowledge-medium/pr-preview/pr-1956/src/data/facets.js\":\"9605c52a4019213e\",\"/knowledge-medium/pr-preview/pr-1956/src/data/globalState.js\":\"4cf3e24230051adb\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/aliasClaimRederiveProcessor.js\":\"5df4706a3b5428b1\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/ancestorBatch.js\":\"7a6a7e57623bc66e\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/blockTypeTypeifyProcessor.js\":\"80ce72b20bc7adab\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/clientSchema.js\":\"eea018cc2f1f316d\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/commitPipeline.js\":\"58408f8e363e994b\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/devAssertions.js\":\"9d29794d6fea9d09\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/firstSync.js\":\"30642f489eae3011\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/freshInitialLoad.js\":\"bedd94124df1869e\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/graphBackfillClaim.js\":\"a9b54959d36b8451\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/handleStore.js\":\"54d938ae05b92719\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/idleMarkerJobs.js\":\"55d0c8236fb22ab0\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/initialDownload.js\":\"d38d890e91bb622b\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/initializeClientDatabase.js\":\"af2dafa5064ff41b\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/jsonCanonical.js\":\"89b4828b1759bcfe\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/kernelInvalidation.js\":\"45527def3f376900\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/kernelProcessors.js\":\"d77495dc8c2bea12\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/kernelQueries.js\":\"23d21d1197cfb1e5\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/mergeTypeMembershipProcessor.js\":\"2802b3d22aef3000\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/normalizeReferencesProcessor.js\":\"226a2789309f3b52\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/poolInstrumentation.js\":\"51ea469207464fd3\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/processorRunner.js\":\"cc98e6969028a893\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/propertyCellBackfill.js\":\"aedfeaaa39d80072\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/propertyChildMint.js\":\"aa9c50e80394e800\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/propertyChildrenProcessor.js\":\"01f6426b46a31ccc\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/propertyDefinitionChangeProcessor.js\":\"9ee7176f89ad60e8\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/propertyDefinitionSynthesis.js\":\"d0094316a5a1f703\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/propertyKeyScan.js\":\"22f1638fc2a9d899\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/propertySchemaResolution.js\":\"501cf162d73e787c\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/propertyValueEdits.js\":\"e8cd5b81bd24bf43\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/raiseProtocol.js\":\"c8da8731248cde17\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/readBatch.js\":\"b68146c1a960eca1\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/readerCatchUp.js\":\"67f7cc2d0d0f794d\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/refProjection.js\":\"f6601a955db4084b\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/referenceTargetLookups.js\":\"6794c72920b9b107\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/referenceTargetProcessor.js\":\"f8874ac6eb5e3ef4\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/replayMerge.js\":\"c43a32c86c87b529\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/sqlBinds.js\":\"a92ddc0415b1959d\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"7070e40693fdffeb\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/syncObserver/arrivalProcessors.js\":\"bb74b40ec2b71d87\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/syncObserver/invalidate.js\":\"181495f4f619472f\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/syncObserver/materialize.js\":\"8d9babf7fc88a363\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/syncObserver/observer.js\":\"b080c37707f30619\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/syncObserver/reconcile.js\":\"2e9a41e10e0f5011\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/timingMetrics.js\":\"81a7475ab084eee6\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/treeQueries.js\":\"c8c7979b178c8160\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/txEngine.js\":\"5375469fc1273577\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/txSnapshots.js\":\"a4880f31cc7e2e8d\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/typedBlockQuery.js\":\"55cbae85a00694ce\",\"/knowledge-medium/pr-preview/pr-1956/src/data/internals/undoManager.js\":\"86cb010d8b356606\",\"/knowledge-medium/pr-preview/pr-1956/src/data/invalidation.js\":\"74a177bb481687f5\",\"/knowledge-medium/pr-preview/pr-1956/src/data/kernelDataExtension.js\":\"0c95417f04b35733\",\"/knowledge-medium/pr-preview/pr-1956/src/data/kernelPage.js\":\"cf059ad887a79488\",\"/knowledge-medium/pr-preview/pr-1956/src/data/kernelValuePresetCores.js\":\"adf21dd129ad1413\",\"/knowledge-medium/pr-preview/pr-1956/src/data/localDbCorruptionSignal.js\":\"cb5e3eb2e8895dee\",\"/knowledge-medium/pr-preview/pr-1956/src/data/localDbStorage.js\":\"2ee91d7a86ca24eb\",\"/knowledge-medium/pr-preview/pr-1956/src/data/localDbVfs.js\":\"49fbb4f0cf32085a\",\"/knowledge-medium/pr-preview/pr-1956/src/data/localSchema.js\":\"72afa07c08eee1bd\",\"/knowledge-medium/pr-preview/pr-1956/src/data/maintenance.js\":\"c0a7b910d3a59f4d\",\"/knowledge-medium/pr-preview/pr-1956/src/data/mergeProperties.js\":\"8fcab2bd13a04349\",\"/knowledge-medium/pr-preview/pr-1956/src/data/metricsConsoleHook.js\":\"e1c544c468aaf8de\",\"/knowledge-medium/pr-preview/pr-1956/src/data/migrationsPage.js\":\"6056c2843ea4e03f\",\"/knowledge-medium/pr-preview/pr-1956/src/data/mutators.js\":\"89bffc2b048cd006\",\"/knowledge-medium/pr-preview/pr-1956/src/data/orderKey.js\":\"efe82291de56dc13\",\"/knowledge-medium/pr-preview/pr-1956/src/data/orderKeyPlacement.js\":\"9ffd92ca50a6c92c\",\"/knowledge-medium/pr-preview/pr-1956/src/data/outlineSurface.js\":\"cc6f21d91112ad5d\",\"/knowledge-medium/pr-preview/pr-1956/src/data/pendingEditorContent.js\":\"4df8c5da4c702c90\",\"/knowledge-medium/pr-preview/pr-1956/src/data/pendingUploadsSql.js\":\"6178e266b7691172\",\"/knowledge-medium/pr-preview/pr-1956/src/data/pluginStateExtensions.js\":\"6f85d2f347f02720\",\"/knowledge-medium/pr-preview/pr-1956/src/data/powerSyncLogger.js\":\"53751e104b7b55c4\",\"/knowledge-medium/pr-preview/pr-1956/src/data/projectorRuntime.js\":\"4e82a9b700827561\",\"/knowledge-medium/pr-preview/pr-1956/src/data/properties.js\":\"48298b67a7525efb\",\"/knowledge-medium/pr-preview/pr-1956/src/data/propertiesPage.js\":\"591a66762995459b\",\"/knowledge-medium/pr-preview/pr-1956/src/data/propertyChildren.js\":\"151468c3d939461b\",\"/knowledge-medium/pr-preview/pr-1956/src/data/propertyDefinitionFanout.js\":\"a282062173a0bba6\",\"/knowledge-medium/pr-preview/pr-1956/src/data/propertyDefinitionMetadata.js\":\"bf42369da61b8ed8\",\"/knowledge-medium/pr-preview/pr-1956/src/data/propertyDefinitionRegistry.js\":\"efbeb453fa6b3c83\",\"/knowledge-medium/pr-preview/pr-1956/src/data/propertyDisplayMode.js\":\"31ff1316ceb27311\",\"/knowledge-medium/pr-preview/pr-1956/src/data/propertyRowCreation.js\":\"a08fe3fb37b5b4d3\",\"/knowledge-medium/pr-preview/pr-1956/src/data/propertySchemaCreation.js\":\"d030c3f2246a31e7\",\"/knowledge-medium/pr-preview/pr-1956/src/data/propertySeeds.js\":\"f2c3a32849ccceca\",\"/knowledge-medium/pr-preview/pr-1956/src/data/recentsPage.js\":\"a2f27ca9a4216e74\",\"/knowledge-medium/pr-preview/pr-1956/src/data/refTargetComparableProperty.js\":\"c8376fff3c2fd449\",\"/knowledge-medium/pr-preview/pr-1956/src/data/referenceBlock.js\":\"79e373175468eebc\",\"/knowledge-medium/pr-preview/pr-1956/src/data/rejectedUploads.js\":\"45280fa37840ffd0\",\"/knowledge-medium/pr-preview/pr-1956/src/data/releasePowerSyncConnection.js\":\"178ddf235e37ae8f\",\"/knowledge-medium/pr-preview/pr-1956/src/data/repo.js\":\"fcb6fd93ca22a162\",\"/knowledge-medium/pr-preview/pr-1956/src/data/repoProvider.js\":\"68c0348ddd5e3674\",\"/knowledge-medium/pr-preview/pr-1956/src/data/rowProperty.js\":\"a4a1b26bc9365126\",\"/knowledge-medium/pr-preview/pr-1956/src/data/searchFilter.js\":\"b216b749c1e7f0ef\",\"/knowledge-medium/pr-preview/pr-1956/src/data/seedIdentityLedger.js\":\"d4b33b5bbe323c5c\",\"/knowledge-medium/pr-preview/pr-1956/src/data/stateBlocks.js\":\"dbf45876c4dcab84\",\"/knowledge-medium/pr-preview/pr-1956/src/data/structuralEditPolicy.js\":\"3ce01feca9dca709\",\"/knowledge-medium/pr-preview/pr-1956/src/data/structuralInsert.js\":\"451a01b75086a494\",\"/knowledge-medium/pr-preview/pr-1956/src/data/subtreeDelete.js\":\"6418b057cefd12fb\",\"/knowledge-medium/pr-preview/pr-1956/src/data/syncStreamLock.js\":\"65183d6b4c74b208\",\"/knowledge-medium/pr-preview/pr-1956/src/data/syncedTableSqlRecognizer.js\":\"4be31c922fcc0427\",\"/knowledge-medium/pr-preview/pr-1956/src/data/syncedTableWriteGuard.js\":\"72aab0d3eb72f5c9\",\"/knowledge-medium/pr-preview/pr-1956/src/data/targets.js\":\"34a850fd170dedad\",\"/knowledge-medium/pr-preview/pr-1956/src/data/typeColors.js\":\"dfd6fa42e2e5e5ec\",\"/knowledge-medium/pr-preview/pr-1956/src/data/typeDefinitionMetadata.js\":\"53ddc9bd146c3ef8\",\"/knowledge-medium/pr-preview/pr-1956/src/data/typeDefinitionRegistry.js\":\"045be48704b700ff\",\"/knowledge-medium/pr-preview/pr-1956/src/data/typeExtraction.js\":\"0376da98d7092af0\",\"/knowledge-medium/pr-preview/pr-1956/src/data/typeInitialValues.js\":\"376f603ed04a4c54\",\"/knowledge-medium/pr-preview/pr-1956/src/data/typePropertyGroups.js\":\"d43c14d04c401e0b\",\"/knowledge-medium/pr-preview/pr-1956/src/data/typeSeeds.js\":\"7bef0ce9fe5d9400\",\"/knowledge-medium/pr-preview/pr-1956/src/data/typeTagger.js\":\"18b01829162676cf\",\"/knowledge-medium/pr-preview/pr-1956/src/data/typedRecords.js\":\"7fec8016049e8a71\",\"/knowledge-medium/pr-preview/pr-1956/src/data/typesPage.js\":\"e7bd296820277dc6\",\"/knowledge-medium/pr-preview/pr-1956/src/data/userPrefs.js\":\"764967279328010d\",\"/knowledge-medium/pr-preview/pr-1956/src/data/userSchemasService.js\":\"a0b67110e0b55433\",\"/knowledge-medium/pr-preview/pr-1956/src/data/userTypesService.js\":\"86b39820be89812d\",\"/knowledge-medium/pr-preview/pr-1956/src/data/valuePresetRegistry.js\":\"e5bc62863688ccbb\",\"/knowledge-medium/pr-preview/pr-1956/src/data/visibleChildren.js\":\"98c7ba9ac7d8fd3f\",\"/knowledge-medium/pr-preview/pr-1956/src/data/workspaceConversion.js\":\"d0492190e795796b\",\"/knowledge-medium/pr-preview/pr-1956/src/data/workspaceFirstSync.js\":\"924258de0364ccce\",\"/knowledge-medium/pr-preview/pr-1956/src/data/workspaceIdNamespace.js\":\"09bff2c501d329ed\",\"/knowledge-medium/pr-preview/pr-1956/src/data/workspaceSchema.js\":\"414135ef3ce0cb66\",\"/knowledge-medium/pr-preview/pr-1956/src/data/workspaces.js\":\"714eca33a0301d2d\",\"/knowledge-medium/pr-preview/pr-1956/src/data/writeAheadLog.js\":\"3ac382ce0f124dfc\",\"/knowledge-medium/pr-preview/pr-1956/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1956/src/editor/BlockPasteShellDecorator.js\":\"861c32763287082c\",\"/knowledge-medium/pr-preview/pr-1956/src/editor/atTrigger.js\":\"b8d214cd7bdbc9b0\",\"/knowledge-medium/pr-preview/pr-1956/src/editor/autocomplete.js\":\"dfa6250e84612650\",\"/knowledge-medium/pr-preview/pr-1956/src/editor/codeMirrorExtensions.js\":\"0f5d016956e2dba1\",\"/knowledge-medium/pr-preview/pr-1956/src/editor/contentFlush.js\":\"391032f942c244fd\",\"/knowledge-medium/pr-preview/pr-1956/src/editor/defaultInteractions.js\":\"0c5861853c6e7502\",\"/knowledge-medium/pr-preview/pr-1956/src/editor/editSettleSignal.js\":\"726f627d30566143\",\"/knowledge-medium/pr-preview/pr-1956/src/editor/insertImage.js\":\"c4a7a318ba0f6660\",\"/knowledge-medium/pr-preview/pr-1956/src/editor/referenceCompletionRange.js\":\"38f4b4064572b84d\",\"/knowledge-medium/pr-preview/pr-1956/src/editor/referenceTargetTypes.js\":\"ff77f5fb97d772a4\",\"/knowledge-medium/pr-preview/pr-1956/src/editor/syntaxContext.js\":\"b30bef766931f50e\",\"/knowledge-medium/pr-preview/pr-1956/src/editor/triggerMatch.js\":\"b9a8471eb6889ccd\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/AppRuntimeProvider.js\":\"fcc9c4d08434bbe4\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/BlockFocusShellDecorator.js\":\"de5f825a3d9498ff\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/ExtensionRenderBoundary.js\":\"34c11fae46689916\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/PanelContentRecovery.js\":\"01794728208e366f\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/apiCatalog.js\":\"6c8218c04fd25ba0\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/appRuntimeController.js\":\"516ec2dcc5a4e288\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/approveExtensionHere.js\":\"dcb2464cbed74598\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/armedCutAppMount.js\":\"90092dd27d36e24a\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/batchableKeyedStore.js\":\"52e6ccfe24b01be7\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/blockInteraction.js\":\"6a58b343eefd09fe\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/blockSelectionAction.js\":\"8e065c5f2ef02355\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/buildApprovalRecord.js\":\"1cc7cb039bf252c9\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/compileExtensionModule.js\":\"1654d06556dc93eb\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/compiledModuleCache.js\":\"4723d552c8f7df65\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/continuousGestures.js\":\"5bbc782bc78bb96e\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/core.js\":\"69e534ea0c3fa506\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/defaultRenderers.js\":\"34ac6f604994a1ac\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/definitionFanoutAppMount.js\":\"612d61bcf4eb4adf\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/dialogAppMount.js\":\"20407201642c0b95\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/dynamicExtensionSeeds.js\":\"8d722edbd3b00394\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/dynamicExtensions.js\":\"6bb1804bb8bbe812\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/exampleExtensions.js\":\"d5332c686a06821c\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/extensionApprovalStatus.js\":\"e87cea66de1e5a88\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/extensionImportPolicy.js\":\"5e3a7289b8888e4d\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/extensionLoadErrorToast.js\":\"021812575e07009f\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/extensionLoadErrors.js\":\"60b866beb231407d\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/extensionLookup.js\":\"5fcacb1e39d9076a\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/extensionToggles.js\":\"1507ca19c9c4ce4f\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/extensionUtilitiesCss.js\":\"57c0dc1f9dc6a1cb\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/kernelPageDeletionGuard.js\":\"981c5ddf67913d04\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/liveRuntime.js\":\"507acc8ccff07244\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/normalizeExtensionSource.js\":\"9441d90631432766\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/openExtensionsSettings.js\":\"503c723d904b8e5d\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/overridesCache.js\":\"713133197512c174\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/pluginIds.js\":\"92a71cd0ec055c23\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/processorRejectionToast.js\":\"90ea8ecceaed0bd3\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/runtimeActions.js\":\"d5f1c8722abf16b9\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/runtimeContext.js\":\"f7e0decac634d2fd\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/staticAppExtensions.js\":\"e006c98e3666fa7e\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/staticDataExtensions.js\":\"b093e03f5285b0b0\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/toastAppMount.js\":\"1f270fa06a1d30d8\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/transpileExtension.js\":\"fa265d01b032c54e\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/useOverrides.js\":\"c6da2e3b40ab0149\",\"/knowledge-medium/pr-preview/pr-1956/src/extensions/useShortcutSurfaceActivations.js\":\"b8a5d80d2dbe3ac9\",\"/knowledge-medium/pr-preview/pr-1956/src/facets/discoverToggleTree.js\":\"61505ee205f18193\",\"/knowledge-medium/pr-preview/pr-1956/src/facets/facet.js\":\"c1bc2a32f5862932\",\"/knowledge-medium/pr-preview/pr-1956/src/facets/resolveAppRuntime.js\":\"6f12b0f8f3acebe6\",\"/knowledge-medium/pr-preview/pr-1956/src/facets/runtimeEvents.js\":\"15d512040c507048\",\"/knowledge-medium/pr-preview/pr-1956/src/facets/togglable.js\":\"ce7b97670c584e0f\",\"/knowledge-medium/pr-preview/pr-1956/src/facets/variantFacet.js\":\"97451ea082f4b0f5\",\"/knowledge-medium/pr-preview/pr-1956/src/facets/verbFacet.js\":\"89fb79a332e429d8\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/block.js\":\"f72911c62394ece5\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/focusedChild.js\":\"822f3a35f8d7ac0e\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/propertySchemas.js\":\"68fca92e79612d79\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/typeRegistry.js\":\"08d292113b0dc167\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/useAncestorCrumbs.js\":\"178e12c446485e05\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/useAutocompleteListbox.js\":\"558ae83dd4d42d5b\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/useDebouncedSearch.js\":\"ab714f149d4f2531\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/useDebouncedValue.js\":\"a4b020b483a34dad\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/useFacetValue.js\":\"a0d3a56594323f91\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/useIsFocalRender.js\":\"2d870150effa13bc\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/useIsReadOnly.js\":\"cc490f9d1934028c\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/useMaterializeBacklog.js\":\"3ec19d394b7bfd86\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/useMinuteClock.js\":\"6787c0add340b770\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/usePanelLayoutProjection.js\":\"2eefd4938964c381\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/usePendingInvitations.js\":\"7d73d8bcba24bd86\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/useRendererRegistry.js\":\"06cfbe123e5b06ac\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/useRetainedFieldRows.js\":\"4806d24e637663ce\",\"/knowledge-medium/pr-preview/pr-1956/src/hooks/useWorkspaces.js\":\"af06fe71df8fc54f\",\"/knowledge-medium/pr-preview/pr-1956/src/lib/utils.js\":\"93ad33357d6b96fb\",\"/knowledge-medium/pr-preview/pr-1956/src/main.js\":\"9cc2e51f46c8d705\",\"/knowledge-medium/pr-preview/pr-1956/src/markdown/MarkdownImage.js\":\"3aec4dbb5829f338\",\"/knowledge-medium/pr-preview/pr-1956/src/markdown/blockSeparators.js\":\"91490a50dc56de6c\",\"/knowledge-medium/pr-preview/pr-1956/src/markdown/context.js\":\"b9523449301f928f\",\"/knowledge-medium/pr-preview/pr-1956/src/markdown/defaultMarkdownExtension.js\":\"0b6a37526b4c9f9f\",\"/knowledge-medium/pr-preview/pr-1956/src/markdown/extensions.js\":\"96f10fef6f4d8858\",\"/knowledge-medium/pr-preview/pr-1956/src/markdown/renderMarkdownHtml.js\":\"6dc3ad0589ffb783\",\"/knowledge-medium/pr-preview/pr-1956/src/minimal-editor.js\":\"698139ebd9afdb78\",\"/knowledge-medium/pr-preview/pr-1956/src/paste/armedCut.js\":\"881cc615f4b34aed\",\"/knowledge-medium/pr-preview/pr-1956/src/paste/captureMediaVerb.js\":\"514a9f11f45ad523\",\"/knowledge-medium/pr-preview/pr-1956/src/paste/clipboard.js\":\"3603785fba9e0209\",\"/knowledge-medium/pr-preview/pr-1956/src/paste/decision.js\":\"a05414ddc58bebdb\",\"/knowledge-medium/pr-preview/pr-1956/src/paste/operations.js\":\"f49c242237b21769\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/account-header/AccountHeaderItem.js\":\"0df795a41eac781b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/account-header/index.js\":\"28bfa63c20f6cd0d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"73d4cf0dc8843703\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-dispatch-companion/askAgent.js\":\"748b55aec26f1f8e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-dispatch-companion/askedStore.js\":\"0cdf8123d5034fe0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"86ee92e38bf5ef0e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-dispatch-companion/chipState.js\":\"a1c7864ab31e674b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-dispatch-companion/dataExtension.js\":\"9f5ea297398cd118\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-dispatch-companion/index.js\":\"1436a27deb21b7da\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"71a144737c58b2cb\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-dispatch-companion/retryAgent.js\":\"54e9402bf313c320\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-dispatch-companion/schema.js\":\"4551330aff0f96b4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/AgentTokensDialog.js\":\"2e0f9200d7b5ca82\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/BridgePairingDialog.js\":\"c1c8f19fb30efba5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/addMedia.js\":\"73d3a0dac3feed44\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/agentViews/backlinks.js\":\"90cda06f3a64dea5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/agentViews/block.js\":\"51caf33284cf563f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/agentViews/context.js\":\"febfc39822a63ee0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/agentViews/displayIds.js\":\"c51c8c3e89ee99c4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/agentViews/index.js\":\"ca66b22377d052ae\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/agentViews/outline.js\":\"a3c911556acb0737\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/agentViews/properties.js\":\"f5903abb526e0c94\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/agentViews/refs.js\":\"8688c1ce0fbf3124\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"87b6fc63d611a45b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/agentViews/search.js\":\"4624fb30063955cf\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/agentViews/shared.js\":\"9412cc2e75ae8915\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"bfa5ab2314effbc5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/agentViews/text.js\":\"4712259219bef3c8\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/agentWrites.js\":\"aacd0c39431203bd\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/authoringCatalog.js\":\"e37a0176430f0301\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/blockRefTargets.js\":\"2e08a394b1e60339\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/bridge.js\":\"e466da8603b85c29\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/bridgeLoop.js\":\"e9d8462ccc1a65fa\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/changeHistory.js\":\"d0dd7f07a1c5f048\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/commands.js\":\"f12b17126f59c133\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/commentsCommands.js\":\"4afe65183507ef30\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/dataExtension.js\":\"f787ec2849afe26a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/dataModelGuide.js\":\"42059c675ed526d7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/dayPropertyInputs.js\":\"2dd54449b7622480\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/describeRuntime.js\":\"921c964d2da82d71\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/extensionLint.js\":\"f629caf120935b73\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/grainAudit.js\":\"5a9c52e1847ad74f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/healthCommand.js\":\"e22f857e06f1dba4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/index.js\":\"4ec7b5e1bae2365f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/presetIdentity.js\":\"cfb7675cb5692dad\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"070e3601f2fd8654\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/readMedia.js\":\"a0a4ff047b7c30b5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/schema.js\":\"5d7ac0c13307c84f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/serialization.js\":\"501cf9fc3ba74861\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/targets.js\":\"8a6d3f3c100e312e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/tokens.js\":\"4e5570d04fb5704c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/watchEvents.js\":\"685ef60811ebc043\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/workspaceGuard.js\":\"ab75a49d0708e475\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/agent-runtime/writeCommands.js\":\"3b4b7973ab5ca814\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/alias/AliasCollisionToast.js\":\"681a03f16bab5727\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/alias/DuplicateNameBanner.js\":\"16b4a25fc1f679a5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/alias/collisionMerge.js\":\"bb560e33614c0df3\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/alias/dataExtension.js\":\"d3b01a75ba110846\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/alias/index.js\":\"5010ca61bbaf317f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/alias/mergeCollisionAction.js\":\"44fa718361b34caf\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/alias/pageStyling.js\":\"2eb78dc8150a9551\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/alias/rejectionToast.js\":\"e61b51e62a249111\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/alias/syncProcessor.js\":\"7b663ea9cd6c2051\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/actions.js\":\"525cbafb45b1d40d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/addComment.js\":\"e76e53cbf71aecbc\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/anchor.js\":\"4eda85728774e5ba\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/anchorState.js\":\"7f9c2cf35db1c93f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/commentCard.js\":\"14e9aa37da5ca769\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/commentLinks.js\":\"2212a5185c11838c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/commentMoveActions.js\":\"88084547cdc9a4ad\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/commentTargetPicker.js\":\"df76349b2ed8a6dc\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/confirmThreadDeletion.js\":\"98f83306922300e3\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/container.js\":\"06a4d843bc530e40\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/dataExtension.js\":\"0b447b4f06b5ebfb\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/deleteComment.js\":\"3bcc7b0b0e1478ad\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/highlights.js\":\"577f44f06d59a8ba\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/index.js\":\"c087a6828add6e9c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/linkedCommentsPill.js\":\"4c529f24f438dc0d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/margin.js\":\"3372d1775fe39698\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/marginAnchorLinks.js\":\"e87c20cb1e8ef070\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/marginSchema.js\":\"25fd78ea981b2e83\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/newComment.js\":\"14f419b0687e15b2\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/placement.js\":\"8e5e59721f12fa28\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/queries.js\":\"0f34a28fd155a18c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/quotePosition.js\":\"f128cfc9f5a026b0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/quotedIn.js\":\"9e48f0c5d4a9240d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/quotedRange.js\":\"294dd5f96698f2df\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/rangeRefs.js\":\"ab2b1bfa51f7be6c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/readHighlights.js\":\"d427da3c4a049580\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/readSelection.js\":\"d7c918daef04b52a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/readSelectionUi.js\":\"7c1b682f6479b291\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/reanchor.js\":\"c7f114b1968f9a9c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/schema.js\":\"7c1135de03eca01c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/scope.js\":\"66eaea17788a3383\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/scopeThreads.js\":\"b28a62f0fcccd2d8\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/splitRetarget.js\":\"e385ee779f74ac29\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/suggestionCard.js\":\"3ba7bb562fb02ead\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/suggestions.js\":\"449a0898d56e74a7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/summaries.js\":\"f3ca55f5346f650e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/summaryBatch.js\":\"af61e0183e775bc8\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/surface.js\":\"1c61849473765470\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/threadNavigation.js\":\"434182e82381c07d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/threads.js\":\"4aac794409493cef\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/ui.js\":\"f6d5bc7996acc44b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/annotations/uiStore.js\":\"bc130af3eb1bf40f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/app-intents/appIntents.js\":\"9e06ff42a3428a04\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/app-intents/index.js\":\"48f8cb707e4bb8e8\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/app-update-prompt/index.js\":\"4e1492f47cf5a81d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/app-update-prompt/status.js\":\"e23ef8b2f7c0651e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"8bd76fa363978ddf\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/MediaBlockRenderer.js\":\"8c13e0a349ab2c23\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/MediaDownLaneReplicator.js\":\"d77845003221e4f2\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/MediaUploadReconciler.js\":\"70f2495b626eb7f3\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/assetDownLane.js\":\"aeee270d511e6f7e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/assetResolver.js\":\"3e999826d7d9fcb5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/assetUpload.js\":\"d39dd84c8dc02792\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/attachmentCleanerIO.js\":\"b23bae87380dd572\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/audit/supabaseAuditIO.js\":\"5b11aba6bc147e4b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/blobStore.js\":\"0d84d4f79aa1a554\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/browserMedia.js\":\"e4fb13f30d1e37f9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/byteStore.js\":\"89c57679d3d1d82c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/cleanerIO.js\":\"8cdee41c3aeec2b3\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/cleanupAttachments.js\":\"3678ab6bcd0d49ea\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/dataExtension.js\":\"f1f72bc4b90edc39\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/downLane.js\":\"075a034232c81722\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/index.js\":\"36fed516043dcf06\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/insertImageContribution.js\":\"de69e92693609306\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/laneArming.js\":\"f9192397e89c8e14\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/laneLock.js\":\"24bf2875b0f17a6f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/mediaBlock.js\":\"0f91d3ef7a918c8b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/mediaCapture.js\":\"492f86aa53e8c8a6\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/mediaLanes.js\":\"77a67fade0e3b2cd\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/mediaViewers.js\":\"8a87ae26a330b0fc\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/mediaViewersFacet.js\":\"3003a06a5a822f92\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/pasteCapture.js\":\"7fb31d2e47aef82a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/resolver.js\":\"9a9148cdbabb96a2\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/retryUploadsAction.js\":\"43b923dc88814bbd\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/storagePaths.js\":\"fbd37f6baf17d222\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/uploadDrain.js\":\"4f030597b5f0c5e1\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/uploadLaneStatus.js\":\"479ad5fb8e24f3fb\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/uploadReconcile.js\":\"fd8c4f244ada3f56\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/uploadRecovery.js\":\"968b1f080a44e320\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/uploadStore.js\":\"52e62eebd91bb47f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/attachments/useAssetObjectUrl.js\":\"3433b9aa5faaace8\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"a951b0659b81ae91\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks-view/BacklinksViewSection.js\":\"32c955bb7b2d48ab\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks-view/facet.js\":\"670b39c18470a7b3\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks-view/index.js\":\"f2770b0ffd5b3a22\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks-view/prop.js\":\"d8d6edb30d932d92\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/BacklinkFilters.js\":\"ba246f935a33903c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"eb44a2b5d1b92738\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/BlockEntry.js\":\"ac8b596dc2281886\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/LinkedReferences.js\":\"99e62e6a7267a49c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"d93ddac46d12c64e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/dailyNoteDefaults.js\":\"d898db089d1ce0e9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/dataExtension.js\":\"208069f1549cfab6\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/edgeExclusions.js\":\"1b46d1e3609b90bd\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/filterProperty.js\":\"737a8dd90ffc036d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/index.js\":\"f27dd1bc909e0fa5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"c95da698da2a2c5f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/inline-counts/applies.js\":\"c0b86da8a3b0fb0b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/inline-counts/countQuery.js\":\"55c93843d62086e9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/inline-counts/expansionStore.js\":\"5071e3d56cc6cda5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/inline-counts/index.js\":\"d2d0f3e7e994ff24\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"dcd016c085facd5f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/presentationInvalidation.js\":\"61e6d5ddf4817121\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/propertyEditorOverride.js\":\"d26aac55519b24cb\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/propertyFilter.js\":\"3132c08dcd0f0fc5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/query.js\":\"99a1cae8b2c8cbdb\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/resolveFilter.js\":\"c73a6a9665e01e8c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/sourceBatch.js\":\"105624b2fa32b994\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/sources.js\":\"ac7077e2c34359a5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/useBacklinks.js\":\"1f97217df381841b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"37df01a00fceb16c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/birthday/BirthdayCelebration.js\":\"e35325a94916e5c4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/birthday/BirthdayOverlay.js\":\"3b1e42abe781cb53\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/birthday/gate.js\":\"909013265901051b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/birthday/index.js\":\"8f8284c08d04e39c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/birthday/wolfTheme.js\":\"b69ae8e5e17b47d7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-drag/BlockDragLayer.js\":\"64c58aaf1d315f31\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-drag/dragController.js\":\"de5378cb94f78532\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-drag/dropTarget.js\":\"c54805b8cc270224\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-drag/index.js\":\"e00db41ebf2c02a1\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-drag/projection.js\":\"eae4d912e9c48eba\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-info/BlockMetaCard.js\":\"d55e86c8744c624d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-info/index.js\":\"a3863f697b703a77\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-tagging/AddTagDialog.js\":\"179dd3c7648221be\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"6efff507c7633a55\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-tagging/TagNameIssueHint.js\":\"cf251af467f7ae6f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-tagging/addTagAction.js\":\"1ef2769fc036e6f8\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-tagging/appendTag.js\":\"775f7e53d2d9672b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-tagging/config.js\":\"be21aefad13206f8\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-tagging/dataExtension.js\":\"6ac16a6927d83e88\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-tagging/index.js\":\"c0bcb43c4dce5854\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/block-tagging/propertyEditorOverride.js\":\"3009761899204170\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/breadcrumbs/BreadcrumbList.js\":\"10eb4c5f1f77cf84\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"341cee159dee7ebd\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/breadcrumbs/Breadcrumbs.js\":\"81a2347201a262c2\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"25d1a0230a0d862e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"d0faf141eed1c6e2\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/breadcrumbs/index.js\":\"f20cef0470f9d1f0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"70ca97206e874cbf\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/character-counter/CharacterCountItem.js\":\"b1431ac6e7121712\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/character-counter/ProfilePropertyEditor.js\":\"8f9b00cfe232660c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/character-counter/actions.js\":\"70ccc4e5f1f02ad9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/character-counter/blockType.js\":\"be0388e42f733391\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/character-counter/charCount.js\":\"ee7bc41a61b757ce\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/character-counter/dataExtension.js\":\"b4cc24a9fecb2cf4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/character-counter/index.js\":\"42e54e347f95059a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/character-counter/profiles.js\":\"37f143e855265c4d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/character-counter/properties.js\":\"4f4175649b525ab9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/character-counter/subtree.js\":\"7e995ddb1b6ee731\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/character-counter/textCounts.js\":\"841718273e852578\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/colemak-keybindings/index.js\":\"800c11550ab6ac51\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/command-palette/CommandPalette.js\":\"da8729a8d9a6107a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/command-palette/HeaderItem.js\":\"6628755976d3711a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/command-palette/context.js\":\"d8a1399eaab2a2e3\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/command-palette/index.js\":\"8adf9689cfcc408f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/command-palette/selection.js\":\"f64e8206ec2b2234\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/command-palette/toggleStore.js\":\"300189e57f98735a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/command-palette/useCommandPaletteActions.js\":\"055ea7dec4a8ee70\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/contributors/ContributorBadges.js\":\"115655080f0f1932\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/contributors/ProfilePicture.js\":\"c11e5a5eb2b481a6\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/contributors/author.js\":\"5c399cccfbcf37a5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/contributors/codeMirrorExtensions.js\":\"0db7e6f5af31fb27\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/contributors/dataExtension.js\":\"11c4cc0299c58f0a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/contributors/index.js\":\"da1a765bd6679975\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/contributors/mentionAutocomplete.js\":\"52955cb23ab5ed75\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/contributors/processor.js\":\"5af02068ccaab759\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/contributors/profiles.js\":\"8fe5182eb413d41e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/contributors/queries.js\":\"c8de7dd81656abec\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/contributors/schema.js\":\"f2e2379981d47fc0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/contributors/useCommentAuthor.js\":\"cd726f25cb9ffe38\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"e09a72f45cecb27d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/cursor-follows-scroll/followOrigin.js\":\"6d9f4d13868f30ab\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/cursor-follows-scroll/index.js\":\"e004d0ab8079eaae\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"1ca99bdbe9e626ae\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"c7c6326304f0b8fe\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/CalendarGrid.js\":\"86f469ea598f4cd0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/DailyNotePicker.js\":\"cbf7a8a5de1e9be9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"5a0383ed75d174bf\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/DateNavDecorator.js\":\"56357427eff31285\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/DateScrubOverlay.js\":\"ed4b520de245f459\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/DayPropertyControl.js\":\"7384d85c67c830af\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/DayValueReferenceControl.js\":\"cfb09ef975a3a6d5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/HeaderItem.js\":\"52faaadbf7091135\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/ReschedulePicker.js\":\"0fc47c38dfbc48ec\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/SpreadDatesDialog.js\":\"421b8064f144bcb4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/actions.js\":\"de816d9d6aa93b4e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/blockDateAdapter.js\":\"f0ccda3e03207f31\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/calendar.js\":\"267d3821fe7c8e77\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/dailyNotes.js\":\"84d8b3e81227799f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/dataExtension.js\":\"e60ab563c99423ff\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/dateScrubActions.js\":\"c4b80e2c91d05eae\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/dateScrubGesture.js\":\"090a6e5e4b26ceef\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/dateScrubGestureActions.js\":\"aaa73ff3b78d577f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/dateScrubRecognizer.js\":\"05c5d7ebd466f194\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/dayProperty.js\":\"c5928a4927b5fc93\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"321a4a5f72c83d6f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/deletionGuard.js\":\"ce87f10d2a047a1c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/dueQuery.js\":\"a6f669ba63d173f7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/index.js\":\"01733b297e730fa0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/landing.js\":\"73bf82bf014d7a52\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/localSchema.js\":\"a733c8b31d6e82b0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/referenceDateAdapter.js\":\"3770a9c070617776\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/rescheduleAction.js\":\"528a985a18cb7253\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/schema.js\":\"69e90ff0f190a223\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/spreadBlockDates.js\":\"4f0d23b3eb71aa83\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/spreadDatesAction.js\":\"62f0a6cb1113f567\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/today.js\":\"afb4fd585815356d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"6cb50a6fa51d1cc7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"6758f2193961b73c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/data-integrity/audit.js\":\"83dbf1ae56ef6bc9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/data-integrity/auditAction.js\":\"58ffe510814e9aa5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/data-integrity/auditRanges.js\":\"88043a90214e627b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/data-integrity/diagnosticsSource.js\":\"4715050b71ba1868\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/data-integrity/divergenceScan.js\":\"534643abfb5d8a38\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/data-integrity/index.js\":\"0b761bd58eab8f8c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/data-integrity/propertyChildrenChecks.js\":\"55e145fbc9069917\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/data-integrity/referencesMirror.js\":\"4339c50839771ca9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/data-integrity/rowJson.js\":\"7e720cf949ebe4af\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/data-integrity/schedule.js\":\"ed14778c4843e32a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/data-integrity/store.js\":\"61afab73914379b8\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-maintenance/action.js\":\"760817536b2691f0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-maintenance/index.js\":\"e1967170c4dc7d8f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-maintenance/plugin.js\":\"82dce6f89587a00b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"53b9359a3ac81da3\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-mirror/actions.js\":\"fc292211210cfe6d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-mirror/changeMarker.js\":\"f2a5104361b489ea\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-mirror/diagnostics.js\":\"50d7c713b70209f9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-mirror/fileSystemAccess.js\":\"1d87caac023f8a10\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-mirror/filenames.js\":\"5699d34749a317a2\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-mirror/index.js\":\"3093ffc2245ffb34\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-mirror/mirror.js\":\"99dcd3ffa3d71d19\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-mirror/runLock.js\":\"ee137de85f3cd840\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-mirror/runtimeHealth.js\":\"0e209b59fc35b68a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-mirror/schedule.js\":\"b5b1489a58e91b0a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/db-mirror/store.js\":\"51d265142d552d7a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/default-themes/index.js\":\"bbce6f1ecf39aefa\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/default-themes/themes.js\":\"566193ea172e9322\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/diagnostics/facet.js\":\"14e344b67ffcdaa5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/diagnostics/useDiagnostics.js\":\"10d76d1b9413f8c0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extension-prompts/dismissals.js\":\"8c5c4a0fce8651de\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extension-prompts/index.js\":\"597509cd81ab31e4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extension-prompts/status.js\":\"aaae3a085e339b11\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extension-prompts/store.js\":\"cab7f1b9992f594e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"dca73800a1a499d2\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extensions-settings/ExtensionsSettings.js\":\"ac470d998bd456e0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extensions-settings/actions.js\":\"d15e4bf993b712c4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extensions-settings/config.js\":\"4a1990835c07cd54\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extensions-settings/dataExtension.js\":\"ed5fc7182f19c36a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extensions-settings/effect.js\":\"18d53d5c0cccb627\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extensions-settings/index.js\":\"7bea3108a0f9f6bc\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extensions-settings/propertyEditorOverride.js\":\"b463ece450d4972a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extensions-settings/useToggleTree.js\":\"6d8826e36439bcb5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extract-type/ExtractTypeDialog.js\":\"7c0808bae8ec18b8\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"8cb77424ac7d2fde\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extract-type/PropertyShapePicker.js\":\"fdcce66b2eb8cc87\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extract-type/action.js\":\"5047f8c9354d8b99\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/extract-type/index.js\":\"d22375bea711720d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/find-replace/FindReplaceDialog.js\":\"27875c60695668a1\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/find-replace/HeaderItem.js\":\"608553fa68e5e64a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/find-replace/dataExtension.js\":\"7c3db01627eedced\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/find-replace/index.js\":\"b85cbf16af173127\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/find-replace/search.js\":\"528c3040709d06ab\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/find-replace/toggleStore.js\":\"75c47927bc0b08a6\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/LocationPropertyEditor.js\":\"f2c519fd08f9dbca\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/MapView.js\":\"7e244cc4dd0a1412\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/blockTypes.js\":\"06c0a7d52d42fc15\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/codeMirrorExtensions.js\":\"7ed86585b79b0d16\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/createOrFindPlace.js\":\"fac5c83ec7e9b8c3\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/currentLocation.js\":\"afc537e3bbe6e04a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/dataExtension.js\":\"d68829384b6e6296\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/geoContentDecorator.js\":\"d61cec67a672a64e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/googlePlacesClient.js\":\"9858d02280352209\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/index.js\":\"a55f7c6e6d4af5b4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/locationsPage.js\":\"a6b7a842cf6dce35\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/mapViewport.js\":\"ed2beaeb468ddd9d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/pickCurrentLocation.js\":\"943804e6d22c851c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/placeAutocomplete.js\":\"712ccc7ed1d9d7ab\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/placeNameCollision.js\":\"20d8cad31dca8f90\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/properties.js\":\"128c7a4dd0331abc\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/propertyEditorOverrides.js\":\"a23552be4b57b874\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/query.js\":\"a7fe9384dceab80a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/geo/usePlaceSearch.js\":\"3a61222df9f810ca\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"7a2a380a5ad53d93\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"fbec9e4b4e6ec2e4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"b34822940524eee8\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/grouped-backlinks/config.js\":\"f15a83093f586920\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/grouped-backlinks/dataExtension.js\":\"4852e1af0e55283b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/grouped-backlinks/facet.js\":\"e1a70ea995a64f89\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/grouped-backlinks/grouping.js\":\"661f7dc4ad8b8c6b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/grouped-backlinks/index.js\":\"4b42b6358529c81b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"029b3ea43d1c0d45\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/grouped-backlinks/query.js\":\"f01791f23dfd52a7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/grouped-backlinks/resolveConfig.js\":\"09df08e612c305d6\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"dda126bdd3fb3099\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"6c338e0a7ac31715\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/html-document/HtmlDocumentContent.js\":\"255acadfb50b6694\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/html-document/HtmlFrame.js\":\"8d70abcb38856b85\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/html-document/actions.js\":\"f207d3a764e3d9e6\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/html-document/blockType.js\":\"4ea2c9c3170a6dc9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/html-document/confirmRunScripts.js\":\"92a5fbf144c9d1c3\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/html-document/dataExtension.js\":\"494faaf119bcff2b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/html-document/frameAnnotations.js\":\"10d87e634c7c4c65\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/html-document/frameDocument.js\":\"3a3d6d13b4d65641\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/html-document/frameTheme.js\":\"e081fe0ba5aa86c0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/html-document/index.js\":\"f1a5c26fd6de4258\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/html-document/scriptConsent.js\":\"0ead5270e6849b46\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/html-document/sourceMap.js\":\"7a947311b8978bc2\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/html-document/useDocumentScripts.js\":\"a8bc3903a8d564bf\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/interaction-metrics/index.js\":\"9952ebaa019caf2e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/interaction-metrics/record.js\":\"b6eac0997d30872a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/interaction-metrics/recordStore.js\":\"13c5ae6f6a3c9cbd\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/interaction-metrics/responsiveness.js\":\"10c65f206ba7c52f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/interaction-metrics/schedule.js\":\"39a9ac6b2562e1f6\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/interaction-metrics/sessionContext.js\":\"92106b1e6d34c6f1\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"95a52a20217618e5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"766c5bae6fedff2c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/keybindings-settings/actions.js\":\"a3597b7d05227caf\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/keybindings-settings/config.js\":\"29ba7c9de973e840\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/keybindings-settings/dataExtension.js\":\"24b4d768f49a5852\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/keybindings-settings/effect.js\":\"8b9c701de8f43a9b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/keybindings-settings/index.js\":\"622a7864f1741edb\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/keybindings-settings/keyCapture.js\":\"73765b904cb44721\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/keybindings-settings/overrideStore.js\":\"404fec6d554ec736\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"9ba6af2747009f89\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/left-sidebar/HeaderItem.js\":\"c8c0cfc3dcafa141\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/left-sidebar/LeftSidebar.js\":\"95a785b42a4ba544\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/left-sidebar/actions.js\":\"28d1d944a8405b35\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/left-sidebar/facet.js\":\"f3dc3a4e54fd1e57\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/left-sidebar/index.js\":\"d34739a0247a0aff\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/left-sidebar/shortcuts.js\":\"1666e2b63309385c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/left-sidebar/toggleStore.js\":\"053f8a3ab83addd4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/merge-blocks/MergePicker.js\":\"b7009da407718c14\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/merge-blocks/index.js\":\"533e79a615370284\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/merge-blocks/mergeAction.js\":\"495078ec5ac3a428\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/merge-blocks/strategy.js\":\"e230f7f2d53ad09f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/mobile-bottom-nav/Button.js\":\"0d112264dfc240a4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"70f0c5a627ae39a4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/mobile-bottom-nav/defaultItems.js\":\"5a3aa7c1eb53d968\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/mobile-bottom-nav/facet.js\":\"f91ee93e2d15ba47\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/mobile-bottom-nav/index.js\":\"e3f9c62089be1930\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"1b8edeedf3646093\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/mobile-keyboard-toolbar/actions.js\":\"8985dbc5e2224fb7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"70546e8322c01631\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/mobile-keyboard-toolbar/facet.js\":\"2be9548b0c0b43a0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/mobile-keyboard-toolbar/index.js\":\"0e6486f034110ef2\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/move-blocks/MoveDestinationPicker.js\":\"1caddf6b7b1c6fab\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/move-blocks/blockSubtreeMembership.js\":\"f2871d4f858d6b25\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/move-blocks/contextMenuItem.js\":\"b0e859d0e3329e2c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/move-blocks/index.js\":\"1b18be6e9623c28a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/move-blocks/moveAction.js\":\"7eeef51e3907124d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/move-blocks/moveBlocks.js\":\"50bc026334b27f98\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/move-blocks/selectionAfterMove.js\":\"7b0c47105ad77c34\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/onboarding/TutorialBanner.js\":\"d669b04ea0c90f1d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/onboarding/action.js\":\"1dac2e16311520c7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/onboarding/bannerDismissal.js\":\"a478a15705bc9bd9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/onboarding/documents/cheatSheet.js\":\"2597b80b377e6e6b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/onboarding/index.js\":\"932289643722e9c7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/onboarding/keys.js\":\"7a5a0861c32ecbd6\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/onboarding/landing.js\":\"b02a2039c43b4e2c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/onboarding/outline.js\":\"00a86ea2e707defb\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/onboarding/seed.js\":\"dffa600320a7b632\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/perf-monitor/PerfTrendDialog.js\":\"bd662608c82ee1e6\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/perf-monitor/analyze.js\":\"26668a536cd564eb\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/perf-monitor/diagnosticsSource.js\":\"2b42097a2faaf015\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/perf-monitor/index.js\":\"5c9d55f8e8a7788a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/perf-monitor/load.js\":\"59fde1c04fb61cdf\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/perf-monitor/monitorRun.js\":\"b3df48fbfea8a9b6\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/perf-monitor/schedule.js\":\"0a5eb07eeb9dc1cf\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/perf-monitor/series.js\":\"f6dae686dad25dfe\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/perf-monitor/store.js\":\"eed7be996d1a8bb3\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/perf-monitor/trendAction.js\":\"daffe96e0f0acb54\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/perf-monitor/verdict.js\":\"a21b9a936f309070\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/plain-outliner/clickToEditAction.js\":\"7ebd59ea6319034c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/plain-outliner/index.js\":\"aa169cd249d86c23\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/plain-outliner/interactions.js\":\"1efc5180aa0af2fa\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"07aba79299f2dea5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/properties-migration/MigrationGate.js\":\"cd1c963d50aa0dbf\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/properties-migration/MigrationGateDialog.js\":\"f1aaee19d45fe7a3\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/properties-migration/action.js\":\"b714a05d3d82b0ba\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/properties-migration/index.js\":\"53be7a1c2915dec7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/properties-migration/localRunMessage.js\":\"35083d6ce6b2bf4f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/properties-migration/plugin.js\":\"e040e878de893ec6\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/properties-migration/progressReport.js\":\"ad89f20264dbe57c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/properties-migration/sweepProgress.js\":\"b72d64c85a791b73\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/property-rows/FieldRowRenderer.js\":\"7e010939bafe4a98\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/property-rows/ValueRowRenderer.js\":\"647e9f858a8ab9b5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/property-rows/actions.js\":\"e881dac6b1e8a495\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/property-rows/autocomplete.js\":\"139255691da9036f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/property-rows/fieldRow.js\":\"76524e0b55a0281c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/property-rows/index.js\":\"3199b47de49e3eb3\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/property-rows/referenceWarning.js\":\"0eeb030e056451de\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/property-rows/valueAutocomplete.js\":\"6931e87aa608c3c1\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/property-rows/valueSchema.js\":\"3bf23864bbef76ed\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/quick-find/HeaderItem.js\":\"30aba363107a302c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/quick-find/QuickFind.js\":\"fd735d2430625342\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/quick-find/index.js\":\"add097cf2c8c1cb3\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/quick-find/recents.js\":\"d7b03fe0418ab884\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/quick-find/resultItems.js\":\"ee2bfb2f9d93cb35\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/quick-find/selection.js\":\"df90cb4441f8a05b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/quick-find/toggleStore.js\":\"951fa70fc3f8e440\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/recents/HeaderItem.js\":\"df7a76b43e34db64\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/recents/RecentsPageBlockRenderer.js\":\"133697d8e0d46140\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/recents/grouping.js\":\"57f0ee7efbd563ab\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/recents/index.js\":\"a4dba43e37c56f83\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/recents/target.js\":\"b3c3efeacb0c3791\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/codeMirrorExtensions.js\":\"6c3fc134a9ab56c9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/contentPrefill.js\":\"a2af290edc93c447\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/dataExtension.js\":\"4e0d38c1532ecc9a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/index.js\":\"d0cb1d4b65d5d810\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"cd8b3648b4ddee33\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/invalidation.js\":\"a84474d3a0efb0f7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/localSchema.js\":\"2f42bffce8f66b34\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/markdown/blockrefs/index.js\":\"10a69dc6eef9b485\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"cbd47a4782d9c693\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/markdown/index.js\":\"5fb6e1a4b8e1828d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/markdown/referenceNode.js\":\"e6d3263ba84e2954\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/markdown/remark-reference-occurrences.js\":\"81ff0111259b527b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"c12ef9538a99f30d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/markdown/wikilinks/index.js\":\"19b0d7670bb67efd\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"f719e5f5f461c78c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"0b10d0201b0bb069\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/mergeRetargetProcessor.js\":\"7246087ec836af1c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/parseFence.js\":\"3cd04c12a3769d19\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/referenceParser.js\":\"5f632c93e78ea401\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/referenceProjection.js\":\"8fb801a5914150d2\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/referencesProcessor.js\":\"e9975a46197ff26d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/renameProcessor.js\":\"8852bc6b7085b54a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/references/spanReplacement.js\":\"8bdbe3c5306dc19c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/rich-paste/htmlToOutline.js\":\"e0eef572b2a36f25\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/rich-paste/index.js\":\"9e9985aca51c4725\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/rich-paste/normalizeClipboardDom.js\":\"00bd7a130877e97d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/rich-paste/pasteDecision.js\":\"491842abe71233cc\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/action.js\":\"5622f622b1e58337\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/blockIds.js\":\"2726f6b82f653500\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/content.js\":\"7a3ce74a7fa68aee\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/effect.js\":\"e5c555f5665bfef2\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/ids.js\":\"0b95b23a0cf5e3a6\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/import.js\":\"65cadb2d4ec85a19\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/index.js\":\"94f876ee4376db3a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/plan.js\":\"0a555ec65cec4694\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/plugin.js\":\"c4c258b779515f82\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/promotion.js\":\"b74b1c79ffbe2d44\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/properties.js\":\"094aa454ba21e570\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/references.js\":\"b0c3eb1fdfd39037\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/report.js\":\"912c02d5f4e41a2a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/roamMemo.js\":\"b7e3eb6a4df234c6\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/runtime.js\":\"f85142f16d46d078\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/schemaReconciliation.js\":\"998a76cd1d15aa26\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/srsMarkers.js\":\"8debb8690d81858f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/todo.js\":\"5d020256601afda7\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/typeCandidates.js\":\"e8483ce67911449f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/roam-import/types.js\":\"6bb861861a0dc995\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/search-health/index.js\":\"47ce93bd75d48333\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/search-health/store.js\":\"185a4e2dce1e1d68\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/shortcut-help/HeaderItem.js\":\"9e8bd2a7b887fecb\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"1d0f6bd9fbc9881b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/shortcut-help/index.js\":\"42d3a77a9be85b21\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/shortcut-help/model.js\":\"a9a87ac183be197e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/shortcut-help/toggleStore.js\":\"15507c799fbde323\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/shortcut-help/useKeyInspector.js\":\"94d75b4d50a7e66f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"a1d2aff0c320650e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/spatial-navigation/ShellDecorator.js\":\"11f0caa9599f2bdb\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/spatial-navigation/actions.js\":\"38eaf4910f10accf\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/spatial-navigation/exclusionsFacet.js\":\"371bf2751e17be60\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/spatial-navigation/index.js\":\"d469f60313cf2cd8\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/spatial-navigation/shell.js\":\"a2bb0d3f04ad23e2\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/spatial-navigation/surface.js\":\"3438d550a3b049ab\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/spatial-navigation/walker.js\":\"3140a2eed386bdf1\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-rescheduling/RescheduleToast.js\":\"97665821c62d892d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-rescheduling/dataExtension.js\":\"cb699188f6bebf1b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-rescheduling/index.js\":\"fad9f5e7f0a7b179\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-rescheduling/indicator.js\":\"3925baea63446f86\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-rescheduling/moveSrsState.js\":\"933e98bba1a6f299\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"dec954cda5a509ee\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-rescheduling/scheduler.js\":\"d3c08b1573af530d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-rescheduling/schema.js\":\"7d8ee16caee794c2\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"4f41be14470aec38\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-rescheduling/srsClipboard.js\":\"37b4bcd79eefcb4e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"5f49347406078329\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/DailyNoteReviewHint.js\":\"b05c8107a5eeb6b0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/DeckPicker.js\":\"bf017a05b23db49b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/ReviewControls.js\":\"bdd846ed619867c3\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/ReviewDeckRenderer.js\":\"027459e6ee907089\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/ReviewSession.js\":\"3cfc233aedb677e4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/actions.js\":\"ed13147cf7255fe8\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/archive.js\":\"0defa58ca4223052\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/dataExtension.js\":\"6605a4c5a5b1faa9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/deck.js\":\"e43009206aed941c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/dueQuery.js\":\"7ac2ad4443a0e7bf\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/gradeDecision.js\":\"0bb77a1040a72bc8\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/index.js\":\"7f35a3bbde705bbd\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/keyHints.js\":\"ca180ad9b9b415cb\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/reviewCardLayout.js\":\"a2ff451657be04d2\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/reviewProgress.js\":\"f228a76ff024f178\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/schema.js\":\"3c072414ed85fc8d\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/srs-review/useDueCards.js\":\"cd5079ec82abea3c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/startup-metrics/index.js\":\"3f8334aa23f46813\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/startup-metrics/record.js\":\"e38a1d4e9259bfdd\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/storage-persistence/index.js\":\"f67b8314231e8715\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/storage-persistence/persistenceStatus.js\":\"12a2e88e8819d359\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/storage-persistence/requestAction.js\":\"1ed2d4bce108e9f5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/supertags/TypeChipsDecorator.js\":\"68361d83697207da\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/supertags/codeMirrorExtensions.js\":\"a456fb8cd8a20434\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/supertags/index.js\":\"fd5885584f904c07\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/supertags/typeAutocomplete.js\":\"147094bb64e6c678\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"42be391dbbd4a856\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/swipe-quick-actions/actions.js\":\"ad41c24247194216\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/swipe-quick-actions/anchor.js\":\"63d5b0387aa3da31\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/swipe-quick-actions/events.js\":\"1b84ed8310523e58\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/swipe-quick-actions/gestureActions.js\":\"ca7931c04a830b15\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/swipe-quick-actions/index.js\":\"3f5bcf722d223bd9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"ddf0e601077b420e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/sync-metrics/collect.js\":\"d280f5d8f2825733\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/sync-metrics/index.js\":\"441ee8269064297f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/sync-metrics/record.js\":\"d927311646e2c3fb\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/system-status/RejectionDialog.js\":\"c98ce6cc7b2bc1da\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/system-status/SystemStatusHeaderItem.js\":\"14040e8f5e03df00\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/system-status/index.js\":\"0b4de69f7233bacf\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/system-status/model.js\":\"b1c40716418652a0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/system-status/queueCounts.js\":\"0c6be136d58eed5e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/system-status/rejectedHelpers.js\":\"768db3320ebb8b45\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/system-status/rematerializeAction.js\":\"9fc6bbce3cc07459\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/system-status/useHysteresis.js\":\"50b49fbf8cda34be\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/ColumnHeaders.js\":\"7b30b1d8d96d1091\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/QueryUi.js\":\"bb39b6c86c8d370e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/TableLayout.js\":\"a7223a65936256d2\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/actions.js\":\"24a64c55905dc241\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/cellEdits.js\":\"66a13d619ea16387\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/childrenViews.js\":\"3575335fcddf18e3\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/columns.js\":\"56d64a42f7750acc\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/controller.js\":\"533f6df8c7fb917e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/convert.js\":\"764db4b8c50f0d35\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/dataExtension.js\":\"ba7c2f4687f3c0e8\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/index.js\":\"ab00be516ae2bb47\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/keys.js\":\"f73ca88cdf112e6f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/model.js\":\"ed8200d8ea03d2b5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/query/QueryText.js\":\"cf28951a3f9e3689\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/query/backfill.js\":\"3903ef2caea6b649\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/query/completion.js\":\"d25ba1328f93b717\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/query/format.js\":\"bfeda40e563fdd0e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/query/parse.js\":\"1ca91dca914ee9e5\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/query/queryValue.js\":\"bd77d21660195ba4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/query/registrations.js\":\"87d2361bfcefbe14\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/query/source.js\":\"a1e3eda7d37eb31e\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/registry.js\":\"c851597e7912a698\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/rowGutter.js\":\"ce90916572570ab6\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/rowVerbs.js\":\"63292381030e44cf\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/schema.js\":\"58849450879472e4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/tables/sort.js\":\"f261fbd4a494da4a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/theme-toggle/effect.js\":\"e328b9267674e60a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/theme-toggle/index.js\":\"71510e784e784b1c\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/theme-toggle/theme.js\":\"61a514474dc49b03\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/todo/actions.js\":\"9f2f430cc92941b4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/todo/dataExtension.js\":\"e03465574df723ab\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/todo/index.js\":\"d57a2f3f9e31035a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/todo/schema.js\":\"e5e4c971452bea76\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/touch-selection/TouchSelectionLayer.js\":\"b3c6a39f5a4dd1c0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/touch-selection/actions.js\":\"4cf92424333b2d6b\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/touch-selection/defaultItems.js\":\"01c094c20bd70004\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/touch-selection/facet.js\":\"9beac903193034bd\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/touch-selection/holdRecognizer.js\":\"860f88cb0aa24f95\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/touch-selection/index.js\":\"00acf15d3735f1ed\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/update-indicator/UpdateIndicator.js\":\"576eeb61b697cc8f\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/update-indicator/index.js\":\"4490b237e780c616\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/update-indicator/loadTimes.js\":\"fd346fe62322b544\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/video-player/VideoNotesRenderer.js\":\"3cbbaa9e41d7960a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/video-player/VideoPlayerRenderer.js\":\"3b5495d17e9c4b5a\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/video-player/VideoTimeStamp.js\":\"4792593b24115aec\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/video-player/actions.js\":\"b24b2da30ae41fa0\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/video-player/index.js\":\"4c0c36b2944acaa9\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/video-player/markdown.js\":\"624ceeaf5b293739\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/video-player/notes.js\":\"8f210fee860f3544\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/video-player/registry.js\":\"ead7788463cd9750\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/video-player/remark-timestamps.js\":\"49cc6538c0cb1c60\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/video-player/view.js\":\"8617a87b2f0f6478\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/vim-link-hints/LinkHints.js\":\"29887c60e3937f80\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/vim-link-hints/index.js\":\"a25395903f83b7fc\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/vim-link-hints/model.js\":\"e2b8e2d3d0e57ed1\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/vim-link-hints/settings.js\":\"dfe47d9630e7dbbf\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/vim-normal-mode/actions.js\":\"4f87034ec2997d48\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/vim-normal-mode/index.js\":\"9e54d28fe41208ef\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/vim-normal-mode/interactions.js\":\"fe000339657737c4\",\"/knowledge-medium/pr-preview/pr-1956/src/plugins/workspace-header/index.js\":\"f432a4174e5f5afb\",\"/knowledge-medium/pr-preview/pr-1956/src/registerServiceWorker.js\":\"c6a3302ba150431b\",\"/knowledge-medium/pr-preview/pr-1956/src/requestPersistentStorage.js\":\"a30d5e0ef294b7ab\",\"/knowledge-medium/pr-preview/pr-1956/src/services/authRequestDeadline.js\":\"5766d184dadf0059\",\"/knowledge-medium/pr-preview/pr-1956/src/services/authStorage.js\":\"00a89dfc16c3a5a7\",\"/knowledge-medium/pr-preview/pr-1956/src/services/powersync.js\":\"183126dd176703d9\",\"/knowledge-medium/pr-preview/pr-1956/src/services/supabase.js\":\"5abdc1277e840785\",\"/knowledge-medium/pr-preview/pr-1956/src/services/uploadErrorClassifier.js\":\"e59e45b4431434e6\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/ActiveContexts.js\":\"01e606fda6e145e8\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/HotkeyReconciler.js\":\"0b80bb7781e21648\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/WipeLocalDataDialog.js\":\"34cde21cc2c6e1eb\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/actionDispatch.js\":\"6b83abf85c992838\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/actionKeyHints.js\":\"a288ae1685b6841c\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/actionRefItems.js\":\"99679f5c39a8e934\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/applyKeybindingOverrides.js\":\"e398474785ba0d84\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/blockActions.js\":\"e336e8711218f68c\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/blockMergeGesture.js\":\"d4057b7a0742dbf4\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/canonicalizeChord.js\":\"f9fa44383724a646\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/defaultContexts.js\":\"16ec243b7a524b9f\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/defaultShortcuts.js\":\"4336272e58e257ad\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/effectiveActions.js\":\"7d908a936f80ff6f\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/formatChord.js\":\"2964b9ad812390f7\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/gestureAction.js\":\"e36a85218cccb593\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/gestureBinding.js\":\"799291a380e19026\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/holdRegistry.js\":\"3d272349da6ef013\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/keybindingConflicts.js\":\"5cbfa90821bd56f1\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/keybindingOverrides.js\":\"3ed6ea3de287c9bd\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/pointerAction.js\":\"03c566546280ab4d\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/resolve.js\":\"b23db7c0540ab420\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/runAction.js\":\"544bd79b2fa9b7ec\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/sequenceMatcher.js\":\"15e73f78c9457c94\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/types.js\":\"2d9be03a5436ed1c\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/useActionContext.js\":\"cb8b051c9ce8be4c\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/useActionDiscovery.js\":\"081735cef0a6d041\",\"/knowledge-medium/pr-preview/pr-1956/src/shortcuts/utils.js\":\"e1691619a99fe04a\",\"/knowledge-medium/pr-preview/pr-1956/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1956/src/sw/bootStore.js\":\"60773facab524b1b\",\"/knowledge-medium/pr-preview/pr-1956/src/sw/previewDatabases.js\":\"574c27cfe63ce640\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/byteTransform.js\":\"ff63f349d745ea59\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/attachmentCleaner.js\":\"736401c7e2b50352\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/bundle/attachmentParts.js\":\"d245db6a2f96e4da\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/bundle/bundleParts.js\":\"07e1670b6c654e3d\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/bundle/bundleRecord.js\":\"b50ae6a0cd5a4e4c\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/bundle/manifest.js\":\"912ef15ebc5f4a8d\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/bundle/takeBundle.js\":\"643ee7ae211c93ee\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/bundle/verifyBundle.js\":\"4ce9de52cb920e83\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/cleaningStage.js\":\"5207bbb01fa784fb\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/conversionKey.js\":\"ed27645bffe650fe\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/conversionServer.js\":\"699447ed9372d821\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/flip.js\":\"a5fa228ac5991585\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/flipAttempts.js\":\"5fcd0b33668464f8\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/pages.js\":\"c8980d743899bdea\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/preflight.js\":\"1d22543775d10e82\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/reseal.js\":\"ab819d98063a73c9\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/runConversion.js\":\"15c237f1b6a74f59\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/runLock.js\":\"3b405e7e5bc0f677\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/sealing.js\":\"f4300afffd01be77\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/sealingStage.js\":\"9fd614a81304fc38\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/stage.js\":\"05c0bc543e0ba7ee\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/conversion/verifyReseal.js\":\"78cae45376d7b325\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/crypto/aad.js\":\"018db4599fbaaae1\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/crypto/aead.js\":\"9c26d63e1f099df4\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/crypto/base32.js\":\"064bd8eeb898d8c8\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/crypto/base64url.js\":\"1788568c3d4681ba\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/crypto/binaryEnvelope.js\":\"41b260f28852235e\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/crypto/byteAead.js\":\"39ed0976f7b5cb42\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/crypto/canary.js\":\"c90fe17ba2ab9c20\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/crypto/contentHash.js\":\"65bf0026431b93bc\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/crypto/contentKey.js\":\"09a43d7fcfa01cf3\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/crypto/derivedIdNamespace.js\":\"792c12c39d9802f3\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/crypto/envelope.js\":\"eb3d67a69d33d884\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/crypto/hex.js\":\"a11427d27bde1c5d\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/crypto/sha256Hex.js\":\"a0f36886f280a968\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/crypto/workspaceKey.js\":\"dcf761b307d7ca43\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/keys/conversionState.js\":\"a1175e9f67ddebf4\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/keys/flows/createEncryptedWorkspace.js\":\"7ab3cb5582013533\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/keys/flows/pastedKey.js\":\"99c6199167dd2a52\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"2a86207c244b0c5c\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/keys/flows/upgradeWorkspacePin.js\":\"1547ad22f6331a12\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/keys/keyStore.js\":\"dddcda6cb19ea1cc\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/keys/mintWorkspaceKey.js\":\"c65f31e86dbdce17\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/keys/modePin.js\":\"8e3e79750993321c\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/keys/openWorkspaceKeys.js\":\"b9e6f946d8d8ce0f\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/keys/resolveWorkspaceEntry.js\":\"97d6aefbbd7018dc\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/keys/resolver.js\":\"9b4e674c7358d70f\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/keys/workspaceAccess.js\":\"39174c4446c92f26\",\"/knowledge-medium/pr-preview/pr-1956/src/sync/transform.js\":\"a16ee96c534b2953\",\"/knowledge-medium/pr-preview/pr-1956/src/themeBootDefaults.js\":\"35b6335ebf1e5216\",\"/knowledge-medium/pr-preview/pr-1956/src/types.js\":\"752b08c8c03f3340\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/ClientLocalSettings.js\":\"4d8f034f2bbab7da\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/abortableSleep.js\":\"5ea4fe92fd2167fc\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/array.js\":\"9e60edb384d4de27\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/backlinkAutocomplete.js\":\"56482420256bb3cf\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/blockCrumbs.js\":\"d5dd6a04692c1fab\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/blockrefAutocomplete.js\":\"db5f74730cce2296\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/cadencedIdleJob.js\":\"8fd84a5d89b89ade\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/callbackSet.js\":\"3b32e770cf219c8c\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/clientId.js\":\"3be22cb6f8a87022\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/codemirror.js\":\"9b39930c8a43321d\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/codemirrorCompletion.js\":\"6f1fb8354b06bad1\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/copy.js\":\"56630fd523f30be0\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/dailyPage.js\":\"99e7c07df01b03d3\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/dbForensics.js\":\"e3ff2fd101738eaa\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/dbForensicsHooks.js\":\"0ec2ae2ce69f6a04\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/deleteBlockThroughUi.js\":\"ce3911d02a4d7dbb\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/dialogs.js\":\"10e6e870ebfa1f1a\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/dom.js\":\"487a7b78d2980e8e\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/downloadBlob.js\":\"41b4c6b12c5e8791\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/drawnWalk.js\":\"47e435b8695f4752\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/exportSqliteDb.js\":\"432377424317c477\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/fileSystemAccess.js\":\"63fcc055f4206e1f\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/flipSlide.js\":\"f6065d57eba417b1\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/fnv1a.js\":\"9d0d8a1856a0fa31\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/formatBytes.js\":\"0483aea1540da583\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/fuzzyRank.js\":\"88fac1062246cf86\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/idbKeyedStore.js\":\"89e19d7c87ba1680\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/idleCallbackPolyfill.js\":\"c0232dfcae7bd0b0\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/keyboardAwareScroll.js\":\"c3184a24d371b4cd\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/keyboardViewport.js\":\"34cba434486e234b\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/lastWorkspace.js\":\"89b6c96a3e44b0ed\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/layoutColumns.js\":\"15226dbe2e7a633d\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/layoutSessionDom.js\":\"ed76e9403fa480db\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/layoutSessionId.js\":\"593736fdace4b899\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/linkClickGestures.js\":\"d87077cd623bd60f\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/linkTargetAutocomplete.js\":\"5483971a1debc02e\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/localDbCorruption.js\":\"7a0c695315085e03\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/localDbRecovery.js\":\"7639a06134cca78a\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/markdownParser.js\":\"d63ae380de47b7c6\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/memoize.js\":\"f525a460581e7351\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/nameFieldCommit.js\":\"aa1eb2dd7f7def71\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/nameList.js\":\"ee034451bd38fbf5\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/navigation.js\":\"fdd11f9f142d8583\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/omnilinerNamespace.js\":\"d29cde36fc6d3baa\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/opfsPageScan.js\":\"4b3bc8bbae9e54f4\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/panelClearance.js\":\"c3fb58f3359f4be2\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/panelHistory.js\":\"a77a032e6b014298\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/panelLanes.js\":\"3fb0b9f31251a2db\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/panelLayoutProjection.js\":\"cecd0428e537a751\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/panelScrollAnchor.js\":\"7829fdc070e085ae\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/panelUrlFlags.js\":\"e052bb27f7bd2689\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/platform.js\":\"30d3122ed3bd5ef7\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/pluralize.js\":\"ab1463ce73c45ec1\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/propertyCreation.js\":\"20bd76758cbf515b\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/propertyNavigation.js\":\"fc2c55218d0e1c9f\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/propertyValueContext.js\":\"e1c9e023d1afbab5\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/react.js\":\"8fd87bb90158c2aa\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/relativeDate.js\":\"4d2d9bbe4a287526\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/relativeTime.js\":\"8b9c0ea191320243\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/renderScope.js\":\"77be8eca8ce74f1e\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/resolvedThenable.js\":\"6e011dee17a37c72\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/routing.js\":\"817e88c795b924b9\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/safeMode.js\":\"95650eda3135bac6\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/scheduleIdle.js\":\"5141d294a3eec58e\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/screenWakeLock.js\":\"ebd9c90840be5b58\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/selection.js\":\"fee5159bd30461d0\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/softKeyboardGrab.js\":\"dc52b3353e2fddba\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/startupTimeline.js\":\"ae0e7d524f968c70\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/state.js\":\"7d0f78651d43245f\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/string.js\":\"59ceacb1a19baaa2\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/surfaceZoom.js\":\"3efd0569746fb68f\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/time.js\":\"2a75f6c207bc0aa4\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/toast.js\":\"80b75bb35b832a4c\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/toggleStore.js\":\"0900c95072923314\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/untilStopped.js\":\"542f02efebb07bfc\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/userActivity.js\":\"10684331911ce07d\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/viewTransition.js\":\"8076e85e99bd51f0\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/viewport.js\":\"86d9397022237a0d\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/webLock.js\":\"2fe3b9a176b1ff57\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/workspaceRecovery.js\":\"002d929eddf2f805\",\"/knowledge-medium/pr-preview/pr-1956/src/utils/workspaceSnapshotStore.js\":\"b42d3b6f2d40ce8a\",\"/knowledge-medium/pr-preview/pr-1956/src/vendor/react-compiler-runtime.js\":\"9c453cbf9fa9da93\",\"/knowledge-medium/pr-preview/pr-1956/src/vendor/react-dom-client.js\":\"0e6fc34e7f3b232a\",\"/knowledge-medium/pr-preview/pr-1956/src/vendor/react-dom-server-edge.js\":\"0f8d79237c22385a\",\"/knowledge-medium/pr-preview/pr-1956/src/vendor/react-dom-server.js\":\"b156bfe49a1014c2\",\"/knowledge-medium/pr-preview/pr-1956/src/vendor/react-dom-static-edge.js\":\"c9313a9716afd310\",\"/knowledge-medium/pr-preview/pr-1956/src/vendor/react-dom-static.js\":\"a2eb7ac86a6b80cd\",\"/knowledge-medium/pr-preview/pr-1956/src/vendor/react-dom-test-utils.js\":\"bc80af816502a2be\",\"/knowledge-medium/pr-preview/pr-1956/src/vendor/react-dom.js\":\"de05febaa1c0feb7\",\"/knowledge-medium/pr-preview/pr-1956/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1956/src/vendor/react-jsx-runtime.js\":\"3c80c2d35876f471\",\"/knowledge-medium/pr-preview/pr-1956/src/vendor/react.js\":\"98574f36e161147f\",\"/knowledge-medium/pr-preview/pr-1956/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1956/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1956/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

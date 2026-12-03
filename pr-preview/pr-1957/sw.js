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
		buildId: "a9d13de8ff4f-ab2db16e",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1957/\":\"7eb0590114c8c0a2\",\"/knowledge-medium/pr-preview/pr-1957/index.html\":\"7eb0590114c8c0a2\",\"/knowledge-medium/pr-preview/pr-1957/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1957/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1957/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1957/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1957/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1957/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1957/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1957/assets/FacadeVFS-CTfnlmYS.js\":\"505ab861983234aa\",\"/knowledge-medium/pr-preview/pr-1957/assets/OPFSCoopSyncVFS-kl7OGMK3.js\":\"652a91eab3e971ae\",\"/knowledge-medium/pr-preview/pr-1957/assets/OPFSWriteAheadVFS-BpQhaFRJ.js\":\"26ad44e3f5801eca\",\"/knowledge-medium/pr-preview/pr-1957/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1957/assets/wa-sqlite-CpNLeBCO.js\":\"2616cc173902f589\",\"/knowledge-medium/pr-preview/pr-1957/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1957/assets/wa-sqlite-async-BfQ-i0bm.js\":\"6d6b67b052f92d12\",\"/knowledge-medium/pr-preview/pr-1957/assets/worker-Dp9uI7vF.js\":\"c83de5966998128a\",\"/knowledge-medium/pr-preview/pr-1957/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1957/chunks/app-BWO7kX02.js\":\"aa332050e3604872\",\"/knowledge-medium/pr-preview/pr-1957/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1957/index.js\":\"8cdf382dd4bbbda7\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1957/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1957/assets/AccessHandlePoolVFS-JMmFmWXK.js\":\"69b736e4656980a5\",\"/knowledge-medium/pr-preview/pr-1957/assets/IDBBatchAtomicVFS-CMgcTAXN.js\":\"19322577dd8f8fc2\",\"/knowledge-medium/pr-preview/pr-1957/assets/MemoryVFS-CRMYSMGh.js\":\"63a660b1678c59ab\",\"/knowledge-medium/pr-preview/pr-1957/assets/SimpleOpfsFileSystem-KjNZExMf.js\":\"8575fce7a4e4f020\",\"/knowledge-medium/pr-preview/pr-1957/assets/mc-wa-sqlite-Bnn7Zxpj.js\":\"ede9685fb7f4aa84\",\"/knowledge-medium/pr-preview/pr-1957/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1957/assets/mc-wa-sqlite-async-D3ZrRVdc.js\":\"1fff9443f814667f\",\"/knowledge-medium/pr-preview/pr-1957/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1957/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1957/chunks/AccessHandlePoolVFS-0Fl612lq.js\":\"37e07c426649deb1\",\"/knowledge-medium/pr-preview/pr-1957/chunks/FacadeVFS-BNPOra4w.js\":\"c47664f703939942\",\"/knowledge-medium/pr-preview/pr-1957/chunks/IDBBatchAtomicVFS-CjsDPwr3.js\":\"90d2877de2354a47\",\"/knowledge-medium/pr-preview/pr-1957/chunks/MemoryVFS-fsEh2-mC.js\":\"8e6403d5f5d4a9d3\",\"/knowledge-medium/pr-preview/pr-1957/chunks/OPFSCoopSyncVFS-CQDbdKt4.js\":\"1bcd04c0300db70d\",\"/knowledge-medium/pr-preview/pr-1957/chunks/OPFSWriteAheadVFS-D2uhi2By.js\":\"4d50129494a944ac\",\"/knowledge-medium/pr-preview/pr-1957/chunks/Preview-HSwEd5M-.js\":\"9b6d1180cc80b077\",\"/knowledge-medium/pr-preview/pr-1957/chunks/SimpleOpfsFileSystem-B6YXQZQ3.js\":\"233917c0d5ef13ea\",\"/knowledge-medium/pr-preview/pr-1957/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1957/chunks/card-0aE3tZ1D.js\":\"a4a3d06eac927723\",\"/knowledge-medium/pr-preview/pr-1957/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1957/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1957/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1957/chunks/dist-CJaDrBWr.js\":\"2f61b397730dd592\",\"/knowledge-medium/pr-preview/pr-1957/chunks/freezeExtensionImports-yn7GxCj-.js\":\"677418f4861bb14a\",\"/knowledge-medium/pr-preview/pr-1957/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1957/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1957/chunks/mc-wa-sqlite-C3GBHbA6.js\":\"9927509550d95d2b\",\"/knowledge-medium/pr-preview/pr-1957/chunks/mc-wa-sqlite-async-DofBpUOB.js\":\"6d466aacaf5475dd\",\"/knowledge-medium/pr-preview/pr-1957/chunks/react-9R9G6h2f.js\":\"0a9e431d72bd6abf\",\"/knowledge-medium/pr-preview/pr-1957/chunks/react-BZpYBrMM.js\":\"2191864b29a23f60\",\"/knowledge-medium/pr-preview/pr-1957/chunks/react-BrH7ty7E.js\":\"384224ebaa29a779\",\"/knowledge-medium/pr-preview/pr-1957/chunks/react-Cs8KkoP2.js\":\"19f575fabf0a2838\",\"/knowledge-medium/pr-preview/pr-1957/chunks/react-CtJrMaGA.js\":\"1ac3ca01b7661d64\",\"/knowledge-medium/pr-preview/pr-1957/chunks/react-D-hTVTdj.js\":\"2b63568f0dd17746\",\"/knowledge-medium/pr-preview/pr-1957/chunks/react-Dl5yGIgY.js\":\"4d071f35431b7c98\",\"/knowledge-medium/pr-preview/pr-1957/chunks/react-dom-server-legacy.browser.production-au64cxUM.js\":\"0b4b0fcd1c967919\",\"/knowledge-medium/pr-preview/pr-1957/chunks/react-dom-server.browser.production-BExF3db1.js\":\"dc554978d40d6dd0\",\"/knowledge-medium/pr-preview/pr-1957/chunks/react-dom-server.edge.production-p9OjTFSu.js\":\"a226c7e41bb91afe\",\"/knowledge-medium/pr-preview/pr-1957/chunks/react-tQZSmlbV.js\":\"e69c023639c94e08\",\"/knowledge-medium/pr-preview/pr-1957/chunks/server.browser-DwrNRIPa.js\":\"2a63b4250d3917b1\",\"/knowledge-medium/pr-preview/pr-1957/chunks/textarea-BfbnaLuM.js\":\"b31efdc4ee03e64d\",\"/knowledge-medium/pr-preview/pr-1957/chunks/ui-DzAbCn_S.js\":\"d163d741ec2dcb5e\",\"/knowledge-medium/pr-preview/pr-1957/chunks/wa-sqlite-TJFN-N7W.js\":\"e81215c5fbabf4fd\",\"/knowledge-medium/pr-preview/pr-1957/chunks/wa-sqlite-async-p9gkjIbg.js\":\"4127b96a68e59500\",\"/knowledge-medium/pr-preview/pr-1957/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1957/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1957/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1957/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1957/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1957/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1957/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1957/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1957/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1957/src/App.js\":\"ba57c48de75ff81e\",\"/knowledge-medium/pr-preview/pr-1957/src/appUpdate.js\":\"d6e5258e3606544e\",\"/knowledge-medium/pr-preview/pr-1957/src/appVersion.js\":\"803a31f4877c598a\",\"/knowledge-medium/pr-preview/pr-1957/src/bootstrap/initialLayout.js\":\"20bf58978d9c9bd3\",\"/knowledge-medium/pr-preview/pr-1957/src/bootstrap/openWorkspaceData.js\":\"907b70eccf8aa02f\",\"/knowledge-medium/pr-preview/pr-1957/src/bootstrap/resolveWorkspace.js\":\"f39c7f7667bdac18\",\"/knowledge-medium/pr-preview/pr-1957/src/bootstrap/workspaceBootstrap.js\":\"a0b06226fc3de0de\",\"/knowledge-medium/pr-preview/pr-1957/src/components/BlockComponent.js\":\"8df347de67a66dce\",\"/knowledge-medium/pr-preview/pr-1957/src/components/BlockCrumbs.js\":\"984393d93c247b11\",\"/knowledge-medium/pr-preview/pr-1957/src/components/BlockEditor.js\":\"a722410b825448f5\",\"/knowledge-medium/pr-preview/pr-1957/src/components/BlockLoadingPlaceholder.js\":\"78cff842c9065c19\",\"/knowledge-medium/pr-preview/pr-1957/src/components/BlockProperties.js\":\"bea4bb45e0c5bf16\",\"/knowledge-medium/pr-preview/pr-1957/src/components/BlockSearchPicker.js\":\"16a522641a79c86a\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ConfirmBulkDeleteDialog.js\":\"88ade25348eaf750\",\"/knowledge-medium/pr-preview/pr-1957/src/components/DividerHandle.js\":\"f28b4f6ac60eaf57\",\"/knowledge-medium/pr-preview/pr-1957/src/components/DraftEditor.js\":\"1479d992597c6077\",\"/knowledge-medium/pr-preview/pr-1957/src/components/GutterPill.js\":\"5951105de8a6380d\",\"/knowledge-medium/pr-preview/pr-1957/src/components/Header.js\":\"8bc3515be8be3140\",\"/knowledge-medium/pr-preview/pr-1957/src/components/LazyBlockComponent.js\":\"8c6680f985d986bd\",\"/knowledge-medium/pr-preview/pr-1957/src/components/Login.js\":\"e6c32227b1c85c25\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ZoomableSurface.js\":\"97ac8873ccbcf79c\",\"/knowledge-medium/pr-preview/pr-1957/src/components/editModeKeepalive.js\":\"6ac44f3603545a38\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyDisplay/PropertyDisplayScope.js\":\"99a4235eb4aa3c5b\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"5b2f957afe390795\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyEditors/RefPropertyEditor.js\":\"06178914d41baba4\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyEditors/RefTargetTypePicker.js\":\"37e2b20df4b56055\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyEditors/SelectPropertyEditor.js\":\"a79fa8d9adec524e\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyEditors/TypesPropertyEditor.js\":\"501c1ece29751781\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyEditors/defaults.js\":\"8584ed8a174d3be1\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyEditors/kernelValuePresets.js\":\"b4ac0bee0d898812\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyEditors/selectablePresets.js\":\"49b391736f1a8943\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyEditors/typesPropertyUi.js\":\"3c5aa3dda2a32945\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyPanel/AddPropertyForm.js\":\"da295da9c178d5ce\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyPanel/PropertyPicker.js\":\"3fecc65c8bd421e6\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyPanel/PropertyRow.js\":\"8e30ea0d14c37181\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyPanel/Rows.js\":\"7b14f1406d9a64e0\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyPanel/actions.js\":\"d4c8148b4fa0c5e9\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyPanel/declarationOnly.js\":\"f8c9f42a4f81f5ec\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyPanel/layout.js\":\"40fbbcb7e18ed43f\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyPanel/model.js\":\"d644b4a3abcd4e3e\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyPanel/shapeUi.js\":\"914764f80f971b3f\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyPanel/shapes.js\":\"0bcdd10549dcad98\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyPanel/usePropertyEditingActivation.js\":\"2d6fba3909bde0e1\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyPanel/visibility.js\":\"f8b1588fd8e3a9c7\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyPanelSections.js\":\"2226dea5c6e34de6\",\"/knowledge-medium/pr-preview/pr-1957/src/components/references/BlockEmbed.js\":\"1d55712a9e14ab7d\",\"/knowledge-medium/pr-preview/pr-1957/src/components/references/BlockLink.js\":\"52945e4c9354a143\",\"/knowledge-medium/pr-preview/pr-1957/src/components/references/BlockRef.js\":\"3f469a5db5dbca88\",\"/knowledge-medium/pr-preview/pr-1957/src/components/references/CompactReferenceLink.js\":\"97647dbd07f70b62\",\"/knowledge-medium/pr-preview/pr-1957/src/components/references/ReferenceLink.js\":\"fd7cf16a18b27662\",\"/knowledge-medium/pr-preview/pr-1957/src/components/references/cycleGuard.js\":\"fe137ee32c611118\",\"/knowledge-medium/pr-preview/pr-1957/src/components/references/cycleGuardContext.js\":\"914a8b6a7cf0f533\",\"/knowledge-medium/pr-preview/pr-1957/src/components/references/linkInteraction.js\":\"13324e2640fc6d2c\",\"/knowledge-medium/pr-preview/pr-1957/src/components/references/referenceLayout.js\":\"d4e5ae63bb60d00d\",\"/knowledge-medium/pr-preview/pr-1957/src/components/references/useBlockRefAncestors.js\":\"8c4fe7a84b734287\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/BlockGutter.js\":\"e908c4e49398e9d1\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/BlockInfoDialog.js\":\"8ec2c871538dfa57\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/BlockReadText.js\":\"caf085bce9f19fe5\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/BlockTypeBlockRenderer.js\":\"796bf03c88037b41\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/BulletHoverCard.js\":\"752a4ef47fd510a0\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/CodeMirrorContentRenderer.js\":\"4e9afd5d7c7c70ef\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"d23d591c6aaa4b65\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/ColumnResizeHandles.js\":\"0612be157136e120\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"13fb172672bd01e5\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/DefaultBlockRenderer.js\":\"26176af891d93566\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/LayoutRenderer.js\":\"f5742ab331977748\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/MarkdownContentRenderer.js\":\"f911aa3604346a3a\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/MissingDataRenderer.js\":\"4120f575d27b9b0d\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/PanelRenderer.js\":\"62dd8f8e3d2a805c\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/PropertySchemaBlockRenderer.js\":\"e5adede20ec0d4d6\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/TopLevelRenderer.js\":\"0eecd553b14e17a3\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/blockGutterMode.js\":\"3043e046d8d5fbfd\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/blockTitleText.js\":\"74a567f56ecf6682\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/fieldCreationKeydown.js\":\"4ade4a7de15dff91\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/layoutRootContext.js\":\"c692d0dd5a4791fa\",\"/knowledge-medium/pr-preview/pr-1957/src/components/typeChip/TypeChip.js\":\"dce71c37d418e92b\",\"/knowledge-medium/pr-preview/pr-1957/src/components/typeChip/chipStyle.js\":\"28daf1f89bcb16f5\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/anchored-floating.js\":\"49511b40411dc434\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/button.js\":\"7294227719e083d9\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/card.js\":\"aab24d4c90b186e7\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/checkbox.js\":\"5ede8f78faf7b7cb\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/collapsible.js\":\"71f21e7191c53085\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/command.js\":\"53725b906dc8b351\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/context-menu.js\":\"141ad7aec26d416a\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/dialog.js\":\"a822127d76fe679a\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/dropdown-menu.js\":\"6fb897acc19f24b5\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/floating-listbox.js\":\"848cfe701fc3010d\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/index.js\":\"e81b949c8323c8ab\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/input.js\":\"664448f54a35fddf\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/kbd.js\":\"5c458cb544205fca\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/label.js\":\"368363318d18d4ea\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/textarea.js\":\"5fc0bf6970f240d5\",\"/knowledge-medium/pr-preview/pr-1957/src/components/useEditModeYieldKeepalive.js\":\"29eee9f59d9ade95\",\"/knowledge-medium/pr-preview/pr-1957/src/components/util/BootFallback.js\":\"7b3ab57364f7308e\",\"/knowledge-medium/pr-preview/pr-1957/src/components/util/FocusedRowLazyMount.js\":\"cb122ef0fe6e5979\",\"/knowledge-medium/pr-preview/pr-1957/src/components/util/LazyViewportMount.js\":\"d5ad56b8e98990a0\",\"/knowledge-medium/pr-preview/pr-1957/src/components/util/LocalDbCorruptionFallback.js\":\"8e647c4e8519392b\",\"/knowledge-medium/pr-preview/pr-1957/src/components/util/error.js\":\"ab63c2a072d003ee\",\"/knowledge-medium/pr-preview/pr-1957/src/components/util/lazyMountRegistry.js\":\"d27b22d68c2159f6\",\"/knowledge-medium/pr-preview/pr-1957/src/components/util/suspense.js\":\"b3067e58e0c03693\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/CreateWorkspaceDialog.js\":\"eb7ede1683585399\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/PendingInvitations.js\":\"d6e51a3d4f15e954\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/SyncProgress.js\":\"e3e645f7c9b24a24\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/UnlockProgress.js\":\"a42aa58f3a4af510\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/WorkspaceKeyGate.js\":\"dfa496de96ace6d7\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/WorkspaceSettingsDialog.js\":\"65713524a36f7fa0\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/WorkspaceSwitcher.js\":\"ec4759860f7f7593\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/WorkspaceSyncGate.js\":\"ef5706ba9e0700f0\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/conversion/ConversionFlow.js\":\"a5e7fb10bb5044af\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/conversion/ConversionFlowHost.js\":\"5e355ebb15da3e48\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/conversion/EncryptionSection.js\":\"41d3d9ee6c93ca6a\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/conversion/attachmentPrompts.js\":\"5d26afbf282fa93a\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/conversion/bundleFolderPrompts.js\":\"43a6cb36fae01d15\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/conversion/conversionFlowDeps.js\":\"f56d13ac20252c63\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/conversion/conversionFlowStore.js\":\"84380725f6cbad95\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/conversion/flowUi.js\":\"e8d5580150275c95\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/conversion/useConversionRun.js\":\"2661d7c8f08539ea\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/keyUi.js\":\"aa183a8ed5e5d39d\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/useCloseOnKeyLoss.js\":\"2f8c5e6136083717\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/useCloseOnServerE2ee.js\":\"36a56bb4c9da82ea\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/workspaceUnlocked.js\":\"bb93a155d4ddc99c\",\"/knowledge-medium/pr-preview/pr-1957/src/context/backgroundSubtree.js\":\"5801c03e1a87dc9c\",\"/knowledge-medium/pr-preview/pr-1957/src/context/block.js\":\"7ff4e4be4edd3a8f\",\"/knowledge-medium/pr-preview/pr-1957/src/context/layoutWsContext.js\":\"81edee695c54fa5b\",\"/knowledge-medium/pr-preview/pr-1957/src/context/propertyDisplay.js\":\"8a0fc43f304a7596\",\"/knowledge-medium/pr-preview/pr-1957/src/context/repo.js\":\"a66f7ed2c655e155\",\"/knowledge-medium/pr-preview/pr-1957/src/data/aliasClaim.js\":\"ee6ba3c9760d7908\",\"/knowledge-medium/pr-preview/pr-1957/src/data/aliasSeatNamespace.js\":\"949f473531a55a38\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/blockData.js\":\"1aa19ae4af24e670\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/blockType.js\":\"ec635ce1940a336f\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/changeScope.js\":\"bb421c0975aa4f88\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/codecs.js\":\"ec67b6e5ff742a6d\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/derivedData.js\":\"12475239f70bd3cb\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/errors.js\":\"a6dbec15975affbe\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/events.js\":\"58e903f547eb31ce\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/handle.js\":\"f8af4c34487a467e\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/index.js\":\"aa2575147a873406\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/mutator.js\":\"eaeba00d4f6ef344\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/processor.js\":\"a47b55ca49d8e268\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/propertySchema.js\":\"0260aca96e8c7a91\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/query.js\":\"02b90af8ed4b932f\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/sameTxProcessor.js\":\"0e6f0f9e780cedb0\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/schema.js\":\"f8af4c34487a467e\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/tx.js\":\"f8af4c34487a467e\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/typedBlockQuery.js\":\"08c857d25990ca0a\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/user.js\":\"5fa6a564f4933f2a\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/valuePresetCore.js\":\"e8f55b85bf37830e\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/valuePresets.js\":\"9a2fb8158b125fbe\",\"/knowledge-medium/pr-preview/pr-1957/src/data/attachmentCleanerIOVerb.js\":\"26d97d5a639b5ac7\",\"/knowledge-medium/pr-preview/pr-1957/src/data/block.js\":\"a0c96a73378cab40\",\"/knowledge-medium/pr-preview/pr-1957/src/data/blockCache.js\":\"866cf6f41a62f892\",\"/knowledge-medium/pr-preview/pr-1957/src/data/blockId.js\":\"23b40e7efcb5c521\",\"/knowledge-medium/pr-preview/pr-1957/src/data/blockLiveness.js\":\"2a3d086e12d13183\",\"/knowledge-medium/pr-preview/pr-1957/src/data/blockMerge.js\":\"e6f922973231f874\",\"/knowledge-medium/pr-preview/pr-1957/src/data/blockSchema.js\":\"1c4bf6c427f94e84\",\"/knowledge-medium/pr-preview/pr-1957/src/data/blockTypeLookup.js\":\"bd55ac93526efcb9\",\"/knowledge-medium/pr-preview/pr-1957/src/data/blockTypes.js\":\"1da35782db238414\",\"/knowledge-medium/pr-preview/pr-1957/src/data/childrenView.js\":\"a56f093891e5b7ac\",\"/knowledge-medium/pr-preview/pr-1957/src/data/clientContext.js\":\"4603ce96ae2eddb7\",\"/knowledge-medium/pr-preview/pr-1957/src/data/dbFileSiblings.js\":\"bd8c325c97008dd6\",\"/knowledge-medium/pr-preview/pr-1957/src/data/definitionSeeds.js\":\"3f4718b198cf773c\",\"/knowledge-medium/pr-preview/pr-1957/src/data/derivedIds.js\":\"5ad08ec0795d0994\",\"/knowledge-medium/pr-preview/pr-1957/src/data/drawnSubtree.js\":\"12de417ff492c472\",\"/knowledge-medium/pr-preview/pr-1957/src/data/facetBridge.js\":\"79421cba7b6c1784\",\"/knowledge-medium/pr-preview/pr-1957/src/data/facets.js\":\"d8ef4073d6e812a5\",\"/knowledge-medium/pr-preview/pr-1957/src/data/globalState.js\":\"49d10955ef5dd754\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/aliasClaimRederiveProcessor.js\":\"d28f7150d13eb935\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/ancestorBatch.js\":\"f57bebf572b11beb\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/blockTypeTypeifyProcessor.js\":\"97bfe5b2c36c504e\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/clientSchema.js\":\"da7f73df90476642\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/commitPipeline.js\":\"7a5e14157e0053fc\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/devAssertions.js\":\"1b9d67cfda57a0e7\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/firstSync.js\":\"b02f21408ca35d32\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/freshInitialLoad.js\":\"1d1cc3622d341c6a\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/graphBackfillClaim.js\":\"a8229a8ab4934413\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/handleStore.js\":\"348dc0f230ec632d\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/idleMarkerJobs.js\":\"8418ad66f53343d3\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/initialDownload.js\":\"d1c8aad45b6d2845\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/initializeClientDatabase.js\":\"f05f5520f59da2f1\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/jsonCanonical.js\":\"c721763936e166d9\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/kernelInvalidation.js\":\"61a864b52decc361\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/kernelProcessors.js\":\"8853d30c264de767\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/kernelQueries.js\":\"a1de092e4dce0970\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/mergeTypeMembershipProcessor.js\":\"5bfd9da77120f1f1\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/normalizeReferencesProcessor.js\":\"e2df4c3b0817368a\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/poolInstrumentation.js\":\"364a48c604e5c5ce\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/processorRunner.js\":\"30d9ffeba0c2083f\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/propertyCellBackfill.js\":\"b03da8d5347abb1a\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/propertyChildMint.js\":\"b3abf056bad118a0\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/propertyChildrenProcessor.js\":\"623735340eb36f63\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/propertyDefinitionChangeProcessor.js\":\"53a02003969030f2\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/propertyDefinitionSynthesis.js\":\"dfbe5f8ba054ab63\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/propertyKeyScan.js\":\"f4df4ee22d5340ce\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/propertySchemaResolution.js\":\"43fee625e8ba7775\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/propertyValueEdits.js\":\"c3f89c0e61e6914b\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/raiseProtocol.js\":\"86609c9e84835ce9\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/readBatch.js\":\"a42a418bdf7ffdfd\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/readerCatchUp.js\":\"aafd62585cb500ae\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/refProjection.js\":\"117288723a6148c3\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/referenceTargetLookups.js\":\"ae14a37e45dcee8b\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/referenceTargetProcessor.js\":\"d2ab30fce6c33aad\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/replayMerge.js\":\"21f0958ac41d9299\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/sqlBinds.js\":\"e59109ee2c76b73d\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"507ce6af955e4079\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/syncObserver/arrivalProcessors.js\":\"bb27ab4e1b1e1f93\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/syncObserver/invalidate.js\":\"727f499355c9f228\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/syncObserver/materialize.js\":\"a399e4b77cf7c9d8\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/syncObserver/observer.js\":\"2b6cd358322ea287\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/syncObserver/reconcile.js\":\"e7a24d44229cc9d9\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/timingMetrics.js\":\"42d5f474cfc69149\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/treeQueries.js\":\"32eda918c6a9c24c\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/txEngine.js\":\"079c1c386756179a\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/txSnapshots.js\":\"f2c8d2ce619ff884\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/typedBlockQuery.js\":\"9ff833c96f13b59a\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/undoManager.js\":\"ab64a9203779a701\",\"/knowledge-medium/pr-preview/pr-1957/src/data/invalidation.js\":\"c0b7619d726b23c0\",\"/knowledge-medium/pr-preview/pr-1957/src/data/kernelDataExtension.js\":\"9832ecbb0b387a21\",\"/knowledge-medium/pr-preview/pr-1957/src/data/kernelPage.js\":\"94994fe9cb1a04b8\",\"/knowledge-medium/pr-preview/pr-1957/src/data/kernelValuePresetCores.js\":\"b869a6412edff02c\",\"/knowledge-medium/pr-preview/pr-1957/src/data/localDbCorruptionSignal.js\":\"74891a35645505b1\",\"/knowledge-medium/pr-preview/pr-1957/src/data/localDbStorage.js\":\"1db0b1ca91d8b518\",\"/knowledge-medium/pr-preview/pr-1957/src/data/localDbVfs.js\":\"b697c9a96fe87c9b\",\"/knowledge-medium/pr-preview/pr-1957/src/data/localSchema.js\":\"3ff53a417139ab6e\",\"/knowledge-medium/pr-preview/pr-1957/src/data/maintenance.js\":\"b1d7c9c07f4559f5\",\"/knowledge-medium/pr-preview/pr-1957/src/data/mergeProperties.js\":\"1c57e5cb54418a3f\",\"/knowledge-medium/pr-preview/pr-1957/src/data/metricsConsoleHook.js\":\"cb5c4b2d0394d081\",\"/knowledge-medium/pr-preview/pr-1957/src/data/migrationsPage.js\":\"05f3e744ad48196f\",\"/knowledge-medium/pr-preview/pr-1957/src/data/mutators.js\":\"e31060aea322c13c\",\"/knowledge-medium/pr-preview/pr-1957/src/data/orderKey.js\":\"f7947fabab238830\",\"/knowledge-medium/pr-preview/pr-1957/src/data/orderKeyPlacement.js\":\"7e2b340c0fcb9d0c\",\"/knowledge-medium/pr-preview/pr-1957/src/data/outlineSurface.js\":\"051b616cc5c4b823\",\"/knowledge-medium/pr-preview/pr-1957/src/data/pendingEditorContent.js\":\"4bfee72a7bad93a6\",\"/knowledge-medium/pr-preview/pr-1957/src/data/pendingUploadsSql.js\":\"056058ab2d5f31c8\",\"/knowledge-medium/pr-preview/pr-1957/src/data/pluginStateExtensions.js\":\"6dbbb2c16865a7cf\",\"/knowledge-medium/pr-preview/pr-1957/src/data/powerSyncLogger.js\":\"d615365fe6b71dac\",\"/knowledge-medium/pr-preview/pr-1957/src/data/projectorRuntime.js\":\"c104c2e1b6634dc4\",\"/knowledge-medium/pr-preview/pr-1957/src/data/properties.js\":\"2d73321daffd8e32\",\"/knowledge-medium/pr-preview/pr-1957/src/data/propertiesPage.js\":\"00ce2f2f0d819323\",\"/knowledge-medium/pr-preview/pr-1957/src/data/propertyChildren.js\":\"a6d80a3f93082372\",\"/knowledge-medium/pr-preview/pr-1957/src/data/propertyDefinitionFanout.js\":\"deccea1724457655\",\"/knowledge-medium/pr-preview/pr-1957/src/data/propertyDefinitionMetadata.js\":\"1d499da7a270bb21\",\"/knowledge-medium/pr-preview/pr-1957/src/data/propertyDefinitionRegistry.js\":\"7859069f94b5fcb6\",\"/knowledge-medium/pr-preview/pr-1957/src/data/propertyDisplayMode.js\":\"161ddeb933407ff7\",\"/knowledge-medium/pr-preview/pr-1957/src/data/propertyRowCreation.js\":\"93b4a0206c18c44a\",\"/knowledge-medium/pr-preview/pr-1957/src/data/propertySchemaCreation.js\":\"37b21ea12431ebdd\",\"/knowledge-medium/pr-preview/pr-1957/src/data/propertySeeds.js\":\"4c8fab1b490dcbbd\",\"/knowledge-medium/pr-preview/pr-1957/src/data/recentsPage.js\":\"4cbd84f6bb05b044\",\"/knowledge-medium/pr-preview/pr-1957/src/data/refTargetComparableProperty.js\":\"540d75786a5a05d2\",\"/knowledge-medium/pr-preview/pr-1957/src/data/referenceBlock.js\":\"ca8eabf501b59e86\",\"/knowledge-medium/pr-preview/pr-1957/src/data/rejectedUploads.js\":\"e0a5d5dc19b01bdf\",\"/knowledge-medium/pr-preview/pr-1957/src/data/releasePowerSyncConnection.js\":\"26374c17048f3f83\",\"/knowledge-medium/pr-preview/pr-1957/src/data/repo.js\":\"53d58ba2278f4e41\",\"/knowledge-medium/pr-preview/pr-1957/src/data/repoProvider.js\":\"9d67b69ab4115e3d\",\"/knowledge-medium/pr-preview/pr-1957/src/data/rowProperty.js\":\"07643eab7a854074\",\"/knowledge-medium/pr-preview/pr-1957/src/data/searchFilter.js\":\"4ce47d03fb085c0b\",\"/knowledge-medium/pr-preview/pr-1957/src/data/seedIdentityLedger.js\":\"5258b53c11dd2357\",\"/knowledge-medium/pr-preview/pr-1957/src/data/stateBlocks.js\":\"dc21eadd7ec47f0e\",\"/knowledge-medium/pr-preview/pr-1957/src/data/structuralEditPolicy.js\":\"1760f15617befe74\",\"/knowledge-medium/pr-preview/pr-1957/src/data/structuralInsert.js\":\"52230990e236e144\",\"/knowledge-medium/pr-preview/pr-1957/src/data/subtreeDelete.js\":\"a9b433c26e7fe80e\",\"/knowledge-medium/pr-preview/pr-1957/src/data/syncStreamLock.js\":\"ce16634262dc1f5b\",\"/knowledge-medium/pr-preview/pr-1957/src/data/syncedTableSqlRecognizer.js\":\"f12c2d4989bfb7f6\",\"/knowledge-medium/pr-preview/pr-1957/src/data/syncedTableWriteGuard.js\":\"a1d54aa8c3807e63\",\"/knowledge-medium/pr-preview/pr-1957/src/data/targets.js\":\"036435e417add3af\",\"/knowledge-medium/pr-preview/pr-1957/src/data/typeColors.js\":\"f2309e3779f7f27a\",\"/knowledge-medium/pr-preview/pr-1957/src/data/typeDefinitionMetadata.js\":\"d8ea3e9f05dd187d\",\"/knowledge-medium/pr-preview/pr-1957/src/data/typeDefinitionRegistry.js\":\"845c7c14dd404ea0\",\"/knowledge-medium/pr-preview/pr-1957/src/data/typeExtraction.js\":\"ce7e13282ea64a03\",\"/knowledge-medium/pr-preview/pr-1957/src/data/typeInitialValues.js\":\"a134a5a30b166845\",\"/knowledge-medium/pr-preview/pr-1957/src/data/typePropertyGroups.js\":\"01063d9585b7358f\",\"/knowledge-medium/pr-preview/pr-1957/src/data/typeSeeds.js\":\"5db36e0bd98e6733\",\"/knowledge-medium/pr-preview/pr-1957/src/data/typeTagger.js\":\"c4808afeda84012e\",\"/knowledge-medium/pr-preview/pr-1957/src/data/typedRecords.js\":\"91829a61735e67cd\",\"/knowledge-medium/pr-preview/pr-1957/src/data/typesPage.js\":\"d7d6107b14cc6b42\",\"/knowledge-medium/pr-preview/pr-1957/src/data/userPrefs.js\":\"61f560a5600d707b\",\"/knowledge-medium/pr-preview/pr-1957/src/data/userSchemasService.js\":\"d4bc3bb20115200d\",\"/knowledge-medium/pr-preview/pr-1957/src/data/userTypesService.js\":\"19ad62c297071683\",\"/knowledge-medium/pr-preview/pr-1957/src/data/valuePresetRegistry.js\":\"c50e18241df4b606\",\"/knowledge-medium/pr-preview/pr-1957/src/data/visibleChildren.js\":\"c9724961ae0bc8c3\",\"/knowledge-medium/pr-preview/pr-1957/src/data/workspaceConversion.js\":\"9c6c422089f00e5c\",\"/knowledge-medium/pr-preview/pr-1957/src/data/workspaceFirstSync.js\":\"c17a3361d8a5b7b6\",\"/knowledge-medium/pr-preview/pr-1957/src/data/workspaceIdNamespace.js\":\"2192bb8f8a937dcb\",\"/knowledge-medium/pr-preview/pr-1957/src/data/workspaceSchema.js\":\"a665521807ed67f0\",\"/knowledge-medium/pr-preview/pr-1957/src/data/workspaces.js\":\"eeba2187847fe380\",\"/knowledge-medium/pr-preview/pr-1957/src/data/writeAheadLog.js\":\"0a49b281b85f9e8c\",\"/knowledge-medium/pr-preview/pr-1957/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1957/src/editor/BlockPasteShellDecorator.js\":\"b31141d3aecad8b1\",\"/knowledge-medium/pr-preview/pr-1957/src/editor/atTrigger.js\":\"7d3a7badcb49d574\",\"/knowledge-medium/pr-preview/pr-1957/src/editor/autocomplete.js\":\"48a7fded2230e798\",\"/knowledge-medium/pr-preview/pr-1957/src/editor/codeMirrorExtensions.js\":\"d5b456dcca274cc6\",\"/knowledge-medium/pr-preview/pr-1957/src/editor/contentFlush.js\":\"1ce6508a0322d259\",\"/knowledge-medium/pr-preview/pr-1957/src/editor/defaultInteractions.js\":\"7c4957d5e6c86c5c\",\"/knowledge-medium/pr-preview/pr-1957/src/editor/editSettleSignal.js\":\"0504a7f4e1d7282f\",\"/knowledge-medium/pr-preview/pr-1957/src/editor/insertImage.js\":\"9e9506b660035570\",\"/knowledge-medium/pr-preview/pr-1957/src/editor/referenceCompletionRange.js\":\"8efef7f289f57204\",\"/knowledge-medium/pr-preview/pr-1957/src/editor/referenceTargetTypes.js\":\"2a0ab1236cefc82d\",\"/knowledge-medium/pr-preview/pr-1957/src/editor/syntaxContext.js\":\"4c2a80df8ba60aa2\",\"/knowledge-medium/pr-preview/pr-1957/src/editor/triggerMatch.js\":\"9a679c2590ae859c\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/AppRuntimeProvider.js\":\"91600aaf35094f42\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/BlockFocusShellDecorator.js\":\"9da571b4f454878b\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/ExtensionRenderBoundary.js\":\"3d4d9e14e082d3a2\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/PanelContentRecovery.js\":\"448b487528908bb5\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/apiCatalog.js\":\"589e6b55d1204d11\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/appRuntimeController.js\":\"36848c8e8263813c\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/approveExtensionHere.js\":\"11e0e1404bd1ce34\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/armedCutAppMount.js\":\"2e401157a57ede36\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/batchableKeyedStore.js\":\"c5a10487e1fd1ccd\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/blockInteraction.js\":\"893208ecece5fd6e\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/blockSelectionAction.js\":\"233b7470190c410f\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/buildApprovalRecord.js\":\"905c67f4e106b805\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/compileExtensionModule.js\":\"2b74ecf7636c4305\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/compiledModuleCache.js\":\"46e61c14fff13476\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/continuousGestures.js\":\"d380d02c29ca8f7a\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/core.js\":\"9cbea4a655a2e516\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/defaultRenderers.js\":\"acd4d998a437800e\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/definitionFanoutAppMount.js\":\"593a9cb6d545ef24\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/dialogAppMount.js\":\"1fc09700e5ab3b54\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/dynamicExtensionSeeds.js\":\"41547174c7f987a9\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/dynamicExtensions.js\":\"0b9c57cc97faec0f\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/exampleExtensions.js\":\"1c75e014ecedcc62\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/extensionApprovalStatus.js\":\"11d7e6d3f7bce596\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/extensionImportPolicy.js\":\"994f7c7696a082a1\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/extensionLoadErrorToast.js\":\"0507505ecef0909f\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/extensionLoadErrors.js\":\"fbf0aa36aa8ac3ac\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/extensionLookup.js\":\"3e3131459e5932cf\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/extensionToggles.js\":\"025f0d8f79e303e9\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/extensionUtilitiesCss.js\":\"4824494a63aed177\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/kernelPageDeletionGuard.js\":\"13da4abf932bc26c\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/liveRuntime.js\":\"9fa78e7c45550916\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/normalizeExtensionSource.js\":\"fc6dc62478d19b99\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/openExtensionsSettings.js\":\"652037d1552fa909\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/overridesCache.js\":\"92b5dfa306641db3\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/pluginIds.js\":\"8107e9241b063094\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/processorRejectionToast.js\":\"38118e32c8247404\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/runtimeActions.js\":\"25dd0950937963a8\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/runtimeContext.js\":\"1179463b2c090a4a\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/staticAppExtensions.js\":\"e08307a63b87d98c\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/staticDataExtensions.js\":\"1343a1c16dbb53cb\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/toastAppMount.js\":\"80bdd35cb89e2c5c\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/transpileExtension.js\":\"3fc4b57ef83440bb\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/useOverrides.js\":\"6567beb08148bffd\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/useShortcutSurfaceActivations.js\":\"26f7ceb0ebce4177\",\"/knowledge-medium/pr-preview/pr-1957/src/facets/discoverToggleTree.js\":\"95d952698a7d3214\",\"/knowledge-medium/pr-preview/pr-1957/src/facets/facet.js\":\"e336b7d2dc804fd8\",\"/knowledge-medium/pr-preview/pr-1957/src/facets/resolveAppRuntime.js\":\"ca4cffb73c50cec5\",\"/knowledge-medium/pr-preview/pr-1957/src/facets/runtimeEvents.js\":\"c6eb996e7d7291e4\",\"/knowledge-medium/pr-preview/pr-1957/src/facets/togglable.js\":\"9da66634214c5f46\",\"/knowledge-medium/pr-preview/pr-1957/src/facets/variantFacet.js\":\"8fb5b48d6fd65426\",\"/knowledge-medium/pr-preview/pr-1957/src/facets/verbFacet.js\":\"b0ac041e16477638\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/block.js\":\"806ac343437d4ce2\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/focusedChild.js\":\"db75697ded57f0e2\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/propertySchemas.js\":\"d2d015dd998ffa28\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/typeRegistry.js\":\"7c8cc1065576589b\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/useAncestorCrumbs.js\":\"9e2d78a10f46262d\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/useAutocompleteListbox.js\":\"496e3ba2ff2be629\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/useDebouncedSearch.js\":\"742c8e55f5241617\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/useDebouncedValue.js\":\"3020187c37330c8a\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/useFacetValue.js\":\"0fe7ab1275b500e8\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/useIsFocalRender.js\":\"ccce651c3def62bb\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/useIsReadOnly.js\":\"d3552891d284cd98\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/useMaterializeBacklog.js\":\"31253a5278b5fb29\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/useMinuteClock.js\":\"e7a7ca1138975b1b\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/usePanelLayoutProjection.js\":\"2d6e0092ba5218c5\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/usePendingInvitations.js\":\"dda7a133773c769c\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/useRendererRegistry.js\":\"2eff9c54a1715206\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/useRetainedFieldRows.js\":\"e7aed3d208dd9195\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/useWorkspaces.js\":\"2bb9a8dd85215da9\",\"/knowledge-medium/pr-preview/pr-1957/src/lib/utils.js\":\"f0a01e81bdec3a91\",\"/knowledge-medium/pr-preview/pr-1957/src/main.js\":\"a9533394ebe7438c\",\"/knowledge-medium/pr-preview/pr-1957/src/markdown/MarkdownImage.js\":\"6c2eba62a64abe02\",\"/knowledge-medium/pr-preview/pr-1957/src/markdown/blockSeparators.js\":\"3cad57bd674f500e\",\"/knowledge-medium/pr-preview/pr-1957/src/markdown/context.js\":\"2e9180480ac5d3e5\",\"/knowledge-medium/pr-preview/pr-1957/src/markdown/defaultMarkdownExtension.js\":\"ae27502234cb3b69\",\"/knowledge-medium/pr-preview/pr-1957/src/markdown/extensions.js\":\"57cee18b5aa8a24f\",\"/knowledge-medium/pr-preview/pr-1957/src/markdown/renderMarkdownHtml.js\":\"ed2166bc9db07a49\",\"/knowledge-medium/pr-preview/pr-1957/src/minimal-editor.js\":\"9bc63ca63996aac3\",\"/knowledge-medium/pr-preview/pr-1957/src/paste/armedCut.js\":\"0404a12bf97caaa5\",\"/knowledge-medium/pr-preview/pr-1957/src/paste/captureMediaVerb.js\":\"9128605219064b61\",\"/knowledge-medium/pr-preview/pr-1957/src/paste/clipboard.js\":\"3de085a6c2ab233c\",\"/knowledge-medium/pr-preview/pr-1957/src/paste/decision.js\":\"17c591f885f81d78\",\"/knowledge-medium/pr-preview/pr-1957/src/paste/operations.js\":\"bd1c4a0bd84d0358\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/account-header/AccountHeaderItem.js\":\"1426ad349631776a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/account-header/index.js\":\"2ef02891eb8406f3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"fa5a7560cc8fa503\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-dispatch-companion/askAgent.js\":\"b09c20eea934a25e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-dispatch-companion/askedStore.js\":\"7db0a6bbb849f965\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"1e7ea7823c834ab2\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-dispatch-companion/chipState.js\":\"808868af79c513f6\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-dispatch-companion/dataExtension.js\":\"6a00fe8fafe85a52\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-dispatch-companion/index.js\":\"7ddf896877cb9343\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"f27899129cc2ac21\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-dispatch-companion/retryAgent.js\":\"5be2974260206bf5\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-dispatch-companion/schema.js\":\"d628e9e2169ff403\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/AgentTokensDialog.js\":\"8b15857ba2e6f68f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/BridgePairingDialog.js\":\"b866a1cbe0ea1f69\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/addMedia.js\":\"5eb923c6417a5713\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/agentViews/backlinks.js\":\"e243aca59251e402\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/agentViews/block.js\":\"c2192d86afc06c81\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/agentViews/context.js\":\"4e599fa837505c06\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/agentViews/displayIds.js\":\"f03a8388020c9739\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/agentViews/index.js\":\"5891b80af2a9b675\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/agentViews/outline.js\":\"78f6c9dbcd1249bc\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/agentViews/properties.js\":\"20f4a8b0ad78ef1e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/agentViews/refs.js\":\"9bb1219c0371e1b0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"136a6a1d17755741\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/agentViews/search.js\":\"c87e346349d56b58\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/agentViews/shared.js\":\"8786e791a9d25473\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"c9a9ac6d87b90d3c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/agentViews/text.js\":\"3aa7255fb6f62f47\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/agentWrites.js\":\"b9964bb7e76f4808\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/authoringCatalog.js\":\"3f67ef589528e257\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/blockRefTargets.js\":\"c2a0116afd15f4f0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/bridge.js\":\"4e578763d2f69d7a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/bridgeLoop.js\":\"52b77cf889f470d0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/changeHistory.js\":\"06933743e25901d2\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/commands.js\":\"b45bae08e0cc655c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/commentsCommands.js\":\"4e210f33f399e315\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/dataExtension.js\":\"d7008fc2ab3a8934\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/dataModelGuide.js\":\"5faa7b55477d107e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/dayPropertyInputs.js\":\"d4cf0d5343efffe7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/describeRuntime.js\":\"08acae38120e4f72\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/extensionLint.js\":\"b4c519b02d785675\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/grainAudit.js\":\"73c7377958a085d6\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/healthCommand.js\":\"3ca8f465ade00b76\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/index.js\":\"5aa82d58d45d2c08\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/presetIdentity.js\":\"dbe44b8f1ff797b4\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"65969bf9ad731c9a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/readMedia.js\":\"478d4492a3cfc617\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/schema.js\":\"dd45040a5c9baeca\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/serialization.js\":\"dad392700a5b0aa1\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/targets.js\":\"5f8e94e07f985a21\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/tokens.js\":\"0024bac44dcf126e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/watchEvents.js\":\"cb4b8bf1a540239b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/workspaceGuard.js\":\"11c3a20742a5a5c9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/writeCommands.js\":\"aa8b6b0eea01a105\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/alias/AliasCollisionToast.js\":\"1c77ce6948bdb992\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/alias/DuplicateNameBanner.js\":\"7bb43f31d7fa7a05\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/alias/collisionMerge.js\":\"be61a68df6c65af3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/alias/dataExtension.js\":\"44a6d8e0501bccd0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/alias/index.js\":\"d67ebc74ac7e3c03\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/alias/mergeCollisionAction.js\":\"750b2e9cfe87e885\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/alias/pageStyling.js\":\"6dad06953ecef1fd\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/alias/rejectionToast.js\":\"6b35b5681e90bc0d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/alias/syncProcessor.js\":\"432ac1f35cd30d04\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/actions.js\":\"392700cd5d9bca2c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/addComment.js\":\"80e0221d444b88a9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/anchor.js\":\"355e5b1c83187b21\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/anchorState.js\":\"90b9353e0233598e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/commentCard.js\":\"5743f87f120dca34\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/commentLinks.js\":\"989e7b6b84a218b9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/commentMoveActions.js\":\"c705681cf184a3dc\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/commentTargetPicker.js\":\"bf6c040fcea26434\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/confirmThreadDeletion.js\":\"302c685198ba990e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/container.js\":\"b0a0322e40485ead\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/dataExtension.js\":\"7bfa8555226c04e7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/deleteComment.js\":\"01edbe706f5ab5e6\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/highlights.js\":\"a513bb707e8509f1\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/index.js\":\"595d84e67653a35b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/linkedCommentsPill.js\":\"f6c595c5a36bd66c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/margin.js\":\"b3f6b959da397d19\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/marginAnchorLinks.js\":\"4c6e08816c5e4e7b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/marginSchema.js\":\"90fb3a96d51ae8be\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/newComment.js\":\"8c754ca677ee447b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/placement.js\":\"37f919409ff23866\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/queries.js\":\"d46c35b8bf5b8f38\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/quotePosition.js\":\"0b1d23691d644bcb\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/quotedIn.js\":\"33774f32a04b5e39\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/quotedRange.js\":\"e3b13d9501faccb7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/rangeRefs.js\":\"73cffe245c2103f1\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/readHighlights.js\":\"967387a27482fea2\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/readSelection.js\":\"fa50c685600524aa\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/readSelectionUi.js\":\"a21e856056a06a2b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/reanchor.js\":\"3a15c2da1529b4c7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/schema.js\":\"b8477d842ff173d2\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/scope.js\":\"d1d16ac8a33b22c3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/scopeThreads.js\":\"0d6438ebb7a43f43\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/splitRetarget.js\":\"e6d1378866c27a6e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/suggestionCard.js\":\"e47192155ed5463e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/suggestions.js\":\"c758614760d5c8c0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/summaries.js\":\"dc86c13b147260eb\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/summaryBatch.js\":\"bb1f657637d08041\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/surface.js\":\"b5771c0e4d61a3d7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/threadNavigation.js\":\"586f7d2e20e9e332\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/threads.js\":\"bcad966338a02e93\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/ui.js\":\"a4cc5e878322b2a8\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/uiStore.js\":\"ca50fc90d7f011ae\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/app-intents/appIntents.js\":\"a295bc136614e13b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/app-intents/index.js\":\"f5e10b0fe0ddc29b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/app-update-prompt/index.js\":\"e5b7a0376345568c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/app-update-prompt/status.js\":\"9c30987b17b6aaa1\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"27316e0d33cb0108\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/MediaBlockRenderer.js\":\"326d18c931dd593d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/MediaDownLaneReplicator.js\":\"cf120f7fe44959ab\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/MediaUploadReconciler.js\":\"d5c7ba20d52e4656\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/assetDownLane.js\":\"4bbe1794428c2e04\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/assetResolver.js\":\"8d48e0307fde5257\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/assetUpload.js\":\"69f877713f09751f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/attachmentCleanerIO.js\":\"a8caa070d50199d0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/audit/supabaseAuditIO.js\":\"d0c42f68bae06a51\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/blobStore.js\":\"c2b46ef3493d5044\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/browserMedia.js\":\"064f48cdec68328b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/byteStore.js\":\"6c226af5ca1cc0d3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/cleanerIO.js\":\"2348189aa0fa21e5\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/cleanupAttachments.js\":\"4be1d618d98fa262\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/dataExtension.js\":\"edfe31f383b1cf5d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/downLane.js\":\"acbe2b4129d70987\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/index.js\":\"83e5fb82bf9e85be\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/insertImageContribution.js\":\"3384cecf08fae228\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/laneArming.js\":\"024fe44ade3549e0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/laneLock.js\":\"6727ae37de249b00\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/mediaBlock.js\":\"7dee2d5b14c94a10\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/mediaCapture.js\":\"60f55d2de6ea95db\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/mediaLanes.js\":\"766725c8bd354337\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/mediaViewers.js\":\"5f52fcad0662b4a1\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/mediaViewersFacet.js\":\"e305f3ea2189c6ef\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/pasteCapture.js\":\"7a48d625e0a2091d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/resolver.js\":\"0d16a1ba818e4984\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/retryUploadsAction.js\":\"47c760fe5de45410\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/storagePaths.js\":\"9b0ec669d0cc0615\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/uploadDrain.js\":\"aace898f6dfe597c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/uploadLaneStatus.js\":\"b047d48135fb9528\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/uploadReconcile.js\":\"32cf14e99243cccc\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/uploadRecovery.js\":\"099882d6ce7a6f02\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/uploadStore.js\":\"a0a5600561d885ea\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/useAssetObjectUrl.js\":\"983cf862e0d7305e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"387c1510226ced59\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks-view/BacklinksViewSection.js\":\"99f607f1fcd9960e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks-view/facet.js\":\"8ed92b214f00a3ac\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks-view/index.js\":\"816fd3b8d0fab531\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks-view/prop.js\":\"a9757a25ebf17151\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/BacklinkFilters.js\":\"d247b0749524f78e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"26b468988cfb445b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/BlockEntry.js\":\"8070ea05bbbc2aae\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/LinkedReferences.js\":\"9617035162fcaf2a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"1d8184bafde02f67\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/dailyNoteDefaults.js\":\"379d494bed408a2b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/dataExtension.js\":\"1983141c119d7b44\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/edgeExclusions.js\":\"2963cd44d55ea943\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/filterProperty.js\":\"9283bcbe8d4f5335\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/index.js\":\"23644c19baa4fc17\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"421580548bb987cd\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/inline-counts/applies.js\":\"acc7e36b19ed5e8c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/inline-counts/countQuery.js\":\"c2af57dbb6e9c9ba\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/inline-counts/expansionStore.js\":\"0fc505a179772826\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/inline-counts/index.js\":\"4c302508f0d4a09a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"1d399fd28be87506\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/presentationInvalidation.js\":\"388bdd927b63153b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/propertyEditorOverride.js\":\"2084e12efbd344a3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/propertyFilter.js\":\"a16b96f5aa5638f6\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/query.js\":\"cb9199bd7a735ad8\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/resolveFilter.js\":\"57d7cc1b59c7763d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/sourceBatch.js\":\"3568ebbfe2ce7f01\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/sources.js\":\"f9cf15fe7ab830f1\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/useBacklinks.js\":\"0ef59b3020663a7a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"6bad6615102001f9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/birthday/BirthdayCelebration.js\":\"8e80671685478c95\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/birthday/BirthdayOverlay.js\":\"d20cfd2f9e7fbf6f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/birthday/gate.js\":\"789cad8eed6faeaf\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/birthday/index.js\":\"9f08537c4d8fb88f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/birthday/wolfTheme.js\":\"a31e88bbe10fc91b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-drag/BlockDragLayer.js\":\"3f474b1159029c60\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-drag/dragController.js\":\"33fe2ec863440f24\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-drag/dropTarget.js\":\"402c024ddcbb2927\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-drag/index.js\":\"bbfa7cfab4cff411\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-drag/projection.js\":\"4ded34b8238daac3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-info/BlockMetaCard.js\":\"f03528d582333a8f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-info/index.js\":\"295132349841d464\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-tagging/AddTagDialog.js\":\"dd0c39bcdffd1100\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"aed1952fc91d3124\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-tagging/TagNameIssueHint.js\":\"ebe5c51ccdcbbe1b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-tagging/addTagAction.js\":\"b4cad0bebee55fa6\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-tagging/appendTag.js\":\"34bcdc7cab3b603f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-tagging/config.js\":\"43df69378f0064ed\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-tagging/dataExtension.js\":\"5f248d334ec3f062\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-tagging/index.js\":\"2a637262713bce84\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-tagging/propertyEditorOverride.js\":\"e5c3c613d4c404cc\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/breadcrumbs/BreadcrumbList.js\":\"ec191f82a3f32643\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"d324e0fc71b31f2d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/breadcrumbs/Breadcrumbs.js\":\"36c725249fc28643\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"bf59e2dc08589473\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"e629bccf57cc0f2f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/breadcrumbs/index.js\":\"b320d982a379730e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"eff0218183ba4791\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/character-counter/CharacterCountItem.js\":\"dac5f9a7901113a4\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/character-counter/ProfilePropertyEditor.js\":\"904f147b3427517b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/character-counter/actions.js\":\"209804c1efa9f903\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/character-counter/blockType.js\":\"807ac4bfff407966\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/character-counter/charCount.js\":\"ea754867be922661\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/character-counter/dataExtension.js\":\"5b4fb8a28547a5e9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/character-counter/index.js\":\"874bdefc670dfbf4\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/character-counter/profiles.js\":\"d54d061660448a9c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/character-counter/properties.js\":\"c6b9263da740fcfe\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/character-counter/subtree.js\":\"fbe317c6558bffa6\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/character-counter/textCounts.js\":\"100d5fd53625a5a8\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/colemak-keybindings/index.js\":\"f31c470f4db55a44\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/command-palette/CommandPalette.js\":\"59635e17db360fae\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/command-palette/HeaderItem.js\":\"ef7b1c284c1351b3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/command-palette/context.js\":\"33ae2d38134c17dc\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/command-palette/index.js\":\"11b6bdf58c1e8cf0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/command-palette/selection.js\":\"fb01a2977c81330d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/command-palette/toggleStore.js\":\"c7f41bd814b2c99b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/command-palette/useCommandPaletteActions.js\":\"d5ee7a83d883fd67\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/contributors/ContributorBadges.js\":\"c37d67ef7eed7ea6\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/contributors/ProfilePicture.js\":\"67ff6a693aed3e5b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/contributors/author.js\":\"eeb9d14fb22b8950\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/contributors/codeMirrorExtensions.js\":\"93dc163adcb4f419\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/contributors/dataExtension.js\":\"fc55540555297a2c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/contributors/index.js\":\"899f2ade737fc76a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/contributors/mentionAutocomplete.js\":\"5676f44e006594f2\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/contributors/processor.js\":\"c6c5ccb021aa87ed\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/contributors/profiles.js\":\"5ff686ff7b6128f8\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/contributors/queries.js\":\"21be6e0b2d906a41\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/contributors/schema.js\":\"856ab91e71b59829\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/contributors/useCommentAuthor.js\":\"17e76c15a248054c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"a889912868a99f03\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/cursor-follows-scroll/followOrigin.js\":\"ae75de0081eee24b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/cursor-follows-scroll/index.js\":\"864ead3c16864103\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"15ec5511d0e406fc\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"52d03b579336ba5e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/CalendarGrid.js\":\"f34b52b83c1a559f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/DailyNotePicker.js\":\"4974045abf49e3e2\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"317404436f5a4570\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/DateNavDecorator.js\":\"02b3172552c02964\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/DateScrubOverlay.js\":\"16a3cc7f975a7d72\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/DayPropertyControl.js\":\"614083e0d45f17ba\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/DayValueReferenceControl.js\":\"2058643c4dbaa611\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/HeaderItem.js\":\"2946cbb7bf356b08\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/ReschedulePicker.js\":\"c579a8acf735ac30\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/SpreadDatesDialog.js\":\"3e21714c897d1d32\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/actions.js\":\"7a8f944846989e6b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/blockDateAdapter.js\":\"3070f08fe9dd1c47\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/calendar.js\":\"a56e1f0efeaa267b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/dailyNotes.js\":\"1d255117e5a6dd41\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/dataExtension.js\":\"8f6d8ada9c7bd89f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/dateScrubActions.js\":\"a03e0adf843c6767\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/dateScrubGesture.js\":\"04de043d3807efc6\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/dateScrubGestureActions.js\":\"db60d814ee4a99e3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/dateScrubRecognizer.js\":\"3373ecb47140b9ad\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/dayProperty.js\":\"349445d763f4d3bb\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"e627d09d07022156\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/deletionGuard.js\":\"358ca0fa803272be\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/dueQuery.js\":\"df77d5a3309e1618\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/index.js\":\"9cf821fa53155161\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/landing.js\":\"863109c81862e7ca\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/localSchema.js\":\"353a3777dad176f2\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/referenceDateAdapter.js\":\"165735455586f63e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/rescheduleAction.js\":\"b25660907d818f1e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/schema.js\":\"15389b34255c0a1d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/spreadBlockDates.js\":\"8b1e02d34c96f4ed\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/spreadDatesAction.js\":\"793826fd33dc598a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/today.js\":\"7542525a9d3529be\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"71f89882ec630139\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"ef8b92bbbf79b023\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/data-integrity/audit.js\":\"dfff6d061b9d27b9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/data-integrity/auditAction.js\":\"1ebd052f18a64481\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/data-integrity/auditRanges.js\":\"082f1e9a9a8b776f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/data-integrity/diagnosticsSource.js\":\"d8f06fcc80db0756\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/data-integrity/divergenceScan.js\":\"d79fd1e73348ea0d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/data-integrity/index.js\":\"4c645bb544358b61\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/data-integrity/propertyChildrenChecks.js\":\"0863819d5950b2b8\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/data-integrity/referencesMirror.js\":\"fbf5d11915ce20f1\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/data-integrity/rowJson.js\":\"48c901c88fba6b6f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/data-integrity/schedule.js\":\"7e490212bf6d2e12\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/data-integrity/store.js\":\"f4747056a2ddccbd\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-maintenance/action.js\":\"138123e8664ce4fa\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-maintenance/index.js\":\"321fbfb6c0ecdeab\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-maintenance/plugin.js\":\"cf151a8ed3a36f6d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"206d20a681875d54\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-mirror/actions.js\":\"8e2f27ab59a7477a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-mirror/changeMarker.js\":\"968590bfd1d0c285\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-mirror/diagnostics.js\":\"c54c703749a0c2b3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-mirror/fileSystemAccess.js\":\"cfbda3e8908abc7a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-mirror/filenames.js\":\"ef184dbb204bdd65\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-mirror/index.js\":\"6af0041dfcce4ba4\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-mirror/mirror.js\":\"13544fed8b7b4ba7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-mirror/runLock.js\":\"2aa82d73fe7d1063\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-mirror/runtimeHealth.js\":\"a031895a78b992cc\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-mirror/schedule.js\":\"a23ba4e189833dde\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-mirror/store.js\":\"82ce16306f503e3f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/default-themes/index.js\":\"a8fb2c124ae2b9cd\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/default-themes/themes.js\":\"e6aec97d4ab08226\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/diagnostics/facet.js\":\"4f4077a06540904b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/diagnostics/useDiagnostics.js\":\"77a13de412719af9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extension-prompts/dismissals.js\":\"94b880132738221a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extension-prompts/index.js\":\"b602b8f49d943f8d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extension-prompts/status.js\":\"e4c47e3ded871601\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extension-prompts/store.js\":\"da68852f214c1ea9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"e5f3a263c31a9724\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extensions-settings/ExtensionsSettings.js\":\"140c4614fb5462cf\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extensions-settings/actions.js\":\"beef18104e6db653\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extensions-settings/config.js\":\"e7fa16925944c20d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extensions-settings/dataExtension.js\":\"d4260cd5cf2e6c69\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extensions-settings/effect.js\":\"20ddd41659d02c73\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extensions-settings/index.js\":\"bfa8fa55abc086aa\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extensions-settings/propertyEditorOverride.js\":\"fca73e3a93184210\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extensions-settings/useToggleTree.js\":\"1ae37e8af28ee9b4\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extract-type/ExtractTypeDialog.js\":\"c7a9c978a8701efe\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"632a1d1e39bbe1be\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extract-type/PropertyShapePicker.js\":\"baf6c5afe9e80940\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extract-type/action.js\":\"61ab89e99f89d17c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extract-type/index.js\":\"2494d30719dc4c85\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/find-replace/FindReplaceDialog.js\":\"fed9f46fec125ad1\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/find-replace/HeaderItem.js\":\"1e8bfaf04182da51\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/find-replace/dataExtension.js\":\"637a98e179a12afa\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/find-replace/index.js\":\"1052ecf7ac7d93a9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/find-replace/search.js\":\"8e2c039b90f22292\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/find-replace/toggleStore.js\":\"fef1ee98ccebccdb\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/LocationPropertyEditor.js\":\"644257326b960751\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/MapView.js\":\"c52b57c72adeacb1\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/blockTypes.js\":\"e37cc6c4deb18b99\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/codeMirrorExtensions.js\":\"69b6f1bee2a46753\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/createOrFindPlace.js\":\"9a4900681c87c400\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/currentLocation.js\":\"995ef5d2c53cbbab\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/dataExtension.js\":\"f1836ae74bf6777b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/geoContentDecorator.js\":\"590de193b176d0ff\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/googlePlacesClient.js\":\"e06a03775f4ed9f9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/index.js\":\"9c1e3878b29046ea\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/locationsPage.js\":\"f1fc2bdf7b3a85cd\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/mapViewport.js\":\"3bf57341c9f2eda1\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/pickCurrentLocation.js\":\"c9d7c6519ccf51ea\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/placeAutocomplete.js\":\"b8375086df6cb589\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/placeNameCollision.js\":\"5d085b8862a3fb57\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/properties.js\":\"1e21a2dcecd19593\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/propertyEditorOverrides.js\":\"17ba17f94c36f679\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/query.js\":\"7c7dd0940a155cab\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/usePlaceSearch.js\":\"19eff28506d7416c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"9d499c3265dd2f68\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"2ff251554f8b9a88\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"010ed5ec931c786b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/grouped-backlinks/config.js\":\"3afcef3fd60c472f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/grouped-backlinks/dataExtension.js\":\"ac06a036acaf946d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/grouped-backlinks/facet.js\":\"fe04dedff52c8a36\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/grouped-backlinks/grouping.js\":\"b9d349a34e368bbb\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/grouped-backlinks/index.js\":\"0323898ccfb085bf\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"b99d2c66b9d68a72\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/grouped-backlinks/query.js\":\"f21c8bc2c904611d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/grouped-backlinks/resolveConfig.js\":\"307a107a71b7db08\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"639244aa989fb35b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"678783d8d2078177\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/html-document/HtmlDocumentContent.js\":\"6aac3156089f36de\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/html-document/HtmlFrame.js\":\"fb339e276eee5c0d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/html-document/actions.js\":\"5ef1a3cf9eb04d49\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/html-document/blockType.js\":\"ec0bfa5675c4ace8\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/html-document/confirmRunScripts.js\":\"cb8830685d857fa6\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/html-document/dataExtension.js\":\"51c77f34ff8b9e5c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/html-document/frameAnnotations.js\":\"3082dd5dd1f96c85\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/html-document/frameDocument.js\":\"1babe6276cc08b9c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/html-document/frameTheme.js\":\"eb4df45bdb29d90d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/html-document/index.js\":\"337f62574bcf34ee\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/html-document/scriptConsent.js\":\"a2c19dff24ef5429\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/html-document/sourceMap.js\":\"57284964c3a11520\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/html-document/useDocumentScripts.js\":\"7e50e81b421cf5dc\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/interaction-metrics/index.js\":\"1d225d15e3adea5e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/interaction-metrics/record.js\":\"cecefd8a18736de1\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/interaction-metrics/recordStore.js\":\"bcdf994b27ab3566\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/interaction-metrics/responsiveness.js\":\"fdc8f4d47d300d2b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/interaction-metrics/schedule.js\":\"518a2c9f57e08699\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/interaction-metrics/sessionContext.js\":\"652b03acb96bfc61\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"d0be0b186a168ffb\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"32bb6176e5601ae3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/keybindings-settings/actions.js\":\"ced5ab038cf5e55b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/keybindings-settings/config.js\":\"0b37069d86106efc\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/keybindings-settings/dataExtension.js\":\"b600895078d19974\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/keybindings-settings/effect.js\":\"b9a956968efcf704\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/keybindings-settings/index.js\":\"85abfae8bf2201d9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/keybindings-settings/keyCapture.js\":\"b8b18eee4f7312c3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/keybindings-settings/overrideStore.js\":\"f4955aba87cbf4a5\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"d3b7ba8bc8ab368a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/left-sidebar/HeaderItem.js\":\"875d59ed81e5687c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/left-sidebar/LeftSidebar.js\":\"cf7d5610576b512b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/left-sidebar/actions.js\":\"e80bfcb02ce92499\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/left-sidebar/facet.js\":\"bcedc1506b043cf7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/left-sidebar/index.js\":\"dca37aaa2a97877f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/left-sidebar/shortcuts.js\":\"77952df9ed508a82\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/left-sidebar/toggleStore.js\":\"a9925ef1c01016ad\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/merge-blocks/MergePicker.js\":\"458ee8d7e689a47c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/merge-blocks/index.js\":\"61322638dc841c73\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/merge-blocks/mergeAction.js\":\"801ab52d87344789\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/merge-blocks/strategy.js\":\"a811eb6b02826db7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/mobile-bottom-nav/Button.js\":\"f61dbf604523a938\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"c7ffcf2ad37cc026\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/mobile-bottom-nav/defaultItems.js\":\"8173d294ada7a57c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/mobile-bottom-nav/facet.js\":\"3e9b667154a410dd\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/mobile-bottom-nav/index.js\":\"7078ab00af2d56b0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"2aa74c2c69114312\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/mobile-keyboard-toolbar/actions.js\":\"f0d87784dedbd108\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"64acd7e4fdaaf344\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/mobile-keyboard-toolbar/facet.js\":\"f7c1606a8f41e539\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/mobile-keyboard-toolbar/index.js\":\"6ac51737701bb75f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/move-blocks/MoveDestinationPicker.js\":\"64579fe2a4effdc7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/move-blocks/blockSubtreeMembership.js\":\"eea3dc9d3495d245\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/move-blocks/contextMenuItem.js\":\"9bcfcad2bc4046ca\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/move-blocks/index.js\":\"3dbc26d0f4b34585\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/move-blocks/moveAction.js\":\"e64fb634e9ab4207\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/move-blocks/moveBlocks.js\":\"17e156a2170c6415\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/move-blocks/selectionAfterMove.js\":\"051a252281cdc17d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/onboarding/TutorialBanner.js\":\"b1dee2efe7dd7ae0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/onboarding/action.js\":\"a1c816f61dfc2181\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/onboarding/bannerDismissal.js\":\"626af4708e482109\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/onboarding/documents/cheatSheet.js\":\"c186440c29cf86cf\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/onboarding/index.js\":\"388caa12d8d81833\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/onboarding/keys.js\":\"3f870f731d656e0c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/onboarding/landing.js\":\"3c152e4ffa5cfd87\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/onboarding/outline.js\":\"6443727250bed76f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/onboarding/seed.js\":\"715b6eeca8bcfecb\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/perf-monitor/PerfTrendDialog.js\":\"7f8285baf05c9f70\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/perf-monitor/analyze.js\":\"244e134e5b7dc277\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/perf-monitor/diagnosticsSource.js\":\"53ef03d783ce1fe8\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/perf-monitor/index.js\":\"565cc19472c0fe82\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/perf-monitor/load.js\":\"02b6d7b82f0d5707\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/perf-monitor/monitorRun.js\":\"d3526d838278afa8\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/perf-monitor/schedule.js\":\"9d9286b7fd075e49\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/perf-monitor/series.js\":\"c80096a9ecdd8673\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/perf-monitor/store.js\":\"70b306f73f2c2b56\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/perf-monitor/trendAction.js\":\"393a36d3744edd9a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/perf-monitor/verdict.js\":\"2db596dbbacb038e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/plain-outliner/clickToEditAction.js\":\"876db502efb5be0a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/plain-outliner/index.js\":\"e3204eb3de18760c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/plain-outliner/interactions.js\":\"b3d7d556be520ecc\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"a597300a4885e948\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/properties-migration/MigrationGate.js\":\"7021dd96e06794b6\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/properties-migration/MigrationGateDialog.js\":\"b3b8f6c882d9e41a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/properties-migration/action.js\":\"486e5f7875dd3b45\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/properties-migration/index.js\":\"3045e07ca3ce1723\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/properties-migration/localRunMessage.js\":\"71a97c0ed757a389\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/properties-migration/plugin.js\":\"d6eb552fcfd7304b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/properties-migration/progressReport.js\":\"01fa82d572bc1d46\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/properties-migration/sweepProgress.js\":\"95252f94fe7e4b05\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/property-rows/FieldRowRenderer.js\":\"55ff564d446b76e2\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/property-rows/ValueRowRenderer.js\":\"dbe43ec10efb8dfb\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/property-rows/actions.js\":\"d84e71332947d5d3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/property-rows/autocomplete.js\":\"71de6e746966ca44\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/property-rows/fieldRow.js\":\"308e3371952f4b1b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/property-rows/index.js\":\"7d4270abb162d030\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/property-rows/referenceWarning.js\":\"1cd36e3e951e4091\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/property-rows/valueAutocomplete.js\":\"df315433a87ebf9a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/property-rows/valueSchema.js\":\"b132288f13047663\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/quick-find/HeaderItem.js\":\"b6ae6aad1a8eab0a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/quick-find/QuickFind.js\":\"1b83a1f6070d98d3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/quick-find/index.js\":\"e6c93397581cf43d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/quick-find/recents.js\":\"acdb1c0cc4d298d5\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/quick-find/resultItems.js\":\"1e4cedf4f7fefaf3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/quick-find/selection.js\":\"2b9bfa97021e779c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/quick-find/toggleStore.js\":\"46eeb7d2b19e251a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/recents/HeaderItem.js\":\"9ccd8ba07aa8c85f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/recents/RecentsPageBlockRenderer.js\":\"65a5423150e846dd\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/recents/grouping.js\":\"20e89bb691e05853\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/recents/index.js\":\"8049fcb5d240f5b7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/recents/target.js\":\"94871babdb8abd37\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/codeMirrorExtensions.js\":\"258cfcc219cc38c5\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/contentPrefill.js\":\"f7b89fa22ea6681a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/dataExtension.js\":\"d231a9609f410e0c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/index.js\":\"efdef75a07f44099\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"0770ae4abcca9f59\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/invalidation.js\":\"aed3919bb40086a3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/localSchema.js\":\"0c52ffc3e8ae9855\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/markdown/blockrefs/index.js\":\"9dcf66a94ce5de0d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"bcaf6ab3449d38d4\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/markdown/index.js\":\"92bf6dd15ca5dd86\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/markdown/referenceNode.js\":\"13f2afb620ddabe4\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/markdown/remark-reference-occurrences.js\":\"a7cbef85d69668f1\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"16e47928c5d546c9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/markdown/wikilinks/index.js\":\"e4be143776b573e6\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"bcced8135a58a543\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"122cc483b9fd79fe\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/mergeRetargetProcessor.js\":\"0382e3ff6652d6f2\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/parseFence.js\":\"7217ee6d96f382a5\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/referenceParser.js\":\"9a0290c5df31979b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/referenceProjection.js\":\"cf98a205e7d9c936\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/referencesProcessor.js\":\"ef32f4e6c0a7febd\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/renameProcessor.js\":\"fbf3df69094a9a8d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/spanReplacement.js\":\"949086a6876772c9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/rich-paste/htmlToOutline.js\":\"7458c2033d78e0cd\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/rich-paste/index.js\":\"9d093d958d9045a2\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/rich-paste/normalizeClipboardDom.js\":\"ee34450f243bea4b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/rich-paste/pasteDecision.js\":\"a23039467c934231\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/action.js\":\"2f2341cb3d79b1b5\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/blockIds.js\":\"5c504f07188eca37\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/content.js\":\"75340a5ea088af21\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/effect.js\":\"f965bea79b474aed\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/ids.js\":\"af02c52f8f6ba91a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/import.js\":\"57079c88fd7d8e76\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/index.js\":\"7b09296957ce5bda\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/plan.js\":\"0c76668c889cf34b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/plugin.js\":\"0606b232a4d696ca\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/promotion.js\":\"846dcf8f4b7ce41a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/properties.js\":\"6e550e9a785c4206\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/references.js\":\"325f1e61e4b72249\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/report.js\":\"32357f0a3cb699a4\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/roamMemo.js\":\"677c88073a37cae5\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/runtime.js\":\"cc0eb6c82af62677\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/schemaReconciliation.js\":\"96bb0390b2e86e8a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/srsMarkers.js\":\"34c801187d3128d9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/todo.js\":\"7d7400eef444bd6f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/typeCandidates.js\":\"ac7b4a1f5ef59e3a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/types.js\":\"0a8ad1df5111ccbb\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/search-health/index.js\":\"208d7f27868b24a9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/search-health/store.js\":\"cf02f7bd2941cde9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/shortcut-help/HeaderItem.js\":\"2178c5a051ee362b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"3d66b027c6a3a7d8\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/shortcut-help/index.js\":\"d70a9da9f8e2a7cf\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/shortcut-help/model.js\":\"0e0b36d65969572d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/shortcut-help/toggleStore.js\":\"3520cc372410f3fe\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/shortcut-help/useKeyInspector.js\":\"324f69648706433d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"377aa10711ca6633\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/spatial-navigation/ShellDecorator.js\":\"442742f8d6ff0948\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/spatial-navigation/actions.js\":\"83147085bf3e0b95\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/spatial-navigation/exclusionsFacet.js\":\"a66e58ac8bcaa6dd\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/spatial-navigation/index.js\":\"706fb48561a8ee0f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/spatial-navigation/shell.js\":\"7b49a0ad183d2410\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/spatial-navigation/surface.js\":\"d819603388f5deb1\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/spatial-navigation/walker.js\":\"8cfb7cb5b198f9d7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-rescheduling/RescheduleToast.js\":\"5a971078c0d3b137\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-rescheduling/dataExtension.js\":\"59877389a05afc34\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-rescheduling/index.js\":\"a6c188adcaf9b8b5\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-rescheduling/indicator.js\":\"be27d102228d5055\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-rescheduling/moveSrsState.js\":\"89a8f38c0ec61fdb\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"4918525531b9cfb4\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-rescheduling/scheduler.js\":\"4c39e421c04d3865\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-rescheduling/schema.js\":\"708be33cb945babf\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"6926aae814a1beec\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-rescheduling/srsClipboard.js\":\"b477c6ec433f1715\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"3efbb2335bfe4ce0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/DailyNoteReviewHint.js\":\"fed3ca31ad39d51a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/DeckPicker.js\":\"e0a97709a2fa1124\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/ReviewControls.js\":\"5da5802b6bd9e419\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/ReviewDeckRenderer.js\":\"ac5aceecdfbdeea7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/ReviewSession.js\":\"7b65b7dab027175e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/actions.js\":\"cd7e4b9155963c8d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/archive.js\":\"ddb262d17f7ab923\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/dataExtension.js\":\"4a9511c06adde2ae\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/deck.js\":\"15a3582332598b33\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/dueQuery.js\":\"061e4f3ea5e244ee\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/gradeDecision.js\":\"daef91446f52fa1d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/index.js\":\"2768287887facb69\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/keyHints.js\":\"4ce95a1b3f17fa95\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/reviewCardLayout.js\":\"c1b5c1ab9baa3d0d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/reviewProgress.js\":\"71cf1a73e0b20690\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/schema.js\":\"82a20f1234dea383\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/useDueCards.js\":\"88d027e1124644c7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/startup-metrics/index.js\":\"9beaed6f2b8e5246\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/startup-metrics/record.js\":\"c294e32a7fc18323\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/storage-persistence/index.js\":\"48b9e2be2941660d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/storage-persistence/persistenceStatus.js\":\"ef383581ca65ad76\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/storage-persistence/requestAction.js\":\"19a08e4cd21366fc\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/supertags/TypeChipsDecorator.js\":\"c33d39573478d8bf\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/supertags/codeMirrorExtensions.js\":\"0af2ae769b818a97\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/supertags/index.js\":\"5d244edebba1702c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/supertags/typeAutocomplete.js\":\"116b97bf4670fe6b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"b62f6cd77188ca35\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/swipe-quick-actions/actions.js\":\"bfa6360e0dc4e344\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/swipe-quick-actions/anchor.js\":\"582600c686b55aab\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/swipe-quick-actions/events.js\":\"7c1a835af43b89ab\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/swipe-quick-actions/gestureActions.js\":\"e6ba80f016e8acde\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/swipe-quick-actions/index.js\":\"8f9f0e3c89d8e172\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"c93f806ffddeb400\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/sync-metrics/collect.js\":\"60228c0ebc52a566\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/sync-metrics/index.js\":\"8074aff7390fa5fa\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/sync-metrics/record.js\":\"98e48524b28b8a12\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/system-status/RejectionDialog.js\":\"296f6d0f576b573a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/system-status/SystemStatusHeaderItem.js\":\"09966a15934f7076\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/system-status/index.js\":\"8549a43886d8a5f6\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/system-status/model.js\":\"a91f30cd10f6a937\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/system-status/queueCounts.js\":\"fac62507ac35d25c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/system-status/rejectedHelpers.js\":\"2e5e6c607a028c63\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/system-status/rematerializeAction.js\":\"e03b61e61003b4eb\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/system-status/useHysteresis.js\":\"370b48df28df18ba\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/ColumnHeaders.js\":\"8677feeda4ebce1b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/QueryUi.js\":\"79b2a9ae5b6364ff\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/TableLayout.js\":\"ce5d75cff41d5530\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/actions.js\":\"9e1f657c23a7226b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/cellEdits.js\":\"4ac2a2d759baaa48\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/childrenViews.js\":\"71dbed03d2579499\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/columns.js\":\"cf066e49ae7e153a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/controller.js\":\"f2c4ff981ba2c68e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/convert.js\":\"482ec147f243f6de\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/dataExtension.js\":\"65c3b9ec12aaa70f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/index.js\":\"77e5dd7198d1e89a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/keys.js\":\"8e3dd8af9e3354f0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/model.js\":\"72f67c902fe70e96\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/query/QueryText.js\":\"4cb6b1abefa5ebb9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/query/backfill.js\":\"f3d39f80286f8865\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/query/completion.js\":\"c00c6cece3d68113\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/query/format.js\":\"09eb782768fa9760\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/query/parse.js\":\"a2079a9c89751a23\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/query/queryValue.js\":\"4ab9a8b7933b9d4e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/query/registrations.js\":\"1ac606efca671d86\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/query/source.js\":\"0ffeb92220559b1a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/registry.js\":\"022e19b1a59017f6\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/rowGutter.js\":\"3d3996b341a448de\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/rowVerbs.js\":\"b955a7616d8b61f6\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/schema.js\":\"e5d2b82ad65e139b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/sort.js\":\"14900c82933ee030\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/theme-toggle/effect.js\":\"617a58f2d359d069\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/theme-toggle/index.js\":\"e4cbd8efe56922a6\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/theme-toggle/theme.js\":\"7f261f06ca36fb23\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/todo/actions.js\":\"d55fb2ff468d4d46\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/todo/dataExtension.js\":\"4d620a5186467f9d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/todo/index.js\":\"ef1dfe90a6b45402\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/todo/schema.js\":\"615897354a0f50f2\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/touch-selection/TouchSelectionLayer.js\":\"85a267311eb9d8e6\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/touch-selection/actions.js\":\"069f0f2c7bd8033b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/touch-selection/defaultItems.js\":\"4b9e993645689ada\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/touch-selection/facet.js\":\"f349c06cc487ee1f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/touch-selection/holdRecognizer.js\":\"e1c8201c92cb69b0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/touch-selection/index.js\":\"d4e0c58b9eddf51b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/update-indicator/UpdateIndicator.js\":\"2172847367bb8c5a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/update-indicator/index.js\":\"04816d937fb894b2\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/update-indicator/loadTimes.js\":\"6e4039b7fa4833ed\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/video-player/VideoNotesRenderer.js\":\"f7e346ff2180a404\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/video-player/VideoPlayerRenderer.js\":\"3ac71e0788d93a0f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/video-player/VideoTimeStamp.js\":\"961409d18790c5a8\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/video-player/actions.js\":\"1c2d16bcf7addc98\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/video-player/index.js\":\"338c3013b5029e82\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/video-player/markdown.js\":\"fefef973c6b48c43\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/video-player/notes.js\":\"73967fd840cc1f43\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/video-player/registry.js\":\"c9b38e89b5f2cbd5\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/video-player/remark-timestamps.js\":\"72c2fbecd8996c86\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/video-player/view.js\":\"21c61ac754b011b5\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/vim-link-hints/LinkHints.js\":\"6cc5e26aa5804239\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/vim-link-hints/index.js\":\"c2a8a4313038319d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/vim-link-hints/model.js\":\"2ed5391d4cc4f58d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/vim-link-hints/settings.js\":\"bd87483313dcb265\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/vim-normal-mode/actions.js\":\"dfc9d1ff6ad4663a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/vim-normal-mode/index.js\":\"783553b06c29c9da\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/vim-normal-mode/interactions.js\":\"0a2fa423ccf5657c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/workspace-header/index.js\":\"bf3123dea9c73c38\",\"/knowledge-medium/pr-preview/pr-1957/src/registerServiceWorker.js\":\"6bdab79113bd7568\",\"/knowledge-medium/pr-preview/pr-1957/src/requestPersistentStorage.js\":\"a7c1c49f69e12d88\",\"/knowledge-medium/pr-preview/pr-1957/src/services/authRequestDeadline.js\":\"4685bc5d05626a25\",\"/knowledge-medium/pr-preview/pr-1957/src/services/authStorage.js\":\"1855b9b9f89d13c1\",\"/knowledge-medium/pr-preview/pr-1957/src/services/powersync.js\":\"263a51e00b1ad2bf\",\"/knowledge-medium/pr-preview/pr-1957/src/services/supabase.js\":\"26abc3a05bd52a85\",\"/knowledge-medium/pr-preview/pr-1957/src/services/uploadErrorClassifier.js\":\"4b460c846868495a\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/ActiveContexts.js\":\"3b279d87559b188c\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/HotkeyReconciler.js\":\"a19662efe945dcee\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/WipeLocalDataDialog.js\":\"8cc9ed68a76c6579\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/actionDispatch.js\":\"a0d84d227550e625\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/actionKeyHints.js\":\"b5cbdb84e4c8260d\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/actionRefItems.js\":\"3f00e86153f2f2b0\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/applyKeybindingOverrides.js\":\"350f451aaf378d75\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/blockActions.js\":\"b42d5c44705f3ee7\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/blockMergeGesture.js\":\"563841bbd47155ff\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/canonicalizeChord.js\":\"fde9427a2360b3f6\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/defaultContexts.js\":\"6c1d055d7d69efec\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/defaultShortcuts.js\":\"11a1251c93a27e41\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/effectiveActions.js\":\"ad65a0f93fdc6cdf\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/formatChord.js\":\"5b30209dc1b280f1\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/gestureAction.js\":\"2508b60279a7fbfa\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/gestureBinding.js\":\"c1dd2e8954f2ebfe\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/holdRegistry.js\":\"8c32ba0973c9fc2c\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/keybindingConflicts.js\":\"59b514918dc040af\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/keybindingOverrides.js\":\"fba8ecadb7a6cb1f\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/pointerAction.js\":\"00512bce1ad48f40\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/resolve.js\":\"2381f8ce297d92d3\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/runAction.js\":\"e5e914997cba4deb\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/sequenceMatcher.js\":\"4ac2f24ad01c98dc\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/types.js\":\"4fafdc9d8ff5ce85\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/useActionContext.js\":\"02b21a7116828ff0\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/useActionDiscovery.js\":\"edfbff2f57aad49e\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/utils.js\":\"d7e347adf40aaec0\",\"/knowledge-medium/pr-preview/pr-1957/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1957/src/sw/bootStore.js\":\"3f0c07d5dd340716\",\"/knowledge-medium/pr-preview/pr-1957/src/sw/previewDatabases.js\":\"90aa5943c88df19e\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/byteTransform.js\":\"9c634a0f347d3bd8\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/attachmentCleaner.js\":\"e5f7cbf277e458fb\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/bundle/attachmentParts.js\":\"f4123d70fe39e1f0\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/bundle/bundleParts.js\":\"af0f78ec9acc8472\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/bundle/bundleRecord.js\":\"564eea494b7ec8d1\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/bundle/manifest.js\":\"9c2a15f4fcbd69c5\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/bundle/takeBundle.js\":\"7e0e1c22fcea682e\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/bundle/verifyBundle.js\":\"69ee934ad752d068\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/cleaningStage.js\":\"57b865becd5602b8\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/conversionKey.js\":\"ec50a22bc285cbab\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/conversionServer.js\":\"dd2d559bc1948574\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/flip.js\":\"d1d5b486c9e246de\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/flipAttempts.js\":\"5b72a4d7b7cbf1a7\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/pages.js\":\"83a51b70af00a0cc\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/preflight.js\":\"887d10ba9ac2c067\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/reseal.js\":\"61140d59b484c3ca\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/runConversion.js\":\"24c3e13a12936c62\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/runLock.js\":\"7f416cb5e6006667\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/sealing.js\":\"e87d41f9587a7206\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/sealingStage.js\":\"b839d95a0a910ce5\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/stage.js\":\"0c3c451abec910d8\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/verifyReseal.js\":\"0a589a64c8260529\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/crypto/aad.js\":\"a67c61bc8a1bc17c\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/crypto/aead.js\":\"c0a440767d0f1036\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/crypto/base32.js\":\"09317ec3ec802dcc\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/crypto/base64url.js\":\"c8b20259976e9188\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/crypto/binaryEnvelope.js\":\"0e4502626a9f661f\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/crypto/byteAead.js\":\"c6fa0617ef9c2cbd\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/crypto/canary.js\":\"99bc526dadc43292\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/crypto/contentHash.js\":\"79d300a2941c82ed\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/crypto/contentKey.js\":\"631a1f35160753fa\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/crypto/derivedIdNamespace.js\":\"5b1185d7f0c136fb\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/crypto/envelope.js\":\"7b0b32250ae554cd\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/crypto/hex.js\":\"61e2f07a62214613\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/crypto/sha256Hex.js\":\"73ce386736ab8805\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/crypto/workspaceKey.js\":\"5d48eec2a70b70e7\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/keys/conversionState.js\":\"83af718fc134ccf6\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/keys/flows/createEncryptedWorkspace.js\":\"9a891ed847ddbf15\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/keys/flows/pastedKey.js\":\"4c582f40ff84a645\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"8b34709b526f5c24\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/keys/flows/upgradeWorkspacePin.js\":\"b855c83100fd4e60\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/keys/keyStore.js\":\"c4297356abff75cf\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/keys/mintWorkspaceKey.js\":\"26d293a16f51b0f0\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/keys/modePin.js\":\"b379daf9edbf67c8\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/keys/openWorkspaceKeys.js\":\"7b2ced3deed82671\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/keys/resolveWorkspaceEntry.js\":\"69fdd0df37af9c3b\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/keys/resolver.js\":\"ef895f4eca17ca26\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/keys/workspaceAccess.js\":\"a23d424939f3a52f\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/transform.js\":\"6a742dfb624e18df\",\"/knowledge-medium/pr-preview/pr-1957/src/themeBootDefaults.js\":\"aca95ebdf2562366\",\"/knowledge-medium/pr-preview/pr-1957/src/types.js\":\"9077d2ee197ea081\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/ClientLocalSettings.js\":\"f10dbf2ed994eb97\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/abortableSleep.js\":\"f3bc7a371789024b\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/array.js\":\"5b1106acfca765ea\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/backlinkAutocomplete.js\":\"c186d2c891951ecf\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/blockCrumbs.js\":\"2442bffe46bd3677\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/blockrefAutocomplete.js\":\"cd6f05ee8b76aa0f\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/cadencedIdleJob.js\":\"aff827fc69ae2e00\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/callbackSet.js\":\"11d1af2cdba7d4eb\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/clientId.js\":\"12c5f91c93a3a5ce\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/codemirror.js\":\"a3cc53e4a7dbf820\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/codemirrorCompletion.js\":\"c22055b7449d7f2c\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/copy.js\":\"bdc9972a693de5cb\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/dailyPage.js\":\"e4b6317ba327a286\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/dbForensics.js\":\"a0650ab295668fbd\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/dbForensicsHooks.js\":\"7324c8b434388449\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/deleteBlockThroughUi.js\":\"ed74ddcc5e92e490\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/dialogs.js\":\"9066d992d335cc57\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/dom.js\":\"fa2042379cec9248\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/downloadBlob.js\":\"6b2c59a10ace2785\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/drawnWalk.js\":\"782b187dbaccfcf1\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/exportSqliteDb.js\":\"c270372d94c8fa1e\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/fileSystemAccess.js\":\"b4ac7c0d4891328d\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/flipSlide.js\":\"c36f134977e17dae\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/fnv1a.js\":\"fed4a4f8b98f14c8\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/formatBytes.js\":\"a68f094c30e1d00c\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/fuzzyRank.js\":\"805780dc5c5650a5\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/idbKeyedStore.js\":\"836dfb7ee35effd6\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/idleCallbackPolyfill.js\":\"a2e299409f65a0cd\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/keyboardAwareScroll.js\":\"97bfb0d6bfc8a5c8\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/keyboardViewport.js\":\"592d2ad8e6631f69\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/lastWorkspace.js\":\"7755716be60b5cda\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/layoutColumns.js\":\"f5ced85a97eea7d7\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/layoutSessionDom.js\":\"4585f6c4d0695fea\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/layoutSessionId.js\":\"bf5c4976eeb9899a\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/linkClickGestures.js\":\"ccb5d7a9f24d297c\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/linkTargetAutocomplete.js\":\"7a06598f4669b6d2\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/localDbCorruption.js\":\"e629e4287dae1a24\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/localDbRecovery.js\":\"a343f35ccbaee6c7\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/markdownParser.js\":\"a5bbcd580b6d76fe\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/memoize.js\":\"205bbcd1743871be\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/nameFieldCommit.js\":\"f8562e6aec3139a8\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/nameList.js\":\"69433be98df89176\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/navigation.js\":\"fee3f82f86c3d87c\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/omnilinerNamespace.js\":\"8eb58a9b251636e8\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/opfsPageScan.js\":\"715230d09c9f0e91\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/panelClearance.js\":\"f55d2e85f35d1db6\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/panelHistory.js\":\"7e8ad3028e3a4b2c\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/panelLanes.js\":\"1b9f32b341e8850c\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/panelLayoutProjection.js\":\"758b4bf6ec1cf959\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/panelScrollAnchor.js\":\"5b389d35732d57da\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/panelUrlFlags.js\":\"a4575581de873006\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/platform.js\":\"2faacbe81f44174b\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/pluralize.js\":\"1ab56d5dd595035d\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/propertyCreation.js\":\"db43693e4a1e67f7\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/propertyNavigation.js\":\"415622b536df8c6b\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/propertyValueContext.js\":\"d588e33876a855df\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/react.js\":\"362654a8291b0c4a\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/relativeDate.js\":\"f8dee7c593895e8f\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/relativeTime.js\":\"8f7304026572d852\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/renderScope.js\":\"3a9a65bada91c523\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/resolvedThenable.js\":\"ee28bc6eba9c2f5c\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/routing.js\":\"aedbdefc1d3792a9\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/safeMode.js\":\"da31371a18c9ab74\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/scheduleIdle.js\":\"d9a48a63247da411\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/screenWakeLock.js\":\"9db8ca4cab494700\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/selection.js\":\"97812ce9d2e7e494\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/softKeyboardGrab.js\":\"afc5d7c17f1a4d9f\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/startupTimeline.js\":\"2cc2d5261e22ab6f\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/state.js\":\"dbf394a9508c7948\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/string.js\":\"84c36f6e78f61050\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/surfaceZoom.js\":\"1fc03a8ccf3ca710\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/time.js\":\"4ff2ef132fb8040b\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/toast.js\":\"f70b8d2f3b141efe\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/toggleStore.js\":\"4140653cd9cc09e8\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/untilStopped.js\":\"f5a05d5042d9e5c3\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/userActivity.js\":\"6db126e6dac6b33f\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/viewTransition.js\":\"cc9b4557af75cb38\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/viewport.js\":\"021f9d197f2ea788\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/webLock.js\":\"d0d71be5658f999e\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/workspaceRecovery.js\":\"075f3609f8cb236b\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/workspaceSnapshotStore.js\":\"82c8e1122916ed1c\",\"/knowledge-medium/pr-preview/pr-1957/src/vendor/react-compiler-runtime.js\":\"c22cf443b7b98837\",\"/knowledge-medium/pr-preview/pr-1957/src/vendor/react-dom-client.js\":\"53b0c7346fe9c99a\",\"/knowledge-medium/pr-preview/pr-1957/src/vendor/react-dom-server-edge.js\":\"409d071b80b8d4f1\",\"/knowledge-medium/pr-preview/pr-1957/src/vendor/react-dom-server.js\":\"5a36eb7269589bd0\",\"/knowledge-medium/pr-preview/pr-1957/src/vendor/react-dom-static-edge.js\":\"8ac3446dd5bf64e5\",\"/knowledge-medium/pr-preview/pr-1957/src/vendor/react-dom-static.js\":\"60c55433bf23ff78\",\"/knowledge-medium/pr-preview/pr-1957/src/vendor/react-dom-test-utils.js\":\"06706cc884d707aa\",\"/knowledge-medium/pr-preview/pr-1957/src/vendor/react-dom.js\":\"1f4be9502b4e1fd2\",\"/knowledge-medium/pr-preview/pr-1957/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1957/src/vendor/react-jsx-runtime.js\":\"dac714ddbde195a8\",\"/knowledge-medium/pr-preview/pr-1957/src/vendor/react.js\":\"92f4b596b422893b\",\"/knowledge-medium/pr-preview/pr-1957/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1957/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1957/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

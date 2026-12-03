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
		buildId: "5eda510033f4-51e297f1",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1957/\":\"8699a5a11404b313\",\"/knowledge-medium/pr-preview/pr-1957/index.html\":\"8699a5a11404b313\",\"/knowledge-medium/pr-preview/pr-1957/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1957/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1957/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1957/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1957/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1957/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1957/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1957/assets/FacadeVFS-CTfnlmYS.js\":\"505ab861983234aa\",\"/knowledge-medium/pr-preview/pr-1957/assets/OPFSCoopSyncVFS-kl7OGMK3.js\":\"652a91eab3e971ae\",\"/knowledge-medium/pr-preview/pr-1957/assets/OPFSWriteAheadVFS-BpQhaFRJ.js\":\"26ad44e3f5801eca\",\"/knowledge-medium/pr-preview/pr-1957/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1957/assets/wa-sqlite-CpNLeBCO.js\":\"2616cc173902f589\",\"/knowledge-medium/pr-preview/pr-1957/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1957/assets/wa-sqlite-async-BfQ-i0bm.js\":\"6d6b67b052f92d12\",\"/knowledge-medium/pr-preview/pr-1957/assets/worker-Dp9uI7vF.js\":\"c83de5966998128a\",\"/knowledge-medium/pr-preview/pr-1957/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1957/chunks/app-DNcaPtv1.js\":\"ad825e4d97880320\",\"/knowledge-medium/pr-preview/pr-1957/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1957/index.js\":\"f08412865806ce44\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1957/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1957/assets/AccessHandlePoolVFS-JMmFmWXK.js\":\"69b736e4656980a5\",\"/knowledge-medium/pr-preview/pr-1957/assets/IDBBatchAtomicVFS-CMgcTAXN.js\":\"19322577dd8f8fc2\",\"/knowledge-medium/pr-preview/pr-1957/assets/MemoryVFS-CRMYSMGh.js\":\"63a660b1678c59ab\",\"/knowledge-medium/pr-preview/pr-1957/assets/SimpleOpfsFileSystem-KjNZExMf.js\":\"8575fce7a4e4f020\",\"/knowledge-medium/pr-preview/pr-1957/assets/mc-wa-sqlite-Bnn7Zxpj.js\":\"ede9685fb7f4aa84\",\"/knowledge-medium/pr-preview/pr-1957/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1957/assets/mc-wa-sqlite-async-D3ZrRVdc.js\":\"1fff9443f814667f\",\"/knowledge-medium/pr-preview/pr-1957/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1957/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1957/chunks/AccessHandlePoolVFS-D-TX9_6g.js\":\"06ae4746d6b58b24\",\"/knowledge-medium/pr-preview/pr-1957/chunks/FacadeVFS-DtaA_uFT.js\":\"1143870820b9681d\",\"/knowledge-medium/pr-preview/pr-1957/chunks/IDBBatchAtomicVFS-CdfvRYRF.js\":\"a0a12bc286a86469\",\"/knowledge-medium/pr-preview/pr-1957/chunks/MemoryVFS-CODiGK55.js\":\"50dc38a90ccb09fc\",\"/knowledge-medium/pr-preview/pr-1957/chunks/OPFSCoopSyncVFS-iIfvDqhB.js\":\"622db9e993eb8f2a\",\"/knowledge-medium/pr-preview/pr-1957/chunks/OPFSWriteAheadVFS-CubaGD79.js\":\"97509c4187794e24\",\"/knowledge-medium/pr-preview/pr-1957/chunks/Preview-BU3p3c3i.js\":\"c8304da92cffb74e\",\"/knowledge-medium/pr-preview/pr-1957/chunks/SimpleOpfsFileSystem-COjiMR9Y.js\":\"f2a99fc0964726b1\",\"/knowledge-medium/pr-preview/pr-1957/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1957/chunks/card-CPDVxoUS.js\":\"d4a40468567c6b7c\",\"/knowledge-medium/pr-preview/pr-1957/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1957/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1957/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1957/chunks/dist-CMnZ9PyP.js\":\"b510516ba474d540\",\"/knowledge-medium/pr-preview/pr-1957/chunks/freezeExtensionImports-YLLEiZgq.js\":\"33254e0054d593da\",\"/knowledge-medium/pr-preview/pr-1957/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1957/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1957/chunks/mc-wa-sqlite-C3GBHbA6.js\":\"9927509550d95d2b\",\"/knowledge-medium/pr-preview/pr-1957/chunks/mc-wa-sqlite-async-DofBpUOB.js\":\"6d466aacaf5475dd\",\"/knowledge-medium/pr-preview/pr-1957/chunks/react-Bek9JyyK.js\":\"1d53be7b15b4e5cf\",\"/knowledge-medium/pr-preview/pr-1957/chunks/react-BxJqSvsw.js\":\"c789abdf4c9a08cc\",\"/knowledge-medium/pr-preview/pr-1957/chunks/react-C9j3rwsb.js\":\"bee7ed1fdfd67e73\",\"/knowledge-medium/pr-preview/pr-1957/chunks/react-CwXiC8z8.js\":\"ee4e56cf4057dab1\",\"/knowledge-medium/pr-preview/pr-1957/chunks/react-CzA48BkK.js\":\"32e911d7d86fbe2d\",\"/knowledge-medium/pr-preview/pr-1957/chunks/react-D8fIkcIG.js\":\"bae06e0ab985ade1\",\"/knowledge-medium/pr-preview/pr-1957/chunks/react-DRZuzi9u.js\":\"55d5efc1f53abb5a\",\"/knowledge-medium/pr-preview/pr-1957/chunks/react-DrF47DnS.js\":\"80d1ac9c710677ad\",\"/knowledge-medium/pr-preview/pr-1957/chunks/react-dom-server-legacy.browser.production-BetgoBP2.js\":\"76f2c2042d6826c6\",\"/knowledge-medium/pr-preview/pr-1957/chunks/react-dom-server.browser.production-DgaUaBmQ.js\":\"e2bcaf0d4b6f0f67\",\"/knowledge-medium/pr-preview/pr-1957/chunks/react-dom-server.edge.production-Cyh8qpFw.js\":\"99df5d123d5fa844\",\"/knowledge-medium/pr-preview/pr-1957/chunks/server.browser-DqPOcZk3.js\":\"1a752b10405beb8e\",\"/knowledge-medium/pr-preview/pr-1957/chunks/textarea-CsSk91bg.js\":\"38411e6cd4e106d9\",\"/knowledge-medium/pr-preview/pr-1957/chunks/ui-CnKAplB3.js\":\"8a57464947f91418\",\"/knowledge-medium/pr-preview/pr-1957/chunks/wa-sqlite-TJFN-N7W.js\":\"e81215c5fbabf4fd\",\"/knowledge-medium/pr-preview/pr-1957/chunks/wa-sqlite-async-p9gkjIbg.js\":\"4127b96a68e59500\",\"/knowledge-medium/pr-preview/pr-1957/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1957/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1957/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1957/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1957/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1957/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1957/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1957/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1957/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1957/src/App.js\":\"46a2d49f2b6412d3\",\"/knowledge-medium/pr-preview/pr-1957/src/appUpdate.js\":\"21c2ce8baf4fb4f2\",\"/knowledge-medium/pr-preview/pr-1957/src/appVersion.js\":\"323dade5fd62e9c1\",\"/knowledge-medium/pr-preview/pr-1957/src/bootstrap/initialLayout.js\":\"0eecc09afd375843\",\"/knowledge-medium/pr-preview/pr-1957/src/bootstrap/openWorkspaceData.js\":\"73f29e40b8dfae7a\",\"/knowledge-medium/pr-preview/pr-1957/src/bootstrap/resolveWorkspace.js\":\"e9b77cf7b9a4520d\",\"/knowledge-medium/pr-preview/pr-1957/src/bootstrap/workspaceBootstrap.js\":\"15a97a76bad329ee\",\"/knowledge-medium/pr-preview/pr-1957/src/components/BlockComponent.js\":\"52ce4ca1fb116b6b\",\"/knowledge-medium/pr-preview/pr-1957/src/components/BlockCrumbs.js\":\"53eee0e41af6daf1\",\"/knowledge-medium/pr-preview/pr-1957/src/components/BlockEditor.js\":\"3255a732b14e6c97\",\"/knowledge-medium/pr-preview/pr-1957/src/components/BlockLoadingPlaceholder.js\":\"53688392ee1874b6\",\"/knowledge-medium/pr-preview/pr-1957/src/components/BlockProperties.js\":\"dfb22dabceaca91c\",\"/knowledge-medium/pr-preview/pr-1957/src/components/BlockSearchPicker.js\":\"76888ded7c30539a\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ConfirmBulkDeleteDialog.js\":\"335b9dd17b1aa0a9\",\"/knowledge-medium/pr-preview/pr-1957/src/components/DividerHandle.js\":\"35a72b6f37bffd55\",\"/knowledge-medium/pr-preview/pr-1957/src/components/DraftEditor.js\":\"c70bd2bd39757d62\",\"/knowledge-medium/pr-preview/pr-1957/src/components/GutterPill.js\":\"6f538b639978a0e3\",\"/knowledge-medium/pr-preview/pr-1957/src/components/Header.js\":\"57676f94bb2082ef\",\"/knowledge-medium/pr-preview/pr-1957/src/components/LazyBlockComponent.js\":\"343f5a3d39515bb6\",\"/knowledge-medium/pr-preview/pr-1957/src/components/Login.js\":\"f14e284960f5e90d\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ZoomableSurface.js\":\"def123aca21a91eb\",\"/knowledge-medium/pr-preview/pr-1957/src/components/editModeKeepalive.js\":\"db5be8d5c9eff27f\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyDisplay/PropertyDisplayScope.js\":\"7b461639e002c3d8\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"6c70a4bdbcdc5943\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyEditors/RefPropertyEditor.js\":\"e6ad69357c625b5e\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyEditors/RefTargetTypePicker.js\":\"9065ce34fc24753e\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyEditors/SelectPropertyEditor.js\":\"26e6cb7df1b3e741\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyEditors/TypesPropertyEditor.js\":\"f6d004496666a403\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyEditors/defaults.js\":\"8c979dbf18e7cd84\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyEditors/kernelValuePresets.js\":\"fa465473b21acc3c\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyEditors/selectablePresets.js\":\"1686605eab250ed1\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyEditors/typesPropertyUi.js\":\"c875bbf6fbdec30e\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyPanel/AddPropertyForm.js\":\"b3985ca594adec30\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyPanel/PropertyPicker.js\":\"f3fc9bea7274190e\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyPanel/PropertyRow.js\":\"3be4a51d0571111c\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyPanel/Rows.js\":\"4a8f3107da5f4571\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyPanel/actions.js\":\"78a1430c2a594627\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyPanel/declarationOnly.js\":\"2da78828983e3e0b\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyPanel/layout.js\":\"abdb3ef0c76c4052\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyPanel/model.js\":\"72008e4ca7225e14\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyPanel/shapeUi.js\":\"31907492e158475a\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyPanel/shapes.js\":\"80acd20600f357ef\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyPanel/usePropertyEditingActivation.js\":\"dd56b80a65ddabe5\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyPanel/visibility.js\":\"d8e17100f3147db6\",\"/knowledge-medium/pr-preview/pr-1957/src/components/propertyPanelSections.js\":\"961c85884e1478d1\",\"/knowledge-medium/pr-preview/pr-1957/src/components/references/BlockEmbed.js\":\"bcbed3f3307cdb75\",\"/knowledge-medium/pr-preview/pr-1957/src/components/references/BlockLink.js\":\"31843ae31afc071d\",\"/knowledge-medium/pr-preview/pr-1957/src/components/references/BlockRef.js\":\"41093bf87f0a4d85\",\"/knowledge-medium/pr-preview/pr-1957/src/components/references/CompactReferenceLink.js\":\"07376cda1036866b\",\"/knowledge-medium/pr-preview/pr-1957/src/components/references/ReferenceLink.js\":\"9ca8a3487d68863a\",\"/knowledge-medium/pr-preview/pr-1957/src/components/references/cycleGuard.js\":\"dcf8c254ee7aab24\",\"/knowledge-medium/pr-preview/pr-1957/src/components/references/cycleGuardContext.js\":\"29763e6398536b63\",\"/knowledge-medium/pr-preview/pr-1957/src/components/references/linkInteraction.js\":\"cdc5dc312741662d\",\"/knowledge-medium/pr-preview/pr-1957/src/components/references/referenceLayout.js\":\"5fb240b5d180a1cd\",\"/knowledge-medium/pr-preview/pr-1957/src/components/references/useBlockRefAncestors.js\":\"7ccc5fabca5e65f2\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/BlockGutter.js\":\"1113a0fd6529cca3\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/BlockInfoDialog.js\":\"62311a36311a7c6b\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/BlockReadText.js\":\"5dbc824c2dcb4073\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/BlockTypeBlockRenderer.js\":\"e71e4fc079ed58a6\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/BulletHoverCard.js\":\"6268b7f5ed9d6bb8\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/CodeMirrorContentRenderer.js\":\"2672c1f6ae0676fd\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"e327e999f659bb1d\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/ColumnResizeHandles.js\":\"02f35d85e8c81da3\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"092a50f923851ff3\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/DefaultBlockRenderer.js\":\"7eb9f7d6590f0070\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/LayoutRenderer.js\":\"1f0b1bd34a04f719\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/MarkdownContentRenderer.js\":\"7219ed95d3a274e9\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/MissingDataRenderer.js\":\"1104dafa2f600dcf\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/PanelRenderer.js\":\"57b3aa2ea4e3b99e\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/PropertySchemaBlockRenderer.js\":\"b46f67972a5c2203\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/TopLevelRenderer.js\":\"31657bf24e37c6b0\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/blockGutterMode.js\":\"1e54229308cd466c\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/blockTitleText.js\":\"d1fc4bd6e70be942\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/fieldCreationKeydown.js\":\"c328befe77754fbd\",\"/knowledge-medium/pr-preview/pr-1957/src/components/renderer/layoutRootContext.js\":\"0f985d40b2dd665a\",\"/knowledge-medium/pr-preview/pr-1957/src/components/typeChip/TypeChip.js\":\"05be3eb7a504b1d3\",\"/knowledge-medium/pr-preview/pr-1957/src/components/typeChip/chipStyle.js\":\"3dde1038e2adaaeb\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/anchored-floating.js\":\"a3fbfee88d82ae53\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/button.js\":\"d8e8bd81fc8abf79\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/card.js\":\"25b2c26607ccb974\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/checkbox.js\":\"b4d745a7f2997297\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/collapsible.js\":\"1be39e4254e92c2c\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/command.js\":\"68673f3eef5f129a\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/context-menu.js\":\"0b945561c04aab45\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/dialog.js\":\"86f9573decde840a\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/dropdown-menu.js\":\"105ffe9499a07b2b\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/floating-listbox.js\":\"2a7a803d7294547f\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/index.js\":\"c1d5500367ad5119\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/input.js\":\"5239e35a8e57deba\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/kbd.js\":\"2ff8038235d24522\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/label.js\":\"90f74b7e433ee0dd\",\"/knowledge-medium/pr-preview/pr-1957/src/components/ui/textarea.js\":\"d995222d5f06d55c\",\"/knowledge-medium/pr-preview/pr-1957/src/components/useEditModeYieldKeepalive.js\":\"0542d8f70a3bab05\",\"/knowledge-medium/pr-preview/pr-1957/src/components/util/BootFallback.js\":\"22e3c85dc326b50e\",\"/knowledge-medium/pr-preview/pr-1957/src/components/util/FocusedRowLazyMount.js\":\"6aa7bf7a7873e77d\",\"/knowledge-medium/pr-preview/pr-1957/src/components/util/LazyViewportMount.js\":\"9fee777723770b43\",\"/knowledge-medium/pr-preview/pr-1957/src/components/util/LocalDbCorruptionFallback.js\":\"96df346c12b57384\",\"/knowledge-medium/pr-preview/pr-1957/src/components/util/error.js\":\"035c5ca1c1d1ed8a\",\"/knowledge-medium/pr-preview/pr-1957/src/components/util/lazyMountRegistry.js\":\"766189e8d4828fe8\",\"/knowledge-medium/pr-preview/pr-1957/src/components/util/suspense.js\":\"7c1391c9d0b8f831\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/CreateWorkspaceDialog.js\":\"9500d92815d37344\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/PendingInvitations.js\":\"cf4fb45e00152d4d\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/SyncProgress.js\":\"67919285bc5e47a8\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/UnlockProgress.js\":\"eabc96a762d0a3a4\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/WorkspaceKeyGate.js\":\"52c660b1cf71b85f\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/WorkspaceSettingsDialog.js\":\"c6b587b7d388a7dc\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/WorkspaceSwitcher.js\":\"13c020ff40e0450a\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/WorkspaceSyncGate.js\":\"f625360792be47c7\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/conversion/ConversionFlow.js\":\"faa4218a48196937\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/conversion/ConversionFlowHost.js\":\"b57dbc69b6e99e6f\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/conversion/EncryptionSection.js\":\"8af5e2865f68fe83\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/conversion/attachmentPrompts.js\":\"eca101faee354140\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/conversion/bundleFolderPrompts.js\":\"424a3de736e2f567\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/conversion/conversionFlowDeps.js\":\"c4c0660c54eca5f5\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/conversion/conversionFlowStore.js\":\"095c6021ca6d7a08\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/conversion/flowUi.js\":\"420c00e0dff668ea\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/conversion/useConversionRun.js\":\"f1f98ef470491621\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/keyUi.js\":\"740ea95941bbed30\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/useCloseOnKeyLoss.js\":\"2304ccfab7591be6\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/useCloseOnServerE2ee.js\":\"ecbc38a27e503bc7\",\"/knowledge-medium/pr-preview/pr-1957/src/components/workspace/workspaceUnlocked.js\":\"3a3d76412c55b218\",\"/knowledge-medium/pr-preview/pr-1957/src/context/backgroundSubtree.js\":\"e9c495ed78b6de74\",\"/knowledge-medium/pr-preview/pr-1957/src/context/block.js\":\"32e5ae53e4a38134\",\"/knowledge-medium/pr-preview/pr-1957/src/context/layoutWsContext.js\":\"353ea94aef40a8a2\",\"/knowledge-medium/pr-preview/pr-1957/src/context/propertyDisplay.js\":\"a995dbddbbdd6a8c\",\"/knowledge-medium/pr-preview/pr-1957/src/context/repo.js\":\"2617c552f686e820\",\"/knowledge-medium/pr-preview/pr-1957/src/data/aliasClaim.js\":\"5fa49766185cee8a\",\"/knowledge-medium/pr-preview/pr-1957/src/data/aliasSeatNamespace.js\":\"c1b840ccf579485d\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/blockData.js\":\"83d6bdc888663368\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/blockType.js\":\"7743c345e2c111e7\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/changeScope.js\":\"5154a675afa72910\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/codecs.js\":\"0f7c0b85f0731f7d\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/derivedData.js\":\"db3de19dcdf0aa09\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/errors.js\":\"dff6dc62b47b14f5\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/events.js\":\"ba48ab58bd97843c\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/handle.js\":\"a3c21c75b087b889\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/index.js\":\"c3a8988235724b13\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/mutator.js\":\"1c4ca50cab3cb179\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/processor.js\":\"5bb31f0abe8b5aab\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/propertySchema.js\":\"0b055a848fa30bb9\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/query.js\":\"229ee00750cdb8c1\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/sameTxProcessor.js\":\"732d3deb608f1f52\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/schema.js\":\"a3c21c75b087b889\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/tx.js\":\"a3c21c75b087b889\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/typedBlockQuery.js\":\"8f8713956004c4ef\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/user.js\":\"06c5c009c07671af\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/valuePresetCore.js\":\"025cb0859ae64491\",\"/knowledge-medium/pr-preview/pr-1957/src/data/api/valuePresets.js\":\"8f165dc1a9bb7c6f\",\"/knowledge-medium/pr-preview/pr-1957/src/data/attachmentCleanerIOVerb.js\":\"8e3c9fdcaf509f6c\",\"/knowledge-medium/pr-preview/pr-1957/src/data/block.js\":\"55fdb385cca47158\",\"/knowledge-medium/pr-preview/pr-1957/src/data/blockCache.js\":\"a6886aa71ad8088c\",\"/knowledge-medium/pr-preview/pr-1957/src/data/blockId.js\":\"9a27dc33e33d8f7e\",\"/knowledge-medium/pr-preview/pr-1957/src/data/blockLiveness.js\":\"03e1181722a5906e\",\"/knowledge-medium/pr-preview/pr-1957/src/data/blockMerge.js\":\"00280784532d0b9f\",\"/knowledge-medium/pr-preview/pr-1957/src/data/blockSchema.js\":\"375534b48001267c\",\"/knowledge-medium/pr-preview/pr-1957/src/data/blockTypeLookup.js\":\"d8c8c5259b26f5c4\",\"/knowledge-medium/pr-preview/pr-1957/src/data/blockTypes.js\":\"c73cec239c754103\",\"/knowledge-medium/pr-preview/pr-1957/src/data/childrenView.js\":\"0f4f15579e7f4626\",\"/knowledge-medium/pr-preview/pr-1957/src/data/clientContext.js\":\"4c7a839cfcf5c681\",\"/knowledge-medium/pr-preview/pr-1957/src/data/dbFileSiblings.js\":\"14254f032bed3570\",\"/knowledge-medium/pr-preview/pr-1957/src/data/definitionSeeds.js\":\"5dc14bd438666354\",\"/knowledge-medium/pr-preview/pr-1957/src/data/derivedIds.js\":\"66b041672422029d\",\"/knowledge-medium/pr-preview/pr-1957/src/data/drawnSubtree.js\":\"1d84a68fb6ae0691\",\"/knowledge-medium/pr-preview/pr-1957/src/data/facetBridge.js\":\"6c76c5191bc61517\",\"/knowledge-medium/pr-preview/pr-1957/src/data/facets.js\":\"389c21af29558804\",\"/knowledge-medium/pr-preview/pr-1957/src/data/globalState.js\":\"f33dc934887be509\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/aliasClaimRederiveProcessor.js\":\"6acb5383f6e25ba5\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/ancestorBatch.js\":\"e0e3e6b35ba4f268\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/blockTypeTypeifyProcessor.js\":\"c306cce21d5d2cec\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/clientSchema.js\":\"0d333c8e26828e02\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/commitPipeline.js\":\"a1aee47f7bcf682b\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/devAssertions.js\":\"5cb0af237bf1200e\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/firstSync.js\":\"5d04fbf8395d107c\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/freshInitialLoad.js\":\"8ca7bbd84ac7d5d7\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/graphBackfillClaim.js\":\"0853504fbcbe4f32\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/handleStore.js\":\"17910c0b89946965\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/idleMarkerJobs.js\":\"eefa3f54221dd303\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/initialDownload.js\":\"ef9926f31c34d5a2\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/initializeClientDatabase.js\":\"fd4483a71f057308\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/jsonCanonical.js\":\"6f5b455718327779\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/kernelInvalidation.js\":\"d078d7537ea2b4b3\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/kernelProcessors.js\":\"4030f539c327f03e\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/kernelQueries.js\":\"0c3869ddd9a552cc\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/mergeTypeMembershipProcessor.js\":\"bdc7a91f096a3632\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/normalizeReferencesProcessor.js\":\"58e440cdcdc07cfc\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/poolInstrumentation.js\":\"4f1142121b38a64d\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/processorRunner.js\":\"5a67e1cac769de62\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/propertyCellBackfill.js\":\"07426f70d7443a89\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/propertyChildMint.js\":\"9a631a023c48f34b\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/propertyChildrenProcessor.js\":\"9182729d04c9d285\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/propertyDefinitionChangeProcessor.js\":\"c3c15c3b386f76b7\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/propertyDefinitionSynthesis.js\":\"2edfb49a383f59c5\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/propertyKeyScan.js\":\"33d3cb6babc5c988\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/propertySchemaResolution.js\":\"3ec030e8369df368\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/propertyValueEdits.js\":\"76a75e319c78492c\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/raiseProtocol.js\":\"c7cec51d88c78a13\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/readBatch.js\":\"858d4516619d8bb7\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/readerCatchUp.js\":\"3ae9e05d6d16787d\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/refProjection.js\":\"44be5f177533d27c\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/referenceTargetLookups.js\":\"97e8a7bb49c982b8\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/referenceTargetProcessor.js\":\"d4db723da544f8b5\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/replayMerge.js\":\"956d3a3cd805f96d\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/sqlBinds.js\":\"e9a783ed0f254a34\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"308b67ef964447ba\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/syncObserver/arrivalProcessors.js\":\"59e583bd5d439593\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/syncObserver/invalidate.js\":\"6ec7a620d1914c2c\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/syncObserver/materialize.js\":\"66bf5d8760714b06\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/syncObserver/observer.js\":\"54485e9d9ab5e2ba\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/syncObserver/reconcile.js\":\"9b24b2076eb71d00\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/timingMetrics.js\":\"7cd24ac4446db34c\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/treeQueries.js\":\"88cfd305f73065ca\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/txEngine.js\":\"8772ece0bf0b50a1\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/txSnapshots.js\":\"8d4f066282ec3d81\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/typedBlockQuery.js\":\"d8a8ee4a2a2450c4\",\"/knowledge-medium/pr-preview/pr-1957/src/data/internals/undoManager.js\":\"1677b7988b819880\",\"/knowledge-medium/pr-preview/pr-1957/src/data/invalidation.js\":\"7df4fdf9d6e7e2ea\",\"/knowledge-medium/pr-preview/pr-1957/src/data/kernelDataExtension.js\":\"52c58b41d4fc18b2\",\"/knowledge-medium/pr-preview/pr-1957/src/data/kernelPage.js\":\"c8ad6b7ebe73281f\",\"/knowledge-medium/pr-preview/pr-1957/src/data/kernelValuePresetCores.js\":\"50c7a444c87bb355\",\"/knowledge-medium/pr-preview/pr-1957/src/data/localDbCorruptionSignal.js\":\"e33d65b409ebb6d4\",\"/knowledge-medium/pr-preview/pr-1957/src/data/localDbStorage.js\":\"42db228e8ab30ee4\",\"/knowledge-medium/pr-preview/pr-1957/src/data/localDbVfs.js\":\"cd1d8d4999143fdd\",\"/knowledge-medium/pr-preview/pr-1957/src/data/localSchema.js\":\"6dc36d8d38028e35\",\"/knowledge-medium/pr-preview/pr-1957/src/data/maintenance.js\":\"eeb4dfd2607664b7\",\"/knowledge-medium/pr-preview/pr-1957/src/data/mergeProperties.js\":\"652e9b5d7c2b6a3c\",\"/knowledge-medium/pr-preview/pr-1957/src/data/metricsConsoleHook.js\":\"b65ba0346ca4c203\",\"/knowledge-medium/pr-preview/pr-1957/src/data/migrationsPage.js\":\"57e5b5c5aa287408\",\"/knowledge-medium/pr-preview/pr-1957/src/data/mutators.js\":\"d039df4ca1f95fc9\",\"/knowledge-medium/pr-preview/pr-1957/src/data/orderKey.js\":\"88795266f2285ac5\",\"/knowledge-medium/pr-preview/pr-1957/src/data/orderKeyPlacement.js\":\"cfee4f07b2e60a28\",\"/knowledge-medium/pr-preview/pr-1957/src/data/outlineSurface.js\":\"19d0b71db40d637d\",\"/knowledge-medium/pr-preview/pr-1957/src/data/pendingEditorContent.js\":\"b0e1fcab2ae1e7ab\",\"/knowledge-medium/pr-preview/pr-1957/src/data/pendingUploadsSql.js\":\"211442f64781c55d\",\"/knowledge-medium/pr-preview/pr-1957/src/data/pluginStateExtensions.js\":\"5a31e395cbc8e3c7\",\"/knowledge-medium/pr-preview/pr-1957/src/data/powerSyncLogger.js\":\"97c471c8a46a312d\",\"/knowledge-medium/pr-preview/pr-1957/src/data/projectorRuntime.js\":\"0ff86409d7e94795\",\"/knowledge-medium/pr-preview/pr-1957/src/data/properties.js\":\"6fa37c3a1c4a2fa7\",\"/knowledge-medium/pr-preview/pr-1957/src/data/propertiesPage.js\":\"e1f4a541e6e2e4c4\",\"/knowledge-medium/pr-preview/pr-1957/src/data/propertyChildren.js\":\"543978c248634d2a\",\"/knowledge-medium/pr-preview/pr-1957/src/data/propertyDefinitionFanout.js\":\"bd741dcea490843a\",\"/knowledge-medium/pr-preview/pr-1957/src/data/propertyDefinitionMetadata.js\":\"d3ba16adc916feb6\",\"/knowledge-medium/pr-preview/pr-1957/src/data/propertyDefinitionRegistry.js\":\"71a551741cb4d761\",\"/knowledge-medium/pr-preview/pr-1957/src/data/propertyDisplayMode.js\":\"ebf1db70de8e9e97\",\"/knowledge-medium/pr-preview/pr-1957/src/data/propertyRowCreation.js\":\"de09afc5d566bc37\",\"/knowledge-medium/pr-preview/pr-1957/src/data/propertySchemaCreation.js\":\"4ca424166a843af7\",\"/knowledge-medium/pr-preview/pr-1957/src/data/propertySeeds.js\":\"7132cc7a189a9a49\",\"/knowledge-medium/pr-preview/pr-1957/src/data/recentsPage.js\":\"8d882ea13d5befc4\",\"/knowledge-medium/pr-preview/pr-1957/src/data/refTargetComparableProperty.js\":\"94faea4b7ebc5e8d\",\"/knowledge-medium/pr-preview/pr-1957/src/data/referenceBlock.js\":\"dab7c2c4586deab4\",\"/knowledge-medium/pr-preview/pr-1957/src/data/rejectedUploads.js\":\"893135eba3871b92\",\"/knowledge-medium/pr-preview/pr-1957/src/data/releasePowerSyncConnection.js\":\"d13431c4d15ec609\",\"/knowledge-medium/pr-preview/pr-1957/src/data/repo.js\":\"0be14dacb6f9b329\",\"/knowledge-medium/pr-preview/pr-1957/src/data/repoProvider.js\":\"35cf28b2c347bc5d\",\"/knowledge-medium/pr-preview/pr-1957/src/data/rowProperty.js\":\"09adb9dd420b5455\",\"/knowledge-medium/pr-preview/pr-1957/src/data/searchFilter.js\":\"02957c037a2cd07c\",\"/knowledge-medium/pr-preview/pr-1957/src/data/seedIdentityLedger.js\":\"7008fa3715690893\",\"/knowledge-medium/pr-preview/pr-1957/src/data/stateBlocks.js\":\"61b3956f64361112\",\"/knowledge-medium/pr-preview/pr-1957/src/data/structuralEditPolicy.js\":\"338fba70b33e650c\",\"/knowledge-medium/pr-preview/pr-1957/src/data/structuralInsert.js\":\"7767b957425a58de\",\"/knowledge-medium/pr-preview/pr-1957/src/data/subtreeDelete.js\":\"31011a933da1f2f5\",\"/knowledge-medium/pr-preview/pr-1957/src/data/syncStreamLock.js\":\"ea876a829930975a\",\"/knowledge-medium/pr-preview/pr-1957/src/data/syncedTableSqlRecognizer.js\":\"04a49b21571470d2\",\"/knowledge-medium/pr-preview/pr-1957/src/data/syncedTableWriteGuard.js\":\"a07ac38a1031aa5b\",\"/knowledge-medium/pr-preview/pr-1957/src/data/targets.js\":\"ad522c0f8dc3f3b9\",\"/knowledge-medium/pr-preview/pr-1957/src/data/typeColors.js\":\"8a695a68c374a1e0\",\"/knowledge-medium/pr-preview/pr-1957/src/data/typeDefinitionMetadata.js\":\"acb8391e34a8d02b\",\"/knowledge-medium/pr-preview/pr-1957/src/data/typeDefinitionRegistry.js\":\"b7003f7d5743525c\",\"/knowledge-medium/pr-preview/pr-1957/src/data/typeExtraction.js\":\"2e36a9951a449fe2\",\"/knowledge-medium/pr-preview/pr-1957/src/data/typeInitialValues.js\":\"cbb44063a30a447c\",\"/knowledge-medium/pr-preview/pr-1957/src/data/typePropertyGroups.js\":\"f84d652c1ed415ad\",\"/knowledge-medium/pr-preview/pr-1957/src/data/typeSeeds.js\":\"13c1fff052d25fcf\",\"/knowledge-medium/pr-preview/pr-1957/src/data/typeTagger.js\":\"d4e5bce0a429af82\",\"/knowledge-medium/pr-preview/pr-1957/src/data/typedRecords.js\":\"52065e9c9d2e501b\",\"/knowledge-medium/pr-preview/pr-1957/src/data/typesPage.js\":\"421ce8a71036c584\",\"/knowledge-medium/pr-preview/pr-1957/src/data/userPrefs.js\":\"28dde07a8e5daeb7\",\"/knowledge-medium/pr-preview/pr-1957/src/data/userSchemasService.js\":\"8fa979f8e682409a\",\"/knowledge-medium/pr-preview/pr-1957/src/data/userTypesService.js\":\"23a4145944873e27\",\"/knowledge-medium/pr-preview/pr-1957/src/data/valuePresetRegistry.js\":\"073670db56ffc323\",\"/knowledge-medium/pr-preview/pr-1957/src/data/visibleChildren.js\":\"adc1d9a1d8ed16b3\",\"/knowledge-medium/pr-preview/pr-1957/src/data/workspaceConversion.js\":\"0cd2b20859aa22ac\",\"/knowledge-medium/pr-preview/pr-1957/src/data/workspaceFirstSync.js\":\"3a60e11e58b8385a\",\"/knowledge-medium/pr-preview/pr-1957/src/data/workspaceIdNamespace.js\":\"741299bfa8710783\",\"/knowledge-medium/pr-preview/pr-1957/src/data/workspaceSchema.js\":\"6b2e28892f1e7a76\",\"/knowledge-medium/pr-preview/pr-1957/src/data/workspaces.js\":\"698065922ac986f2\",\"/knowledge-medium/pr-preview/pr-1957/src/data/writeAheadLog.js\":\"87ae29764e431e5c\",\"/knowledge-medium/pr-preview/pr-1957/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1957/src/editor/BlockPasteShellDecorator.js\":\"43ac1aa2f0bee32c\",\"/knowledge-medium/pr-preview/pr-1957/src/editor/atTrigger.js\":\"30a9c93e0102574a\",\"/knowledge-medium/pr-preview/pr-1957/src/editor/autocomplete.js\":\"b5f632a7c5c51c6d\",\"/knowledge-medium/pr-preview/pr-1957/src/editor/codeMirrorExtensions.js\":\"1ca5f57a3c385442\",\"/knowledge-medium/pr-preview/pr-1957/src/editor/contentFlush.js\":\"8cea5bbb48c7f4ac\",\"/knowledge-medium/pr-preview/pr-1957/src/editor/defaultInteractions.js\":\"52b13424e467f84d\",\"/knowledge-medium/pr-preview/pr-1957/src/editor/editSettleSignal.js\":\"0a26715f12fb7b88\",\"/knowledge-medium/pr-preview/pr-1957/src/editor/insertImage.js\":\"24204ed69992f1d3\",\"/knowledge-medium/pr-preview/pr-1957/src/editor/referenceCompletionRange.js\":\"9f8f44a19bb44dec\",\"/knowledge-medium/pr-preview/pr-1957/src/editor/referenceTargetTypes.js\":\"6d2074c54668c1a1\",\"/knowledge-medium/pr-preview/pr-1957/src/editor/syntaxContext.js\":\"752205ae89d54f3e\",\"/knowledge-medium/pr-preview/pr-1957/src/editor/triggerMatch.js\":\"faf9fc5a5c09ff51\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/AppRuntimeProvider.js\":\"fb0b16fff03cb4c1\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/BlockFocusShellDecorator.js\":\"62efcc0e68342a1c\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/ExtensionRenderBoundary.js\":\"c110f38822e32494\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/PanelContentRecovery.js\":\"cc58581b5b393194\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/apiCatalog.js\":\"1e47e2a34dd5d4d0\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/appRuntimeController.js\":\"6c9d822bd67101f3\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/approveExtensionHere.js\":\"e1976eb7ed1826c0\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/armedCutAppMount.js\":\"7d455b3a709bc584\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/batchableKeyedStore.js\":\"0083a15a9ee1b500\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/blockInteraction.js\":\"bfd661188103ebb6\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/blockSelectionAction.js\":\"c2872b0ff2a23d4d\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/buildApprovalRecord.js\":\"398020e2035ac374\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/compileExtensionModule.js\":\"af062fee9ccf29ce\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/compiledModuleCache.js\":\"3937e35fc358b291\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/continuousGestures.js\":\"a1f1811de11dd6b8\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/core.js\":\"bf95d6c0c5627dd0\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/defaultRenderers.js\":\"06285735c3ecfb60\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/definitionFanoutAppMount.js\":\"29e228fb202d269e\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/dialogAppMount.js\":\"56e8e4d839f665a5\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/dynamicExtensionSeeds.js\":\"1bf6a57342434a2e\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/dynamicExtensions.js\":\"c1b71310900794b6\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/exampleExtensions.js\":\"348f36797dcee299\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/extensionApprovalStatus.js\":\"d23aaa118cfa0af3\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/extensionImportPolicy.js\":\"91188c2299d8254c\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/extensionLoadErrorToast.js\":\"9738edd332efe074\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/extensionLoadErrors.js\":\"e5b7337870d321f4\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/extensionLookup.js\":\"1b7160b817334f06\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/extensionToggles.js\":\"31174a78d69f5a8a\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/extensionUtilitiesCss.js\":\"291ed540b5e4b6f0\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/kernelPageDeletionGuard.js\":\"a4da63183907b3c3\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/liveRuntime.js\":\"b121e7c92341f6fd\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/normalizeExtensionSource.js\":\"ffcf30fc0638e387\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/openExtensionsSettings.js\":\"b0257d6043d6f5af\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/overridesCache.js\":\"e381895d1d0a450c\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/pluginIds.js\":\"3d44e044e701432e\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/processorRejectionToast.js\":\"b35d26e8217b4bc9\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/runtimeActions.js\":\"04e797d2080520c5\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/runtimeContext.js\":\"1321220682fddd50\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/staticAppExtensions.js\":\"e270823e75415b72\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/staticDataExtensions.js\":\"8467d58001d6419f\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/toastAppMount.js\":\"5ffac37ef6c811c0\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/transpileExtension.js\":\"d3b5d97b6ae28ea9\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/useOverrides.js\":\"0344aee62936e7eb\",\"/knowledge-medium/pr-preview/pr-1957/src/extensions/useShortcutSurfaceActivations.js\":\"236c8d2f394faf5c\",\"/knowledge-medium/pr-preview/pr-1957/src/facets/discoverToggleTree.js\":\"73052a76388c785f\",\"/knowledge-medium/pr-preview/pr-1957/src/facets/facet.js\":\"568067cc9a3f40f7\",\"/knowledge-medium/pr-preview/pr-1957/src/facets/resolveAppRuntime.js\":\"7d948a3df1881079\",\"/knowledge-medium/pr-preview/pr-1957/src/facets/runtimeEvents.js\":\"9d67bb0ce72d13b0\",\"/knowledge-medium/pr-preview/pr-1957/src/facets/togglable.js\":\"e8cced3cd4caa2de\",\"/knowledge-medium/pr-preview/pr-1957/src/facets/variantFacet.js\":\"339a877e045959e6\",\"/knowledge-medium/pr-preview/pr-1957/src/facets/verbFacet.js\":\"584639e47ed7c79e\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/block.js\":\"9930ba68810ba03b\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/focusedChild.js\":\"57d46ee0f459c21b\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/propertySchemas.js\":\"984329e24cec4492\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/typeRegistry.js\":\"e9cdeaf69d972b98\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/useAncestorCrumbs.js\":\"05655538c827f4fa\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/useAutocompleteListbox.js\":\"0028f497cf85bb37\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/useDebouncedSearch.js\":\"93f4e58ae72fa09a\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/useDebouncedValue.js\":\"13e571c34e51b9f7\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/useFacetValue.js\":\"3cf85b2ab0a22a77\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/useIsFocalRender.js\":\"7de33d1dcc9ac43e\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/useIsReadOnly.js\":\"d6b884e73fd6ef04\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/useMaterializeBacklog.js\":\"2f7a98d6649a276c\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/useMinuteClock.js\":\"d77750fe69737b69\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/usePanelLayoutProjection.js\":\"74fce3d2a155ff84\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/usePendingInvitations.js\":\"126493d84daa5bb7\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/useRendererRegistry.js\":\"5e9a124067a87868\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/useRetainedFieldRows.js\":\"27450a90bce45f9e\",\"/knowledge-medium/pr-preview/pr-1957/src/hooks/useWorkspaces.js\":\"a547ceaa55c75951\",\"/knowledge-medium/pr-preview/pr-1957/src/lib/utils.js\":\"1714760f8d0e4f27\",\"/knowledge-medium/pr-preview/pr-1957/src/main.js\":\"30e56c272c2cf4b8\",\"/knowledge-medium/pr-preview/pr-1957/src/markdown/MarkdownImage.js\":\"5dd69c18b8285901\",\"/knowledge-medium/pr-preview/pr-1957/src/markdown/blockSeparators.js\":\"2ad72b736ca98d19\",\"/knowledge-medium/pr-preview/pr-1957/src/markdown/context.js\":\"565d9eed9e19e329\",\"/knowledge-medium/pr-preview/pr-1957/src/markdown/defaultMarkdownExtension.js\":\"58e4dd4763361653\",\"/knowledge-medium/pr-preview/pr-1957/src/markdown/extensions.js\":\"f9772079d1ca677e\",\"/knowledge-medium/pr-preview/pr-1957/src/markdown/renderMarkdownHtml.js\":\"2d40e4200604cf4b\",\"/knowledge-medium/pr-preview/pr-1957/src/minimal-editor.js\":\"122cda90a32d2cb5\",\"/knowledge-medium/pr-preview/pr-1957/src/paste/armedCut.js\":\"59e31cdf1d540508\",\"/knowledge-medium/pr-preview/pr-1957/src/paste/captureMediaVerb.js\":\"5aaa4ca7ebbd78ca\",\"/knowledge-medium/pr-preview/pr-1957/src/paste/clipboard.js\":\"f642492493582054\",\"/knowledge-medium/pr-preview/pr-1957/src/paste/decision.js\":\"538c897e7a4101d6\",\"/knowledge-medium/pr-preview/pr-1957/src/paste/operations.js\":\"ef96b0cdfeeb06af\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/account-header/AccountHeaderItem.js\":\"55d8095e941e74b6\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/account-header/index.js\":\"f2c4e42490f52a13\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"73f12f6682b52517\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-dispatch-companion/askAgent.js\":\"96481a373c5b76c6\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-dispatch-companion/askedStore.js\":\"5a3ee5188bd1793b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"400583a3a4bdaa85\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-dispatch-companion/chipState.js\":\"e72fcf22732eb053\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-dispatch-companion/dataExtension.js\":\"03fd9c89cfe5dc99\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-dispatch-companion/index.js\":\"0f7031524dd6527d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"4602dd3dec3dea23\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-dispatch-companion/retryAgent.js\":\"3de725e8b120a7dc\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-dispatch-companion/schema.js\":\"550013fc183b5565\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/AgentTokensDialog.js\":\"75773e2104159947\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/BridgePairingDialog.js\":\"044a4b49cc8faa94\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/addMedia.js\":\"c55125246f4c93ee\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/agentViews/backlinks.js\":\"5097c7e80ddd445d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/agentViews/block.js\":\"71e7b2b736636376\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/agentViews/context.js\":\"cf9b658ee53e1e11\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/agentViews/displayIds.js\":\"2ad7636c269695fd\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/agentViews/index.js\":\"c61fd410c20d4b3a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/agentViews/outline.js\":\"f87c0d93bfeec268\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/agentViews/properties.js\":\"9b5d8c5553064214\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/agentViews/refs.js\":\"7cebc0890ce87e2c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"a7cdbd899eb5f069\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/agentViews/search.js\":\"559a1be7c36d13f0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/agentViews/shared.js\":\"8d4ed03bb8664411\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"1364917bbb5cbfed\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/agentViews/text.js\":\"7c8f76896f1c0edf\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/agentWrites.js\":\"7a5c42ac275fe8a5\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/authoringCatalog.js\":\"9a92a88665995f84\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/blockRefTargets.js\":\"54a4e28a35363b26\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/bridge.js\":\"ae87b571682d31ad\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/bridgeLoop.js\":\"c83fa2c354702ced\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/changeHistory.js\":\"20c7f849b792324b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/commands.js\":\"075f4989ad798868\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/commentsCommands.js\":\"6e4daf8874935e54\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/dataExtension.js\":\"44a385cfbaea4d08\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/dataModelGuide.js\":\"35904a9b6375089b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/dayPropertyInputs.js\":\"e84da49b5f95569f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/describeRuntime.js\":\"98068959e750720b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/extensionLint.js\":\"29793ae5559664b0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/grainAudit.js\":\"6e45d7e92dcf79bb\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/healthCommand.js\":\"052f00ee2dd9b966\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/index.js\":\"4d6de8d6810b2290\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/presetIdentity.js\":\"cac7a4346a6f34f5\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"6f14c65d36e8abe4\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/readMedia.js\":\"5173cda4227c5698\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/schema.js\":\"9524c9c7eafb7373\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/serialization.js\":\"f3297c49126a8eba\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/targets.js\":\"389ccc0353b08303\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/tokens.js\":\"08647ea4cba18882\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/watchEvents.js\":\"d6b1e923888e7d04\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/workspaceGuard.js\":\"97db5677c96728d9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/agent-runtime/writeCommands.js\":\"cdceb40a317bde5d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/alias/AliasCollisionToast.js\":\"bd1cdae8e735a031\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/alias/DuplicateNameBanner.js\":\"f02b11040d61e939\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/alias/collisionMerge.js\":\"99cf0b31e6ee77c8\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/alias/dataExtension.js\":\"d99118812bccfe63\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/alias/index.js\":\"50f18d86b7b8810b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/alias/mergeCollisionAction.js\":\"66b24f1286964ed3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/alias/pageStyling.js\":\"253b73ad802b6646\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/alias/rejectionToast.js\":\"cf3da8bc60357b85\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/alias/syncProcessor.js\":\"96e6e6de74cd9aca\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/actions.js\":\"ca958858c64ca297\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/addComment.js\":\"56939e01b9408f9e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/anchor.js\":\"8c149dcddbcc69ae\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/anchorState.js\":\"ef42f5cd721172a0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/commentCard.js\":\"de8377f6b8c27eaf\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/commentLinks.js\":\"ed3055640aa72270\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/commentMoveActions.js\":\"f2d16538fc4aef38\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/commentTargetPicker.js\":\"d0fe262fc920c4d0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/confirmThreadDeletion.js\":\"e779d063879956ad\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/container.js\":\"3e80af3e011f2d1e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/dataExtension.js\":\"541d834385c66304\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/deleteComment.js\":\"d28139b1fbbdb676\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/highlights.js\":\"e9180e59dd87d497\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/index.js\":\"55fcb35f59cccac0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/linkedCommentsPill.js\":\"5566ade711e5eaa7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/margin.js\":\"cec62ae618c4789c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/marginAnchorLinks.js\":\"524987dd76dfdd99\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/marginSchema.js\":\"2189af7eed634566\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/newComment.js\":\"8db0a054e76521d6\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/placement.js\":\"459542903dd060d7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/queries.js\":\"5fc9054baf9f0f63\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/quotePosition.js\":\"05b3dcb0e2c5ed8b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/quotedIn.js\":\"dd6f17fdb8419933\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/quotedRange.js\":\"6fc9cc5f7d2ff11c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/rangeRefs.js\":\"645634822e5959c3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/readHighlights.js\":\"d3cd01ae4cbf83fb\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/readSelection.js\":\"ab425e604901f89f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/readSelectionUi.js\":\"6cad77d0ff1553f6\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/reanchor.js\":\"71bf2ad37988c772\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/schema.js\":\"66cf19f69840e336\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/scope.js\":\"5b6718f6d1aca628\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/scopeThreads.js\":\"d392cee69850ae7e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/splitRetarget.js\":\"cf8cdc2b4bbe3208\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/suggestionCard.js\":\"21423fd96e101de0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/suggestions.js\":\"0da38c8be5dcafaa\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/summaries.js\":\"1e6eb3e498ba5aed\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/summaryBatch.js\":\"54763b76adc09cae\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/surface.js\":\"6590c408ca2ddd1e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/threadNavigation.js\":\"2fe96fa201b04d47\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/threads.js\":\"ba1a16311785c28f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/ui.js\":\"27c99d52cb863a5c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/annotations/uiStore.js\":\"4f526c10364029af\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/app-intents/appIntents.js\":\"246fdc53a339e821\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/app-intents/index.js\":\"93a9fb25bcf3b449\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/app-update-prompt/index.js\":\"444b17100dd58421\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/app-update-prompt/status.js\":\"3d893e96b1a570d5\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"d6ef91942614b58f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/MediaBlockRenderer.js\":\"3e2c86359e57e315\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/MediaDownLaneReplicator.js\":\"6f8855a7f2d3eab4\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/MediaUploadReconciler.js\":\"dd12f71c7634bb65\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/assetDownLane.js\":\"e065814381f388f7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/assetResolver.js\":\"a0c04b722f41f50a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/assetUpload.js\":\"68fc5d8f260fd0b9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/attachmentCleanerIO.js\":\"42583a4d603afe21\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/audit/supabaseAuditIO.js\":\"28709a6c026f1056\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/blobStore.js\":\"e704da42b84c1e19\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/browserMedia.js\":\"d70458bb31c09e77\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/byteStore.js\":\"5b57d2fb9fe56ad0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/cleanerIO.js\":\"cca0d924e196f18d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/cleanupAttachments.js\":\"f53eae01713a5c33\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/dataExtension.js\":\"a3a0d69e1e3a6c03\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/downLane.js\":\"d0b6cb0068d3003b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/index.js\":\"93d14f5287f21797\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/insertImageContribution.js\":\"4c5e7539acc78963\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/laneArming.js\":\"03fa121c42aa798d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/laneLock.js\":\"45faeb6bdc536351\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/mediaBlock.js\":\"53675269ec4bc678\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/mediaCapture.js\":\"6030df260232d938\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/mediaLanes.js\":\"cc0dc863cf76ff77\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/mediaViewers.js\":\"de2d8f19352fb099\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/mediaViewersFacet.js\":\"83b8a2908b45009f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/pasteCapture.js\":\"3471e7e4bafc4bac\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/resolver.js\":\"fe46100f26886475\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/retryUploadsAction.js\":\"6b730c6ea11591ab\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/storagePaths.js\":\"ab53d21203516886\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/uploadDrain.js\":\"92894858da2cfe4f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/uploadLaneStatus.js\":\"d8c9778d427ed88e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/uploadReconcile.js\":\"d12fd34def989a3c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/uploadRecovery.js\":\"77a0392843671037\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/uploadStore.js\":\"d9d814505ce37207\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/attachments/useAssetObjectUrl.js\":\"053cfaee1d33de3e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"a7238ff7599f30a4\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks-view/BacklinksViewSection.js\":\"62b6a4083060a9a5\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks-view/facet.js\":\"d4f661cc2b8b7941\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks-view/index.js\":\"903a91f09243adcc\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks-view/prop.js\":\"ce1a28ca0d4ed44d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/BacklinkFilters.js\":\"0ed8be7c8a5c2328\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"56782a8ccc3ab203\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/BlockEntry.js\":\"dc9496abbef7efe0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/LinkedReferences.js\":\"9da857108f60dbca\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"6d3cd5e153fa6bfc\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/dailyNoteDefaults.js\":\"fb23906e5a674a3a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/dataExtension.js\":\"b422d13966bf88f0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/edgeExclusions.js\":\"e9b97a54690046cd\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/filterProperty.js\":\"9127d03f10a27cdd\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/index.js\":\"828e8ccc697f1db2\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"94c3c8ddf44bcbd5\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/inline-counts/applies.js\":\"a0ea2b1c39dd7418\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/inline-counts/countQuery.js\":\"d47ed406807089df\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/inline-counts/expansionStore.js\":\"de7d5b4a40f7114d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/inline-counts/index.js\":\"479d7514575560cc\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"47d05b03be4e3523\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/presentationInvalidation.js\":\"bf066e52e661d5ba\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/propertyEditorOverride.js\":\"d23b72e1e2e0be02\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/propertyFilter.js\":\"b593fabe09d30753\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/query.js\":\"89647f14411fb2b4\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/resolveFilter.js\":\"59ec0e14f7a67f2c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/sourceBatch.js\":\"31307b9d13338632\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/sources.js\":\"204c5cfbef3d46a9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/useBacklinks.js\":\"e5b6ccd563925592\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"a71c798318a11a8a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/birthday/BirthdayCelebration.js\":\"cabb4353774f76e9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/birthday/BirthdayOverlay.js\":\"4f2d439f13ddd598\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/birthday/gate.js\":\"bb64b187c03b5556\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/birthday/index.js\":\"46b542e718006625\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/birthday/wolfTheme.js\":\"56743a9118ccbb1f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-drag/BlockDragLayer.js\":\"5a14c47d26243032\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-drag/dragController.js\":\"21435ab944e2f8da\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-drag/dropTarget.js\":\"2958fe8828ac7aac\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-drag/index.js\":\"5fa38843fd3d5730\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-drag/projection.js\":\"4a6cc641c21203ec\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-info/BlockMetaCard.js\":\"3e6ce27940a0182d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-info/index.js\":\"9f5135588000c7ec\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-tagging/AddTagDialog.js\":\"d7a7f7f7a9a3a869\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"a5245af905ef1e3a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-tagging/TagNameIssueHint.js\":\"69b40009ac42eb27\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-tagging/addTagAction.js\":\"f5af2bb0072d583f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-tagging/appendTag.js\":\"da8a8cca618dd5f0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-tagging/config.js\":\"8a1a2f845a2bbb3b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-tagging/dataExtension.js\":\"9cd3bf6972d294be\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-tagging/index.js\":\"32bfb7b66bc14f2a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/block-tagging/propertyEditorOverride.js\":\"8daf37f018862680\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/breadcrumbs/BreadcrumbList.js\":\"346ffe946ed78360\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"be6983c94ebfa52c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/breadcrumbs/Breadcrumbs.js\":\"9eb59ab32c810c10\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"985b7ebe442a2197\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"a0f62969b3f3ad1f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/breadcrumbs/index.js\":\"adec5ec2cab4d6af\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"9c300d623255e57c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/character-counter/CharacterCountItem.js\":\"2d81a267b7710f92\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/character-counter/ProfilePropertyEditor.js\":\"ed6a0aa7d1970dbc\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/character-counter/actions.js\":\"5aa11b348fb0acae\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/character-counter/blockType.js\":\"2b983f45953ff0f6\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/character-counter/charCount.js\":\"e8e89d441757e269\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/character-counter/dataExtension.js\":\"74316017544b44b8\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/character-counter/index.js\":\"4355d7ab3df9ea6c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/character-counter/profiles.js\":\"ff3d4f8a2b050063\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/character-counter/properties.js\":\"ecaa08d4c8ea40da\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/character-counter/subtree.js\":\"330c950a07161d05\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/character-counter/textCounts.js\":\"ba66c6eb2bd9204a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/colemak-keybindings/index.js\":\"882b498cbc5cd57d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/command-palette/CommandPalette.js\":\"7f5472e9338b781b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/command-palette/HeaderItem.js\":\"cc1bf052519f8123\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/command-palette/context.js\":\"dd137d8453aaec65\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/command-palette/index.js\":\"2275d7d89fd877cc\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/command-palette/selection.js\":\"a1d1f7c26bca9112\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/command-palette/toggleStore.js\":\"7c27051de82b8c1f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/command-palette/useCommandPaletteActions.js\":\"68e00cd29296ecda\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/contributors/ContributorBadges.js\":\"76dbb1f020e4ec8a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/contributors/ProfilePicture.js\":\"0bcadd59c767db42\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/contributors/author.js\":\"06ccb7cffbc3eff5\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/contributors/codeMirrorExtensions.js\":\"df6c5965a806c703\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/contributors/dataExtension.js\":\"44900385d6de529f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/contributors/index.js\":\"54c4c976f0693418\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/contributors/mentionAutocomplete.js\":\"65254bce061f7996\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/contributors/processor.js\":\"153fc782c116ba7b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/contributors/profiles.js\":\"d5705e31a3c5b263\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/contributors/queries.js\":\"2445d2fbb7910c9c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/contributors/schema.js\":\"1c097a6f7dba4d70\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/contributors/useCommentAuthor.js\":\"bf504c948f68728b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"337825e7480419ad\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/cursor-follows-scroll/followOrigin.js\":\"b922eb49c2810c80\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/cursor-follows-scroll/index.js\":\"b0e3257dbf205e80\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"421831053f2b2863\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"26d5a4a9bbd0a088\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/CalendarGrid.js\":\"055acdcc83afaeba\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/DailyNotePicker.js\":\"5de82f728d690c49\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"e20ae35db00f1aa4\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/DateNavDecorator.js\":\"57f49f7c6200c506\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/DateScrubOverlay.js\":\"b03327ff751d651b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/DayPropertyControl.js\":\"780fc4dc2c0c7c79\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/DayValueReferenceControl.js\":\"0a0cc9667158ba4e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/HeaderItem.js\":\"537793671cf9695c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/ReschedulePicker.js\":\"6b60a777c8a48d07\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/SpreadDatesDialog.js\":\"4d8418a815c4d154\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/actions.js\":\"a8fbbc67c2028d61\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/blockDateAdapter.js\":\"7804b35e93220d11\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/calendar.js\":\"d7af19b8813657ae\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/dailyNotes.js\":\"18e6d5a5e4fdb159\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/dataExtension.js\":\"11f87671e37cdacd\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/dateScrubActions.js\":\"58d1746b3a0e2984\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/dateScrubGesture.js\":\"81ce7c46599a2b0b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/dateScrubGestureActions.js\":\"1872a9281685caae\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/dateScrubRecognizer.js\":\"cff4abd5d0caf05e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/dayProperty.js\":\"9f0a5573b70fad08\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"15e2f95364ca10f6\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/deletionGuard.js\":\"e07d2dfaef088d53\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/dueQuery.js\":\"33f4d9ca8055952d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/index.js\":\"aa7df640fe412033\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/landing.js\":\"8a350671f3dbfd2b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/localSchema.js\":\"a0933e0272e0c908\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/referenceDateAdapter.js\":\"691389b9eff2f48c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/rescheduleAction.js\":\"3440928b9f24d804\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/schema.js\":\"194e22d32966f692\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/spreadBlockDates.js\":\"59ae19f58b3884f7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/spreadDatesAction.js\":\"325674300a0403aa\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/today.js\":\"cbb2b6808e66ef45\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"e2fe31c7e4f9e0da\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"d84c591814caf581\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/data-integrity/audit.js\":\"de6e96e2b4aa7c17\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/data-integrity/auditAction.js\":\"95e102cf210356d8\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/data-integrity/auditRanges.js\":\"9d8b60cdc4ba12c3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/data-integrity/diagnosticsSource.js\":\"6a90294e063990ff\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/data-integrity/divergenceScan.js\":\"37cfd0e10fe6cfa2\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/data-integrity/index.js\":\"0d8e6cc1d2b13495\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/data-integrity/propertyChildrenChecks.js\":\"a6e4b903a1eaf09c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/data-integrity/referencesMirror.js\":\"1221a6c7b56807d3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/data-integrity/rowJson.js\":\"96ac4c5e0c4d7ef5\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/data-integrity/schedule.js\":\"0d6b77efd3a67278\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/data-integrity/store.js\":\"dc004115421bc2e1\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-maintenance/action.js\":\"ba2917ffa87d82a7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-maintenance/index.js\":\"939660efed29c93b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-maintenance/plugin.js\":\"64e3131573b806e0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"ce173bc8be395ca9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-mirror/actions.js\":\"9f4bf392aa75177a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-mirror/changeMarker.js\":\"93df8c6ac7b1d78a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-mirror/diagnostics.js\":\"18525192fb513d60\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-mirror/fileSystemAccess.js\":\"75a713e794caae3d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-mirror/filenames.js\":\"e2f7d0cfcb7e5e69\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-mirror/index.js\":\"ea602eda68fc3246\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-mirror/mirror.js\":\"79ea96bc6c69f5ef\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-mirror/runLock.js\":\"2807f00bfc0ac6d7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-mirror/runtimeHealth.js\":\"04bb4893628ccabf\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-mirror/schedule.js\":\"e63aecf85c7dbeb2\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/db-mirror/store.js\":\"8e7529e5ba8bb4f3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/default-themes/index.js\":\"c52fdb90a1d5f2af\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/default-themes/themes.js\":\"a5cf7934772ad4ff\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/diagnostics/facet.js\":\"5a42ebb70a493195\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/diagnostics/useDiagnostics.js\":\"6b136e4eb8502102\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extension-prompts/dismissals.js\":\"1ba2e35d4fdecc30\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extension-prompts/index.js\":\"2a67b84ad3bde696\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extension-prompts/status.js\":\"884f71bccf61bb40\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extension-prompts/store.js\":\"e82d5a535c837875\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"5c807cbaaa139137\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extensions-settings/ExtensionsSettings.js\":\"fd115a2f00cc1efc\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extensions-settings/actions.js\":\"d230cbd1be2d01d6\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extensions-settings/config.js\":\"0c87addb7a90abf5\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extensions-settings/dataExtension.js\":\"2ac739f3492845c1\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extensions-settings/effect.js\":\"860d38ab40869940\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extensions-settings/index.js\":\"70b7ed72464a6494\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extensions-settings/propertyEditorOverride.js\":\"18ebc1c25f1833ea\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extensions-settings/useToggleTree.js\":\"ab67ebf7b97402b8\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extract-type/ExtractTypeDialog.js\":\"9e134bb9b761ee44\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"28d3a32def8e42f0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extract-type/PropertyShapePicker.js\":\"9498dadd2c1a699d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extract-type/action.js\":\"96a063170fa8aae1\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/extract-type/index.js\":\"2f570e3f4a843cb1\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/find-replace/FindReplaceDialog.js\":\"c779b8deb695c558\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/find-replace/HeaderItem.js\":\"0882c97a3b7eee4d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/find-replace/dataExtension.js\":\"ab02df7a66bd39ed\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/find-replace/index.js\":\"dcf577c85b6748e4\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/find-replace/search.js\":\"528c8eac6348d187\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/find-replace/toggleStore.js\":\"4574a6e5a3bc2aa1\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/LocationPropertyEditor.js\":\"8d9deb43e7b8b0b7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/MapView.js\":\"68f322e8f457f1f2\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/blockTypes.js\":\"4aa19fff5e5b48e9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/codeMirrorExtensions.js\":\"dfdd414375190ffb\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/createOrFindPlace.js\":\"e1b17973c3f497fc\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/currentLocation.js\":\"29974a7bcfa20ae9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/dataExtension.js\":\"b1931e9fcabac711\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/geoContentDecorator.js\":\"4ac0d31431a1bcc9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/googlePlacesClient.js\":\"8d4f3f75c6b45eb0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/index.js\":\"619628822ce813fd\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/locationsPage.js\":\"730cc8d7771ac537\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/mapViewport.js\":\"4985988a3f1603d3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/pickCurrentLocation.js\":\"ebd616967f34a451\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/placeAutocomplete.js\":\"3b48408060e062c7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/placeNameCollision.js\":\"cb19c49c99274e3f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/properties.js\":\"0a465ba70faef015\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/propertyEditorOverrides.js\":\"f91f06f2dcc25435\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/query.js\":\"e666350fe3a2322c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/geo/usePlaceSearch.js\":\"a745517a5ae2351a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"041af76e33ec06f0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"3595c83307889c9b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"f6f9839a88f5e43d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/grouped-backlinks/config.js\":\"60c469f5e83e6f93\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/grouped-backlinks/dataExtension.js\":\"b99eb0e6696c0041\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/grouped-backlinks/facet.js\":\"ae01f440517de31e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/grouped-backlinks/grouping.js\":\"92947bfc0c7d2729\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/grouped-backlinks/index.js\":\"3590be34b8dfd06d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"7d9f3149235a2429\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/grouped-backlinks/query.js\":\"a90e6f446600dc24\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/grouped-backlinks/resolveConfig.js\":\"8faec861fa15f62e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"c647a0ae65c4966d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"df5990a47823ace8\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/html-document/HtmlDocumentContent.js\":\"a14bf461ae54a81e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/html-document/HtmlFrame.js\":\"c93c245200c99f47\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/html-document/actions.js\":\"c1721d77de0c6cde\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/html-document/blockType.js\":\"9952eb900d67d019\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/html-document/confirmRunScripts.js\":\"f3f241a91033225b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/html-document/dataExtension.js\":\"ad3dbb65ae5e52f8\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/html-document/frameAnnotations.js\":\"006807a04a3dba3b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/html-document/frameDocument.js\":\"6cbc24b554da5022\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/html-document/frameTheme.js\":\"0632ab4d3d12f7da\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/html-document/index.js\":\"96ce77fc7a9e3018\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/html-document/scriptConsent.js\":\"6ccbc74c9da98235\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/html-document/sourceMap.js\":\"6c72c181fa33b8c0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/html-document/useDocumentScripts.js\":\"f87e95d1d0e7ef4f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/interaction-metrics/index.js\":\"4844d39575f08493\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/interaction-metrics/record.js\":\"405aa27a25672c32\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/interaction-metrics/recordStore.js\":\"36e205012c1124ca\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/interaction-metrics/responsiveness.js\":\"48896fce2842e23f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/interaction-metrics/schedule.js\":\"2b091894eca14a1b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/interaction-metrics/sessionContext.js\":\"bc4af3485a1908c1\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"dd1c433bb75cad60\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"efa749f0b3b730ab\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/keybindings-settings/actions.js\":\"7a0b387868a8617a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/keybindings-settings/config.js\":\"2fb633d57ce5643b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/keybindings-settings/dataExtension.js\":\"7652f9a32a22b26e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/keybindings-settings/effect.js\":\"d1981fd254c17897\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/keybindings-settings/index.js\":\"b752788a38ecb1cc\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/keybindings-settings/keyCapture.js\":\"32e9fa6d8480f03d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/keybindings-settings/overrideStore.js\":\"6b095b7aeb490dc7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"1d32e58c208e01a7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/left-sidebar/HeaderItem.js\":\"d903528d2acb7d33\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/left-sidebar/LeftSidebar.js\":\"7f13c3cb80315b6f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/left-sidebar/actions.js\":\"6da37446094085ff\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/left-sidebar/facet.js\":\"f8845827f260b601\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/left-sidebar/index.js\":\"8a5ea9c01b48b1a8\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/left-sidebar/shortcuts.js\":\"17968493dcc331b0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/left-sidebar/toggleStore.js\":\"0d0d0c50884cc22e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/merge-blocks/MergePicker.js\":\"02ab91772808f4c7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/merge-blocks/index.js\":\"530490cdc6e62d06\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/merge-blocks/mergeAction.js\":\"6f3bd67fa6c0c488\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/merge-blocks/strategy.js\":\"28fa8423ed2e4a13\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/mobile-bottom-nav/Button.js\":\"f4098eea6d187170\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"ff240602918aa0ab\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/mobile-bottom-nav/defaultItems.js\":\"69a2c56c3de767bb\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/mobile-bottom-nav/facet.js\":\"90343256a2e9cae0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/mobile-bottom-nav/index.js\":\"5954c706835fd7db\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"3ce18001b980ed41\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/mobile-keyboard-toolbar/actions.js\":\"f0606e0e2d223631\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"f57c420ec915db6f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/mobile-keyboard-toolbar/facet.js\":\"3c7e663dd3efec4b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/mobile-keyboard-toolbar/index.js\":\"e6bbcc35419ee1e5\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/move-blocks/MoveDestinationPicker.js\":\"c46161230c887341\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/move-blocks/blockSubtreeMembership.js\":\"a9bbcff38f5b03ba\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/move-blocks/contextMenuItem.js\":\"19aacb107dd2ddc3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/move-blocks/index.js\":\"648a1e09ea6f591f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/move-blocks/moveAction.js\":\"3a40fa01c8078338\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/move-blocks/moveBlocks.js\":\"7d0ca55250498686\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/move-blocks/selectionAfterMove.js\":\"1ee834430db89a83\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/onboarding/TutorialBanner.js\":\"a3afa6b75c2cbedd\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/onboarding/action.js\":\"37bca3a6b435b694\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/onboarding/bannerDismissal.js\":\"a48afb572eb397f7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/onboarding/documents/cheatSheet.js\":\"ad5fe638e4e1cdaa\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/onboarding/index.js\":\"e8e945e8b8c82dc7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/onboarding/keys.js\":\"8e83d0d538f78851\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/onboarding/landing.js\":\"31d2b45d6fee3895\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/onboarding/outline.js\":\"fc31d30141aeccf2\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/onboarding/seed.js\":\"042b718a3947e2ec\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/perf-monitor/PerfTrendDialog.js\":\"73ba34d8a6362681\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/perf-monitor/analyze.js\":\"73bff26371bb6ecc\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/perf-monitor/diagnosticsSource.js\":\"edfbc694dc9465d0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/perf-monitor/index.js\":\"0526f4f130afb1c1\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/perf-monitor/load.js\":\"1140c85167b48094\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/perf-monitor/monitorRun.js\":\"56133f200d311188\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/perf-monitor/schedule.js\":\"060431e0e27cc75d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/perf-monitor/series.js\":\"9d4f14dd3c347fe3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/perf-monitor/store.js\":\"2ba5b96d15173f10\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/perf-monitor/trendAction.js\":\"d40ea0ab68a30ace\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/perf-monitor/verdict.js\":\"de2c1b992e4eea6a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/plain-outliner/clickToEditAction.js\":\"d3658ca7bf48a717\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/plain-outliner/index.js\":\"394150c040fc70e9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/plain-outliner/interactions.js\":\"a45f33d51b7293bd\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"9a097627307b5293\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/properties-migration/MigrationGate.js\":\"9eb1a363bb03f776\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/properties-migration/MigrationGateDialog.js\":\"ebedc9e941a0bc79\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/properties-migration/action.js\":\"4ef22d3800142f77\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/properties-migration/index.js\":\"c33e81d67ac74637\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/properties-migration/localRunMessage.js\":\"6176a6b7af0fdb49\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/properties-migration/plugin.js\":\"a6b91d62ab34d353\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/properties-migration/progressReport.js\":\"86ba039075236409\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/properties-migration/sweepProgress.js\":\"fae7a6ad76d7efe2\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/property-rows/FieldRowRenderer.js\":\"409674f795e74796\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/property-rows/ValueRowRenderer.js\":\"0484a24ae98f8891\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/property-rows/actions.js\":\"ed8063d5311357f9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/property-rows/autocomplete.js\":\"ae479d082cbf9ec3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/property-rows/fieldRow.js\":\"d0cbbbc67701d2e3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/property-rows/index.js\":\"2af90c47ccaa1000\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/property-rows/referenceWarning.js\":\"c66222db005be876\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/property-rows/valueAutocomplete.js\":\"890c59df79ef0fd4\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/property-rows/valueSchema.js\":\"0a5bbfce37c6b9a6\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/quick-find/HeaderItem.js\":\"dc93be48b572afbd\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/quick-find/QuickFind.js\":\"360f71974caa061a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/quick-find/index.js\":\"61530168953cee94\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/quick-find/recents.js\":\"0870602ccc858bef\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/quick-find/resultItems.js\":\"b32d20723ab220f5\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/quick-find/selection.js\":\"14ee2a8cd99f3597\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/quick-find/toggleStore.js\":\"853d2dcfd196a592\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/recents/HeaderItem.js\":\"1cca9f91f57a801e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/recents/RecentsPageBlockRenderer.js\":\"655dc98977c22bc0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/recents/grouping.js\":\"9ba83d2415d5e267\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/recents/index.js\":\"3d3b59120bdfb523\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/recents/target.js\":\"5fc74b93c56c700d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/codeMirrorExtensions.js\":\"246e7e1e56c03d85\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/contentPrefill.js\":\"5cdd551575c35e81\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/dataExtension.js\":\"e3f4d3afb2b490d9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/index.js\":\"51b388abed2830cf\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"2eb351b675aa017b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/invalidation.js\":\"7ad92a76db8efae4\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/localSchema.js\":\"ec32704b37447589\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/markdown/blockrefs/index.js\":\"a3b2c9400b9b7e8f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"4ee89a9912402a3c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/markdown/index.js\":\"95a41058340ee6f2\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/markdown/referenceNode.js\":\"c9dca0d213831ca6\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/markdown/remark-reference-occurrences.js\":\"1fe3579a1901704e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"e7baed9437daf2ad\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/markdown/wikilinks/index.js\":\"304f7974514268c4\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"a83d54f36a1104a4\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"2398b7c909f4352f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/mergeRetargetProcessor.js\":\"cde787a1e4e396f2\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/parseFence.js\":\"ecfdff8462433706\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/referenceParser.js\":\"affa869dc858e767\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/referenceProjection.js\":\"5cbe3f99603556ab\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/referencesProcessor.js\":\"19376c38012bd6aa\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/renameProcessor.js\":\"f9132d4411ac97ae\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/references/spanReplacement.js\":\"d221e2769540128f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/rich-paste/htmlToOutline.js\":\"54f78a11319197bc\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/rich-paste/index.js\":\"9198202d2cba50c0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/rich-paste/normalizeClipboardDom.js\":\"f2dfd31c49cf1957\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/rich-paste/pasteDecision.js\":\"457475f583d8a4cb\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/action.js\":\"a9963a5f0ff34ba3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/blockIds.js\":\"e654c96275da5e4e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/content.js\":\"01f2ed4bb1f89b45\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/effect.js\":\"c497e6b8edb13fc2\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/ids.js\":\"cd4a94edd2d2f52e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/import.js\":\"8ed24ca197594018\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/index.js\":\"fee8bd68e0eeb1e7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/plan.js\":\"8d70f54907498d2f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/plugin.js\":\"fced826e2d592960\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/promotion.js\":\"9f9ad6094c799199\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/properties.js\":\"055543b121dacf68\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/references.js\":\"0a5ad235063b48a7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/report.js\":\"338b8433f7a4896a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/roamMemo.js\":\"ad57b3dee7ff6790\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/runtime.js\":\"59022d3ac81dc04b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/schemaReconciliation.js\":\"061575b9cf2df712\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/srsMarkers.js\":\"c0f718320071bdaf\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/todo.js\":\"80f4ed5cea1f5bad\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/typeCandidates.js\":\"a7d0ea98705a368d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/roam-import/types.js\":\"3977dc61546aadd1\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/search-health/index.js\":\"2930ffdd3ced7d30\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/search-health/store.js\":\"afccce415e2cb4c3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/shortcut-help/HeaderItem.js\":\"b5f329c41c064370\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"c55f6b11eb62264c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/shortcut-help/index.js\":\"86a4100743a5b69e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/shortcut-help/model.js\":\"016b66ab4ca2a58e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/shortcut-help/toggleStore.js\":\"8d8b31298af12a32\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/shortcut-help/useKeyInspector.js\":\"749711e9e53ed138\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"2e865e29f32beda9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/spatial-navigation/ShellDecorator.js\":\"a85bb29835f7c7ff\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/spatial-navigation/actions.js\":\"91dcf794312f7980\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/spatial-navigation/exclusionsFacet.js\":\"dcc2d7f8aff801c6\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/spatial-navigation/index.js\":\"970f6ef20961ada2\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/spatial-navigation/shell.js\":\"ce06edcabc0b4988\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/spatial-navigation/surface.js\":\"4492803f9125a1ff\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/spatial-navigation/walker.js\":\"8210b6a63a803374\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-rescheduling/RescheduleToast.js\":\"32cdee751f88d96f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-rescheduling/dataExtension.js\":\"26a88d5f69b7a8d4\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-rescheduling/index.js\":\"16edc81210c7c0a3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-rescheduling/indicator.js\":\"a41bc1be3e125aee\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-rescheduling/moveSrsState.js\":\"1243bb67c3a40ad5\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"a5fc91073c699d27\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-rescheduling/scheduler.js\":\"1683b95b6d246fde\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-rescheduling/schema.js\":\"5020d45a2f9ad547\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"cc60a5d5f1f479f0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-rescheduling/srsClipboard.js\":\"2bce0935eee1a4be\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"e58075c874848671\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/DailyNoteReviewHint.js\":\"bef5006d586ba718\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/DeckPicker.js\":\"8b10d1d8b5212b4c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/ReviewControls.js\":\"37ddcb3372c02f39\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/ReviewDeckRenderer.js\":\"a5d827ad30942bb7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/ReviewSession.js\":\"ae79aaa9f51c46ae\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/actions.js\":\"f852680d5a6d88ae\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/archive.js\":\"a064a612c3efc5b8\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/dataExtension.js\":\"b8b916d04ef2a162\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/deck.js\":\"df114165fbaaa4ff\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/dueQuery.js\":\"7c54b5afc4e38290\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/gradeDecision.js\":\"1a3d2da55902d97d\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/index.js\":\"1679fac5fbba9931\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/keyHints.js\":\"82defad4fa240418\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/reviewCardLayout.js\":\"34e3be6787495fd9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/reviewProgress.js\":\"3f6ed59587e99eda\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/schema.js\":\"470344deea60c220\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/srs-review/useDueCards.js\":\"e4c01b4de8c3f2fd\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/startup-metrics/index.js\":\"37793ff028415cc8\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/startup-metrics/record.js\":\"41930b22297ad3a7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/storage-persistence/index.js\":\"14bbc0a250ef8707\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/storage-persistence/persistenceStatus.js\":\"7123c25d99300cdd\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/storage-persistence/requestAction.js\":\"13bf33c91edff3c3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/supertags/TypeChipsDecorator.js\":\"93e58a0ae33a697e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/supertags/codeMirrorExtensions.js\":\"31c21b9d78d9b9c0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/supertags/index.js\":\"b04e7bedf0069aff\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/supertags/typeAutocomplete.js\":\"d72c59078e3bd905\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"501969b7a0769efa\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/swipe-quick-actions/actions.js\":\"04149fe1e17335e0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/swipe-quick-actions/anchor.js\":\"7d6f54f86ad4fe54\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/swipe-quick-actions/events.js\":\"1c80f9e9ceccd328\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/swipe-quick-actions/gestureActions.js\":\"885318dff49f9dc3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/swipe-quick-actions/index.js\":\"febdd52786f8e783\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"431c9a1bc48e2fec\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/sync-metrics/collect.js\":\"3cb5f40fceac0ea6\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/sync-metrics/index.js\":\"c5919812118172ac\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/sync-metrics/record.js\":\"de666fac14c1caaf\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/system-status/RejectionDialog.js\":\"2ec3a860947b6551\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/system-status/SystemStatusHeaderItem.js\":\"b2842bd0aaa59ac7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/system-status/index.js\":\"05cad0ecf038eb8e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/system-status/model.js\":\"77d4cc9931be980f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/system-status/queueCounts.js\":\"b8445adcbc265092\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/system-status/rejectedHelpers.js\":\"094af1c6eb063701\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/system-status/rematerializeAction.js\":\"31db8363a345752b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/system-status/useHysteresis.js\":\"ab10e3b1cca913b0\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/ColumnHeaders.js\":\"663cc9b90f6fa860\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/QueryUi.js\":\"961e32efc9ab55cd\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/TableLayout.js\":\"2b170a7e82f9dc38\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/actions.js\":\"465f5995a1a72b83\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/cellEdits.js\":\"dcbc0cf8e1f83c67\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/childrenViews.js\":\"3891ef34f894bd2b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/columns.js\":\"7b087676fc6ba45c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/controller.js\":\"7e5ec1cf19d067ba\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/convert.js\":\"16edc34e9fcacdb9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/dataExtension.js\":\"ca17613a57e6554f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/index.js\":\"0a38e069c7a7a136\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/keys.js\":\"5265bbca355efdb1\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/model.js\":\"4eb354935057a7da\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/query/QueryText.js\":\"01dae6fe38718d8f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/query/backfill.js\":\"e76c82671849adcc\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/query/completion.js\":\"9affb23864c0b2b5\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/query/format.js\":\"91ad324c0396cb2c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/query/parse.js\":\"71475837d1fd51e3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/query/queryValue.js\":\"d32d45280649f9e7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/query/registrations.js\":\"e3ad3de38de3b64c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/query/source.js\":\"aed1fd233188690a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/registry.js\":\"a5b1d5ce43320ccd\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/rowGutter.js\":\"bade4e24641fd83c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/rowVerbs.js\":\"a001d99aad306fa8\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/schema.js\":\"43409a6208526431\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/tables/sort.js\":\"d7f092c524b233fa\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/theme-toggle/effect.js\":\"92595e2c8160ac90\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/theme-toggle/index.js\":\"1858df72c0b56ae8\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/theme-toggle/theme.js\":\"9864cd55ae5ad50a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/todo/actions.js\":\"789684e9c05dbf31\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/todo/dataExtension.js\":\"109890f351ddcaac\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/todo/index.js\":\"298581fa9c4d78ce\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/todo/schema.js\":\"074bfe86bb1247d2\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/touch-selection/TouchSelectionLayer.js\":\"0919943a4c87b489\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/touch-selection/actions.js\":\"63abffaa054af345\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/touch-selection/defaultItems.js\":\"69dbdd42255a6134\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/touch-selection/facet.js\":\"9979c28d1b82b9b5\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/touch-selection/holdRecognizer.js\":\"003f7d4cf1682ae9\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/touch-selection/index.js\":\"6ca5787872f707c3\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/update-indicator/UpdateIndicator.js\":\"11ef0699d197d5d7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/update-indicator/index.js\":\"c8ef726fcecd4752\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/update-indicator/loadTimes.js\":\"709c4fe12cd7b1f5\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/video-player/VideoNotesRenderer.js\":\"fcf264c7a78d2d0f\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/video-player/VideoPlayerRenderer.js\":\"dacf0d1d44de48b2\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/video-player/VideoTimeStamp.js\":\"6d4505711905d84e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/video-player/actions.js\":\"6625de974e5c669b\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/video-player/index.js\":\"a0877b1d13120624\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/video-player/markdown.js\":\"92224c6ea3bd06e7\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/video-player/notes.js\":\"afa881a4142764f1\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/video-player/registry.js\":\"6318fb2fe7873f5e\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/video-player/remark-timestamps.js\":\"22428be2fa307693\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/video-player/view.js\":\"9f8c0591f56a5979\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/vim-link-hints/LinkHints.js\":\"9e45775cf9e64086\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/vim-link-hints/index.js\":\"adac6e26ca16da1c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/vim-link-hints/model.js\":\"33fa0d8702b1270a\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/vim-link-hints/settings.js\":\"422f5e70098d1743\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/vim-normal-mode/actions.js\":\"c0d372494a965534\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/vim-normal-mode/index.js\":\"83c18a45c8988b2c\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/vim-normal-mode/interactions.js\":\"9d97405db69bf2f5\",\"/knowledge-medium/pr-preview/pr-1957/src/plugins/workspace-header/index.js\":\"4bedca2d5beed2b1\",\"/knowledge-medium/pr-preview/pr-1957/src/registerServiceWorker.js\":\"55e3314fe119abeb\",\"/knowledge-medium/pr-preview/pr-1957/src/requestPersistentStorage.js\":\"2462e6cbc22bbd00\",\"/knowledge-medium/pr-preview/pr-1957/src/services/authRequestDeadline.js\":\"f1b7d156def76c91\",\"/knowledge-medium/pr-preview/pr-1957/src/services/authStorage.js\":\"df2ed53ea02f9d4a\",\"/knowledge-medium/pr-preview/pr-1957/src/services/powersync.js\":\"3f0246a235ae1619\",\"/knowledge-medium/pr-preview/pr-1957/src/services/supabase.js\":\"860623bca1a6a2f0\",\"/knowledge-medium/pr-preview/pr-1957/src/services/uploadErrorClassifier.js\":\"d6bb978387ff28b4\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/ActiveContexts.js\":\"da9e49122e39197e\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/HotkeyReconciler.js\":\"6e0f64762f00bbf0\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/WipeLocalDataDialog.js\":\"91d7f7db2a5b4c10\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/actionDispatch.js\":\"b90c139f7fdc42a3\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/actionKeyHints.js\":\"9bfb9033adcd4a95\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/actionRefItems.js\":\"4f0706ca8aecccec\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/applyKeybindingOverrides.js\":\"e7e8d1e44160f34c\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/blockActions.js\":\"44fe5d33e9146bb6\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/blockMergeGesture.js\":\"c9b11a8c51e5e754\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/canonicalizeChord.js\":\"34f68e631aa89097\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/defaultContexts.js\":\"d2dcc27be3ccfaac\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/defaultShortcuts.js\":\"196397fa524326b3\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/effectiveActions.js\":\"c24ddc43dee0b73f\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/formatChord.js\":\"4113c4fbd8ca6f05\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/gestureAction.js\":\"9cbf3507ab0e934c\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/gestureBinding.js\":\"37b267f5907a73a5\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/holdRegistry.js\":\"9f5964ac26ea25af\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/keybindingConflicts.js\":\"d96383ed97859b21\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/keybindingOverrides.js\":\"2269e8bb4571a287\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/pointerAction.js\":\"e25d5bd511725dcf\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/resolve.js\":\"1a1f71b6f607aaff\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/runAction.js\":\"bbb7e0a76918b7f0\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/sequenceMatcher.js\":\"882f81286f406bef\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/types.js\":\"9adba3c1da661545\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/useActionContext.js\":\"cbd4e82fe0fa6b73\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/useActionDiscovery.js\":\"8db18bf876e7777b\",\"/knowledge-medium/pr-preview/pr-1957/src/shortcuts/utils.js\":\"452cf708b7ba1272\",\"/knowledge-medium/pr-preview/pr-1957/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1957/src/sw/bootStore.js\":\"4374afedb97e239b\",\"/knowledge-medium/pr-preview/pr-1957/src/sw/previewDatabases.js\":\"619d2f95c632169f\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/byteTransform.js\":\"36314baa644f06a2\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/attachmentCleaner.js\":\"b42d9d01b64fe11e\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/bundle/attachmentParts.js\":\"c6cad1901df9b864\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/bundle/bundleParts.js\":\"547af86f26d2200e\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/bundle/bundleRecord.js\":\"f2e60ae0e51c71e2\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/bundle/manifest.js\":\"d0744b419e113ff8\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/bundle/takeBundle.js\":\"e7b29b29776c7c23\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/bundle/verifyBundle.js\":\"964ed05298e799f7\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/cleaningStage.js\":\"6027bdea0c7601e2\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/conversionKey.js\":\"8a1d18f011cfb5b8\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/conversionServer.js\":\"bc6e4f926caa7ed9\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/flip.js\":\"049aacbdce20689a\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/flipAttempts.js\":\"471f38eecf930694\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/pages.js\":\"a76854ee7dfea62a\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/preflight.js\":\"c948b40b6c08de50\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/reseal.js\":\"9abf68cf39ffb032\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/runConversion.js\":\"3e3e3fd24afea0fa\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/runLock.js\":\"71c1b1cb25f982c5\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/sealing.js\":\"a1c2f6512c5f8669\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/sealingStage.js\":\"a458f53bee935d05\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/stage.js\":\"9fcd05abe270ac86\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/conversion/verifyReseal.js\":\"335bb1ac28858b6b\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/crypto/aad.js\":\"e027749c24f27698\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/crypto/aead.js\":\"8edf4f89690d7e17\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/crypto/base32.js\":\"6345c843a7da3a98\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/crypto/base64url.js\":\"870da37af6a65b5e\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/crypto/binaryEnvelope.js\":\"765afb7056b5e7b2\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/crypto/byteAead.js\":\"980229a403a83831\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/crypto/canary.js\":\"2aac7b6bb49b03f6\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/crypto/contentHash.js\":\"3e73c4f91999ee13\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/crypto/contentKey.js\":\"072b7ff16ac19479\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/crypto/derivedIdNamespace.js\":\"cfa517a2742307d8\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/crypto/envelope.js\":\"1201d383742218c7\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/crypto/hex.js\":\"546c223269980446\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/crypto/sha256Hex.js\":\"c98bc6c5df4519a1\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/crypto/workspaceKey.js\":\"639f25d38f4662b8\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/keys/conversionState.js\":\"bd784f943aecae14\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/keys/flows/createEncryptedWorkspace.js\":\"a3c5d86e27df2d8d\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/keys/flows/pastedKey.js\":\"9e26a1c7f37e86ce\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"3ed83cab8e9e84d8\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/keys/flows/upgradeWorkspacePin.js\":\"c03f525794824d57\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/keys/keyStore.js\":\"7351bec745f3eb17\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/keys/mintWorkspaceKey.js\":\"2c369410df2e53e0\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/keys/modePin.js\":\"5f0b91caf86c29ee\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/keys/openWorkspaceKeys.js\":\"38fb2089a7e85068\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/keys/resolveWorkspaceEntry.js\":\"665855f1073d84e5\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/keys/resolver.js\":\"f754f3b1d593661e\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/keys/workspaceAccess.js\":\"fb28263520876778\",\"/knowledge-medium/pr-preview/pr-1957/src/sync/transform.js\":\"f133f9fa150d9fed\",\"/knowledge-medium/pr-preview/pr-1957/src/themeBootDefaults.js\":\"7362ca48ccb897c6\",\"/knowledge-medium/pr-preview/pr-1957/src/types.js\":\"65b7bf0a993c6f55\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/ClientLocalSettings.js\":\"94e28d149d258ff8\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/abortableSleep.js\":\"f166b5fa1dea472e\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/array.js\":\"b021f0f01de3b542\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/backlinkAutocomplete.js\":\"127b83e0ae25728c\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/blockCrumbs.js\":\"a873e6dbc08f609f\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/blockrefAutocomplete.js\":\"7e0781c169ddec14\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/cadencedIdleJob.js\":\"494352c1df595275\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/callbackSet.js\":\"cee35e06586a072c\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/clientId.js\":\"d37072af87ba8a78\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/codemirror.js\":\"fd1d3e78dc12b96d\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/codemirrorCompletion.js\":\"f245a368e13ce12c\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/copy.js\":\"274330d9b5c56b2f\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/dailyPage.js\":\"0e8fe7b4e30371ad\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/dbForensics.js\":\"8acf2239dab7d39f\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/dbForensicsHooks.js\":\"2e676dca1d103c62\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/deleteBlockThroughUi.js\":\"239db79a5c307087\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/dialogs.js\":\"ecb532e879badaad\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/dom.js\":\"65d1a1fda8f86c5c\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/downloadBlob.js\":\"7552c007eae992be\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/drawnWalk.js\":\"9dcc97aed7dba9b5\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/exportSqliteDb.js\":\"cdb3f3bf653f3f25\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/fileSystemAccess.js\":\"697ac4e7d5949087\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/flipSlide.js\":\"52784ffb969cdd7e\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/fnv1a.js\":\"e53f033207c4780b\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/formatBytes.js\":\"8b0b9f50ec8d4be8\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/fuzzyRank.js\":\"954e1117c5f5f32c\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/idbKeyedStore.js\":\"7459bd1981e92631\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/idleCallbackPolyfill.js\":\"e53e3c5b341f218d\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/keyboardAwareScroll.js\":\"f320cc9e9ad6baa3\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/keyboardViewport.js\":\"ec2dd6011df0d65c\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/lastWorkspace.js\":\"e0262d43e2426435\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/layoutColumns.js\":\"d42725203727fe7e\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/layoutSessionDom.js\":\"3a0e939526e755de\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/layoutSessionId.js\":\"d31fbd88201e3f5e\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/linkClickGestures.js\":\"886bcfa97b00b63b\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/linkTargetAutocomplete.js\":\"dd2462b58d4f3ec2\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/localDbCorruption.js\":\"35f2d78952f9fc7e\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/localDbRecovery.js\":\"01a3ed39c286aafc\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/markdownParser.js\":\"6b33688c26b2689c\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/memoize.js\":\"25cf51615dd3d1f3\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/nameFieldCommit.js\":\"a3211d1b9dcdcc8b\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/nameList.js\":\"cb120c80ea52516e\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/navigation.js\":\"a4791c90b0d88e4b\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/omnilinerNamespace.js\":\"840d4601462ac99f\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/opfsPageScan.js\":\"87282943cd849029\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/panelClearance.js\":\"15f2a17fd796cdff\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/panelHistory.js\":\"eb41faa1e0dd7782\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/panelLanes.js\":\"49d573115a2fbe75\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/panelLayoutProjection.js\":\"4a39d269e11a5d62\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/panelScrollAnchor.js\":\"15e4b9d27687acce\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/panelUrlFlags.js\":\"e097744e1f5f3e14\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/platform.js\":\"10a17d1ffea228f3\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/pluralize.js\":\"bf7fa4d4b8099f90\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/propertyCreation.js\":\"5e2b68fb29a14350\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/propertyNavigation.js\":\"dffd37a6d36db352\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/propertyValueContext.js\":\"4b4aeacad2f349ba\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/react.js\":\"68707b92749fcee6\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/relativeDate.js\":\"b108af4732f4b37a\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/relativeTime.js\":\"f98343e1273617d7\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/renderScope.js\":\"e46730e077ce3a70\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/resolvedThenable.js\":\"d0ee4b0d4ccf3450\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/routing.js\":\"bb27da9fb7f8efb9\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/safeMode.js\":\"39d27f3ea30781e9\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/scheduleIdle.js\":\"45a65da3f33e3ed8\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/screenWakeLock.js\":\"d327a8076397f9b3\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/selection.js\":\"fa5d22edbafb8915\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/softKeyboardGrab.js\":\"7693748fa1cd312c\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/startupTimeline.js\":\"7720d7a206274929\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/state.js\":\"1f3f7e7492e8e3b6\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/string.js\":\"e9e43cac5e52c781\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/surfaceZoom.js\":\"e906f142819785fb\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/time.js\":\"c95aa14a149883b1\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/toast.js\":\"06af4d80cf51d2dd\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/toggleStore.js\":\"fc84494efd3ca508\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/untilStopped.js\":\"6842e6383a8a7867\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/userActivity.js\":\"7a54981f97b42fa6\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/viewTransition.js\":\"a1cb0c66f2cffae1\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/viewport.js\":\"35c18e07a5c334d8\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/webLock.js\":\"6d81d6d7c489d6ef\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/workspaceRecovery.js\":\"b234b93419c22503\",\"/knowledge-medium/pr-preview/pr-1957/src/utils/workspaceSnapshotStore.js\":\"fe3e4254fe396441\",\"/knowledge-medium/pr-preview/pr-1957/src/vendor/react-compiler-runtime.js\":\"1b31845d7ac9f639\",\"/knowledge-medium/pr-preview/pr-1957/src/vendor/react-dom-client.js\":\"82ad0da07ec0c311\",\"/knowledge-medium/pr-preview/pr-1957/src/vendor/react-dom-server-edge.js\":\"b1ec05f50a60fd89\",\"/knowledge-medium/pr-preview/pr-1957/src/vendor/react-dom-server.js\":\"8673bf173c9425b4\",\"/knowledge-medium/pr-preview/pr-1957/src/vendor/react-dom-static-edge.js\":\"356a0f6aae5bc4ea\",\"/knowledge-medium/pr-preview/pr-1957/src/vendor/react-dom-static.js\":\"c55aa9338734a1ce\",\"/knowledge-medium/pr-preview/pr-1957/src/vendor/react-dom-test-utils.js\":\"8870048e2e494334\",\"/knowledge-medium/pr-preview/pr-1957/src/vendor/react-dom.js\":\"4f0f5c96f51cdcd9\",\"/knowledge-medium/pr-preview/pr-1957/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1957/src/vendor/react-jsx-runtime.js\":\"ad071fd98a2017bc\",\"/knowledge-medium/pr-preview/pr-1957/src/vendor/react.js\":\"91eeef5607d2fcf7\",\"/knowledge-medium/pr-preview/pr-1957/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1957/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1957/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

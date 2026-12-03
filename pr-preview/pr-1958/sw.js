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
		buildId: "2f7b95b143c8-26c70e5d",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1958/\":\"a6b432baafa5372f\",\"/knowledge-medium/pr-preview/pr-1958/index.html\":\"a6b432baafa5372f\",\"/knowledge-medium/pr-preview/pr-1958/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1958/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1958/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1958/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1958/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1958/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1958/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1958/assets/FacadeVFS-UwZh8zew.js\":\"d92684be937f0e42\",\"/knowledge-medium/pr-preview/pr-1958/assets/OPFSCoopSyncVFS-DUeRBrbS.js\":\"ceb0067849ec6ec1\",\"/knowledge-medium/pr-preview/pr-1958/assets/OPFSWriteAheadVFS-Cx69tnRB.js\":\"d4c24beecafcc1a1\",\"/knowledge-medium/pr-preview/pr-1958/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1958/assets/wa-sqlite-D-8vRHkg.js\":\"9fabb1fc448e5058\",\"/knowledge-medium/pr-preview/pr-1958/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1958/assets/wa-sqlite-async-C-nxh3sK.js\":\"481d93debbcc2f1f\",\"/knowledge-medium/pr-preview/pr-1958/assets/worker-D0Z5f4q7.js\":\"0bb11688a3a5b1b1\",\"/knowledge-medium/pr-preview/pr-1958/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1958/chunks/app-Du9yWJM9.js\":\"513a79c010fc6ec4\",\"/knowledge-medium/pr-preview/pr-1958/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1958/index.js\":\"cf3214171f1c02c5\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1958/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1958/assets/AccessHandlePoolVFS-CtHWMZq2.js\":\"bcb2b923d5e3b318\",\"/knowledge-medium/pr-preview/pr-1958/assets/IDBBatchAtomicVFS-BQkxPUK_.js\":\"64b3d21fedf19583\",\"/knowledge-medium/pr-preview/pr-1958/assets/MemoryVFS-CW5gxdTe.js\":\"87523a0ae95fb2f1\",\"/knowledge-medium/pr-preview/pr-1958/assets/SimpleOpfsFileSystem-Dlt_uD-H.js\":\"57df764a97513d0a\",\"/knowledge-medium/pr-preview/pr-1958/assets/mc-wa-sqlite-BFllqXaK.js\":\"6b2a9119cb1c4f83\",\"/knowledge-medium/pr-preview/pr-1958/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1958/assets/mc-wa-sqlite-async-DIKGx6B9.js\":\"a9a9680045c1d77e\",\"/knowledge-medium/pr-preview/pr-1958/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1958/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1958/chunks/AccessHandlePoolVFS-DK6vFTYk.js\":\"b9701d22948237d6\",\"/knowledge-medium/pr-preview/pr-1958/chunks/FacadeVFS-GJOF5cAG.js\":\"c1fb09a8497c33f3\",\"/knowledge-medium/pr-preview/pr-1958/chunks/IDBBatchAtomicVFS-tLsyx-88.js\":\"f627bb201ef926ef\",\"/knowledge-medium/pr-preview/pr-1958/chunks/MemoryVFS-DBjxeJLx.js\":\"01334e09d45b8670\",\"/knowledge-medium/pr-preview/pr-1958/chunks/OPFSCoopSyncVFS-ptJ3UHGx.js\":\"871cade0d6f216e3\",\"/knowledge-medium/pr-preview/pr-1958/chunks/OPFSWriteAheadVFS-4sp-PGnm.js\":\"950f3ccf2f792d87\",\"/knowledge-medium/pr-preview/pr-1958/chunks/Preview-DeAKnOfH.js\":\"8c410e72ea9fc8dd\",\"/knowledge-medium/pr-preview/pr-1958/chunks/SimpleOpfsFileSystem-Bl8gWHkP.js\":\"3675d1a3bd86e7e2\",\"/knowledge-medium/pr-preview/pr-1958/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1958/chunks/card-DX6j1sJw.js\":\"1eb03e207d4f8e4e\",\"/knowledge-medium/pr-preview/pr-1958/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1958/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1958/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1958/chunks/dist-CYjCvH2W.js\":\"1a4246e95b082a01\",\"/knowledge-medium/pr-preview/pr-1958/chunks/freezeExtensionImports-DTquKoZ0.js\":\"4f5152c25cb6e299\",\"/knowledge-medium/pr-preview/pr-1958/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1958/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1958/chunks/mc-wa-sqlite-AEEiEuas.js\":\"3c2d9144d04a90c8\",\"/knowledge-medium/pr-preview/pr-1958/chunks/mc-wa-sqlite-async-BeB3-yTj.js\":\"8d00ccd4c3d2b817\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-7r3DE-CU.js\":\"fdec9e0c19a57fae\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-BAvEvaIu.js\":\"7421664705a063e8\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-DfePMQ_d.js\":\"bf231c5fd7450f06\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-Diytw8XL.js\":\"94fe1aad5f7142f3\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-DqxtAb_D.js\":\"012c1e0350efc3e0\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-Du193eQ6.js\":\"0f651235f7111d77\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-S7Nqzo1k.js\":\"089425bcbe79228b\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-dom-server-legacy.browser.production-C107WYcy.js\":\"5637bea19a726b6a\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-dom-server.browser.production-DBm1mJ1R.js\":\"3875e384a3938116\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-dom-server.edge.production-DHL-v87e.js\":\"81fd39b5eb815e34\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-p3bgfXIc.js\":\"34762f0349e7becb\",\"/knowledge-medium/pr-preview/pr-1958/chunks/server.browser-Dy8ze8Yp.js\":\"1eba4bc45443c753\",\"/knowledge-medium/pr-preview/pr-1958/chunks/textarea-Cjj3VA0A.js\":\"93a14c5a21a882c1\",\"/knowledge-medium/pr-preview/pr-1958/chunks/ui-BUKQ14CH.js\":\"36f6605a08552553\",\"/knowledge-medium/pr-preview/pr-1958/chunks/wa-sqlite-DbNerKrY.js\":\"95b11c4f4409e200\",\"/knowledge-medium/pr-preview/pr-1958/chunks/wa-sqlite-async-CMPBXc27.js\":\"1d64871a9b84423c\",\"/knowledge-medium/pr-preview/pr-1958/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1958/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1958/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1958/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1958/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1958/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1958/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1958/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1958/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1958/src/App.js\":\"6a6640f95a918e6f\",\"/knowledge-medium/pr-preview/pr-1958/src/appUpdate.js\":\"628ebe9a630d2b53\",\"/knowledge-medium/pr-preview/pr-1958/src/appVersion.js\":\"6d96bdc5aa482715\",\"/knowledge-medium/pr-preview/pr-1958/src/bootstrap/initialLayout.js\":\"1c63ffe79cc3b5c1\",\"/knowledge-medium/pr-preview/pr-1958/src/bootstrap/openWorkspaceData.js\":\"31a506290af52b39\",\"/knowledge-medium/pr-preview/pr-1958/src/bootstrap/resolveWorkspace.js\":\"c1af4db47b70ac4e\",\"/knowledge-medium/pr-preview/pr-1958/src/bootstrap/workspaceBootstrap.js\":\"5a7e28db604ba690\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockComponent.js\":\"61fb753e3defe0f4\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockCrumbs.js\":\"d820825070b8b5f8\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockEditor.js\":\"f6521fa294f73b8b\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockLoadingPlaceholder.js\":\"6f5eb153328bb25b\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockProperties.js\":\"8497331732fc7471\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockSearchPicker.js\":\"99a5532a15083380\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ConfirmBulkDeleteDialog.js\":\"e54b2d2b77d3c765\",\"/knowledge-medium/pr-preview/pr-1958/src/components/DividerHandle.js\":\"6a0a21890140fc86\",\"/knowledge-medium/pr-preview/pr-1958/src/components/DraftEditor.js\":\"e2bd928e5f43ce51\",\"/knowledge-medium/pr-preview/pr-1958/src/components/GutterPill.js\":\"32b1f8530575695c\",\"/knowledge-medium/pr-preview/pr-1958/src/components/Header.js\":\"e0b933f81a13cbbc\",\"/knowledge-medium/pr-preview/pr-1958/src/components/LazyBlockComponent.js\":\"e3aadbf3de3e5bda\",\"/knowledge-medium/pr-preview/pr-1958/src/components/Login.js\":\"a2229b38fad2a7b0\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ZoomableSurface.js\":\"ff57dc93da18f912\",\"/knowledge-medium/pr-preview/pr-1958/src/components/editModeKeepalive.js\":\"ad5f0aab2334f13a\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyDisplay/PropertyDisplayScope.js\":\"2da2dd18d01b283b\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"f9bb26769bae796a\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/RefPropertyEditor.js\":\"06d5df97898c3f7b\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/RefTargetTypePicker.js\":\"991adef3add606bd\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/SelectPropertyEditor.js\":\"86e315a006b4e45c\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/TypesPropertyEditor.js\":\"b24ead88eb841e7f\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/defaults.js\":\"3a6f1245b1b152ad\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/kernelValuePresets.js\":\"9d9b7a1a3f095496\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/selectablePresets.js\":\"4896d5e77dc862c8\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/typesPropertyUi.js\":\"6dcf1d78be28e769\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/AddPropertyForm.js\":\"438268cd3c34c83b\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/PropertyPicker.js\":\"db3b1854d8742074\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/PropertyRow.js\":\"0d279545f9156575\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/Rows.js\":\"40fd31ae2fc823fa\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/actions.js\":\"37aa32800e59f5c5\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/declarationOnly.js\":\"cde6fc8d8c4027b5\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/layout.js\":\"46e52d5a18d53871\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/model.js\":\"c972baed8b34e39d\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/shapeUi.js\":\"4ad09aead1fc1b0b\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/shapes.js\":\"b3d408e25d22ba94\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/usePropertyEditingActivation.js\":\"24ede6988e0c2991\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/visibility.js\":\"e59ff07d2fd6d82d\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanelSections.js\":\"7a480bf0662798e9\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/BlockEmbed.js\":\"138e455de632ab07\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/BlockLink.js\":\"111fd81063b26914\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/BlockRef.js\":\"3f0f6364977333b9\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/CompactReferenceLink.js\":\"ccc09b30ab449a96\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/ReferenceLink.js\":\"e5350b59bea94367\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/cycleGuard.js\":\"a7729b4f0d4d4e2b\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/cycleGuardContext.js\":\"478445c2e4b4b0b1\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/linkInteraction.js\":\"34a1cde4288739ef\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/referenceLayout.js\":\"42f8dda6975e31ce\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/useBlockRefAncestors.js\":\"db2951edfc3fca4f\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/BlockGutter.js\":\"90c72f7599cb0b99\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/BlockInfoDialog.js\":\"f8453ed30ee70c32\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/BlockReadText.js\":\"d0815c05c3ba7b79\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/BlockTypeBlockRenderer.js\":\"0f5a477d9a48377e\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/BulletHoverCard.js\":\"ac29052fb983324c\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/CodeMirrorContentRenderer.js\":\"b0059c29dad6c12d\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"897b818802ed43a5\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/ColumnResizeHandles.js\":\"683c675b6a06785f\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"0b4055d7a766f5d2\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/DefaultBlockRenderer.js\":\"6b163a4402112513\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/LayoutRenderer.js\":\"6bdb7f52a0e3f846\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/MarkdownContentRenderer.js\":\"aa1b52bb9d2359dd\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/MissingDataRenderer.js\":\"4187c474b9e5df17\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/PanelRenderer.js\":\"a7d7d6da35c1baeb\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/PropertySchemaBlockRenderer.js\":\"26bba96525c842b9\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/TopLevelRenderer.js\":\"e39a8e3d4bda1fe1\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/blockGutterMode.js\":\"11ecdf180c3359a1\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/blockTitleText.js\":\"b7f486417797622f\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/fieldCreationKeydown.js\":\"d74b3ba948f21b5a\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/layoutRootContext.js\":\"ae6cf2268b4ebd25\",\"/knowledge-medium/pr-preview/pr-1958/src/components/typeChip/TypeChip.js\":\"f8001ac080e4e3bf\",\"/knowledge-medium/pr-preview/pr-1958/src/components/typeChip/chipStyle.js\":\"a6df31e268d3f89a\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/anchored-floating.js\":\"e27294d0e2b15cda\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/button.js\":\"b6781d2c5910e773\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/card.js\":\"de0bd4e9a2958af5\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/checkbox.js\":\"b6a919ffa71284e0\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/collapsible.js\":\"0294bfa8682fb94b\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/command.js\":\"b90f8f07aec456c5\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/context-menu.js\":\"cb713532b77354bb\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/dialog.js\":\"e843eb39ef90ab95\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/dropdown-menu.js\":\"73e57acbae82477e\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/floating-listbox.js\":\"cfaf0d82ea47e8a6\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/index.js\":\"c04a1e17d2c18c65\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/input.js\":\"316e661e6a5d1c70\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/kbd.js\":\"c179faa0f43d9551\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/label.js\":\"14d701631908fcfd\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/textarea.js\":\"84fcf91e5dff33e2\",\"/knowledge-medium/pr-preview/pr-1958/src/components/unsavedEditorText.js\":\"c57937d57fde809f\",\"/knowledge-medium/pr-preview/pr-1958/src/components/useEditModeYieldKeepalive.js\":\"e337671c7c4ae0ff\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/BootFallback.js\":\"2e4b288740f0cebe\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/FocusedRowLazyMount.js\":\"7f862279a216de5f\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/LazyViewportMount.js\":\"2cfedbd4c2cb6fdb\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/LocalDbCorruptionFallback.js\":\"7ac81ea00dcbf56f\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/error.js\":\"3e59a72a44ea2211\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/lazyMountRegistry.js\":\"52c2b133b41cf6f9\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/suspense.js\":\"f66d8bca151cf68b\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/CreateWorkspaceDialog.js\":\"8e7e0527bec3f45e\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/PendingInvitations.js\":\"ab6b805ff2110faf\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/SyncProgress.js\":\"907b8ce65f5845ea\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/UnlockProgress.js\":\"7bc31bf20bde8884\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/WorkspaceKeyGate.js\":\"1fec64d063e1c030\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/WorkspaceSettingsDialog.js\":\"071407257f2b08d4\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/WorkspaceSwitcher.js\":\"3fa1d24497434738\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/WorkspaceSyncGate.js\":\"6cce2dca65eb2f16\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/ConversionFlow.js\":\"7553be07c78eeb61\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/ConversionFlowHost.js\":\"6fc3481e94b689b3\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/EncryptionSection.js\":\"acafda1bd3486ed7\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/attachmentPrompts.js\":\"76cd3939513a7fa6\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/bundleFolderPrompts.js\":\"7ca5d6774fa44603\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/conversionFlowDeps.js\":\"681337ed986606ea\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/conversionFlowStore.js\":\"130863c268bbe24e\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/flowUi.js\":\"c326f8c28e8e5d0a\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/useConversionRun.js\":\"7fd52c4e51144f35\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/keyUi.js\":\"a7e869d2b36a4c04\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/useCloseOnKeyLoss.js\":\"209620a65a203f60\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/useCloseOnServerE2ee.js\":\"6b3934173faa3051\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/workspaceUnlocked.js\":\"0d13ec358d5ef25b\",\"/knowledge-medium/pr-preview/pr-1958/src/context/backgroundSubtree.js\":\"86145ecac104f093\",\"/knowledge-medium/pr-preview/pr-1958/src/context/block.js\":\"cbbb7c6e01da6452\",\"/knowledge-medium/pr-preview/pr-1958/src/context/layoutWsContext.js\":\"fb56f32960abde53\",\"/knowledge-medium/pr-preview/pr-1958/src/context/propertyDisplay.js\":\"21cf74000d6199ed\",\"/knowledge-medium/pr-preview/pr-1958/src/context/repo.js\":\"33df416fe290354b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/aliasClaim.js\":\"9b5e64f2e8aed082\",\"/knowledge-medium/pr-preview/pr-1958/src/data/aliasSeatNamespace.js\":\"f10564ac5325b212\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/blockData.js\":\"7493ed94a5371971\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/blockType.js\":\"ee0f5368b911b1e8\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/changeScope.js\":\"2c06c5baff32fc51\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/codecs.js\":\"e1a5e576d982245e\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/derivedData.js\":\"64b7730eab4c8dc6\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/errors.js\":\"47f3ccb8d1b97260\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/events.js\":\"46afcd6d682fbf7c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/handle.js\":\"6b0265d4c69f3b17\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/index.js\":\"1dc18618b4d05da2\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/mutator.js\":\"67acc393627dd213\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/processor.js\":\"6267779e58f183f7\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/propertySchema.js\":\"eb3727acbc63cbde\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/query.js\":\"aeaa214c7e6ea969\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/sameTxProcessor.js\":\"47116836f0d49993\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/schema.js\":\"6b0265d4c69f3b17\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/tx.js\":\"6b0265d4c69f3b17\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/typedBlockQuery.js\":\"35a47f3ce6ba07a6\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/user.js\":\"a795a2c2fe275483\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/valuePresetCore.js\":\"1b82b6839211335f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/valuePresets.js\":\"e3e163e3d93fa430\",\"/knowledge-medium/pr-preview/pr-1958/src/data/attachmentCleanerIOVerb.js\":\"38acab0bb3f0cba8\",\"/knowledge-medium/pr-preview/pr-1958/src/data/block.js\":\"a83be398b744379c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockCache.js\":\"25680ef439204fd0\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockId.js\":\"d16944fc2a24f0ab\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockLiveness.js\":\"1b29354f5967e312\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockMerge.js\":\"150f749e624c0e6e\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockSchema.js\":\"e800795d69ae52dd\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockTypeLookup.js\":\"d3c1eb22d84be332\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockTypes.js\":\"466bd1dad242b8b3\",\"/knowledge-medium/pr-preview/pr-1958/src/data/childrenView.js\":\"6c8c48c9758b4d39\",\"/knowledge-medium/pr-preview/pr-1958/src/data/clientContext.js\":\"b82b55169f74013b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/dbFileSiblings.js\":\"213988ee751d2c7f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/definitionSeeds.js\":\"a4be7db950b6a263\",\"/knowledge-medium/pr-preview/pr-1958/src/data/derivedIds.js\":\"3d8e8b1ebde6ec02\",\"/knowledge-medium/pr-preview/pr-1958/src/data/drawnSubtree.js\":\"abf8adaf79ab44ea\",\"/knowledge-medium/pr-preview/pr-1958/src/data/facetBridge.js\":\"ae12cb5be9000dd2\",\"/knowledge-medium/pr-preview/pr-1958/src/data/facets.js\":\"9e33797c3d00add0\",\"/knowledge-medium/pr-preview/pr-1958/src/data/globalState.js\":\"806d106f18fdd742\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/aliasClaimRederiveProcessor.js\":\"72460925f80be39c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/ancestorBatch.js\":\"f514acb53ebc7053\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/blockTypeTypeifyProcessor.js\":\"82a9dd4ebe04ca4d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/clientSchema.js\":\"7972eaf3599557c2\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/commitPipeline.js\":\"5cd566c8f2130132\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/devAssertions.js\":\"06be9fe049dbfdc1\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/firstSync.js\":\"1b7d4b33520f0817\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/freshInitialLoad.js\":\"6269c0735b7633cf\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/graphBackfillClaim.js\":\"9ee19d67ce858186\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/handleStore.js\":\"ecf4d4fb735ac80c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/idleMarkerJobs.js\":\"268fc8dd34c5af57\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/initialDownload.js\":\"b28e2f046cddb25b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/initializeClientDatabase.js\":\"994ed020df2644e7\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/jsonCanonical.js\":\"9267dd65bb3b534f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/kernelInvalidation.js\":\"33078c674db2a6eb\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/kernelProcessors.js\":\"749e01a9544a9859\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/kernelQueries.js\":\"68d7ec47837648a6\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/mergeTypeMembershipProcessor.js\":\"3077975d482dc26e\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/normalizeReferencesProcessor.js\":\"f82d0eb980f3813c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/poolInstrumentation.js\":\"be989e7f0a6d2405\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/processorRunner.js\":\"7465bb371fb37db3\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyCellBackfill.js\":\"12c2a306a3c8455c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyChildMint.js\":\"9e123f6c5dfb1f74\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyChildrenProcessor.js\":\"cfa1ec91b31c19b4\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyDefinitionChangeProcessor.js\":\"34f8cd5c687c02e2\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyDefinitionSynthesis.js\":\"f180c82d9e76fadc\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyKeyScan.js\":\"4c411633520965f4\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertySchemaResolution.js\":\"347baf530de4c50d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyValueEdits.js\":\"1dab7ea964ee3e6a\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/raiseProtocol.js\":\"d03235169dfaee93\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/readBatch.js\":\"04cda14e67ee9a4b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/readerCatchUp.js\":\"85c17ffa26e4c59d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/refProjection.js\":\"87abade3afa3d69d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/referenceTargetLookups.js\":\"954c2c51b9a63623\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/referenceTargetProcessor.js\":\"0d3b5e7487e63a51\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/replayMerge.js\":\"d8c5178158371e9f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/sqlBinds.js\":\"c17cde32840ea1e4\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"b7a2fe8cdb9ed1c0\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/arrivalProcessors.js\":\"d9c646fed72f8da3\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/invalidate.js\":\"bf2d3c8a823c578b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/materialize.js\":\"f1bfd96e30a702fa\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/observer.js\":\"fd1a2776d0623493\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/reconcile.js\":\"5eed209fc3aad543\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/timingMetrics.js\":\"c433e07ec9a9b8ea\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/treeQueries.js\":\"7b6ec8d4e60f283d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/txEngine.js\":\"2f954f8304f5dc0f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/txSnapshots.js\":\"429c585841df7dca\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/typedBlockQuery.js\":\"1c62e9ff5127cf70\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/undoManager.js\":\"d5cdc84448959ecc\",\"/knowledge-medium/pr-preview/pr-1958/src/data/invalidation.js\":\"f365e087dccd529c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/kernelDataExtension.js\":\"a6bc664bc0901e68\",\"/knowledge-medium/pr-preview/pr-1958/src/data/kernelPage.js\":\"1836a660696aabf0\",\"/knowledge-medium/pr-preview/pr-1958/src/data/kernelValuePresetCores.js\":\"bedf0db14747646a\",\"/knowledge-medium/pr-preview/pr-1958/src/data/localDbCorruptionSignal.js\":\"47f8433ed08377d2\",\"/knowledge-medium/pr-preview/pr-1958/src/data/localDbStorage.js\":\"c58f5492bc3198d9\",\"/knowledge-medium/pr-preview/pr-1958/src/data/localDbVfs.js\":\"bcd5af03aa5ecd23\",\"/knowledge-medium/pr-preview/pr-1958/src/data/localSchema.js\":\"f2457d5a29bf116b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/maintenance.js\":\"b8023bc08c08da8d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/mergeProperties.js\":\"f3643df3c2e1e288\",\"/knowledge-medium/pr-preview/pr-1958/src/data/metricsConsoleHook.js\":\"0636db8a48c553bf\",\"/knowledge-medium/pr-preview/pr-1958/src/data/migrationsPage.js\":\"c92d0c2887108a48\",\"/knowledge-medium/pr-preview/pr-1958/src/data/mutators.js\":\"b0cb7946a6ea6164\",\"/knowledge-medium/pr-preview/pr-1958/src/data/orderKey.js\":\"da7b11dfffecf4d8\",\"/knowledge-medium/pr-preview/pr-1958/src/data/orderKeyPlacement.js\":\"cea312af1c4e9226\",\"/knowledge-medium/pr-preview/pr-1958/src/data/outlineSurface.js\":\"177d313720638c65\",\"/knowledge-medium/pr-preview/pr-1958/src/data/pendingEditorContent.js\":\"617ad2522a17897f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/pendingEditorJournal.js\":\"8c66ee086f29ac54\",\"/knowledge-medium/pr-preview/pr-1958/src/data/pendingUploadsSql.js\":\"9b0302a00a5e6473\",\"/knowledge-medium/pr-preview/pr-1958/src/data/pluginStateExtensions.js\":\"ddb99c76f5d36afa\",\"/knowledge-medium/pr-preview/pr-1958/src/data/powerSyncLogger.js\":\"0293683fe7a814a8\",\"/knowledge-medium/pr-preview/pr-1958/src/data/projectorRuntime.js\":\"995dbf82a4b88877\",\"/knowledge-medium/pr-preview/pr-1958/src/data/properties.js\":\"22c2a1811a331182\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertiesPage.js\":\"bf2970217c2e007d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyChildren.js\":\"6aca1b5779b48c01\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyDefinitionFanout.js\":\"99dc41c6d52cb119\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyDefinitionMetadata.js\":\"89afa4c3c69b5c7e\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyDefinitionRegistry.js\":\"2021db06d0c333ca\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyDisplayMode.js\":\"749b19a1430f7dad\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyRowCreation.js\":\"5f9650709644604e\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertySchemaCreation.js\":\"90e52379e1fc1354\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertySeeds.js\":\"686418474c7af48e\",\"/knowledge-medium/pr-preview/pr-1958/src/data/recentsPage.js\":\"7ce1c6ab54e8b70b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/refTargetComparableProperty.js\":\"ce3686ee1c4b8e77\",\"/knowledge-medium/pr-preview/pr-1958/src/data/referenceBlock.js\":\"14cd2ecac2d38255\",\"/knowledge-medium/pr-preview/pr-1958/src/data/rejectedUploads.js\":\"aa8b411ebbde4778\",\"/knowledge-medium/pr-preview/pr-1958/src/data/releasePowerSyncConnection.js\":\"c4903cd7a5963372\",\"/knowledge-medium/pr-preview/pr-1958/src/data/repo.js\":\"1d9f306bd0d8a79a\",\"/knowledge-medium/pr-preview/pr-1958/src/data/repoProvider.js\":\"42dd0c2165503a6d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/rowProperty.js\":\"5dca8ab49094ef1a\",\"/knowledge-medium/pr-preview/pr-1958/src/data/searchFilter.js\":\"907b482c7dec4f11\",\"/knowledge-medium/pr-preview/pr-1958/src/data/seedIdentityLedger.js\":\"5da55c430bcbf769\",\"/knowledge-medium/pr-preview/pr-1958/src/data/stateBlocks.js\":\"80fd2feb8e605d17\",\"/knowledge-medium/pr-preview/pr-1958/src/data/structuralEditPolicy.js\":\"9c101cdb393624b5\",\"/knowledge-medium/pr-preview/pr-1958/src/data/structuralInsert.js\":\"b7a2659af929fecb\",\"/knowledge-medium/pr-preview/pr-1958/src/data/subtreeDelete.js\":\"dcb7127242e663ab\",\"/knowledge-medium/pr-preview/pr-1958/src/data/syncStreamLock.js\":\"5aadab08e4efa8de\",\"/knowledge-medium/pr-preview/pr-1958/src/data/syncedTableSqlRecognizer.js\":\"499859a8a034e970\",\"/knowledge-medium/pr-preview/pr-1958/src/data/syncedTableWriteGuard.js\":\"b30beaa9e41f36ff\",\"/knowledge-medium/pr-preview/pr-1958/src/data/targets.js\":\"324f5d3da9277b35\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeColors.js\":\"4bcd609070c9f84d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeDefinitionMetadata.js\":\"d2d53617b7da8142\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeDefinitionRegistry.js\":\"c32ba5d28fe34831\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeExtraction.js\":\"5a30a9c4c15c0f05\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeInitialValues.js\":\"b82a508319c1a8d3\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typePropertyGroups.js\":\"d65e06eed1f49a0c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeSeeds.js\":\"7a6778b310d7cbac\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeTagger.js\":\"69b609d9517b98c4\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typedRecords.js\":\"11688e3f8e85787f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typesPage.js\":\"6f2b4b8e57d47c39\",\"/knowledge-medium/pr-preview/pr-1958/src/data/userPrefs.js\":\"d8f0ec241ab048cb\",\"/knowledge-medium/pr-preview/pr-1958/src/data/userSchemasService.js\":\"830f41d6bbe061b2\",\"/knowledge-medium/pr-preview/pr-1958/src/data/userTypesService.js\":\"de9c235cfe3f5f45\",\"/knowledge-medium/pr-preview/pr-1958/src/data/valuePresetRegistry.js\":\"0fccdf36b5d0b2e9\",\"/knowledge-medium/pr-preview/pr-1958/src/data/visibleChildren.js\":\"7a75847415e418cd\",\"/knowledge-medium/pr-preview/pr-1958/src/data/workspaceConversion.js\":\"253ef64799a5aec0\",\"/knowledge-medium/pr-preview/pr-1958/src/data/workspaceFirstSync.js\":\"0391f8ef845a8693\",\"/knowledge-medium/pr-preview/pr-1958/src/data/workspaceIdNamespace.js\":\"69c62287649febd2\",\"/knowledge-medium/pr-preview/pr-1958/src/data/workspaceSchema.js\":\"48a8b799e1800019\",\"/knowledge-medium/pr-preview/pr-1958/src/data/workspaces.js\":\"1d2cc3da36cfc1c4\",\"/knowledge-medium/pr-preview/pr-1958/src/data/writeAheadLog.js\":\"bc472994171077db\",\"/knowledge-medium/pr-preview/pr-1958/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/BlockPasteShellDecorator.js\":\"e002067ca445c537\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/atTrigger.js\":\"9fdb35dab54e91c4\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/autocomplete.js\":\"4a2f3cfe6f667339\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/codeMirrorExtensions.js\":\"7ab667791fb7f3a9\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/contentFlush.js\":\"c7288d7dd132c66e\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/defaultInteractions.js\":\"a1b702d9594b81c2\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/editSettleSignal.js\":\"cde0d63c1518b9cd\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/insertImage.js\":\"b9df651ab2bf3c78\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/referenceCompletionRange.js\":\"27e5d03ec4d2824e\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/referenceTargetTypes.js\":\"2c391e0839fd316a\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/syntaxContext.js\":\"35c9e1b552ba2f96\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/triggerMatch.js\":\"35654c95247b7664\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/AppRuntimeProvider.js\":\"75450a716b2e4f77\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/BlockFocusShellDecorator.js\":\"1df970867701e6df\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/ExtensionRenderBoundary.js\":\"49d872bd192c29ca\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/PanelContentRecovery.js\":\"4ed613c537e06283\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/apiCatalog.js\":\"ca72733ee31f1f4c\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/appRuntimeController.js\":\"70e66b649df24d78\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/approveExtensionHere.js\":\"dd7fa4851e1e8592\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/armedCutAppMount.js\":\"edff4f4839e2d1c4\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/batchableKeyedStore.js\":\"ac8f6f1db47a1346\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/blockInteraction.js\":\"59132adf7dee521c\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/blockSelectionAction.js\":\"139f8b9471461d9d\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/buildApprovalRecord.js\":\"001d2327ef27930c\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/compileExtensionModule.js\":\"7efdbcf0c7dd9ce2\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/compiledModuleCache.js\":\"b7990c213fba0a46\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/continuousGestures.js\":\"89aa7556d20792f6\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/core.js\":\"e3218acbc3f3b0e1\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/defaultRenderers.js\":\"c1b0f83b3ff3f005\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/definitionFanoutAppMount.js\":\"d6f560eb77cb9424\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/dialogAppMount.js\":\"612feb2d4da2ed28\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/dynamicExtensionSeeds.js\":\"ea706e43512060e5\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/dynamicExtensions.js\":\"d737effe2290946c\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/exampleExtensions.js\":\"939b36c4bb32514b\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionApprovalStatus.js\":\"e2907b6c54bb40c1\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionImportPolicy.js\":\"6cbdcaaa7d7462cf\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionLoadErrorToast.js\":\"ed8f341ff2a095b7\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionLoadErrors.js\":\"441b3ace6790a5a7\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionLookup.js\":\"676b6dd773a8e380\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionToggles.js\":\"9f5d6a265a74ec98\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionUtilitiesCss.js\":\"9089a292288e733b\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/kernelPageDeletionGuard.js\":\"80a6e85c26753dc0\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/liveRuntime.js\":\"7f0ffc5790f3f5d8\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/normalizeExtensionSource.js\":\"48485f2bb9d18a3d\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/openExtensionsSettings.js\":\"f599d18b2c925928\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/overridesCache.js\":\"ed6e2a7fd69be0ab\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/pendingEditorJournalReplay.js\":\"f44df6a958810c56\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/pluginIds.js\":\"cfe93620cc27ff61\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/processorRejectionToast.js\":\"473d40a53014331d\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/runtimeActions.js\":\"2730e5b946d5103d\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/runtimeContext.js\":\"f91df39ce0db1cdb\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/staticAppExtensions.js\":\"460e9c7cc407748b\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/staticDataExtensions.js\":\"cf20eddc9e3899ee\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/toastAppMount.js\":\"77743f6b26d567d0\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/transpileExtension.js\":\"49ccacce42e734f3\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/useOverrides.js\":\"b24cd28798fa1b31\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/useShortcutSurfaceActivations.js\":\"61c49c0036718d35\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/discoverToggleTree.js\":\"736a6ec4a12914e8\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/facet.js\":\"9a2acff4785b57ba\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/resolveAppRuntime.js\":\"cc585a544f658ef9\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/runtimeEvents.js\":\"09d2c4c9ac215f22\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/togglable.js\":\"75b065ef0f939982\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/variantFacet.js\":\"e71d77da64e6e737\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/verbFacet.js\":\"0d1d67f267745276\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/block.js\":\"8a6dafe403b0360a\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/focusedChild.js\":\"8c7e257c8f43c79a\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/propertySchemas.js\":\"566663216b2373ae\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/typeRegistry.js\":\"2c9798873f27198d\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useAncestorCrumbs.js\":\"ef050724f47dae62\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useAutocompleteListbox.js\":\"ece9f114410a9de6\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useDebouncedSearch.js\":\"80ba897080acdfe1\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useDebouncedValue.js\":\"86b28447634fa2e6\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useFacetValue.js\":\"e6839805e402f9dc\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useIsFocalRender.js\":\"b940d8ed2d00d5c4\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useIsReadOnly.js\":\"8b9aa7f5eeb0b2d7\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useMaterializeBacklog.js\":\"e0864785a1cb03d2\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useMinuteClock.js\":\"c48569ae7a8219b4\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/usePanelLayoutProjection.js\":\"41de03613ba3ebc2\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/usePendingInvitations.js\":\"dc8527e57d8db877\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useRendererRegistry.js\":\"265d4fbbc4830dd4\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useRetainedFieldRows.js\":\"7b7d27c767a58eac\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useWorkspaces.js\":\"cb79636aea09d78c\",\"/knowledge-medium/pr-preview/pr-1958/src/lib/utils.js\":\"3a880d076bfe29ea\",\"/knowledge-medium/pr-preview/pr-1958/src/main.js\":\"6d587c99afc61485\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/MarkdownImage.js\":\"ad40030b362fa4d6\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/blockSeparators.js\":\"59866cde4ae8deaa\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/context.js\":\"78a5261eeb583be6\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/defaultMarkdownExtension.js\":\"02e12e0b237e0b0d\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/extensions.js\":\"c49d1dbce6a168fa\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/renderMarkdownHtml.js\":\"e8795886722d0326\",\"/knowledge-medium/pr-preview/pr-1958/src/minimal-editor.js\":\"303a99d2e8a0ec4a\",\"/knowledge-medium/pr-preview/pr-1958/src/paste/armedCut.js\":\"5266cd674a54d7b2\",\"/knowledge-medium/pr-preview/pr-1958/src/paste/captureMediaVerb.js\":\"28c12d0971b4a413\",\"/knowledge-medium/pr-preview/pr-1958/src/paste/clipboard.js\":\"e29af9679075fda9\",\"/knowledge-medium/pr-preview/pr-1958/src/paste/decision.js\":\"0ea42bb9eddcad9e\",\"/knowledge-medium/pr-preview/pr-1958/src/paste/operations.js\":\"1721e10ddbd16fb4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/account-header/AccountHeaderItem.js\":\"62ef897c9903fe2c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/account-header/index.js\":\"b090fb8188d20e61\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"84e5f703cbf95fb8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/askAgent.js\":\"26902b93e5b9b6f3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/askedStore.js\":\"de3815253bfcf352\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"1ed2dfa90ef18709\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/chipState.js\":\"6dfebb30dd4935d2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/dataExtension.js\":\"c74376cd5e222e49\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/index.js\":\"60f349118dfc2388\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"9ab8fddec78d2937\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/retryAgent.js\":\"cbd2c775e1490dff\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/schema.js\":\"3c61832daa00e5b3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/AgentTokensDialog.js\":\"2595a7facf5647eb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/BridgePairingDialog.js\":\"d831c4465f123a45\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/addMedia.js\":\"21704ea37eb19730\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/backlinks.js\":\"89fe49de0aeb20b5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/block.js\":\"4954f9a112861b55\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/context.js\":\"63c99f4d36588585\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/displayIds.js\":\"01c76abe37f8116b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/index.js\":\"f5b2236b207ba7e1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/outline.js\":\"53066a26ceaa76c0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/properties.js\":\"818fd70ac46a03d3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/refs.js\":\"431eb4b9225acdd6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"207d862b76cbe8b9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/search.js\":\"d7e04c2343e67c92\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/shared.js\":\"e63766867cd4d1e4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"b14a8c2e31c6a8c9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/text.js\":\"2cef967c47ee7efa\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentWrites.js\":\"11dc0c63a765ef2e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/authoringCatalog.js\":\"679f80c03e6b68e7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/blockRefTargets.js\":\"dae060d21eb4297b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/bridge.js\":\"82cde9639afc7103\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/bridgeLoop.js\":\"f7cfe6a15475b4d0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/changeHistory.js\":\"94236c1729b79dd1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/commands.js\":\"bf3254dcb3be7386\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/commentsCommands.js\":\"8c0f18b22ed662ed\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/dataExtension.js\":\"88a17268d362ad49\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/dataModelGuide.js\":\"3f297a57911acd48\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/dayPropertyInputs.js\":\"c44b5eb0096bd29e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/describeRuntime.js\":\"998a4a3afa8ed07e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/extensionLint.js\":\"e6fc692cb3da991f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/grainAudit.js\":\"180996465d8bc4e4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/healthCommand.js\":\"7501d9a9fbb839a0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/index.js\":\"7d7b4758cca8ced7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/presetIdentity.js\":\"9fac0db9a9d49ecd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"56cedabc498c17c8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/readMedia.js\":\"d003d01210eec3f6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/schema.js\":\"d0aebf620542dd45\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/serialization.js\":\"566519e4667a9935\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/targets.js\":\"2e51939d0ba9d9f8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/tokens.js\":\"5d6ef310923e8f02\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/watchEvents.js\":\"bd1ac1bfceb716bd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/workspaceGuard.js\":\"79750e35dca4eb48\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/writeCommands.js\":\"d0fe5d9f6a92ebae\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/AliasCollisionToast.js\":\"468af937306a89b6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/DuplicateNameBanner.js\":\"82892782318a734f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/collisionMerge.js\":\"350e1b5372070e33\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/dataExtension.js\":\"93f9bcb0213343ee\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/index.js\":\"a4c1c2deb4ac7198\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/mergeCollisionAction.js\":\"c44d29d03020af4f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/pageStyling.js\":\"621248ca3de1c832\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/rejectionToast.js\":\"162d897330db3a21\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/syncProcessor.js\":\"9083527d4d3173b3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/actions.js\":\"a8ddb55bb3907a27\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/addComment.js\":\"5e4f39ec9f988072\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/anchor.js\":\"b8618f7480b0a894\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/anchorState.js\":\"07f9582d2d78e1c8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/commentCard.js\":\"718dbc8c529e7cf3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/commentLinks.js\":\"28bf6465d3a3dba5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/commentMoveActions.js\":\"cfa693f9be5c1e17\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/commentTargetPicker.js\":\"645c3d0dd4900fa4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/confirmThreadDeletion.js\":\"349b26c873175cbd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/container.js\":\"b053c3c88c3bd658\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/dataExtension.js\":\"5d9aa8fd1b806631\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/deleteComment.js\":\"1088c183552b1d10\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/highlights.js\":\"40ccbf55de02e208\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/index.js\":\"be148712ff7dce2c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/linkedCommentsPill.js\":\"cb034fb8b350c3a3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/margin.js\":\"379bcfe5a4161605\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/marginAnchorLinks.js\":\"dd7762bd96018a97\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/marginSchema.js\":\"6998ed8ee3751964\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/newComment.js\":\"0ba83e975797f84b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/placement.js\":\"25f83a6b017773b2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/queries.js\":\"e09cae685d816cd4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/quotePosition.js\":\"e7f0a70950606864\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/quotedIn.js\":\"bc93874ef0ce04b1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/quotedRange.js\":\"abd1032264e376bd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/rangeRefs.js\":\"26598f957eb0d898\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/readHighlights.js\":\"a42a9aab4a97541f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/readSelection.js\":\"3face6309f491104\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/readSelectionUi.js\":\"f3944fd525c01bc1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/reanchor.js\":\"6f40967da09f2b1b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/schema.js\":\"2412d158d74bf5ba\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/scope.js\":\"0c094e2256bb2cf9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/scopeThreads.js\":\"9a9ae10c3df0ba59\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/splitRetarget.js\":\"00238b2d6b052c3c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/suggestionCard.js\":\"e983018b7b5150f6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/suggestions.js\":\"65a295fe60b53299\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/summaries.js\":\"fbee41c3a7068c9d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/summaryBatch.js\":\"754ebca22d693744\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/surface.js\":\"b5c69dbc49ec0954\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/threadNavigation.js\":\"43842bff7a642c26\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/threads.js\":\"525cf02c6cc6bdbb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/ui.js\":\"d27d7b4ae47a41f9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/uiStore.js\":\"a5329d8e93e5d6b1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/app-intents/appIntents.js\":\"e0c263c527e23a72\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/app-intents/index.js\":\"9dd084e6104a0894\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/app-update-prompt/index.js\":\"1c3ddc8bdac9c86e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/app-update-prompt/status.js\":\"4066f1fa12049a21\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"fd90f8c7f2ad7b82\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/MediaBlockRenderer.js\":\"5d99d779758f1a22\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/MediaDownLaneReplicator.js\":\"4c35f4677e29a120\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/MediaUploadReconciler.js\":\"b00239891530c1a5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/assetDownLane.js\":\"b9c3ba826ee6885f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/assetResolver.js\":\"9ff6bb2ae4d9dff6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/assetUpload.js\":\"71540ecbc013a7d3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/attachmentCleanerIO.js\":\"c6fa4436d0334b13\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/supabaseAuditIO.js\":\"2892c40564aa0791\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/blobStore.js\":\"601ef763a531cdb0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/browserMedia.js\":\"9af4d6ccbc86fadf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/byteStore.js\":\"54b963ccafee3510\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/cleanerIO.js\":\"bbe48d47e7811296\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/cleanupAttachments.js\":\"25a650f35d756a73\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/dataExtension.js\":\"6b894a775589936c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/downLane.js\":\"d07e77c1a6bd7054\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/index.js\":\"d4769df76533bfa2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/insertImageContribution.js\":\"77309fc13a04db7c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/laneArming.js\":\"01cbaea12179564d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/laneLock.js\":\"4bb11836c1207ac6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/mediaBlock.js\":\"873b1ffd88ab49dd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/mediaCapture.js\":\"267da6a3c52c4e58\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/mediaLanes.js\":\"1007eae6855e6963\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/mediaViewers.js\":\"28f80666ff0d80f9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/mediaViewersFacet.js\":\"c0636e1bcc5ec938\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/pasteCapture.js\":\"827d9a62139f7b3d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/resolver.js\":\"3b41dad7d406d1e5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/retryUploadsAction.js\":\"8264263c1a93072e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/storagePaths.js\":\"06e13c2fd02656ec\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/uploadDrain.js\":\"6e47c24475817f3b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/uploadLaneStatus.js\":\"3a2072b5e83a81f6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/uploadReconcile.js\":\"92b2a6fd2f5f0653\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/uploadRecovery.js\":\"c9cc504518934dcf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/uploadStore.js\":\"e0d07ae9f8104c37\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/useAssetObjectUrl.js\":\"3309a8c4c1c0d77d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"d348943508aef041\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks-view/BacklinksViewSection.js\":\"d93d1223b499d9df\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks-view/facet.js\":\"d5d54ff9f82618fb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks-view/index.js\":\"b73f6a820694f1bc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks-view/prop.js\":\"3e094bc81b697512\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/BacklinkFilters.js\":\"4374dcf6f7d980ee\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"f69721c56be16b97\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/BlockEntry.js\":\"b2198a846efeaf5c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/LinkedReferences.js\":\"abb0c9a75ece59c4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"26fe5700ec86bbc6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/dailyNoteDefaults.js\":\"f9f80005cfb70658\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/dataExtension.js\":\"187cf150a600cd62\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/edgeExclusions.js\":\"2bd2e94e1f6433f6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/filterProperty.js\":\"fc4a2efd3cc07462\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/index.js\":\"e6d9b1c1302d27c8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"e7a000c56d73c960\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/applies.js\":\"e9314bd446608789\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/countQuery.js\":\"523bdd3d871a8063\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/expansionStore.js\":\"69441f7498db1644\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/index.js\":\"c00784945a23cdc7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"0aad83b78695feed\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/presentationInvalidation.js\":\"7d9a88a1f9437d09\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/propertyEditorOverride.js\":\"a1cc6c3d0ef1e305\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/propertyFilter.js\":\"43283935138e0685\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/query.js\":\"d324cb23f41411bb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/resolveFilter.js\":\"45e6794ac07e52f2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/sourceBatch.js\":\"45e730ece5e07db0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/sources.js\":\"82203d0f231afb68\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/useBacklinks.js\":\"75106af7ea90d4b6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"e8668115c91acc6c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/birthday/BirthdayCelebration.js\":\"e80c562788333cf1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/birthday/BirthdayOverlay.js\":\"dbfc04b8247c91e6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/birthday/gate.js\":\"5720b9eb7e1f19d6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/birthday/index.js\":\"f1036d43ca0bde5c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/birthday/wolfTheme.js\":\"699d952211de1374\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-drag/BlockDragLayer.js\":\"0789bd3213c4d290\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-drag/dragController.js\":\"57f142288eb8e190\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-drag/dropTarget.js\":\"ed3551edf2dba84d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-drag/index.js\":\"aaafd8b99a0fca6b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-drag/projection.js\":\"324db5b1d2568439\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-info/BlockMetaCard.js\":\"57cab3b96c244917\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-info/index.js\":\"8b5636c318d5cf12\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/AddTagDialog.js\":\"65ae3e5b5f448993\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"48f27ce01df48fb9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/TagNameIssueHint.js\":\"59dbb02ad8b698f0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/addTagAction.js\":\"aeb552cb3462bf8d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/appendTag.js\":\"c761c5a0c043e196\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/config.js\":\"5343cb4760de3911\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/dataExtension.js\":\"7c011503a58550d4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/index.js\":\"b213710d20b33437\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/propertyEditorOverride.js\":\"46f42df14ebba21a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/BreadcrumbList.js\":\"aa8882e1acd538cd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"8cfaa01fc9d9f331\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/Breadcrumbs.js\":\"929e6aec7da1702f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"fdcf5b468278ea6a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"46dbf1c2d0b23d4f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/index.js\":\"4364afc02044d004\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"ac483bfc7a2a91aa\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/CharacterCountItem.js\":\"56cdfd79b303921b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/ProfilePropertyEditor.js\":\"099cba6fa46c4bbc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/actions.js\":\"b12329ee66f08fe6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/blockType.js\":\"940fdaf029e373b0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/charCount.js\":\"f408cd08e4d7d71b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/dataExtension.js\":\"6b2826c5b5911c90\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/index.js\":\"ab84794b00d29da3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/profiles.js\":\"54a940f32097321b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/properties.js\":\"ab13999c21b2e3ce\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/subtree.js\":\"514dc5cca3352b84\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/textCounts.js\":\"0e5bf0bb73dc1362\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/colemak-keybindings/index.js\":\"85b42b17478f1a42\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/CommandPalette.js\":\"677f0159019fe18d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/HeaderItem.js\":\"3457fb9a204d21cf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/context.js\":\"ab11bfd8ed5d9f88\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/index.js\":\"368795f61f395e7b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/selection.js\":\"a96b1c8cb9cde408\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/toggleStore.js\":\"5ef5421f2890e902\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/useCommandPaletteActions.js\":\"db3172054ac6a938\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/ContributorBadges.js\":\"5668e2b4e108c630\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/ProfilePicture.js\":\"18915e8be8a2ac14\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/author.js\":\"5eadeceaaeae1fb2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/codeMirrorExtensions.js\":\"24c2ea0fa538cc14\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/dataExtension.js\":\"c56f0f27aff0a304\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/index.js\":\"1003d8ae7787f896\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/mentionAutocomplete.js\":\"40d284021b431c5c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/processor.js\":\"ab05590a6a378852\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/profiles.js\":\"298aee522e2268c9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/queries.js\":\"f0ef6a2c4fa9b20f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/schema.js\":\"5ba597978d5ce052\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/useCommentAuthor.js\":\"062d31149cd74ec8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"379b9873cdc3effb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/cursor-follows-scroll/followOrigin.js\":\"74313561087af8ff\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/cursor-follows-scroll/index.js\":\"b68c103e1d023eef\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"560bbbdf6f2d0818\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"99be8b7e1cb290b2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/CalendarGrid.js\":\"4871cf222ab2f7df\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DailyNotePicker.js\":\"573d8403a89eb204\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"07d9ec6168c3bdae\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DateNavDecorator.js\":\"e697ac4b19ce2e3c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DateScrubOverlay.js\":\"36203bc14fbe5713\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DayPropertyControl.js\":\"85bf7eb9c16fa7e8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DayValueReferenceControl.js\":\"717c25ea3838bad0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/HeaderItem.js\":\"165e553f9b1c2e39\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/ReschedulePicker.js\":\"5b7f2813f1647661\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/SpreadDatesDialog.js\":\"5667dcab8ad2aaf4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/actions.js\":\"eeb5ccde703cb8ec\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/blockDateAdapter.js\":\"a50f26812099c331\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/calendar.js\":\"d899827767015880\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dailyNotes.js\":\"d6abe22236c9fab4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dataExtension.js\":\"7d0995c7a18f932b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dateScrubActions.js\":\"796e721e5a0e1f77\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dateScrubGesture.js\":\"55fac25cf9a7d8a7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dateScrubGestureActions.js\":\"87539b4f3c0407cf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dateScrubRecognizer.js\":\"1dc53e851df52774\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dayProperty.js\":\"ca731a3d1cafe7b9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"5bc2e2d66418441c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/deletionGuard.js\":\"f00c0738d5700873\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dueQuery.js\":\"871233a1fd6d3e15\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/index.js\":\"20f4baa6b3b236cf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/landing.js\":\"97993cf7eb0a4742\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/localSchema.js\":\"b523ad3a0bf45121\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/referenceDateAdapter.js\":\"4e77e0451970149d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/rescheduleAction.js\":\"403701a98948b491\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/schema.js\":\"30a1783f73c68e79\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/spreadBlockDates.js\":\"d9dfd4ff32053436\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/spreadDatesAction.js\":\"c0dbe8ec37ab87d3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/today.js\":\"3b45e5f4241b0c20\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"eeea5ce2819c2a82\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"594e2ba88f03ca32\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/audit.js\":\"613691fdf1787770\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/auditAction.js\":\"bcae2c1ab1a7ffde\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/auditRanges.js\":\"cd97399e539314be\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/diagnosticsSource.js\":\"3911e43271111328\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/divergenceScan.js\":\"117cd24f0f37f392\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/index.js\":\"48a14ccdac126bac\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/propertyChildrenChecks.js\":\"1f77ee88f3d2e818\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/referencesMirror.js\":\"daac67ee2d8624c4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/rowJson.js\":\"c7d0896871d5e3bc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/schedule.js\":\"d6336cd0ea212383\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/store.js\":\"cb4e86319690be05\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-maintenance/action.js\":\"f9900dce466482bd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-maintenance/index.js\":\"a95c1c2af0b74619\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-maintenance/plugin.js\":\"f7247ab5ed1e4bde\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"d9c052427e862d67\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/actions.js\":\"944a37f799e1071c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/changeMarker.js\":\"181bacf7fc9d260c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/diagnostics.js\":\"0c953250e0e96ffe\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/fileSystemAccess.js\":\"4480c888ffe069ff\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/filenames.js\":\"d1f0c77095371900\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/index.js\":\"ee77058ab18de312\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/mirror.js\":\"518aab00c590bdc2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/runLock.js\":\"a6154a3d78f117e8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/runtimeHealth.js\":\"5cf870957e536c35\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/schedule.js\":\"94ac092947970e5e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/store.js\":\"6923d6470769cfe6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/default-themes/index.js\":\"5c103392b91d39dc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/default-themes/themes.js\":\"2abeece6f86d3ef2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/diagnostics/facet.js\":\"438b54617bf1bf8f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/diagnostics/useDiagnostics.js\":\"f45425c7dadc8182\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extension-prompts/dismissals.js\":\"ed9466d2c7920061\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extension-prompts/index.js\":\"cd19fea2c21ca1fa\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extension-prompts/status.js\":\"7eefbe50408a6b31\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extension-prompts/store.js\":\"38878895d90b8906\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"edd471b8f639b6c0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/ExtensionsSettings.js\":\"8690f7e9f9925de3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/actions.js\":\"5d3c4efa3f67afeb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/config.js\":\"3cf97ca9b8d03db4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/dataExtension.js\":\"b72f6e21d0a373f7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/effect.js\":\"9546d696f47c1ad8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/index.js\":\"2dc6baf36955dc3e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/propertyEditorOverride.js\":\"6ec092b523c62d13\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/useToggleTree.js\":\"33874cc3d04e032f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extract-type/ExtractTypeDialog.js\":\"79bc55c2bbb5d753\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"1c94f2d113ee4a79\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extract-type/PropertyShapePicker.js\":\"da4995b9e88b7144\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extract-type/action.js\":\"85f2942a5f8028e1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extract-type/index.js\":\"5ba910d8bd96c1e6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/FindReplaceDialog.js\":\"5b733f719cfed3f8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/HeaderItem.js\":\"b87006154b64483f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/dataExtension.js\":\"38a93dce37f66bf5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/index.js\":\"ec3c3d976f1a3c9a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/search.js\":\"a43f452cdfa2df19\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/toggleStore.js\":\"bc7c0425ffe43db4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/LocationPropertyEditor.js\":\"924965eb950f286c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/MapView.js\":\"1b335870448c7f49\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/blockTypes.js\":\"6103ed8bb1abf58f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/codeMirrorExtensions.js\":\"ff3005d37094b2b5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/createOrFindPlace.js\":\"b83a72588ab843b8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/currentLocation.js\":\"22aab709bc1ee48c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/dataExtension.js\":\"3061c3f3f9e33913\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/geoContentDecorator.js\":\"1dd85e5ac4bdd73a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/googlePlacesClient.js\":\"b256641e96cd1a00\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/index.js\":\"aa6e179df853a2bc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/locationsPage.js\":\"1801adf0007ab080\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/mapViewport.js\":\"92c9736085466bea\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/pickCurrentLocation.js\":\"743edc9e6612b875\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/placeAutocomplete.js\":\"8bb04f2c26a75ff0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/placeNameCollision.js\":\"dd310b3ff7ec8ad8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/properties.js\":\"1d45ffc5bfb0c37b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/propertyEditorOverrides.js\":\"9a7e42958fbb22ef\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/query.js\":\"1f137ded835b9a39\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/usePlaceSearch.js\":\"5b93b332d4da9e77\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"5cd26bac2d110450\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"e540acdf65a5e71c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"fad03163fcfbc58b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/config.js\":\"79f5296750b703b4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/dataExtension.js\":\"eec2b98beb000807\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/facet.js\":\"a46fa9ce746ff48c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/grouping.js\":\"b7e5df2b444c1625\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/index.js\":\"d4f6224e6d4b246d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"c5ee82fcbdcef6d2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/query.js\":\"bedef9f5da355c10\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/resolveConfig.js\":\"ce1bf10969382980\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"79950bcf78023e8a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"8ba0d39dce2f2b4b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/HtmlDocumentContent.js\":\"5845400060624cca\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/HtmlFrame.js\":\"486cc879c698eb1d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/actions.js\":\"d9bc9cf67ef8dc8b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/blockType.js\":\"0d82287ebc620092\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/confirmRunScripts.js\":\"88dbc5678a27629c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/dataExtension.js\":\"74c08a4f0d90c974\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/frameAnnotations.js\":\"0c706178974c4850\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/frameDocument.js\":\"d04fa6e359be2c3b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/frameTheme.js\":\"409a4e9f194dedd0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/index.js\":\"d2e41a94723cecea\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/scriptConsent.js\":\"19d07a26b5a82a14\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/sourceMap.js\":\"8e24ccdfb9552d14\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/useDocumentScripts.js\":\"629f8cebc96a16d6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/index.js\":\"bac9e801a7a72f82\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/record.js\":\"69406d64bea89a7f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/recordStore.js\":\"b5013bfcb29e4273\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/responsiveness.js\":\"602c76e1c87f6f6b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/schedule.js\":\"3dcc1613f7bf5ba7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/sessionContext.js\":\"9d7182a258b9e76b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"77f4610ecb1b5a08\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"7132ea5e8eb23264\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/actions.js\":\"1a453e52fa3709f5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/config.js\":\"7d90d9a3c39331e8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/dataExtension.js\":\"f482e07e46744fcd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/effect.js\":\"999efa7813d5d64a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/index.js\":\"c05405e70832b7ab\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/keyCapture.js\":\"6fe71d4b25e7dbec\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/overrideStore.js\":\"8204f858ba1094a1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"ef045e9e8296e08c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/HeaderItem.js\":\"693f1c50715d37e4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/LeftSidebar.js\":\"c65bbff32b791bbc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/actions.js\":\"b8325baf981a3ad7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/facet.js\":\"e3f4dad3ea245c11\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/index.js\":\"6ce4a86ada6b4ec6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/shortcuts.js\":\"4025495e8a9d9f12\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/toggleStore.js\":\"cec6cc80a6c71100\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/merge-blocks/MergePicker.js\":\"373e741616cf61c7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/merge-blocks/index.js\":\"6e6ea9dba61fa96e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/merge-blocks/mergeAction.js\":\"eabcadb84bcd0da4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/merge-blocks/strategy.js\":\"f9ed7c730c8660b7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-bottom-nav/Button.js\":\"4ec0d4195154bd59\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"a8bc5cb55fcc90fe\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-bottom-nav/defaultItems.js\":\"5fa38f8500fc70c9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-bottom-nav/facet.js\":\"7fa82e43969e820a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-bottom-nav/index.js\":\"e3d5a4f9e1624063\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"13997c04890523fc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-keyboard-toolbar/actions.js\":\"23755f11667688df\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"76c3be5ac76356b0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-keyboard-toolbar/facet.js\":\"c43af306429a3378\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-keyboard-toolbar/index.js\":\"db33c2a73117d56f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/MoveDestinationPicker.js\":\"a805a8bda112d333\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/blockSubtreeMembership.js\":\"fa29e04829fda279\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/contextMenuItem.js\":\"e33fcacd38deed91\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/index.js\":\"c32f0a5820de44cf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/moveAction.js\":\"5ad5ddaaf7dea277\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/moveBlocks.js\":\"eea44b8641a5774f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/selectionAfterMove.js\":\"8c14ffa3b1f6ab61\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/TutorialBanner.js\":\"17bb0ad3fd903f35\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/action.js\":\"33f1a783035f2bd3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/bannerDismissal.js\":\"2cedc9260882444a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/documents/cheatSheet.js\":\"18ee5b8087ef4a99\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/index.js\":\"72c3cdc82539442b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/keys.js\":\"7fc9da0017ec41fa\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/landing.js\":\"cb798ae0220c94f1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/outline.js\":\"6ded27c43e97bdb7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/seed.js\":\"de0d3460db396524\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/PerfTrendDialog.js\":\"91fe286011c8d435\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/analyze.js\":\"da5c96c52084e116\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/diagnosticsSource.js\":\"445b90b207edfe7b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/index.js\":\"37fb510d1185a82f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/load.js\":\"af8eebdbb9131415\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/monitorRun.js\":\"10969e9527c4ddfe\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/schedule.js\":\"874c26757bc07962\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/series.js\":\"d44760e894896a20\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/store.js\":\"db72965932ea513f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/trendAction.js\":\"45ef015315b82e40\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/verdict.js\":\"887942388b6f440f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/plain-outliner/clickToEditAction.js\":\"c62e62de35295824\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/plain-outliner/index.js\":\"af9823e6a89acd1a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/plain-outliner/interactions.js\":\"05615c6981d3010a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"2205668d5196bd65\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/MigrationGate.js\":\"074c2234e2f15a61\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/MigrationGateDialog.js\":\"8839884ca81a7b26\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/action.js\":\"5984176600567603\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/index.js\":\"e6b5772b5dc2096d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/localRunMessage.js\":\"5e3c1faf37c6a4ae\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/plugin.js\":\"c1e105f64d04f3e3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/progressReport.js\":\"ab7a1215552ae6c4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/sweepProgress.js\":\"26e8bd504c445a9b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/FieldRowRenderer.js\":\"6a5e5a4a7539e42c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/ValueRowRenderer.js\":\"a6116474f12e8395\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/actions.js\":\"45494124afb5997f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/autocomplete.js\":\"12f8f3f79109d073\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/fieldRow.js\":\"ed00dd5e1b514297\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/index.js\":\"5fb9bcc561be8f59\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/referenceWarning.js\":\"7012738f73ab2389\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/valueAutocomplete.js\":\"c5bd4da6064c6e26\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/valueSchema.js\":\"36a7bf124cd58cfd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/HeaderItem.js\":\"80dbb3f7c28ce074\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/QuickFind.js\":\"5f0c5142da69703e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/index.js\":\"035738e4e4ffaffb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/recents.js\":\"4069516331c22639\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/resultItems.js\":\"f20b855c3c867943\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/selection.js\":\"e03731e015738ec8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/toggleStore.js\":\"06fb51e6fbcc6112\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/recents/HeaderItem.js\":\"bdbb15e857123f4a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/recents/RecentsPageBlockRenderer.js\":\"c7a693c6f2becaee\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/recents/grouping.js\":\"74fc244a7dd58c30\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/recents/index.js\":\"fa497fd795124f6d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/recents/target.js\":\"46ce05175bd8d059\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/codeMirrorExtensions.js\":\"3ec004e01f703289\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/contentPrefill.js\":\"e0612c2dcab72b41\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/dataExtension.js\":\"3e9c05db2d2be3f9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/index.js\":\"56bf9ffa1ea4ca29\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"6260659fed34dd59\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/invalidation.js\":\"4dff82810c5c173d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/localSchema.js\":\"9df4a85d01115909\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/blockrefs/index.js\":\"94603868a096e2b2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"232a4ffa5b57f7ff\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/index.js\":\"9873989d6dbc9459\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/referenceNode.js\":\"fb928b6825c3c651\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/remark-reference-occurrences.js\":\"0ad41c4a9ef05dec\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"3618a97871ba82ee\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/wikilinks/index.js\":\"7bf155b2706f1190\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"f76f14fcd170d6be\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"a1bbbf5fa3fff79a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/mergeRetargetProcessor.js\":\"4f9069dfba175a00\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/parseFence.js\":\"cb6a8673508ee8ed\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/referenceParser.js\":\"3e35cbb1baedb83d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/referenceProjection.js\":\"aa0fd6c21180a6b1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/referencesProcessor.js\":\"4338d4b94dbc30ad\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/renameProcessor.js\":\"d7f7d1cb4907d814\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/spanReplacement.js\":\"d8740848794a7c0d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/rich-paste/htmlToOutline.js\":\"796a18fb598074b1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/rich-paste/index.js\":\"f62104ca739bd9e7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/rich-paste/normalizeClipboardDom.js\":\"dd0194f9966932c4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/rich-paste/pasteDecision.js\":\"c12531712c700b7f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/action.js\":\"204d0f1479a1e143\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/blockIds.js\":\"fda3af8a3f13545c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/content.js\":\"1f2c46c8b90c56ba\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/effect.js\":\"8162ebb6f351c80b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/ids.js\":\"35b3cd9db71ca03a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/import.js\":\"ce3d5ba8f2d782f7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/index.js\":\"c23a05f0cf5bdae4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/plan.js\":\"bf25828e0f334f88\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/plugin.js\":\"73a5415d69b5c3f4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/promotion.js\":\"76d58f08da49f250\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/properties.js\":\"bf3c1ffb0e119793\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/references.js\":\"8276e0020ded6d95\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/report.js\":\"c5cf4198af3853b2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/roamMemo.js\":\"6a733d06411d5336\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/runtime.js\":\"85304fe6431a7a46\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/schemaReconciliation.js\":\"6fdc998e0b9eccea\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/srsMarkers.js\":\"8af5225ed29a0cd8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/todo.js\":\"203806c1b2968635\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/typeCandidates.js\":\"2d09b80cf51888c8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/types.js\":\"52ffe6f0d326b15e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/search-health/index.js\":\"7b8366e87a62ce64\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/search-health/store.js\":\"a4397405b815bce6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/HeaderItem.js\":\"76624525b9a84183\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"e25499d7a02898f3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/index.js\":\"2fde63b3797a1bba\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/model.js\":\"c74aab654a61460a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/toggleStore.js\":\"b3f2f6fc8f318eeb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/useKeyInspector.js\":\"e65b1e4378bbcdc8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"38dfc462be3059fc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/ShellDecorator.js\":\"45b0bde710946ca6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/actions.js\":\"434a7346b244ccc4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/exclusionsFacet.js\":\"26e108ef5134028b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/index.js\":\"46fc5476b158b9d6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/shell.js\":\"3da4a863fa45ff14\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/surface.js\":\"ed638fec768a3493\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/walker.js\":\"e8fa8c242ab73e02\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/RescheduleToast.js\":\"4d425a24b6565770\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/dataExtension.js\":\"7d9ef0888830efa1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/index.js\":\"0f3bbf78f2d34321\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/indicator.js\":\"4994faccd07270f8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/moveSrsState.js\":\"d08c4c434785842e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"d0391163fbaca9b7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/scheduler.js\":\"dd61e66c49a66198\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/schema.js\":\"c4bf774e772aa73e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"82f7616d69d6f927\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/srsClipboard.js\":\"b584b04c2fd65aa0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"931e86f5301a22b5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/DailyNoteReviewHint.js\":\"76d2efbc677bf19d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/DeckPicker.js\":\"f45d087619c0d66e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/ReviewControls.js\":\"be55dc2e232c5a14\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/ReviewDeckRenderer.js\":\"5eedbc7f0f145529\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/ReviewSession.js\":\"c68fe31776cf0eef\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/actions.js\":\"1db90ff857101a37\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/archive.js\":\"a7e8e5b68c4d8bd2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/dataExtension.js\":\"0908970fece45061\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/deck.js\":\"33cafc669ebafa19\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/dueQuery.js\":\"dc5476df3a2f05fb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/gradeDecision.js\":\"5583f606a25a794f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/index.js\":\"cf3526cd3dd400ab\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/keyHints.js\":\"e5038a20011c34b9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/reviewCardLayout.js\":\"30064032a04a9739\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/reviewProgress.js\":\"d3085c062223b07a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/schema.js\":\"12f715aa442cd14c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/useDueCards.js\":\"fcdb112995cb0cc5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/startup-metrics/index.js\":\"1ede1047b4139dd7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/startup-metrics/record.js\":\"32bb87cb3ef3640f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/storage-persistence/index.js\":\"892defea9ffbf019\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/storage-persistence/persistenceStatus.js\":\"666b9b0ab4d7f424\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/storage-persistence/requestAction.js\":\"b589f5d53688ea7f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/supertags/TypeChipsDecorator.js\":\"3124e41dcf2d40a5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/supertags/codeMirrorExtensions.js\":\"dc8e9ee847475961\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/supertags/index.js\":\"f362f30d2206c8bd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/supertags/typeAutocomplete.js\":\"17ad259ff8930892\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"6a6f3c2134c06604\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/actions.js\":\"0304026385177c13\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/anchor.js\":\"26e6adaff2b10e36\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/events.js\":\"4737eabe7ebef6fe\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/gestureActions.js\":\"bc147da6ad495dc6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/index.js\":\"e3e92b1e91530935\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"1d450780f0d16334\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/sync-metrics/collect.js\":\"04976bc08352a587\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/sync-metrics/index.js\":\"7935daf1b5ce83f2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/sync-metrics/record.js\":\"ac19ffe3b6406d92\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/RejectionDialog.js\":\"6ebd9b59f8a4ff69\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/SystemStatusHeaderItem.js\":\"89ae0ddaf8b43f9f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/index.js\":\"60d40f7076bde46e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/model.js\":\"883db3c88e6f457b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/queueCounts.js\":\"38de564d6745db65\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/rejectedHelpers.js\":\"32bd081bc0bc4b24\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/rematerializeAction.js\":\"1df7501d69c0937e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/useHysteresis.js\":\"fa74d5f954276096\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/ColumnHeaders.js\":\"cb1711e20373f889\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/QueryUi.js\":\"fff3c192e516e8bf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/TableLayout.js\":\"764804f9f624a3b1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/actions.js\":\"2183f99b0ea48abf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/cellEdits.js\":\"5d51fafe6e8abff7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/childrenViews.js\":\"7109e46af1433303\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/columns.js\":\"e6291d49bc7bb081\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/controller.js\":\"28993d8f30c11bec\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/convert.js\":\"b85f202e75d83264\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/dataExtension.js\":\"4fc54b2ade225742\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/index.js\":\"7fb370e03475a7ef\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/keys.js\":\"5c749ced5f9a2973\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/model.js\":\"6620498925a6885a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/QueryText.js\":\"14d01995c746ea00\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/backfill.js\":\"346d764e760966a6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/completion.js\":\"8933806a92d57d87\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/format.js\":\"c24bc5cc1239fbf3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/parse.js\":\"790fda198ff66cc2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/queryValue.js\":\"af48b1bedfe01072\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/registrations.js\":\"5adcacdbff914cd5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/source.js\":\"5722042fa74c8aa7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/registry.js\":\"bb8955aec2fc5347\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/rowGutter.js\":\"78269fcc3e657bac\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/rowVerbs.js\":\"ef6d474029cc6c59\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/schema.js\":\"aff967a0e1915bbb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/sort.js\":\"5dd5f4384b6d91d8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/theme-toggle/effect.js\":\"89321c104e0c3e6d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/theme-toggle/index.js\":\"5765d5ad23e7892f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/theme-toggle/theme.js\":\"ac28fdd4f9b83653\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/todo/actions.js\":\"2800383b01a4fc87\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/todo/dataExtension.js\":\"7d8ac0c21db16cc7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/todo/index.js\":\"f3a3720c8dfbfd76\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/todo/schema.js\":\"d0b410dd6cb87ffb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/TouchSelectionLayer.js\":\"80c2b687d93c388e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/actions.js\":\"3ed83451f01be07e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/defaultItems.js\":\"d7bc07902fdb0eeb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/facet.js\":\"df4b9fe450ef8123\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/holdRecognizer.js\":\"aa004a2ff376a2e8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/index.js\":\"ae802b55fdf80fec\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/update-indicator/UpdateIndicator.js\":\"5170eda6bbcc2ede\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/update-indicator/index.js\":\"23153f4e1d4b95ba\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/update-indicator/loadTimes.js\":\"17f5b674c45eb3c2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/VideoNotesRenderer.js\":\"41bab6881153f38b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/VideoPlayerRenderer.js\":\"0cd004ea7a8ec0f5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/VideoTimeStamp.js\":\"d2f42befe0e2a983\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/actions.js\":\"dffd1511bbf410ca\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/index.js\":\"31ec90b5f4b4fd0e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/markdown.js\":\"1e3fd89c846dfc26\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/notes.js\":\"0d734ed093bd4772\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/registry.js\":\"956774a034f3e0b7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/remark-timestamps.js\":\"170d21a6977973a4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/view.js\":\"32c13ad70ea9dae1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-link-hints/LinkHints.js\":\"5489255a0ee3ba14\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-link-hints/index.js\":\"b2e4ab3e4b1e8f8e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-link-hints/model.js\":\"46bb205850b6528a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-link-hints/settings.js\":\"e557f40a1ca68bba\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-normal-mode/actions.js\":\"5c38adfac60927ef\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-normal-mode/index.js\":\"e74885fab5600e2a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-normal-mode/interactions.js\":\"c036b238293b293e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/workspace-header/index.js\":\"5870900332c05f17\",\"/knowledge-medium/pr-preview/pr-1958/src/registerServiceWorker.js\":\"aa47c2979318b419\",\"/knowledge-medium/pr-preview/pr-1958/src/requestPersistentStorage.js\":\"aee82d0e1b6bcda5\",\"/knowledge-medium/pr-preview/pr-1958/src/services/authRequestDeadline.js\":\"d3e375974de246b5\",\"/knowledge-medium/pr-preview/pr-1958/src/services/authStorage.js\":\"fd77162d9887af83\",\"/knowledge-medium/pr-preview/pr-1958/src/services/powersync.js\":\"61a9b8d15d9d9778\",\"/knowledge-medium/pr-preview/pr-1958/src/services/supabase.js\":\"08dd646ee1e35ac2\",\"/knowledge-medium/pr-preview/pr-1958/src/services/uploadErrorClassifier.js\":\"9eaf696ecd6590cb\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/ActiveContexts.js\":\"cc0a45c4787b0873\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/HotkeyReconciler.js\":\"8fb6056d7b36fc4b\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/WipeLocalDataDialog.js\":\"1b0223918e92758a\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/actionDispatch.js\":\"45cad4a2956f449c\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/actionKeyHints.js\":\"f1c27f54819098f3\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/actionRefItems.js\":\"94722e3f047331b6\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/applyKeybindingOverrides.js\":\"c1e89e8c2e97da8f\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/blockActions.js\":\"1aed0ecb673c05db\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/blockMergeGesture.js\":\"a9b45a5b1ccc0a4c\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/canonicalizeChord.js\":\"3d1b1206580f91ad\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/defaultContexts.js\":\"086ab07f563b4b6e\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/defaultShortcuts.js\":\"c84e37e2a6690815\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/effectiveActions.js\":\"8d21842ad8517e93\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/formatChord.js\":\"0a12b556c5693e97\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/gestureAction.js\":\"5d93111d8e89b309\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/gestureBinding.js\":\"43b9dde2a717fd6b\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/holdRegistry.js\":\"5ef0dd6576978a7e\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/keybindingConflicts.js\":\"c5ddb068b0ef6510\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/keybindingOverrides.js\":\"53113161dbc6391a\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/pointerAction.js\":\"11d23040b9c9a8f0\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/resolve.js\":\"1b4265bb8c41a165\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/runAction.js\":\"38314a8b2d060d78\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/sequenceMatcher.js\":\"0a58b20d6495cbfc\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/types.js\":\"123fe99da520981e\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/useActionContext.js\":\"2208e7b8e5d060a5\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/useActionDiscovery.js\":\"99e288c8aceac022\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/utils.js\":\"d18b4543feaa9a8c\",\"/knowledge-medium/pr-preview/pr-1958/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1958/src/sw/bootStore.js\":\"96e156a732fda7ae\",\"/knowledge-medium/pr-preview/pr-1958/src/sw/previewDatabases.js\":\"c34848777ae8eee9\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/byteTransform.js\":\"a23d731f46808836\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/attachmentCleaner.js\":\"996ff899f857eb16\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/attachmentParts.js\":\"418b29a96a44bede\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/bundleParts.js\":\"d3ba227852a1d591\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/bundleRecord.js\":\"21926802562ea2bb\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/manifest.js\":\"57348658204c83f6\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/takeBundle.js\":\"cb921d115d18021c\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/verifyBundle.js\":\"df47ab91fa95438a\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/cleaningStage.js\":\"5ed3fc44761d8d5f\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/conversionKey.js\":\"c3d919f6bce15dea\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/conversionServer.js\":\"715de858b6b2f738\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/flip.js\":\"ecf94e6ce0687f5b\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/flipAttempts.js\":\"b4d6ef322dfb0f93\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/pages.js\":\"4811a7efe1f36d71\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/preflight.js\":\"721a31968ea515cf\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/reseal.js\":\"9954b213aa240344\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/runConversion.js\":\"0a63f7b58edc83f8\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/runLock.js\":\"97d03bb24d444334\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/sealing.js\":\"86b701eff0cbf72f\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/sealingStage.js\":\"f3e0741d903de11b\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/stage.js\":\"2f0a502219c04b39\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/verifyReseal.js\":\"f69676435a206587\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/aad.js\":\"306b351bce043077\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/aead.js\":\"b48939b8abc1931d\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/base32.js\":\"1672b183a2b23c53\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/base64url.js\":\"4d764fd7e3d0e195\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/binaryEnvelope.js\":\"1b47e2570ea77386\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/byteAead.js\":\"d3c058f6b416af08\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/canary.js\":\"895f755ad6fc0601\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/contentHash.js\":\"4606327ae2a17ee6\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/contentKey.js\":\"19c837ed916584ac\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/derivedIdNamespace.js\":\"5c797861984bb7a1\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/envelope.js\":\"fb4fc78e53cc6bba\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/hex.js\":\"a7162fefb77c258f\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/sha256Hex.js\":\"22f8b0e935e480eb\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/workspaceKey.js\":\"c759a05dbe104eb8\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/conversionState.js\":\"ffad3567834ac712\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/flows/createEncryptedWorkspace.js\":\"2af485b1a700cdce\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/flows/pastedKey.js\":\"8f8776153685af27\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"9062a8c6b1bd0f54\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/flows/upgradeWorkspacePin.js\":\"49689531b9cb659c\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/keyStore.js\":\"7ac8da02d88dc680\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/mintWorkspaceKey.js\":\"f0e116d0688b037e\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/modePin.js\":\"a9a031048531961e\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/openWorkspaceKeys.js\":\"667ac097e3db1193\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/resolveWorkspaceEntry.js\":\"d01942431004435a\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/resolver.js\":\"45cdf36f1b14f2f6\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/workspaceAccess.js\":\"6a022f90f7809836\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/transform.js\":\"4f01631929e28273\",\"/knowledge-medium/pr-preview/pr-1958/src/themeBootDefaults.js\":\"193b760cb964b852\",\"/knowledge-medium/pr-preview/pr-1958/src/types.js\":\"b5f96b6c5748ab9c\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/ClientLocalSettings.js\":\"652d55066c6ab0ab\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/abortableSleep.js\":\"d5e07d40b550bd8f\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/array.js\":\"5629a8a49fe7527c\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/backlinkAutocomplete.js\":\"6807d0394974d3e0\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/blockCrumbs.js\":\"0b0890d513435eef\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/blockrefAutocomplete.js\":\"1ab862618ca540c6\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/cadencedIdleJob.js\":\"c0a5896c84b5f258\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/callbackSet.js\":\"f922c07cd5bccbe4\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/clientId.js\":\"11bce15982e53999\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/codemirror.js\":\"03274c784aa5a462\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/codemirrorCompletion.js\":\"ee072b58c8e5573b\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/copy.js\":\"f3ecdfe09495f5e9\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/dailyPage.js\":\"aae091be2a7ed678\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/dbForensics.js\":\"e0014a5071868349\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/dbForensicsHooks.js\":\"ccc7180999c5f5f4\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/deleteBlockThroughUi.js\":\"97f3ee5f7016e745\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/dialogs.js\":\"78e24f80966ae918\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/dom.js\":\"7afd707f5e7b9c5b\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/downloadBlob.js\":\"3643f9c07b74cc97\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/drawnWalk.js\":\"57ff52546563a76c\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/exportSqliteDb.js\":\"7682f631239acce2\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/fileSystemAccess.js\":\"cb69ef3027668f62\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/flipSlide.js\":\"4fb542cb76f41647\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/fnv1a.js\":\"f93fe738e03c9ed8\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/formatBytes.js\":\"87c2d9ff6463196c\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/fuzzyRank.js\":\"4aa3dbdf550d4e56\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/idbKeyedStore.js\":\"492e10d49acba1c8\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/idleCallbackPolyfill.js\":\"0a8d8ead3631785c\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/keyboardAwareScroll.js\":\"644b43a19baff718\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/keyboardViewport.js\":\"78f11d8a77d90e7d\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/lastWorkspace.js\":\"a3242f9107f9e8bb\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/layoutColumns.js\":\"e8b7f6df00851e32\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/layoutSessionDom.js\":\"37946963742cdd10\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/layoutSessionId.js\":\"2c5ec34bb8c42019\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/linkClickGestures.js\":\"4960e926f7709222\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/linkTargetAutocomplete.js\":\"0b9dc60fbbccd36e\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/localDbCorruption.js\":\"b6d05997795d3529\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/localDbRecovery.js\":\"58e69377fa93ee3f\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/markdownParser.js\":\"e4e2b2e8e9d503f9\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/memoize.js\":\"234baa90c3e896b1\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/nameFieldCommit.js\":\"4e06f069bcf3b5cf\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/nameList.js\":\"67d7a53b41878aaa\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/navigation.js\":\"9d2fce4100390944\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/omnilinerNamespace.js\":\"c043e83089cdb511\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/opfsPageScan.js\":\"7d29aff3869e37f3\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelClearance.js\":\"b783f2c2f1dafc7c\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelHistory.js\":\"adc1a839ac2fb976\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelLanes.js\":\"981a8f1db09d9a7e\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelLayoutProjection.js\":\"f2d5e955daec0646\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelScrollAnchor.js\":\"b93c10b32b7ca93d\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelUrlFlags.js\":\"d791c806c41861aa\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/platform.js\":\"53e6a0980ee88d24\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/pluralize.js\":\"919788f4e7818668\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/propertyCreation.js\":\"5fcd39e9477f157f\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/propertyNavigation.js\":\"869183ce6f29e717\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/propertyValueContext.js\":\"6e5d73a488568e11\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/react.js\":\"0d672743da013fe7\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/relativeDate.js\":\"10915cc7e18ca139\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/relativeTime.js\":\"fcfe43deb1f7ae43\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/renderScope.js\":\"c0a13659d0c4baf9\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/resolvedThenable.js\":\"d2a457547448c56c\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/routing.js\":\"b2cdea92eb740a09\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/safeMode.js\":\"3e4d7ddf17b8bd2b\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/scheduleIdle.js\":\"6575ec6526576a3c\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/screenWakeLock.js\":\"43c6de7f317197c7\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/selection.js\":\"a4e44cdb6e941cba\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/softKeyboardGrab.js\":\"b516a026cd66056d\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/startupTimeline.js\":\"f97818a8d5b2e1da\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/state.js\":\"f93a3bd96c92be6a\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/string.js\":\"4efe2e0be93ec560\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/surfaceZoom.js\":\"0c0ce21352950c23\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/time.js\":\"91b729a9ff70a52d\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/toast.js\":\"18797b81d5e4560e\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/toggleStore.js\":\"f145566381cb2d43\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/untilStopped.js\":\"4c4faea25cb55459\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/userActivity.js\":\"be8513a71819e6cd\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/viewTransition.js\":\"80e36bc245d268d1\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/viewport.js\":\"fdd544a62ded9b2f\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/webLock.js\":\"149381502c80bcaa\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/workspaceRecovery.js\":\"082064521c63050b\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/workspaceSnapshotStore.js\":\"025f072e25d3b361\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-compiler-runtime.js\":\"3a1d9ab455c658cf\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-client.js\":\"2131761c17afd203\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-server-edge.js\":\"fc8265e9e3b47897\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-server.js\":\"a91ad07203a8ccc8\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-static-edge.js\":\"094ca950f6b42868\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-static.js\":\"60a4cea36dbe04b9\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-test-utils.js\":\"b09bc1ab38bc9a9c\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom.js\":\"f711aad61d805d00\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-jsx-runtime.js\":\"65e2b3691c7c57f3\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react.js\":\"e08b8a54530ec9e0\",\"/knowledge-medium/pr-preview/pr-1958/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1958/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1958/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

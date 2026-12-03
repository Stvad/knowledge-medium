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
		buildId: "521c38c6944e-7b4fd927",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1958/\":\"39072ab62df32074\",\"/knowledge-medium/pr-preview/pr-1958/index.html\":\"39072ab62df32074\",\"/knowledge-medium/pr-preview/pr-1958/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1958/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1958/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1958/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1958/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1958/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1958/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1958/assets/FacadeVFS-UwZh8zew.js\":\"d92684be937f0e42\",\"/knowledge-medium/pr-preview/pr-1958/assets/OPFSCoopSyncVFS-DUeRBrbS.js\":\"ceb0067849ec6ec1\",\"/knowledge-medium/pr-preview/pr-1958/assets/OPFSWriteAheadVFS-Cx69tnRB.js\":\"d4c24beecafcc1a1\",\"/knowledge-medium/pr-preview/pr-1958/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1958/assets/wa-sqlite-D-8vRHkg.js\":\"9fabb1fc448e5058\",\"/knowledge-medium/pr-preview/pr-1958/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1958/assets/wa-sqlite-async-C-nxh3sK.js\":\"481d93debbcc2f1f\",\"/knowledge-medium/pr-preview/pr-1958/assets/worker-D0Z5f4q7.js\":\"0bb11688a3a5b1b1\",\"/knowledge-medium/pr-preview/pr-1958/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1958/chunks/app-BtlWP71Z.js\":\"5c98ab869ded2614\",\"/knowledge-medium/pr-preview/pr-1958/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1958/index.js\":\"e3044bf691575ba8\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1958/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1958/assets/AccessHandlePoolVFS-CtHWMZq2.js\":\"bcb2b923d5e3b318\",\"/knowledge-medium/pr-preview/pr-1958/assets/IDBBatchAtomicVFS-BQkxPUK_.js\":\"64b3d21fedf19583\",\"/knowledge-medium/pr-preview/pr-1958/assets/MemoryVFS-CW5gxdTe.js\":\"87523a0ae95fb2f1\",\"/knowledge-medium/pr-preview/pr-1958/assets/SimpleOpfsFileSystem-Dlt_uD-H.js\":\"57df764a97513d0a\",\"/knowledge-medium/pr-preview/pr-1958/assets/mc-wa-sqlite-BFllqXaK.js\":\"6b2a9119cb1c4f83\",\"/knowledge-medium/pr-preview/pr-1958/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1958/assets/mc-wa-sqlite-async-DIKGx6B9.js\":\"a9a9680045c1d77e\",\"/knowledge-medium/pr-preview/pr-1958/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1958/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1958/chunks/AccessHandlePoolVFS-CU3w3-GU.js\":\"c10516c3317e4b6e\",\"/knowledge-medium/pr-preview/pr-1958/chunks/FacadeVFS-DIhelRZw.js\":\"cb21327e0e6b9eff\",\"/knowledge-medium/pr-preview/pr-1958/chunks/IDBBatchAtomicVFS-BZ2dfNXf.js\":\"74558f2473d2309a\",\"/knowledge-medium/pr-preview/pr-1958/chunks/MemoryVFS-DeAVW8ai.js\":\"2141493cda5064b0\",\"/knowledge-medium/pr-preview/pr-1958/chunks/OPFSCoopSyncVFS-DT_npK3W.js\":\"11bf54f1bf8e5e93\",\"/knowledge-medium/pr-preview/pr-1958/chunks/OPFSWriteAheadVFS-S4mmCqZn.js\":\"9d7648588c21554e\",\"/knowledge-medium/pr-preview/pr-1958/chunks/Preview-XgmfHGct.js\":\"a20e34199dcd6934\",\"/knowledge-medium/pr-preview/pr-1958/chunks/SimpleOpfsFileSystem-CSz4Wa6v.js\":\"df8ccb7858639f31\",\"/knowledge-medium/pr-preview/pr-1958/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1958/chunks/card-Bw2BBWte.js\":\"21bbe7011d6019f7\",\"/knowledge-medium/pr-preview/pr-1958/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1958/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1958/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1958/chunks/dist-DjUPYKN_.js\":\"d54d80279cef6103\",\"/knowledge-medium/pr-preview/pr-1958/chunks/freezeExtensionImports-DaM-jyMw.js\":\"1d37d0f467b009ff\",\"/knowledge-medium/pr-preview/pr-1958/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1958/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1958/chunks/mc-wa-sqlite-AEEiEuas.js\":\"3c2d9144d04a90c8\",\"/knowledge-medium/pr-preview/pr-1958/chunks/mc-wa-sqlite-async-BeB3-yTj.js\":\"8d00ccd4c3d2b817\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-7htxvcHA.js\":\"165e44dc320c39c2\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-BTWr7tAn.js\":\"2f36708865910b14\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-BjVdHmEF.js\":\"4eeb0fdaaf79698e\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-CZ_m3Cel.js\":\"87026b2c54ecca0e\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-DAtm6OrT.js\":\"5f2d6f18617a9a55\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-DRC5eRsX.js\":\"fbbe483790194d85\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-DbMo8Iq7.js\":\"5227bc0d84bc11f6\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-DzgGC2pl.js\":\"8d0a37a3bfa269ee\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-dom-server-legacy.browser.production-Daq1SlQV.js\":\"be08107dc716abc0\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-dom-server.browser.production-CFK2IUeo.js\":\"8d595622f21f8ac1\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-dom-server.edge.production-Dxg9IJ85.js\":\"60317a38d846347b\",\"/knowledge-medium/pr-preview/pr-1958/chunks/server.browser-C6kEkNI5.js\":\"619a67bb5b405c7f\",\"/knowledge-medium/pr-preview/pr-1958/chunks/textarea-9oLBHpCQ.js\":\"05726ee4ee7f0da2\",\"/knowledge-medium/pr-preview/pr-1958/chunks/ui-avZusBYF.js\":\"87df5796c3227406\",\"/knowledge-medium/pr-preview/pr-1958/chunks/wa-sqlite-DbNerKrY.js\":\"95b11c4f4409e200\",\"/knowledge-medium/pr-preview/pr-1958/chunks/wa-sqlite-async-CMPBXc27.js\":\"1d64871a9b84423c\",\"/knowledge-medium/pr-preview/pr-1958/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1958/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1958/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1958/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1958/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1958/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1958/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1958/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1958/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1958/src/App.js\":\"3ea3f500d9b6d85f\",\"/knowledge-medium/pr-preview/pr-1958/src/appUpdate.js\":\"f3218a864818cf9f\",\"/knowledge-medium/pr-preview/pr-1958/src/appVersion.js\":\"f548c92cf8a87d13\",\"/knowledge-medium/pr-preview/pr-1958/src/bootstrap/initialLayout.js\":\"ed5087db298debeb\",\"/knowledge-medium/pr-preview/pr-1958/src/bootstrap/openWorkspaceData.js\":\"1062b4691dac2aea\",\"/knowledge-medium/pr-preview/pr-1958/src/bootstrap/resolveWorkspace.js\":\"956d92fcabb135b6\",\"/knowledge-medium/pr-preview/pr-1958/src/bootstrap/workspaceBootstrap.js\":\"4606f6a7d5eefee0\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockComponent.js\":\"932172ecaad29586\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockCrumbs.js\":\"f9b63999e2f546a6\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockEditor.js\":\"5977aad243589d0e\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockLoadingPlaceholder.js\":\"76b23ba2424e496a\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockProperties.js\":\"5a4a2df5b891fe26\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockSearchPicker.js\":\"23e4b3693bb83443\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ConfirmBulkDeleteDialog.js\":\"7115498f93fda793\",\"/knowledge-medium/pr-preview/pr-1958/src/components/DividerHandle.js\":\"b18509957d98c897\",\"/knowledge-medium/pr-preview/pr-1958/src/components/DraftEditor.js\":\"71e3c90888200b2f\",\"/knowledge-medium/pr-preview/pr-1958/src/components/GutterPill.js\":\"29333783cb85777d\",\"/knowledge-medium/pr-preview/pr-1958/src/components/Header.js\":\"a270ca72ad32dc98\",\"/knowledge-medium/pr-preview/pr-1958/src/components/LazyBlockComponent.js\":\"1a783aa49ea805b7\",\"/knowledge-medium/pr-preview/pr-1958/src/components/Login.js\":\"aebe3b90086728d9\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ZoomableSurface.js\":\"2ef90062dad7fe3c\",\"/knowledge-medium/pr-preview/pr-1958/src/components/editModeKeepalive.js\":\"a36cf31cc1adf495\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyDisplay/PropertyDisplayScope.js\":\"fda9d5d6fe21f362\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"98917a2c1b7b3b5b\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/RefPropertyEditor.js\":\"fc64276c396e0492\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/RefTargetTypePicker.js\":\"5087d87a9eb198ff\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/SelectPropertyEditor.js\":\"763b16235b5b616a\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/TypesPropertyEditor.js\":\"6ee2d32ae2b933e0\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/defaults.js\":\"bc0439ea307f4b2c\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/kernelValuePresets.js\":\"cf5ed9273d85ad5c\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/selectablePresets.js\":\"5ee3d005a9367e76\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/typesPropertyUi.js\":\"180c99de2106800e\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/AddPropertyForm.js\":\"fd8aab35705bc646\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/PropertyPicker.js\":\"6035e82c72e0cfe9\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/PropertyRow.js\":\"b855669054c1c44d\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/Rows.js\":\"96fec07b8ec0d8da\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/actions.js\":\"da42d6ab85065fb8\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/declarationOnly.js\":\"75c1bebfb388db93\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/layout.js\":\"b84514e2d8fc7eb6\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/model.js\":\"04d95cc35d90aa1c\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/shapeUi.js\":\"aa31b3da77f24b47\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/shapes.js\":\"8412a43cae6f6b8d\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/usePropertyEditingActivation.js\":\"2cae61fb79151bde\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/visibility.js\":\"67adf044bc771a50\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanelSections.js\":\"8438cd2dc80eae59\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/BlockEmbed.js\":\"50c022a76103ae11\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/BlockLink.js\":\"2807390c928de6b0\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/BlockRef.js\":\"0beaa6a973a7718f\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/CompactReferenceLink.js\":\"a20515b792b1f1a6\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/ReferenceLink.js\":\"6655d110b5bf4b95\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/cycleGuard.js\":\"605cd0bd110084eb\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/cycleGuardContext.js\":\"98f5ab153b17dbd4\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/linkInteraction.js\":\"75573fc1fce5d733\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/referenceLayout.js\":\"25d1f28eca7c926a\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/useBlockRefAncestors.js\":\"d6f7251750a86ba6\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/BlockGutter.js\":\"07e6a3167fc736b2\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/BlockInfoDialog.js\":\"b2a58f135cce919c\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/BlockReadText.js\":\"e0e0b58f39ab4e40\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/BlockTypeBlockRenderer.js\":\"771b022727e298ea\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/BulletHoverCard.js\":\"dc1aa0aec33319b8\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/CodeMirrorContentRenderer.js\":\"e5317e3f60563933\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"a64fd2290997aba3\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/ColumnResizeHandles.js\":\"8976ad0dfd2fd364\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"8225a5a5291bdbb9\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/DefaultBlockRenderer.js\":\"20f562ef9a9264b1\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/LayoutRenderer.js\":\"9601a8706363a405\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/MarkdownContentRenderer.js\":\"46c8acc209509c84\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/MissingDataRenderer.js\":\"52b59681c79df828\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/PanelRenderer.js\":\"980dc59138a6a003\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/PropertySchemaBlockRenderer.js\":\"e71a7853f662cec3\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/TopLevelRenderer.js\":\"ec79a94d0384ce59\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/blockGutterMode.js\":\"3414c161cf8c78af\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/blockTitleText.js\":\"6434babcb5d52141\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/fieldCreationKeydown.js\":\"227be08396fe92bf\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/layoutRootContext.js\":\"3c8a70922dd3c31b\",\"/knowledge-medium/pr-preview/pr-1958/src/components/typeChip/TypeChip.js\":\"d2cbb3c998dbd030\",\"/knowledge-medium/pr-preview/pr-1958/src/components/typeChip/chipStyle.js\":\"ccd82ff934804401\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/anchored-floating.js\":\"a948bae4f7449128\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/button.js\":\"59f584ea30c5a48f\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/card.js\":\"5e0cd34dec450db3\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/checkbox.js\":\"3aca3c14c95197fa\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/collapsible.js\":\"739c83cd263b7ac9\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/command.js\":\"5711ec2ab83e402e\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/context-menu.js\":\"1f4ebaa139984426\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/dialog.js\":\"f6ed873143202175\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/dropdown-menu.js\":\"b55ccb3ef36a9071\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/floating-listbox.js\":\"47cfa7635f95e7a6\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/index.js\":\"7ba5c1ea3af7d6fb\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/input.js\":\"cc591684f22c8137\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/kbd.js\":\"791e562417d27bd5\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/label.js\":\"a95e375d9b7d364c\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/textarea.js\":\"289472762bcf321d\",\"/knowledge-medium/pr-preview/pr-1958/src/components/unsavedEditorText.js\":\"6da591cdb4fd8b51\",\"/knowledge-medium/pr-preview/pr-1958/src/components/useEditModeYieldKeepalive.js\":\"f4a73e248672b98f\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/BootFallback.js\":\"1b27fcc01757fe3a\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/FocusedRowLazyMount.js\":\"972137223d5aa8ea\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/LazyViewportMount.js\":\"829d3c1fb0b5d8d6\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/LocalDbCorruptionFallback.js\":\"e0ed36e3ef7665f1\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/error.js\":\"350f9201fedd0a82\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/lazyMountRegistry.js\":\"71b29e7f1270d5a3\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/suspense.js\":\"bc9a1c8751a549f5\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/CreateWorkspaceDialog.js\":\"5d2a49c7a00214fc\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/PendingInvitations.js\":\"bbd64dc0077959a1\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/SyncProgress.js\":\"5d089be1b5fd1704\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/UnlockProgress.js\":\"b0fa962e0824ddb8\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/WorkspaceKeyGate.js\":\"13294fa6c8a5dd1c\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/WorkspaceSettingsDialog.js\":\"b7597572064e2ba5\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/WorkspaceSwitcher.js\":\"42feaf2af3ef0a29\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/WorkspaceSyncGate.js\":\"148d33b6e980113b\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/ConversionFlow.js\":\"2e450aa757959b97\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/ConversionFlowHost.js\":\"47b2b86b8f25cd8e\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/EncryptionSection.js\":\"fe13866cf16d832e\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/attachmentPrompts.js\":\"a5bf3d488996c51c\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/bundleFolderPrompts.js\":\"d713c5e25d389bec\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/conversionFlowDeps.js\":\"f72322d6f1a47106\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/conversionFlowStore.js\":\"6b8bc0b10cafd0ab\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/flowUi.js\":\"bcbba6f4bfce8db5\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/useConversionRun.js\":\"a31d23c1a0baa94d\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/keyUi.js\":\"ef8131b0abf8217b\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/useCloseOnKeyLoss.js\":\"07c703505eed79ec\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/useCloseOnServerE2ee.js\":\"361f2726dbc848cf\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/workspaceUnlocked.js\":\"9eb71d252da9fa7c\",\"/knowledge-medium/pr-preview/pr-1958/src/context/backgroundSubtree.js\":\"7257f61af86f3afd\",\"/knowledge-medium/pr-preview/pr-1958/src/context/block.js\":\"22cc58a5b528d4cf\",\"/knowledge-medium/pr-preview/pr-1958/src/context/layoutWsContext.js\":\"ce23cefa9e9e8fc5\",\"/knowledge-medium/pr-preview/pr-1958/src/context/propertyDisplay.js\":\"1c6a929c6031d40e\",\"/knowledge-medium/pr-preview/pr-1958/src/context/repo.js\":\"f878b210611b1e73\",\"/knowledge-medium/pr-preview/pr-1958/src/data/aliasClaim.js\":\"b7507ad2af01a5e9\",\"/knowledge-medium/pr-preview/pr-1958/src/data/aliasSeatNamespace.js\":\"93910609cc531cb5\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/blockData.js\":\"65ee68aea75266b1\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/blockType.js\":\"3d50565be6db281f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/changeScope.js\":\"0834e59ee648c018\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/codecs.js\":\"46f763c3a1726987\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/derivedData.js\":\"20a034a437d442d5\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/errors.js\":\"bb952c3a7a2210ef\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/events.js\":\"a62376860f094861\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/handle.js\":\"58fac2e66cbabfd8\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/index.js\":\"ebfb003d27cab789\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/mutator.js\":\"b5de676d50ec065d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/processor.js\":\"6557b1d1bdc84c9d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/propertySchema.js\":\"ec052c5a07c26800\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/query.js\":\"8f5e27de6bd087c9\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/sameTxProcessor.js\":\"e2dd06b73046ad7a\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/schema.js\":\"58fac2e66cbabfd8\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/tx.js\":\"58fac2e66cbabfd8\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/typedBlockQuery.js\":\"637b5d382330871c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/user.js\":\"4d490696c56f369e\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/valuePresetCore.js\":\"54521bf2e80681e4\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/valuePresets.js\":\"00c67ae6990c6a37\",\"/knowledge-medium/pr-preview/pr-1958/src/data/attachmentCleanerIOVerb.js\":\"a7bcd41871eb992e\",\"/knowledge-medium/pr-preview/pr-1958/src/data/block.js\":\"3d4d5b3764810656\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockCache.js\":\"975be13b01e48e88\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockId.js\":\"1da9d701ed4057da\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockLiveness.js\":\"b7fda924ef2b39c0\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockMerge.js\":\"78bae13c5cef7ba2\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockSchema.js\":\"66b573eed05a3eab\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockTypeLookup.js\":\"63fd0c565123065b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockTypes.js\":\"0c7d6c6f0d381e28\",\"/knowledge-medium/pr-preview/pr-1958/src/data/childrenView.js\":\"15bfb6f91f7d801b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/clientContext.js\":\"f4c9a56a83462823\",\"/knowledge-medium/pr-preview/pr-1958/src/data/dbFileSiblings.js\":\"9a90379a3fd99a2e\",\"/knowledge-medium/pr-preview/pr-1958/src/data/definitionSeeds.js\":\"ee35749c2cfcfc82\",\"/knowledge-medium/pr-preview/pr-1958/src/data/derivedIds.js\":\"06ef522609211698\",\"/knowledge-medium/pr-preview/pr-1958/src/data/drawnSubtree.js\":\"674a632c961982ca\",\"/knowledge-medium/pr-preview/pr-1958/src/data/facetBridge.js\":\"47ff582ca937fff1\",\"/knowledge-medium/pr-preview/pr-1958/src/data/facets.js\":\"f45cf83bcfb440ca\",\"/knowledge-medium/pr-preview/pr-1958/src/data/globalState.js\":\"335f5bb0a9d35984\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/aliasClaimRederiveProcessor.js\":\"fe66d7bb3cd7ad16\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/ancestorBatch.js\":\"843b306ab1d8382f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/blockTypeTypeifyProcessor.js\":\"6da2e1fffe3c63fa\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/clientSchema.js\":\"75e0307c06dcb70d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/commitPipeline.js\":\"59848398680e8f66\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/devAssertions.js\":\"cd332fceb866d38c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/firstSync.js\":\"754b2dc0679aca1b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/freshInitialLoad.js\":\"e4b403306c40dac2\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/graphBackfillClaim.js\":\"7ad8672c8eb4858d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/handleStore.js\":\"375e55f095ad7ffd\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/idleMarkerJobs.js\":\"bc775bcdd6af9203\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/initialDownload.js\":\"f80c2a6f034aefdf\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/initializeClientDatabase.js\":\"1375876d71a20292\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/jsonCanonical.js\":\"1bad344847dab37a\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/kernelInvalidation.js\":\"d50e734aebe66e04\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/kernelProcessors.js\":\"0c3eafd22762d90b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/kernelQueries.js\":\"4c3494065c5b4f60\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/mergeTypeMembershipProcessor.js\":\"11a2b6887e494587\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/normalizeReferencesProcessor.js\":\"9750a174f3d29c97\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/poolInstrumentation.js\":\"0502233f6a8ef9ed\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/processorRunner.js\":\"ffa9858beebf100f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyCellBackfill.js\":\"344909d360b2877d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyChildMint.js\":\"f35cba3190d6d318\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyChildrenProcessor.js\":\"30ad832a2b8e97ac\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyDefinitionChangeProcessor.js\":\"016dabe7bec0e682\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyDefinitionSynthesis.js\":\"60c9d2fa1d959068\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyKeyScan.js\":\"5c581d08c63aeb6f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertySchemaResolution.js\":\"470f9c9593336f2e\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyValueEdits.js\":\"18ba3a3be66bf9c5\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/raiseProtocol.js\":\"39cca3e4c13b9c6a\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/readBatch.js\":\"bec9c4e78b410420\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/readerCatchUp.js\":\"8be0707962feb9ae\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/refProjection.js\":\"7b6983ddb73f6bec\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/referenceTargetLookups.js\":\"4a1ee9172cc9fa04\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/referenceTargetProcessor.js\":\"8b4ee0f44866e6fc\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/replayMerge.js\":\"985c10f41fb5e0c1\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/sqlBinds.js\":\"2a1a109701058583\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"0e0516d32952ed7b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/arrivalProcessors.js\":\"d616385a34850c48\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/invalidate.js\":\"2b9c6a17baaac32b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/materialize.js\":\"bde88b4052745b46\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/observer.js\":\"906e14eae219f038\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/reconcile.js\":\"62061077b554b9ff\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/timingMetrics.js\":\"dad0b5db30908dcc\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/treeQueries.js\":\"296a4674274dfab2\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/txEngine.js\":\"7f9ae3a946ca36fe\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/txSnapshots.js\":\"f3d7426955bf98bf\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/typedBlockQuery.js\":\"0b03621bbb517706\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/undoManager.js\":\"eea969239be6cfb3\",\"/knowledge-medium/pr-preview/pr-1958/src/data/invalidation.js\":\"0c1f4a8ec2a6ddf6\",\"/knowledge-medium/pr-preview/pr-1958/src/data/kernelDataExtension.js\":\"e1eb914f31db37b0\",\"/knowledge-medium/pr-preview/pr-1958/src/data/kernelPage.js\":\"5e745b4ec5ea5628\",\"/knowledge-medium/pr-preview/pr-1958/src/data/kernelValuePresetCores.js\":\"e537bf9a987dafac\",\"/knowledge-medium/pr-preview/pr-1958/src/data/localDbCorruptionSignal.js\":\"63c74722b5ae9f0c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/localDbStorage.js\":\"fa7aca9daa6ec292\",\"/knowledge-medium/pr-preview/pr-1958/src/data/localDbVfs.js\":\"bc36c0dc8e93a4ce\",\"/knowledge-medium/pr-preview/pr-1958/src/data/localSchema.js\":\"ba2ff351c9011ea9\",\"/knowledge-medium/pr-preview/pr-1958/src/data/maintenance.js\":\"8e835054db550b16\",\"/knowledge-medium/pr-preview/pr-1958/src/data/mergeProperties.js\":\"ccee0ab73a362cf0\",\"/knowledge-medium/pr-preview/pr-1958/src/data/metricsConsoleHook.js\":\"8d93dfc2a8019d65\",\"/knowledge-medium/pr-preview/pr-1958/src/data/migrationsPage.js\":\"1e7a32e0d4c50f3b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/mutators.js\":\"52e071eb64cb6d1b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/orderKey.js\":\"5e4a1f7d63e35e2c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/orderKeyPlacement.js\":\"007650669fef1508\",\"/knowledge-medium/pr-preview/pr-1958/src/data/outlineSurface.js\":\"2d7f404804a28928\",\"/knowledge-medium/pr-preview/pr-1958/src/data/pendingEditorContent.js\":\"48e4f98793d2d508\",\"/knowledge-medium/pr-preview/pr-1958/src/data/pendingEditorJournal.js\":\"d807429084a2636f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/pendingUploadsSql.js\":\"f6aa2f5e71c4fba7\",\"/knowledge-medium/pr-preview/pr-1958/src/data/pluginStateExtensions.js\":\"5f058950834d2ee7\",\"/knowledge-medium/pr-preview/pr-1958/src/data/powerSyncLogger.js\":\"6663140ffe70619d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/projectorRuntime.js\":\"e7d37703e63e71c9\",\"/knowledge-medium/pr-preview/pr-1958/src/data/properties.js\":\"0ad3f11807a5bd84\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertiesPage.js\":\"a5d48922fc0a38b2\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyChildren.js\":\"9368676dfe7c0337\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyDefinitionFanout.js\":\"01b0bd25724f008b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyDefinitionMetadata.js\":\"164cb105f80a9bf8\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyDefinitionRegistry.js\":\"347fb59a913a7323\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyDisplayMode.js\":\"83812b755f39b1c0\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyRowCreation.js\":\"22e35f1cea108e78\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertySchemaCreation.js\":\"df73cd48e706734c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertySeeds.js\":\"2f479eb29ee5dd37\",\"/knowledge-medium/pr-preview/pr-1958/src/data/recentsPage.js\":\"e264053cd42d215e\",\"/knowledge-medium/pr-preview/pr-1958/src/data/refTargetComparableProperty.js\":\"a8d8d3b5e0990150\",\"/knowledge-medium/pr-preview/pr-1958/src/data/referenceBlock.js\":\"0f786733aac2a527\",\"/knowledge-medium/pr-preview/pr-1958/src/data/rejectedUploads.js\":\"67b0d961749b24a6\",\"/knowledge-medium/pr-preview/pr-1958/src/data/releasePowerSyncConnection.js\":\"e7507b004c543828\",\"/knowledge-medium/pr-preview/pr-1958/src/data/repo.js\":\"00c996cc133593a5\",\"/knowledge-medium/pr-preview/pr-1958/src/data/repoProvider.js\":\"2d0bb6b813be9b3c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/rowProperty.js\":\"3acb247ae0e7577a\",\"/knowledge-medium/pr-preview/pr-1958/src/data/searchFilter.js\":\"686e53a27d4965f8\",\"/knowledge-medium/pr-preview/pr-1958/src/data/seedIdentityLedger.js\":\"8046c02272d3e267\",\"/knowledge-medium/pr-preview/pr-1958/src/data/stateBlocks.js\":\"0743d7b359f5732d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/structuralEditPolicy.js\":\"a2a378889d36df77\",\"/knowledge-medium/pr-preview/pr-1958/src/data/structuralInsert.js\":\"5a89ea8a5237fada\",\"/knowledge-medium/pr-preview/pr-1958/src/data/subtreeDelete.js\":\"1ce3c659404f692e\",\"/knowledge-medium/pr-preview/pr-1958/src/data/syncStreamLock.js\":\"d215db124a58c58c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/syncedTableSqlRecognizer.js\":\"a212c512bdfa4be9\",\"/knowledge-medium/pr-preview/pr-1958/src/data/syncedTableWriteGuard.js\":\"be15f9df113295b5\",\"/knowledge-medium/pr-preview/pr-1958/src/data/targets.js\":\"91f9eef38137112a\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeColors.js\":\"18c68fa0b3814e2f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeDefinitionMetadata.js\":\"ca4aee5b62b7a6af\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeDefinitionRegistry.js\":\"b2d4f176e983227c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeExtraction.js\":\"1f20a305801152de\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeInitialValues.js\":\"0eb22f19b59884de\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typePropertyGroups.js\":\"06f921e37442861b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeSeeds.js\":\"b0edd845ba3de217\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeTagger.js\":\"2d45a16b3d3da0fa\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typedRecords.js\":\"c6729c53468bd7c7\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typesPage.js\":\"d80306821a2b55b9\",\"/knowledge-medium/pr-preview/pr-1958/src/data/userPrefs.js\":\"f7bcfdeaf8ade4fd\",\"/knowledge-medium/pr-preview/pr-1958/src/data/userSchemasService.js\":\"d1c864cb748a7e0f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/userTypesService.js\":\"5ef83646f2000c36\",\"/knowledge-medium/pr-preview/pr-1958/src/data/valuePresetRegistry.js\":\"a497fcb0dc6128b9\",\"/knowledge-medium/pr-preview/pr-1958/src/data/visibleChildren.js\":\"7f3317830af40f4c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/workspaceConversion.js\":\"22e45d81830d90fa\",\"/knowledge-medium/pr-preview/pr-1958/src/data/workspaceFirstSync.js\":\"f10e2d044d9d5f0d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/workspaceIdNamespace.js\":\"77cf80a4ad220854\",\"/knowledge-medium/pr-preview/pr-1958/src/data/workspaceSchema.js\":\"e4f8d8be63b780a6\",\"/knowledge-medium/pr-preview/pr-1958/src/data/workspaces.js\":\"79275fe6a286bd8f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/writeAheadLog.js\":\"e2d88647060cbd54\",\"/knowledge-medium/pr-preview/pr-1958/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/BlockPasteShellDecorator.js\":\"695b8775c5b6b27b\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/atTrigger.js\":\"56cb41d327e15aeb\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/autocomplete.js\":\"094164fc5addfb09\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/codeMirrorExtensions.js\":\"7a8312201330e5f4\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/contentFlush.js\":\"d3c4425af87d19c1\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/defaultInteractions.js\":\"5cc26a3d9af68892\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/editSettleSignal.js\":\"af958c2c6d9c50c6\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/insertImage.js\":\"20d24735f18a8861\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/referenceCompletionRange.js\":\"f24a6b899e9b2f92\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/referenceTargetTypes.js\":\"0f9a3101e7658c4b\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/syntaxContext.js\":\"7d2cf273922a9bbf\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/triggerMatch.js\":\"7b80594027b90015\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/AppRuntimeProvider.js\":\"46286faccf1910f9\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/BlockFocusShellDecorator.js\":\"7db98c87ffeb9bb7\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/ExtensionRenderBoundary.js\":\"7910081859fa032b\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/PanelContentRecovery.js\":\"45cd038cf3c9f180\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/apiCatalog.js\":\"51bf2fab85fba001\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/appRuntimeController.js\":\"7b5fa31007266b6e\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/approveExtensionHere.js\":\"0775d0fe3dbd797b\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/armedCutAppMount.js\":\"a821da324a151369\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/batchableKeyedStore.js\":\"a7b7dea88dbc80df\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/blockInteraction.js\":\"acb0701ae1927d45\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/blockSelectionAction.js\":\"5e1bfe0aae6027f3\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/buildApprovalRecord.js\":\"a4a8217fd5ee1995\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/compileExtensionModule.js\":\"d3d3aa7fe28c6528\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/compiledModuleCache.js\":\"09e78573a72e67e4\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/continuousGestures.js\":\"c6115876e9b5036d\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/core.js\":\"a408a85e20af7b4f\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/defaultRenderers.js\":\"fa584adce712b16b\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/definitionFanoutAppMount.js\":\"aa4203b31cfd0d65\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/dialogAppMount.js\":\"9b1c50bda0df2546\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/dynamicExtensionSeeds.js\":\"4a8838145ea02b31\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/dynamicExtensions.js\":\"4c5d37a56ef36be6\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/exampleExtensions.js\":\"7b51bc7ac2c84959\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionApprovalStatus.js\":\"4b28e4b38f1a7437\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionImportPolicy.js\":\"728317a7dfe21a1e\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionLoadErrorToast.js\":\"cff78da289dd666a\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionLoadErrors.js\":\"fb96ddcf8820d01c\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionLookup.js\":\"04b7d4a71f9ab6ae\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionToggles.js\":\"27aec916bb08ff03\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionUtilitiesCss.js\":\"736c51984c23b441\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/kernelPageDeletionGuard.js\":\"4f76f5801abc9f31\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/liveRuntime.js\":\"edeeed8509f502de\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/normalizeExtensionSource.js\":\"aff176a7ebbf2b76\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/openExtensionsSettings.js\":\"2de16dcbd088c4a7\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/overridesCache.js\":\"ac3f4f0eb1c15ac7\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/pendingEditorJournalReplay.js\":\"8eb13bbe6ffcf642\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/pluginIds.js\":\"472f2d827202048c\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/processorRejectionToast.js\":\"4d078aeb891c748d\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/runtimeActions.js\":\"3eb2a12ec13f354e\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/runtimeContext.js\":\"2718b38068170dfa\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/staticAppExtensions.js\":\"42af8d7cb31382e1\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/staticDataExtensions.js\":\"45cc5f9e1c052367\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/toastAppMount.js\":\"75f975c3d9c1d99f\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/transpileExtension.js\":\"b822fe4e17a18897\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/useOverrides.js\":\"b8b8ffb12ac599b5\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/useShortcutSurfaceActivations.js\":\"552b8f71c215da6d\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/discoverToggleTree.js\":\"a28582739131f6b3\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/facet.js\":\"d452cd2459f364b5\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/resolveAppRuntime.js\":\"2e03e3490e1cca81\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/runtimeEvents.js\":\"0b938b48e75aac4f\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/togglable.js\":\"e10c1705d97c9005\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/variantFacet.js\":\"0eada68118ac3415\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/verbFacet.js\":\"44acb5ad87512d25\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/block.js\":\"7dca40523b4523f8\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/focusedChild.js\":\"1a500ee9e674da69\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/propertySchemas.js\":\"b4c5cab85d0aff2d\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/typeRegistry.js\":\"e6d38f6be9b31b2e\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useAncestorCrumbs.js\":\"670ae812e76e9268\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useAutocompleteListbox.js\":\"648bd884d46f527c\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useDebouncedSearch.js\":\"7330b56df67ca731\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useDebouncedValue.js\":\"b77939fc2b573602\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useFacetValue.js\":\"9255cc62a88577a5\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useIsFocalRender.js\":\"dcb5cea93656c236\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useIsReadOnly.js\":\"3204a4a51de477b6\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useMaterializeBacklog.js\":\"82d8eefb7c87ffd0\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useMinuteClock.js\":\"439f70cc7a5a01f4\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/usePanelLayoutProjection.js\":\"6f8794c3b74ca7d8\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/usePendingInvitations.js\":\"dee32b482c71c5a2\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useRendererRegistry.js\":\"c362392077bebe3e\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useRetainedFieldRows.js\":\"0d3decaa2e127602\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useWorkspaces.js\":\"7120568a92688e6f\",\"/knowledge-medium/pr-preview/pr-1958/src/lib/utils.js\":\"7b0ceaa5eb883c5f\",\"/knowledge-medium/pr-preview/pr-1958/src/main.js\":\"6e331dc30e135952\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/MarkdownImage.js\":\"c1a8a3942e1c2065\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/blockSeparators.js\":\"2badc6694f512a05\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/context.js\":\"9566ab7330f6d20d\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/defaultMarkdownExtension.js\":\"85f0e58ae01f2806\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/extensions.js\":\"fa0ea70848130901\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/renderMarkdownHtml.js\":\"79c5e6070054705c\",\"/knowledge-medium/pr-preview/pr-1958/src/minimal-editor.js\":\"fe0422c0811986f7\",\"/knowledge-medium/pr-preview/pr-1958/src/paste/armedCut.js\":\"a0f6179cdf7eeebf\",\"/knowledge-medium/pr-preview/pr-1958/src/paste/captureMediaVerb.js\":\"3fd41622ed860507\",\"/knowledge-medium/pr-preview/pr-1958/src/paste/clipboard.js\":\"81264b0c6898966a\",\"/knowledge-medium/pr-preview/pr-1958/src/paste/decision.js\":\"a94b0bddd8a30a81\",\"/knowledge-medium/pr-preview/pr-1958/src/paste/operations.js\":\"57fc33eefe0b06f7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/account-header/AccountHeaderItem.js\":\"ce33712c738222b8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/account-header/index.js\":\"a790a5048caa592e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"f6d246f48dbde2c4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/askAgent.js\":\"e1ea0df113973dbb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/askedStore.js\":\"eeae9b2ce238ad78\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"3b4478adc547c5fe\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/chipState.js\":\"37a482e3ce311978\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/dataExtension.js\":\"6b3c7a62f1cd25d0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/index.js\":\"8b5ef77669b7b667\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"6d6d921f57e3a1dc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/retryAgent.js\":\"dd20200584f6dfc6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/schema.js\":\"7f0bb462ac915ec8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/AgentTokensDialog.js\":\"0caf832bbb54ba95\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/BridgePairingDialog.js\":\"fd7def3e2fc7560b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/addMedia.js\":\"c456003dc64f2608\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/backlinks.js\":\"427b5d28c17a0768\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/block.js\":\"a5ab113909797ba5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/context.js\":\"3bc6654f5ae29508\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/displayIds.js\":\"594ab26d201830a4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/index.js\":\"8c69ca882a619cb0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/outline.js\":\"080fa7015777c4f3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/properties.js\":\"46bb7275e759d0cd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/refs.js\":\"78a0e629a00172ad\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"1c2d00c269724526\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/search.js\":\"02ad2b27d2ff5e17\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/shared.js\":\"5ff7d3d096a85f60\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"3061641c06c1d39a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/text.js\":\"dbdc7df3b86335fd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentWrites.js\":\"60cb9f23e5500955\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/authoringCatalog.js\":\"ad505c64ceaf5298\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/blockRefTargets.js\":\"436c2a63d065af2a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/bridge.js\":\"45910bd543a8ca31\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/bridgeLoop.js\":\"25f3eb27619d7f55\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/changeHistory.js\":\"ca15d5a8b88b3412\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/commands.js\":\"8ea27634036eece6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/commentsCommands.js\":\"692369d6a909c595\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/dataExtension.js\":\"9f260ff69b896f74\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/dataModelGuide.js\":\"e785eb14638a7a0e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/dayPropertyInputs.js\":\"d63785725fa9fc73\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/describeRuntime.js\":\"211fc3014bdfab66\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/extensionLint.js\":\"21c79697b4911bf2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/grainAudit.js\":\"668d56af90d76bed\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/healthCommand.js\":\"7af26ce1536bf7ac\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/index.js\":\"a42d87fd4405d058\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/presetIdentity.js\":\"78dbbc99afa47f49\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"e9d53b1849bd4096\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/readMedia.js\":\"d641bfeafa78201c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/schema.js\":\"8da31ac366992522\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/serialization.js\":\"fe68cc97a93c9e94\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/targets.js\":\"ef5cffe7ce00cd5e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/tokens.js\":\"78388ab623c7a416\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/watchEvents.js\":\"81be8ff819529cae\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/workspaceGuard.js\":\"f3b8d890014e5b86\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/writeCommands.js\":\"5a1a59d6c0e4d883\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/AliasCollisionToast.js\":\"5611ae9396fc61e9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/DuplicateNameBanner.js\":\"c029ab3b10b1efac\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/collisionMerge.js\":\"66d603cd67911371\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/dataExtension.js\":\"31625c1b2f5066b3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/index.js\":\"681bab6b54c39346\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/mergeCollisionAction.js\":\"e16bd13094dc155f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/pageStyling.js\":\"7cb4ba7240fc79c2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/rejectionToast.js\":\"0c60555840a27ae0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/syncProcessor.js\":\"64574feb97132908\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/actions.js\":\"38c4a4d19b6c2bfa\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/addComment.js\":\"0bdcd3d93a0c65fb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/anchor.js\":\"58e5b3b6e98bc94d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/anchorState.js\":\"0f8c080989f038d0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/commentCard.js\":\"94a2bb9390195f79\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/commentLinks.js\":\"9e5efd8e3be4edf9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/commentMoveActions.js\":\"6dc75509b9d483e1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/commentTargetPicker.js\":\"f64e480352092ea0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/confirmThreadDeletion.js\":\"d065c3ae7eb39fd2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/container.js\":\"44f5909784b639c2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/dataExtension.js\":\"ee2cf5fe3104e8b6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/deleteComment.js\":\"71ee25e0b19d7149\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/highlights.js\":\"f84fbbb148c3c50a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/index.js\":\"787127786cc2280d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/linkedCommentsPill.js\":\"33a2299e386c76be\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/margin.js\":\"ea725707621b0bd6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/marginAnchorLinks.js\":\"dc0d1918e51d45df\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/marginSchema.js\":\"78ba448ab27c82e5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/newComment.js\":\"3a940151dde3eaf5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/placement.js\":\"b38dee5578d506f2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/queries.js\":\"40288f4d68f79934\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/quotePosition.js\":\"6abe2802730a40f7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/quotedIn.js\":\"2d0d824727a99122\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/quotedRange.js\":\"cc718a23e1c6ab5c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/rangeRefs.js\":\"ee2a2878b1f6a69a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/readHighlights.js\":\"fb936f287a7f0c91\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/readSelection.js\":\"76490bfffbb3b391\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/readSelectionUi.js\":\"fed935f9ae39bf2f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/reanchor.js\":\"a3d30a5545856b1c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/schema.js\":\"5fc20549e8c1cef5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/scope.js\":\"b9890c7d1f912c08\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/scopeThreads.js\":\"90a2ccb7064f945a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/splitRetarget.js\":\"5fd40fb8b07095b1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/suggestionCard.js\":\"c27b2d0ab55a4661\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/suggestions.js\":\"649bd6b16cc54558\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/summaries.js\":\"dda2c2e2a61d9203\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/summaryBatch.js\":\"1b30cefa26d69c4d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/surface.js\":\"d069a257e8005c3d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/threadNavigation.js\":\"017ddf153d14a06e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/threads.js\":\"dbbddf0bf5647518\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/ui.js\":\"04ea2a87c9d0ad2d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/uiStore.js\":\"0e1a14043dc6de1e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/app-intents/appIntents.js\":\"7fa517d0533afc1a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/app-intents/index.js\":\"c6ff5f164e5493e2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/app-update-prompt/index.js\":\"6cd48226b46f6a47\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/app-update-prompt/status.js\":\"413bd2917f0ea184\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"34aef12c424f47cd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/MediaBlockRenderer.js\":\"559dfa6435639e52\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/MediaDownLaneReplicator.js\":\"89be1dde6868594c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/MediaUploadReconciler.js\":\"10e838a23e9462d1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/assetDownLane.js\":\"3468b961989ebb94\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/assetResolver.js\":\"232ecc058de5ec3f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/assetUpload.js\":\"4de39ba74027aad9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/attachmentCleanerIO.js\":\"ce150986ee23d662\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/supabaseAuditIO.js\":\"ddfeac635eedd375\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/blobStore.js\":\"6e7bc8304b1577e0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/browserMedia.js\":\"5b30fae951722772\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/byteStore.js\":\"c1b9fcf37d80cae3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/cleanerIO.js\":\"d092fbdc01c335f4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/cleanupAttachments.js\":\"5df836432f319b0c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/dataExtension.js\":\"27ad066db4cb0a1f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/downLane.js\":\"6987d925818d9ea4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/index.js\":\"0921c670fa21b783\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/insertImageContribution.js\":\"413b7572442d0f63\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/laneArming.js\":\"c7e2861ab61482f7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/laneLock.js\":\"7cd26ff795340e58\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/mediaBlock.js\":\"c6e8cd21c98f27a3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/mediaCapture.js\":\"8114eb85035e9c23\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/mediaLanes.js\":\"e0431b26f9237d42\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/mediaViewers.js\":\"7c6f69ae0e9c1ef6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/mediaViewersFacet.js\":\"fdf436b0daca7826\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/pasteCapture.js\":\"6c28a99c1bc7f305\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/resolver.js\":\"79cf6c1e0ee765aa\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/retryUploadsAction.js\":\"36cd73cc9ff9d710\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/storagePaths.js\":\"623e5a63799c64bf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/uploadDrain.js\":\"c3cf16b79dfc6b41\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/uploadLaneStatus.js\":\"6b1d87eb26e46ff0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/uploadReconcile.js\":\"1515eff6de624c23\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/uploadRecovery.js\":\"2f70eeaa7ba7efa4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/uploadStore.js\":\"211e2a599af22ba6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/useAssetObjectUrl.js\":\"cceecfbd93ca7217\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"b523a20b7f5da2b3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks-view/BacklinksViewSection.js\":\"c06c83f27c6be3c5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks-view/facet.js\":\"b26b3244e69de1d6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks-view/index.js\":\"1d3c296444b8f0d7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks-view/prop.js\":\"e17cb6c581ac9da9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/BacklinkFilters.js\":\"ecb0b199e3dca59a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"30472088782bc9cf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/BlockEntry.js\":\"01caa33cfdfeb39b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/LinkedReferences.js\":\"ec0bed08a4870935\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"b4ef243aad2fc29d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/dailyNoteDefaults.js\":\"b11595ac678a6ed2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/dataExtension.js\":\"625e8195a1228105\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/edgeExclusions.js\":\"9ba841d378b92f3b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/filterProperty.js\":\"cba63f8c03b4ce90\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/index.js\":\"5f4062c65538687c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"00ce2bce6ceefe0b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/applies.js\":\"5ad0555c9732a18b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/countQuery.js\":\"f31f4eecf00cd98b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/expansionStore.js\":\"aac73552cd1b2a43\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/index.js\":\"e4f67e01abefdbd7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"5abc4e7c265d200e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/presentationInvalidation.js\":\"0cd77c6111413039\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/propertyEditorOverride.js\":\"764f2f5c370ae3a8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/propertyFilter.js\":\"8fd2a45a62c8e077\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/query.js\":\"955cdf0a73f1510b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/resolveFilter.js\":\"2443d302f4f6c907\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/sourceBatch.js\":\"77d1402f7f38bb7a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/sources.js\":\"116fe8340188714c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/useBacklinks.js\":\"0c0620cdf5ad3812\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"3be3831366ca2e96\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/birthday/BirthdayCelebration.js\":\"62bd11911b62b9f8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/birthday/BirthdayOverlay.js\":\"94b0de586e5e2407\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/birthday/gate.js\":\"442a2f397a792a2b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/birthday/index.js\":\"9f8a1fce591cd4af\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/birthday/wolfTheme.js\":\"f74f40f0ecc6f409\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-drag/BlockDragLayer.js\":\"965ce3108ca4ece9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-drag/dragController.js\":\"6ed29ec6ab0959c8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-drag/dropTarget.js\":\"3a698fe3165f6c6e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-drag/index.js\":\"739ef22950ed3f5e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-drag/projection.js\":\"5aa30f924f7e14d0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-info/BlockMetaCard.js\":\"ea7d62a1ccd25c00\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-info/index.js\":\"a972f38da634b7d5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/AddTagDialog.js\":\"3946bf9e895770b9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"b99098fd082b7141\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/TagNameIssueHint.js\":\"167b57402f1023e9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/addTagAction.js\":\"6c1cc677ee3812f7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/appendTag.js\":\"06dc2fce79b48d0c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/config.js\":\"b7a6fda1bf8271e7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/dataExtension.js\":\"e0948e521cb07774\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/index.js\":\"2f8565890234e1c1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/propertyEditorOverride.js\":\"1ba6cabef34396e1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/BreadcrumbList.js\":\"bab959344d57278b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"f1ba7b5941263982\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/Breadcrumbs.js\":\"d033c041c95e37ab\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"50aa0ca0a2863a94\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"0aeb48636eda3682\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/index.js\":\"c51b5435b236d1c0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"566a419f1ea025d8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/CharacterCountItem.js\":\"52714a0fbe51998f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/ProfilePropertyEditor.js\":\"9ed0bf06f9e2bdce\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/actions.js\":\"e912502d8587ab29\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/blockType.js\":\"97eae9bfc7b6f030\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/charCount.js\":\"d2a9cb46614fe548\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/dataExtension.js\":\"2f0e4efc64e2ce7f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/index.js\":\"17a3eae063ac4d45\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/profiles.js\":\"91a9fc7dc12c812a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/properties.js\":\"773cc67457b5653c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/subtree.js\":\"9be514b3ac655f1a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/textCounts.js\":\"ef87cb65e185ad7b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/colemak-keybindings/index.js\":\"453b160d05047089\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/CommandPalette.js\":\"ec24b63c609fee14\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/HeaderItem.js\":\"4d5fa17c82561104\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/context.js\":\"bb02d093129d81fa\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/index.js\":\"8131ae8abefc9bcd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/selection.js\":\"506a78536bdbf9c0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/toggleStore.js\":\"0a7e87ac4724d7f8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/useCommandPaletteActions.js\":\"c5440e149429c42f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/ContributorBadges.js\":\"9951423e052f0fc5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/ProfilePicture.js\":\"9dbe1ece223c7dca\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/author.js\":\"36dca21f56ef86eb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/codeMirrorExtensions.js\":\"1019775874745d41\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/dataExtension.js\":\"be3d3c147653323d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/index.js\":\"a8eff81cd967c0bf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/mentionAutocomplete.js\":\"f647b5d31bcd64a0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/processor.js\":\"c8efc7aa72c4a433\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/profiles.js\":\"2bb2183d0cfd5534\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/queries.js\":\"6c6880248fee85e1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/schema.js\":\"cdd45e3da667abd7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/useCommentAuthor.js\":\"9b7007e36fbfc2f6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"435cb44a1c3ca912\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/cursor-follows-scroll/followOrigin.js\":\"7ac0f476c5f17dad\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/cursor-follows-scroll/index.js\":\"92aaffa814a32448\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"5b880850814491f3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"373347b2e88358d9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/CalendarGrid.js\":\"5f803abb8b52d540\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DailyNotePicker.js\":\"5d8b320968097210\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"7c0a42b42c247b29\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DateNavDecorator.js\":\"d8ddac4132551823\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DateScrubOverlay.js\":\"027a64306be34fff\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DayPropertyControl.js\":\"cdfdf8dd99030d03\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DayValueReferenceControl.js\":\"fa09dadc0f91d00a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/HeaderItem.js\":\"e35ddfb3d504b907\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/ReschedulePicker.js\":\"b71a17165f18bbb4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/SpreadDatesDialog.js\":\"a65a8a1a27c18e8d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/actions.js\":\"7ee05c7b751c411e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/blockDateAdapter.js\":\"a77d1ebe3eb867ed\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/calendar.js\":\"dd44cca7bdba6fa9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dailyNotes.js\":\"974e132e4faaa4bf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dataExtension.js\":\"cd695fd6dbe6bd7e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dateScrubActions.js\":\"215b826a947e7eb7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dateScrubGesture.js\":\"915bd512df9bb5e5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dateScrubGestureActions.js\":\"1116a66ba9f6b63d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dateScrubRecognizer.js\":\"bc13e551e700e3e2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dayProperty.js\":\"509df08f80af64f6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"198b6b491f16540c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/deletionGuard.js\":\"b892bd4510a943a1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dueQuery.js\":\"3041445c352d3428\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/index.js\":\"70b32bc76852e9a7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/landing.js\":\"e38107eec85eadd2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/localSchema.js\":\"a28a579de1565538\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/referenceDateAdapter.js\":\"a3427af689b485d6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/rescheduleAction.js\":\"870ea50dcba4d1f8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/schema.js\":\"e2a22dffda38f364\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/spreadBlockDates.js\":\"99f26acf22428c38\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/spreadDatesAction.js\":\"dc729fec13c78852\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/today.js\":\"119c3edceebe2c19\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"ae2e3c3896446fcc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"f5e74158e70f7e79\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/audit.js\":\"6a3d2f95f5cc6492\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/auditAction.js\":\"1abc8a0580e6968d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/auditRanges.js\":\"f1f270b67b4ba581\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/diagnosticsSource.js\":\"c6119ba9d0258a0e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/divergenceScan.js\":\"d0218f978b3b762c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/index.js\":\"27aaaa4a702b12a3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/propertyChildrenChecks.js\":\"4ecd20bc814b5800\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/referencesMirror.js\":\"93bd75e7526c663b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/rowJson.js\":\"d400f88e8eb3b8f5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/schedule.js\":\"853c10f46aab8c2c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/store.js\":\"ba716dad3ff116f1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-maintenance/action.js\":\"bc6ea49fb78ee0b7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-maintenance/index.js\":\"776b89c954914b25\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-maintenance/plugin.js\":\"1411138f70d95f9c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"7adefa182cd89548\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/actions.js\":\"f06cedbc0f8c7343\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/changeMarker.js\":\"13760d5f0bcbc4ab\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/diagnostics.js\":\"f9f9279de3fa1107\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/fileSystemAccess.js\":\"f51866c3fadfb048\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/filenames.js\":\"419dd346262b733c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/index.js\":\"7e4b35d1648568ed\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/mirror.js\":\"e4000ffbbde698dd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/runLock.js\":\"25720f00a3959a19\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/runtimeHealth.js\":\"8e80d9279f452e2e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/schedule.js\":\"c78d812352550be9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/store.js\":\"d33b075d62c76add\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/default-themes/index.js\":\"69f8f9c3ed79493b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/default-themes/themes.js\":\"2197ee97a167f434\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/diagnostics/facet.js\":\"10c01a8c645eaf9e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/diagnostics/useDiagnostics.js\":\"640ff229626a003e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extension-prompts/dismissals.js\":\"36558f7af8a4784f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extension-prompts/index.js\":\"25332de008e41ba3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extension-prompts/status.js\":\"ed52453e5ede7faa\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extension-prompts/store.js\":\"85ff4a4ce7dec39f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"a4f513caaa89c433\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/ExtensionsSettings.js\":\"7abbaf75f110e516\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/actions.js\":\"75e8ccdeffa8c8db\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/config.js\":\"c0752f4c09df2c2a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/dataExtension.js\":\"72a108ca6837d58a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/effect.js\":\"c8b74912b734f1ce\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/index.js\":\"d0e7221a764d48c7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/propertyEditorOverride.js\":\"e3227b0b4334c8f7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/useToggleTree.js\":\"bd349bd49c01e421\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extract-type/ExtractTypeDialog.js\":\"2a1486974868d64d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"a1074f6cdb225999\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extract-type/PropertyShapePicker.js\":\"3f3dc6184d977a74\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extract-type/action.js\":\"c9922daed3d39cd8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extract-type/index.js\":\"f4781e5c9e1019b4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/FindReplaceDialog.js\":\"b0b150c0134386d8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/HeaderItem.js\":\"7feadef1e6674d8e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/dataExtension.js\":\"fe53c14edefa20e9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/index.js\":\"394afd1084867f8f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/search.js\":\"56e194a825dbc606\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/toggleStore.js\":\"91e5dbf6f67214f1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/LocationPropertyEditor.js\":\"0843024f44f76fde\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/MapView.js\":\"bdcaa2ee819aa708\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/blockTypes.js\":\"05033fd2ed19f99f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/codeMirrorExtensions.js\":\"439793c05cb3d848\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/createOrFindPlace.js\":\"2545fd3073670162\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/currentLocation.js\":\"9dfefd0f38125da5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/dataExtension.js\":\"bb8498b9acc1ba0c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/geoContentDecorator.js\":\"5454611025e8e19d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/googlePlacesClient.js\":\"da06554ccce7d037\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/index.js\":\"d392573f1514c673\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/locationsPage.js\":\"a0b987eb4388eef0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/mapViewport.js\":\"8f4e6a42aab5ab69\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/pickCurrentLocation.js\":\"95e0978768ef83bf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/placeAutocomplete.js\":\"9a805d3d27429f93\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/placeNameCollision.js\":\"3922258308fe57bb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/properties.js\":\"e8aa63297520710c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/propertyEditorOverrides.js\":\"f8e9f4b46d1493bd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/query.js\":\"087b4e03baf22e81\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/usePlaceSearch.js\":\"3c18e715049e0f97\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"b3d034b706f3b957\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"d4634c82a06fa090\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"959de2f85ff56170\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/config.js\":\"4d1c08241c05bb10\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/dataExtension.js\":\"16a2e5410198b269\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/facet.js\":\"b3321ace97b8030d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/grouping.js\":\"f555328558136b24\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/index.js\":\"2da740f5db841611\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"687ad08e1c95e8b4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/query.js\":\"626a3ef739cee850\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/resolveConfig.js\":\"04ef0229bc56224e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"42093f98705cd992\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"cedaa5b0a48e95a5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/HtmlDocumentContent.js\":\"df8a720bb72ad479\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/HtmlFrame.js\":\"fb66b863c040194b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/actions.js\":\"cbd1dc76f8eac656\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/blockType.js\":\"4199a2956b4e30e5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/confirmRunScripts.js\":\"448b5df29a175c45\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/dataExtension.js\":\"09d2833570731998\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/frameAnnotations.js\":\"bbd76872b51c3835\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/frameDocument.js\":\"d38d9cfe4de92709\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/frameTheme.js\":\"64185f7807faf70a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/index.js\":\"bba77de3efa94f0b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/scriptConsent.js\":\"1ad0f4cf50936a94\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/sourceMap.js\":\"0b4d930ff41efd69\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/useDocumentScripts.js\":\"7746d36608f89524\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/index.js\":\"2b2687763b6ddaa7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/record.js\":\"d45c43bba5cedbf9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/recordStore.js\":\"8d5b22d79a3f4fda\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/responsiveness.js\":\"c7ec7cbb9c2f5d4e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/schedule.js\":\"3e6e03926fb74cac\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/sessionContext.js\":\"9ea80d2aa0f534ca\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"8134393aeb87e3c7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"54aa7b5b56fd67cb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/actions.js\":\"486169407fb97bbd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/config.js\":\"8d39f4ad1c3ae625\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/dataExtension.js\":\"96168d9fd9f19d1d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/effect.js\":\"aed283b0235236c5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/index.js\":\"938889ac07bd18d0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/keyCapture.js\":\"d5276f4c4d5bf4fe\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/overrideStore.js\":\"251dfeaf618be9c9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"f55009e6f3b77605\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/HeaderItem.js\":\"b46afc83dc66b931\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/LeftSidebar.js\":\"3e2b2d1b9bf225e5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/actions.js\":\"8e8d9523862c49fe\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/facet.js\":\"523663b3ded6dd84\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/index.js\":\"0c8eec2852295b7c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/shortcuts.js\":\"d78420e095572299\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/toggleStore.js\":\"53fdcb1a24365308\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/merge-blocks/MergePicker.js\":\"29bb7531ce7d515a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/merge-blocks/index.js\":\"c34540ce6b290e03\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/merge-blocks/mergeAction.js\":\"694621b1edc9debb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/merge-blocks/strategy.js\":\"3c8fd237292ec8d8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-bottom-nav/Button.js\":\"5eff8079ad30a31b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"0b970b11c7e4ecf4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-bottom-nav/defaultItems.js\":\"0a0bed59b36b99fb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-bottom-nav/facet.js\":\"6b15d960254be4f9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-bottom-nav/index.js\":\"400fa95855f163e2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"47714806b2cadefb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-keyboard-toolbar/actions.js\":\"f3c72bebdc31fb8f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"a2fb02ae819bd3c9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-keyboard-toolbar/facet.js\":\"0026fbf6763ef9a2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-keyboard-toolbar/index.js\":\"cd189811a205be48\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/MoveDestinationPicker.js\":\"8cd54efdf3154fe3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/blockSubtreeMembership.js\":\"3a26d4c83939597d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/contextMenuItem.js\":\"0f449276a373515b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/index.js\":\"35905bffe4efa8ce\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/moveAction.js\":\"3413a081f65a7752\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/moveBlocks.js\":\"7bf26d2ddd626cc8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/selectionAfterMove.js\":\"b882d2253649839d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/TutorialBanner.js\":\"9efb818db7284d90\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/action.js\":\"26fbb04325848dc2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/bannerDismissal.js\":\"e151cf1c6c76158d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/documents/cheatSheet.js\":\"fb4bb356adf812cd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/index.js\":\"e15131ce11bc36b6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/keys.js\":\"4ecebd5a2d15835e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/landing.js\":\"eff3a7a78f20e5a2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/outline.js\":\"cdd0831bd726e285\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/seed.js\":\"8cd63ed264f6df23\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/PerfTrendDialog.js\":\"89c4f9ae8fc85cbf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/analyze.js\":\"bf779126c3353b2e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/diagnosticsSource.js\":\"6855281fd3391bb3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/index.js\":\"32dfacf0c38e784c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/load.js\":\"e83a0864f8f4631d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/monitorRun.js\":\"f706c53fab6e3550\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/schedule.js\":\"307fb7872fd926d5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/series.js\":\"3107b5ae3e966b8b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/store.js\":\"bdc8ea228714e485\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/trendAction.js\":\"ac245d2b836e0316\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/verdict.js\":\"90774d17ee96bf0b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/plain-outliner/clickToEditAction.js\":\"878689fc355477a9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/plain-outliner/index.js\":\"d2a1b427087e1410\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/plain-outliner/interactions.js\":\"14d10a6058b4cbf8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"342d1d3a2387cf30\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/MigrationGate.js\":\"4653de766c48d8c2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/MigrationGateDialog.js\":\"31047906e7b7cae8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/action.js\":\"ccb144ee9a1b8621\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/index.js\":\"201ddd24751b00ab\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/localRunMessage.js\":\"e3153a6383fbd664\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/plugin.js\":\"6b83886803b82c2c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/progressReport.js\":\"b4cbdde63a598f56\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/sweepProgress.js\":\"8565647914c3a981\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/FieldRowRenderer.js\":\"37da63b341666ff4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/ValueRowRenderer.js\":\"6e9d4ed7217a3cb6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/actions.js\":\"e4b411e3637f91d0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/autocomplete.js\":\"70127d16e71f3bf7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/fieldRow.js\":\"7ba6a17501348582\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/index.js\":\"1245fc7ea8b0872a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/referenceWarning.js\":\"f7b3aef26ea1cc1e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/valueAutocomplete.js\":\"b281a8e853c898ee\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/valueSchema.js\":\"db83f8d7c1b16d9d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/HeaderItem.js\":\"a5ac6185d06f9118\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/QuickFind.js\":\"6e9ad68fd8f6cb33\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/index.js\":\"68076a7d60246f03\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/recents.js\":\"27d5f3345fe8af20\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/resultItems.js\":\"2fd3cf5b7cf5eb25\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/selection.js\":\"83a9971fe1fd5e97\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/toggleStore.js\":\"f596f7c2b86b1365\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/recents/HeaderItem.js\":\"d72d8fb855e836e3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/recents/RecentsPageBlockRenderer.js\":\"4091262c22411e31\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/recents/grouping.js\":\"18157488d0f467a4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/recents/index.js\":\"a4a1151c5f57c180\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/recents/target.js\":\"8fa63e29f0033c5d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/codeMirrorExtensions.js\":\"30c5e07bb0b922e4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/contentPrefill.js\":\"f0134043b5d4a7ea\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/dataExtension.js\":\"e40cd71f9f1efbbb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/index.js\":\"01b2358266d89d54\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"a5a734b7a537cc88\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/invalidation.js\":\"ac3a1c6e11e125c4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/localSchema.js\":\"31b1e8f1f83a700e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/blockrefs/index.js\":\"c622314ca7e7ea2c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"90fda13a0bfa60f7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/index.js\":\"e658b2c07c4077a5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/referenceNode.js\":\"2224958b2488e5b6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/remark-reference-occurrences.js\":\"e017feec866a07ed\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"b13deefb74ee0931\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/wikilinks/index.js\":\"108a1eeb3fe4e6bb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"5e102ddb1e3c3e25\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"9fada44f9167187d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/mergeRetargetProcessor.js\":\"e8d208eca8548c98\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/parseFence.js\":\"138ed394208e99fa\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/referenceParser.js\":\"6c74dbdaea69351c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/referenceProjection.js\":\"195b18a2855218df\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/referencesProcessor.js\":\"652a14c3d9dcd7d3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/renameProcessor.js\":\"1404388b7ef9e768\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/spanReplacement.js\":\"519ec1f9f9773e1a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/rich-paste/htmlToOutline.js\":\"03432f3a37ac514c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/rich-paste/index.js\":\"595b30b20a92e7c9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/rich-paste/normalizeClipboardDom.js\":\"bd9dea21153d5f17\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/rich-paste/pasteDecision.js\":\"03d9a8ad35071031\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/action.js\":\"28022e5c866fe5d2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/blockIds.js\":\"a603fc9a2c647b36\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/content.js\":\"0cbb3d75e12e06c5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/effect.js\":\"1edfb44ae2336530\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/ids.js\":\"0e8eb980003a0ef3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/import.js\":\"f8e0e1d5e0df36d9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/index.js\":\"d6f304a1c231297f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/plan.js\":\"020715f2d4c8d661\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/plugin.js\":\"28bac878827e7177\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/promotion.js\":\"e551ea54788e9780\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/properties.js\":\"5fbdf93c790c6592\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/references.js\":\"c953aa1e78d9627c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/report.js\":\"a42925c2b0b24ae4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/roamMemo.js\":\"ecb0b0ad98c99f9e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/runtime.js\":\"3494761306ab111f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/schemaReconciliation.js\":\"2ac71019a164fd2b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/srsMarkers.js\":\"578eb02ed0c886be\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/todo.js\":\"308993048430fb1f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/typeCandidates.js\":\"69465bed7a4a1297\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/types.js\":\"950cf72adaf003f1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/search-health/index.js\":\"76e5c7ea4cb4db29\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/search-health/store.js\":\"c59b603e8538dff5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/HeaderItem.js\":\"b15ed372fc41d030\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"a6e4004e99df6cd8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/index.js\":\"599a7cca34477a0a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/model.js\":\"fa6008cadfe62e94\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/toggleStore.js\":\"381970736b91d259\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/useKeyInspector.js\":\"e44260d48c5d4408\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"0fef1ac76f947560\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/ShellDecorator.js\":\"5089682f771687d2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/actions.js\":\"73f13ac4f68105d7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/exclusionsFacet.js\":\"b04335de526d991c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/index.js\":\"fbd006d0b0cbdf44\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/shell.js\":\"dd406effba0d48e3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/surface.js\":\"741e99685c266018\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/walker.js\":\"039b0fd722fe9ae7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/RescheduleToast.js\":\"35c2cbd8e8dc7b0c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/dataExtension.js\":\"cb6103eb6122e617\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/index.js\":\"5607bf266a96f857\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/indicator.js\":\"5a9f029b9e47dac1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/moveSrsState.js\":\"969b4275132b7806\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"95294c8f247a8778\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/scheduler.js\":\"f794337d9eedf32e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/schema.js\":\"3d492c7e45a69bc8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"38c314808bca7458\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/srsClipboard.js\":\"213109ea728f8f42\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"8a90e75b23b16b24\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/DailyNoteReviewHint.js\":\"e3b329d9fc3ba52a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/DeckPicker.js\":\"d21678eeb79b9718\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/ReviewControls.js\":\"78b6e3836d390064\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/ReviewDeckRenderer.js\":\"5bd69153812052bf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/ReviewSession.js\":\"25c6b754f37b8a29\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/actions.js\":\"2c86183a413baee2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/archive.js\":\"fb9abf4b6c86464e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/dataExtension.js\":\"f124e06360a421dc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/deck.js\":\"4ab3c44d49e53ee1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/dueQuery.js\":\"57576043ff785a27\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/gradeDecision.js\":\"d6b48fea12ba59dc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/index.js\":\"3b88a159541c32de\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/keyHints.js\":\"50018cf509d582d0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/reviewCardLayout.js\":\"9b2d3d6aac1180aa\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/reviewProgress.js\":\"666e7f9efcca5082\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/schema.js\":\"6222e97715b0cda1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/useDueCards.js\":\"64de1fee604d381d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/startup-metrics/index.js\":\"e5d5a282ff22d966\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/startup-metrics/record.js\":\"75b68e63f5837e2d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/storage-persistence/index.js\":\"5d89c5a9b5723fff\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/storage-persistence/persistenceStatus.js\":\"4fb8514a5c5377a9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/storage-persistence/requestAction.js\":\"6ec1f0b77aa1068f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/supertags/TypeChipsDecorator.js\":\"0d0c4f9fccb0c32e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/supertags/codeMirrorExtensions.js\":\"788ee81fdceb1404\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/supertags/index.js\":\"61694d4591be67ef\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/supertags/typeAutocomplete.js\":\"9ea97453e37cc9f2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"1217b57725f0af22\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/actions.js\":\"fe6977f6cb90e8db\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/anchor.js\":\"f4726610f515a8fa\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/events.js\":\"458d1f01e5efa660\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/gestureActions.js\":\"ff0b47cc9c0e6d0d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/index.js\":\"d448b0f96001ddae\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"6a7c4b12fb2d85a5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/sync-metrics/collect.js\":\"77caad1a99416b43\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/sync-metrics/index.js\":\"4f10e1a5ceefcfaa\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/sync-metrics/record.js\":\"bc0bd35b01090b0c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/RejectionDialog.js\":\"44e849347a18bdf1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/SystemStatusHeaderItem.js\":\"bfac7b678c7a3878\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/index.js\":\"686faca774441c9b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/model.js\":\"062538bc2204d760\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/queueCounts.js\":\"10e5d0245f760f89\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/rejectedHelpers.js\":\"d02cbc324319d22c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/rematerializeAction.js\":\"bf67f78b7dd00660\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/useHysteresis.js\":\"80c040f6de726c9a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/ColumnHeaders.js\":\"e89f5895012b7687\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/QueryUi.js\":\"878e97bff6ae2e40\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/TableLayout.js\":\"f2cf225a15b166f0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/actions.js\":\"39da57c7ca73bcf0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/cellEdits.js\":\"2c54aa59c259f648\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/childrenViews.js\":\"59c6e04cf158b3d4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/columns.js\":\"3a2bb8ab0b7b73b0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/controller.js\":\"52f4c21870887b72\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/convert.js\":\"6b4b7ee821dfd565\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/dataExtension.js\":\"355c54abd3f1dbdf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/index.js\":\"7a08921ca3e3aa61\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/keys.js\":\"f054866862bbb3d2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/model.js\":\"e3d45cf99a807f28\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/QueryText.js\":\"5b35ddbd4ef91a57\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/backfill.js\":\"22dd521e8609eb5b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/completion.js\":\"08d99f7e5c410d2e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/format.js\":\"93b51934b45c620a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/parse.js\":\"47c14ee778e728b0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/queryValue.js\":\"85c90a9b71f830ca\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/registrations.js\":\"49aeec0e89ab7443\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/source.js\":\"88d4b8eba499e679\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/registry.js\":\"cadbe74ac215452c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/rowGutter.js\":\"f46f55068ab7faf1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/rowVerbs.js\":\"0ce7591e0a8fe0b6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/schema.js\":\"96bf07ff59b588d8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/sort.js\":\"49d63f76acfeaed6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/theme-toggle/effect.js\":\"b066e8fbfe9d5d81\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/theme-toggle/index.js\":\"47a0863eb590a2c0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/theme-toggle/theme.js\":\"f8bfbdce297ba708\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/todo/actions.js\":\"271b2f03544231b5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/todo/dataExtension.js\":\"cb963279a79a544e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/todo/index.js\":\"590fa860799e89ae\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/todo/schema.js\":\"1af3e2ab80901c57\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/TouchSelectionLayer.js\":\"bd4d57d18dbecd09\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/actions.js\":\"3564e7b9eeee8303\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/defaultItems.js\":\"9a6231a5da699fd8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/facet.js\":\"569ff7e59f05020d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/holdRecognizer.js\":\"b3883ee09c5c5677\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/index.js\":\"2f593a89acceb10c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/update-indicator/UpdateIndicator.js\":\"c8a1e345554e4eba\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/update-indicator/index.js\":\"84e77c55d0b32218\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/update-indicator/loadTimes.js\":\"d2380f5c4f2e5335\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/VideoNotesRenderer.js\":\"ca6104cdeba31e9d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/VideoPlayerRenderer.js\":\"4f8845a7a9b9a544\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/VideoTimeStamp.js\":\"04ffcfaf24fc983f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/actions.js\":\"e2a46a8d7de89cb1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/index.js\":\"47c8acdc4c15ac59\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/markdown.js\":\"2a95a4055dfcd7f9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/notes.js\":\"1afc7ede0889ea54\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/registry.js\":\"22b464c2f4d363ef\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/remark-timestamps.js\":\"2341c8f47d048ef4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/view.js\":\"33963d8d19562a36\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-link-hints/LinkHints.js\":\"dc05a27b7b41eef7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-link-hints/index.js\":\"dff9ce53d7157f0d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-link-hints/model.js\":\"944ac012fceacef4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-link-hints/settings.js\":\"d0c581c6c7df14af\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-normal-mode/actions.js\":\"c7e0c52a9b468b51\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-normal-mode/index.js\":\"47f04984df6eb3c5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-normal-mode/interactions.js\":\"87f5dcd5c3afa2a2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/workspace-header/index.js\":\"d0a339f7e1486329\",\"/knowledge-medium/pr-preview/pr-1958/src/registerServiceWorker.js\":\"adc7e3d409219fac\",\"/knowledge-medium/pr-preview/pr-1958/src/requestPersistentStorage.js\":\"0c8cf37001a504c9\",\"/knowledge-medium/pr-preview/pr-1958/src/services/authRequestDeadline.js\":\"f329e5546504775c\",\"/knowledge-medium/pr-preview/pr-1958/src/services/authStorage.js\":\"a3af09a0af174ab6\",\"/knowledge-medium/pr-preview/pr-1958/src/services/powersync.js\":\"5052382743bc24d5\",\"/knowledge-medium/pr-preview/pr-1958/src/services/supabase.js\":\"1b82306b53da6c2d\",\"/knowledge-medium/pr-preview/pr-1958/src/services/uploadErrorClassifier.js\":\"8e771dd8dd538912\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/ActiveContexts.js\":\"f01f6d0d980e0159\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/HotkeyReconciler.js\":\"8b2a013e2850ae20\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/WipeLocalDataDialog.js\":\"56f7f576b770dfd3\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/actionDispatch.js\":\"0bd03dba9dd86bf1\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/actionKeyHints.js\":\"38ff032e3ebbab9a\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/actionRefItems.js\":\"c6f1b7cfa05bde78\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/applyKeybindingOverrides.js\":\"dade8915b36f0ba3\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/blockActions.js\":\"d14a564c38a91af3\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/blockMergeGesture.js\":\"ee6d225e6bea4289\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/canonicalizeChord.js\":\"db703dc30dd37229\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/defaultContexts.js\":\"5a8269f8c7d5616f\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/defaultShortcuts.js\":\"1890b94e21acbad9\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/effectiveActions.js\":\"dc1f84fe2d614847\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/formatChord.js\":\"dac5bc364108f0a4\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/gestureAction.js\":\"2ab3f775ca6dda22\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/gestureBinding.js\":\"6958b0d569ecd037\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/holdRegistry.js\":\"588eba8d18116f31\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/keybindingConflicts.js\":\"2fdf2ec3898e54cb\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/keybindingOverrides.js\":\"17862566e0542831\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/pointerAction.js\":\"feb0cc03fef70162\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/resolve.js\":\"65c4cd7848b0385e\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/runAction.js\":\"f3f5b8b6c348e69a\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/sequenceMatcher.js\":\"21902420cb1c1632\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/types.js\":\"d5f2aa5c04884786\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/useActionContext.js\":\"4fd8abad28953dea\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/useActionDiscovery.js\":\"4da3f05c5ec3b6ae\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/utils.js\":\"722734a834c5a218\",\"/knowledge-medium/pr-preview/pr-1958/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1958/src/sw/bootStore.js\":\"d9a33684b795c128\",\"/knowledge-medium/pr-preview/pr-1958/src/sw/previewDatabases.js\":\"9666b3765ff84be6\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/byteTransform.js\":\"8adcc355110656e4\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/attachmentCleaner.js\":\"a80fbb2efa75587e\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/attachmentParts.js\":\"e02375b0ae0b03be\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/bundleParts.js\":\"3338112d7a2fc9a6\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/bundleRecord.js\":\"1c05fbe239702005\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/manifest.js\":\"a9f800bef05c7e2c\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/takeBundle.js\":\"bb3bbc9f545b6c0b\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/verifyBundle.js\":\"24263d18740e5a31\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/cleaningStage.js\":\"ff91e09387997c15\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/conversionKey.js\":\"9bde223c38f264b6\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/conversionServer.js\":\"3e985cebaa382666\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/flip.js\":\"510683dbc4aae5ff\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/flipAttempts.js\":\"f0d07d9efdc0d0ae\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/pages.js\":\"990be6d68ea80e03\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/preflight.js\":\"39862850ba4f639a\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/reseal.js\":\"1cd969eb302f7c1b\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/runConversion.js\":\"891ab817961e7763\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/runLock.js\":\"3ed1441af43b5cee\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/sealing.js\":\"3d72d70d6fc51c92\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/sealingStage.js\":\"d249121f1c0e2549\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/stage.js\":\"a7f3869a9eddef24\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/verifyReseal.js\":\"8dbbacc1058f2fb8\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/aad.js\":\"399ea246473c63bb\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/aead.js\":\"678086429d17f3bb\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/base32.js\":\"8253dd2f828a8e24\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/base64url.js\":\"e66f67c45f9de507\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/binaryEnvelope.js\":\"ff3b34c6405fea78\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/byteAead.js\":\"e3608a6b14ca7c95\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/canary.js\":\"31d8143a6c545897\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/contentHash.js\":\"4556b3caa956db9d\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/contentKey.js\":\"0340355b03b322aa\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/derivedIdNamespace.js\":\"ee747491bac37cfc\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/envelope.js\":\"c55216370166db0c\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/hex.js\":\"82f119eb1413227e\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/sha256Hex.js\":\"82221a3511ab9feb\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/workspaceKey.js\":\"c3634ebed4f8e194\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/conversionState.js\":\"60ad66be01c3bd99\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/flows/createEncryptedWorkspace.js\":\"b85edbf8c0785f4e\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/flows/pastedKey.js\":\"f81b2a5a61f95011\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"7f99ba414e70e39c\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/flows/upgradeWorkspacePin.js\":\"6bfb8a9d0b5ef545\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/keyStore.js\":\"25c37c3f715fe9f3\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/mintWorkspaceKey.js\":\"dad286bf4d354016\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/modePin.js\":\"99dd8411b5a4457a\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/openWorkspaceKeys.js\":\"f151228a80642e47\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/resolveWorkspaceEntry.js\":\"0b7b87cc2e10e3fa\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/resolver.js\":\"75f7bcc9215bcdbc\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/workspaceAccess.js\":\"d76b3fadceac6653\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/transform.js\":\"d89a95249878acbe\",\"/knowledge-medium/pr-preview/pr-1958/src/themeBootDefaults.js\":\"9d221798f7aa9736\",\"/knowledge-medium/pr-preview/pr-1958/src/types.js\":\"7271df5e0eef3d35\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/ClientLocalSettings.js\":\"c36a6373d2145524\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/abortableSleep.js\":\"ed3d47b010b943f6\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/array.js\":\"61e364d5d67a25d9\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/backlinkAutocomplete.js\":\"2d9e210021aa9f8b\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/blockCrumbs.js\":\"49c3131368068bce\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/blockrefAutocomplete.js\":\"7756cd4c119040c6\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/cadencedIdleJob.js\":\"44b05d15c8eaaaad\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/callbackSet.js\":\"f842b5b0f2a3375a\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/clientId.js\":\"5b72817404bf4786\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/codemirror.js\":\"73dc732797a80343\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/codemirrorCompletion.js\":\"8ee1ea6a52c201e7\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/copy.js\":\"e4eb300307f980b3\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/dailyPage.js\":\"6943addbe6814600\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/dbForensics.js\":\"478b5f13a624b7eb\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/dbForensicsHooks.js\":\"a4ada5ab83e447d1\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/deleteBlockThroughUi.js\":\"e3555969c9cd42ad\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/dialogs.js\":\"7f2f675f89a1c1ac\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/dom.js\":\"f451abac735c7068\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/downloadBlob.js\":\"560ce10afef9b90a\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/drawnWalk.js\":\"15417a2be5680c62\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/exportSqliteDb.js\":\"5040f2ea3ca8da80\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/fileSystemAccess.js\":\"a0af68c24e07a1d5\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/flipSlide.js\":\"b78ad74f34573732\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/fnv1a.js\":\"820f83097dfd4262\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/formatBytes.js\":\"2fd3e1b8a3387d60\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/fuzzyRank.js\":\"ed26ef390b4fb4e6\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/idbKeyedStore.js\":\"0d01286be39108fd\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/idleCallbackPolyfill.js\":\"5c6aaba43e6794b8\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/keyboardAwareScroll.js\":\"8b4fa760f759bedb\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/keyboardViewport.js\":\"32f59d9984e897cc\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/lastWorkspace.js\":\"e8e8365f2a979a09\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/layoutColumns.js\":\"c6b14e2ad9bd1329\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/layoutSessionDom.js\":\"f7128cbc3d902b1a\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/layoutSessionId.js\":\"0a4c1b4bb6fb4be8\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/linkClickGestures.js\":\"26ae7aeffb641e21\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/linkTargetAutocomplete.js\":\"f165a676ff940ed0\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/localDbCorruption.js\":\"ebd4466e45ac7249\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/localDbRecovery.js\":\"3471c2d7ddda011a\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/markdownParser.js\":\"ac4513e6deb5c358\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/memoize.js\":\"ebd813dc761c956a\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/nameFieldCommit.js\":\"4730bf1925aa06f1\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/nameList.js\":\"9d9e639ea72b89b1\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/navigation.js\":\"b946ce91acc8d52e\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/omnilinerNamespace.js\":\"daed4a5cca999a65\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/opfsPageScan.js\":\"359110589100b068\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelClearance.js\":\"3aaeb5f00e75f7b1\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelHistory.js\":\"7e02aaca3a598524\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelLanes.js\":\"6b429d437a72e406\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelLayoutProjection.js\":\"75895d0bd9fea644\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelScrollAnchor.js\":\"4dc440906f6c03e7\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelUrlFlags.js\":\"8b0fb511c8f84b50\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/platform.js\":\"91779fcc3e778b5b\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/pluralize.js\":\"169885873f6d339a\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/propertyCreation.js\":\"c05c0b1090a4346b\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/propertyNavigation.js\":\"19b76ef8446e035d\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/propertyValueContext.js\":\"e280f42244abde5e\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/react.js\":\"5a80c380ee7c9014\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/relativeDate.js\":\"a04d478ea876c395\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/relativeTime.js\":\"97a09b5e95cd7677\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/renderScope.js\":\"c7ca14591ec6b325\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/resolvedThenable.js\":\"51d5f8850adb0d9f\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/routing.js\":\"e293fd10ecee3033\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/safeMode.js\":\"d5bd8146e05d94d7\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/scheduleIdle.js\":\"468c75df9d0f3f9e\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/screenWakeLock.js\":\"d5cecd7ced4e3980\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/selection.js\":\"82220eaa01fd3837\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/softKeyboardGrab.js\":\"90fa14fe29a0495a\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/startupTimeline.js\":\"5b76352e439fa28d\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/state.js\":\"bc9436145a5857dd\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/string.js\":\"e639246101ca3d5f\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/surfaceZoom.js\":\"0188083b8a8202eb\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/time.js\":\"1c7c43f3437d93db\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/toast.js\":\"74883b23bd77026a\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/toggleStore.js\":\"d47e1d3f7bc1b0a0\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/untilStopped.js\":\"4bd286d3a1ccdc6a\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/userActivity.js\":\"f3f2cfd0172a75c8\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/viewTransition.js\":\"28f7941bb2f70c62\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/viewport.js\":\"ffcbfb2ede1129e1\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/webLock.js\":\"7de4a022a8a73270\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/workspaceRecovery.js\":\"31e53caf41bdd0ec\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/workspaceSnapshotStore.js\":\"87a4d69ca11f15a3\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-compiler-runtime.js\":\"592adec3003734f1\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-client.js\":\"28a9c4d4c830ed4e\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-server-edge.js\":\"12499e8d4367d2af\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-server.js\":\"ec15cd0ccc037fcf\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-static-edge.js\":\"cd83657fbe13c812\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-static.js\":\"f9e610b16cf6a15d\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-test-utils.js\":\"c9c412ac5edc4bb0\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom.js\":\"2af7f1a5920cd84e\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-jsx-runtime.js\":\"5f3e892c1dc94e04\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react.js\":\"edb1343e3cf06915\",\"/knowledge-medium/pr-preview/pr-1958/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1958/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1958/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

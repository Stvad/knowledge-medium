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
		buildId: "d7fc7cf4109c-ef6ea816",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1958/\":\"f73c2f3fa0c43cc9\",\"/knowledge-medium/pr-preview/pr-1958/index.html\":\"f73c2f3fa0c43cc9\",\"/knowledge-medium/pr-preview/pr-1958/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1958/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1958/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1958/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1958/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1958/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1958/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1958/assets/FacadeVFS-UwZh8zew.js\":\"d92684be937f0e42\",\"/knowledge-medium/pr-preview/pr-1958/assets/OPFSCoopSyncVFS-DUeRBrbS.js\":\"ceb0067849ec6ec1\",\"/knowledge-medium/pr-preview/pr-1958/assets/OPFSWriteAheadVFS-Cx69tnRB.js\":\"d4c24beecafcc1a1\",\"/knowledge-medium/pr-preview/pr-1958/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1958/assets/wa-sqlite-D-8vRHkg.js\":\"9fabb1fc448e5058\",\"/knowledge-medium/pr-preview/pr-1958/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1958/assets/wa-sqlite-async-C-nxh3sK.js\":\"481d93debbcc2f1f\",\"/knowledge-medium/pr-preview/pr-1958/assets/worker-D0Z5f4q7.js\":\"0bb11688a3a5b1b1\",\"/knowledge-medium/pr-preview/pr-1958/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1958/chunks/app-D_PUJs84.js\":\"bf3d3227112b7cf9\",\"/knowledge-medium/pr-preview/pr-1958/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1958/index.js\":\"1830dfd671bb32b0\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1958/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1958/assets/AccessHandlePoolVFS-CtHWMZq2.js\":\"bcb2b923d5e3b318\",\"/knowledge-medium/pr-preview/pr-1958/assets/IDBBatchAtomicVFS-BQkxPUK_.js\":\"64b3d21fedf19583\",\"/knowledge-medium/pr-preview/pr-1958/assets/MemoryVFS-CW5gxdTe.js\":\"87523a0ae95fb2f1\",\"/knowledge-medium/pr-preview/pr-1958/assets/SimpleOpfsFileSystem-Dlt_uD-H.js\":\"57df764a97513d0a\",\"/knowledge-medium/pr-preview/pr-1958/assets/mc-wa-sqlite-BFllqXaK.js\":\"6b2a9119cb1c4f83\",\"/knowledge-medium/pr-preview/pr-1958/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1958/assets/mc-wa-sqlite-async-DIKGx6B9.js\":\"a9a9680045c1d77e\",\"/knowledge-medium/pr-preview/pr-1958/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1958/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1958/chunks/AccessHandlePoolVFS-B3wiqCqo.js\":\"63343029da15693d\",\"/knowledge-medium/pr-preview/pr-1958/chunks/FacadeVFS-pWLUqtc_.js\":\"fc48361db007c564\",\"/knowledge-medium/pr-preview/pr-1958/chunks/IDBBatchAtomicVFS-DSaLWTQp.js\":\"ebadce26eb9348e3\",\"/knowledge-medium/pr-preview/pr-1958/chunks/MemoryVFS-BYK-BLzA.js\":\"20d3a1a70369f9f1\",\"/knowledge-medium/pr-preview/pr-1958/chunks/OPFSCoopSyncVFS-C5cp6XfX.js\":\"3b3c85839ec7b673\",\"/knowledge-medium/pr-preview/pr-1958/chunks/OPFSWriteAheadVFS-CG6bSs6K.js\":\"d7d9a17f85f8bbbb\",\"/knowledge-medium/pr-preview/pr-1958/chunks/Preview-LhGILFEd.js\":\"21913f509e7e22ad\",\"/knowledge-medium/pr-preview/pr-1958/chunks/SimpleOpfsFileSystem-BBM-t1Eo.js\":\"06282b14686bfad2\",\"/knowledge-medium/pr-preview/pr-1958/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1958/chunks/card-CTybNpjj.js\":\"33abd6172ce989f4\",\"/knowledge-medium/pr-preview/pr-1958/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1958/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1958/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1958/chunks/dist-onNehJy0.js\":\"7b6e0310da8c225f\",\"/knowledge-medium/pr-preview/pr-1958/chunks/freezeExtensionImports-hDLTKLmJ.js\":\"c623ec2bf00fbc1e\",\"/knowledge-medium/pr-preview/pr-1958/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1958/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1958/chunks/mc-wa-sqlite-AEEiEuas.js\":\"3c2d9144d04a90c8\",\"/knowledge-medium/pr-preview/pr-1958/chunks/mc-wa-sqlite-async-BeB3-yTj.js\":\"8d00ccd4c3d2b817\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-B1N-wD-1.js\":\"a9e7c25865586a87\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-B9CUwipZ.js\":\"0187c20d69c66a20\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-C4LelJ9N.js\":\"8c61613091f2524e\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-CF7UW8zX.js\":\"2344bc4d0e44d757\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-CkEqJx8Y.js\":\"766053685b85bdd9\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-DeW-bthR.js\":\"b03ce1038f0cf2cc\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-_SMi1Ieg.js\":\"339d22bfa1a098d6\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-dom-server-legacy.browser.production-DgDBj-b7.js\":\"30b5f162599e5d61\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-dom-server.browser.production-D0FMZpwu.js\":\"3f2ce10714bfdc99\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-dom-server.edge.production-38gBN5Yk.js\":\"44538e4a37fa6cae\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-wgXHEHK5.js\":\"6e71954730f58151\",\"/knowledge-medium/pr-preview/pr-1958/chunks/server.browser-BdEzysO6.js\":\"5b6e828e26c80961\",\"/knowledge-medium/pr-preview/pr-1958/chunks/textarea-Bphh3ezx.js\":\"3f56c398226c8a87\",\"/knowledge-medium/pr-preview/pr-1958/chunks/ui-DWMMkLb3.js\":\"d1adb1e16bd483f7\",\"/knowledge-medium/pr-preview/pr-1958/chunks/wa-sqlite-DbNerKrY.js\":\"95b11c4f4409e200\",\"/knowledge-medium/pr-preview/pr-1958/chunks/wa-sqlite-async-CMPBXc27.js\":\"1d64871a9b84423c\",\"/knowledge-medium/pr-preview/pr-1958/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1958/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1958/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1958/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1958/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1958/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1958/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1958/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1958/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1958/src/App.js\":\"722750334a66674c\",\"/knowledge-medium/pr-preview/pr-1958/src/appUpdate.js\":\"264f67bb7c8ad62a\",\"/knowledge-medium/pr-preview/pr-1958/src/appVersion.js\":\"fbd92e959a1fc9af\",\"/knowledge-medium/pr-preview/pr-1958/src/bootstrap/initialLayout.js\":\"249368b2d29a8dfb\",\"/knowledge-medium/pr-preview/pr-1958/src/bootstrap/openWorkspaceData.js\":\"e5e3cada7c732ba6\",\"/knowledge-medium/pr-preview/pr-1958/src/bootstrap/resolveWorkspace.js\":\"7631ec3c9045b390\",\"/knowledge-medium/pr-preview/pr-1958/src/bootstrap/workspaceBootstrap.js\":\"c0d08bd464b487fd\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockComponent.js\":\"937926728c353ba3\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockCrumbs.js\":\"cfb39066a0fc5f1d\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockEditor.js\":\"bc736f67004635b3\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockLoadingPlaceholder.js\":\"9f0213c5155a8ccc\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockProperties.js\":\"d8550455f580d6c7\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockSearchPicker.js\":\"d0280ec5bb16e3e5\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ConfirmBulkDeleteDialog.js\":\"862da80e4835701d\",\"/knowledge-medium/pr-preview/pr-1958/src/components/DividerHandle.js\":\"9c5e49890a974147\",\"/knowledge-medium/pr-preview/pr-1958/src/components/DraftEditor.js\":\"b2e554f8a42c8077\",\"/knowledge-medium/pr-preview/pr-1958/src/components/GutterPill.js\":\"a9bf957a63524388\",\"/knowledge-medium/pr-preview/pr-1958/src/components/Header.js\":\"f54ea923341adc49\",\"/knowledge-medium/pr-preview/pr-1958/src/components/LazyBlockComponent.js\":\"b7b53d2ed000331e\",\"/knowledge-medium/pr-preview/pr-1958/src/components/Login.js\":\"43c4096a1310f406\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ZoomableSurface.js\":\"d40379f78e5cf15a\",\"/knowledge-medium/pr-preview/pr-1958/src/components/editModeKeepalive.js\":\"7141643517b07aaa\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyDisplay/PropertyDisplayScope.js\":\"2b6f5a2288b2d2d9\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"ef722efc6d45a7d3\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/RefPropertyEditor.js\":\"3b04ee4b408f68b8\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/RefTargetTypePicker.js\":\"4fba3273d1f039ad\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/SelectPropertyEditor.js\":\"74410e809287eac2\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/TypesPropertyEditor.js\":\"fb89b4ae00719705\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/defaults.js\":\"ee7f302bf51ee72d\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/kernelValuePresets.js\":\"9eab4bfd2e8f5911\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/selectablePresets.js\":\"f18234a309f8bb93\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/typesPropertyUi.js\":\"073addcbf6f6885b\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/AddPropertyForm.js\":\"168e56e26e05e766\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/PropertyPicker.js\":\"aaada0d4ec9497d1\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/PropertyRow.js\":\"15563d12772f5635\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/Rows.js\":\"5b7b2b0bd8683940\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/actions.js\":\"d7371a59200d4260\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/declarationOnly.js\":\"7c49aafef7821fee\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/layout.js\":\"96c65fe119db56ac\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/model.js\":\"02310e00164b0032\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/shapeUi.js\":\"4cd61ae9d3e539fb\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/shapes.js\":\"dc4c110c8d60affc\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/usePropertyEditingActivation.js\":\"6e59e6b801c7b223\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/visibility.js\":\"4ae38d2b6eb5c210\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanelSections.js\":\"24f27e1d755cd87d\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/BlockEmbed.js\":\"e2fc7c17dcfd124e\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/BlockLink.js\":\"eea1c6ee1d34b6c2\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/BlockRef.js\":\"be9deacd14382756\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/CompactReferenceLink.js\":\"cfa98d04cb08076a\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/ReferenceLink.js\":\"821c5354d50533ee\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/cycleGuard.js\":\"ed5794586ab5ae6b\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/cycleGuardContext.js\":\"49d3fdace64774d2\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/linkInteraction.js\":\"5eb089a54035e2a8\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/referenceLayout.js\":\"6103ebb0f139a46a\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/useBlockRefAncestors.js\":\"199a8afad2250c56\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/BlockGutter.js\":\"58c442caa2d7d29e\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/BlockInfoDialog.js\":\"2b48c53966c3fcc1\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/BlockReadText.js\":\"1cebf756c3e57073\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/BlockTypeBlockRenderer.js\":\"16c0e4142371f445\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/BulletHoverCard.js\":\"147e6bba09e60478\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/CodeMirrorContentRenderer.js\":\"d27927464d41013f\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"1dcc2c3df965540b\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/ColumnResizeHandles.js\":\"a406b7dcba2d87c4\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"148a6af964b17f71\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/DefaultBlockRenderer.js\":\"c99c1c7168d1c6d0\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/LayoutRenderer.js\":\"28bdb00a7bd910b9\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/MarkdownContentRenderer.js\":\"260b5bfd87f210ea\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/MissingDataRenderer.js\":\"3a13fa0271d16288\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/PanelRenderer.js\":\"27b90a64a8370a31\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/PropertySchemaBlockRenderer.js\":\"d1e29da8814bb4a6\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/TopLevelRenderer.js\":\"9568920d1b3a4e31\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/blockGutterMode.js\":\"0cdcdfe495de5f77\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/blockTitleText.js\":\"c6f8c7d1ed3bd1a9\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/fieldCreationKeydown.js\":\"b066400c0672183e\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/layoutRootContext.js\":\"95a026d1c8d0295c\",\"/knowledge-medium/pr-preview/pr-1958/src/components/typeChip/TypeChip.js\":\"88703afd42a85f85\",\"/knowledge-medium/pr-preview/pr-1958/src/components/typeChip/chipStyle.js\":\"e81762a72680cbbf\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/anchored-floating.js\":\"9786c08d33b67e2c\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/button.js\":\"06b240e697604767\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/card.js\":\"63bf5563b485a16e\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/checkbox.js\":\"6cf9f0e051cb6efc\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/collapsible.js\":\"0526e017a3dd0143\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/command.js\":\"ea4742081543921c\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/context-menu.js\":\"3994afebb0d006f1\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/dialog.js\":\"df1f2621660e449f\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/dropdown-menu.js\":\"27eb88178dcc4929\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/floating-listbox.js\":\"d240c5afdb5091ec\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/index.js\":\"e240de596638a6c1\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/input.js\":\"1e78376450c2df9b\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/kbd.js\":\"a252ba71a54b33cf\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/label.js\":\"09abbf6fed7b5ea3\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/textarea.js\":\"3ddc4d9715544b3f\",\"/knowledge-medium/pr-preview/pr-1958/src/components/unsavedEditorText.js\":\"24d58a3a144a54a6\",\"/knowledge-medium/pr-preview/pr-1958/src/components/useEditModeYieldKeepalive.js\":\"78940727cf8df3af\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/BootFallback.js\":\"fd0a87632c859394\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/FocusedRowLazyMount.js\":\"0f9b9047249e30c4\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/LazyViewportMount.js\":\"6215a160c399cc35\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/LocalDbCorruptionFallback.js\":\"98e21905a772ee0b\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/error.js\":\"44d2492965718523\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/lazyMountRegistry.js\":\"1f5d24cdfd13fe13\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/suspense.js\":\"5839ba52e941f620\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/CreateWorkspaceDialog.js\":\"cdde42dd38fa1205\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/PendingInvitations.js\":\"530b0b87637834b3\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/SyncProgress.js\":\"af3f46edb02caa2e\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/UnlockProgress.js\":\"73af75cec0cc5504\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/WorkspaceKeyGate.js\":\"0f681926dcdb6246\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/WorkspaceSettingsDialog.js\":\"454c59f294769971\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/WorkspaceSwitcher.js\":\"8f17d08008363e01\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/WorkspaceSyncGate.js\":\"94a611691b0a6a1a\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/ConversionFlow.js\":\"27b2c398f7701e0d\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/ConversionFlowHost.js\":\"a3c8615b245b240d\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/EncryptionSection.js\":\"fce4b3360ed1dcd5\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/attachmentPrompts.js\":\"43879191c01244fc\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/bundleFolderPrompts.js\":\"1557a0b4839ca9bd\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/conversionFlowDeps.js\":\"d71c1c2d5bc54de5\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/conversionFlowStore.js\":\"b46a72480e6c9413\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/flowUi.js\":\"f15201e657889f3a\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/useConversionRun.js\":\"f3953098e280e400\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/keyUi.js\":\"d324b319909e5fc7\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/useCloseOnKeyLoss.js\":\"ddf8399a3354057d\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/useCloseOnServerE2ee.js\":\"f94d140e7a38ae89\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/workspaceUnlocked.js\":\"065b5aed95cc8a36\",\"/knowledge-medium/pr-preview/pr-1958/src/context/backgroundSubtree.js\":\"a378944c1bab89d9\",\"/knowledge-medium/pr-preview/pr-1958/src/context/block.js\":\"a7d8d21f7887bf79\",\"/knowledge-medium/pr-preview/pr-1958/src/context/layoutWsContext.js\":\"04074a5b8430f3e3\",\"/knowledge-medium/pr-preview/pr-1958/src/context/propertyDisplay.js\":\"2434431a41992ee0\",\"/knowledge-medium/pr-preview/pr-1958/src/context/repo.js\":\"fa2667785b345d42\",\"/knowledge-medium/pr-preview/pr-1958/src/data/aliasClaim.js\":\"fec700d151bb0e3b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/aliasSeatNamespace.js\":\"7b30a8c77ed4047f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/blockData.js\":\"8e6713c7cc7ad320\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/blockType.js\":\"0cc19b4d7c7bd3a2\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/changeScope.js\":\"ab7e2739c2abea13\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/codecs.js\":\"1504b8bc6262b5b5\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/derivedData.js\":\"c73dca436236584d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/errors.js\":\"c746b7ea7198e5bc\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/events.js\":\"286b977f3deddd1e\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/handle.js\":\"c7611fc92cf9edf7\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/index.js\":\"78a993f4620e53b7\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/mutator.js\":\"0dd09a8538119929\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/processor.js\":\"cc539d97d04bd6c7\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/propertySchema.js\":\"ec954b80dfa8bfc5\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/query.js\":\"b3a9298650ed8792\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/sameTxProcessor.js\":\"2f6b5066e15254fe\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/schema.js\":\"c7611fc92cf9edf7\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/tx.js\":\"c7611fc92cf9edf7\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/typedBlockQuery.js\":\"74da967fc4fe809e\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/user.js\":\"549fc30f47ed3398\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/valuePresetCore.js\":\"316904f6863541bf\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/valuePresets.js\":\"162a1b708b9ca239\",\"/knowledge-medium/pr-preview/pr-1958/src/data/attachmentCleanerIOVerb.js\":\"1b9f17d6f9aed3c6\",\"/knowledge-medium/pr-preview/pr-1958/src/data/block.js\":\"4fd43f984ffd554d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockCache.js\":\"cf381265eaf7f322\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockId.js\":\"1bc111e9047658ce\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockLiveness.js\":\"1be0b6113cd0bcc1\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockMerge.js\":\"bdaf09c09e315fba\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockSchema.js\":\"c35b288e0be43e9f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockTypeLookup.js\":\"c52fb0d6f83eb8ce\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockTypes.js\":\"dda81a135a16d5a5\",\"/knowledge-medium/pr-preview/pr-1958/src/data/childrenView.js\":\"d4edf3a52a81a0f9\",\"/knowledge-medium/pr-preview/pr-1958/src/data/clientContext.js\":\"bf7de5eea23cee59\",\"/knowledge-medium/pr-preview/pr-1958/src/data/dbFileSiblings.js\":\"d328f3c890c6497f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/definitionSeeds.js\":\"4849d67b3305f379\",\"/knowledge-medium/pr-preview/pr-1958/src/data/derivedIds.js\":\"8cf475e2d16e5652\",\"/knowledge-medium/pr-preview/pr-1958/src/data/drawnSubtree.js\":\"9e546ae72a191bd6\",\"/knowledge-medium/pr-preview/pr-1958/src/data/facetBridge.js\":\"4c50ddf5e62df0b0\",\"/knowledge-medium/pr-preview/pr-1958/src/data/facets.js\":\"e999426659de9753\",\"/knowledge-medium/pr-preview/pr-1958/src/data/globalState.js\":\"a9569876ca91d077\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/aliasClaimRederiveProcessor.js\":\"e54526df83561001\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/ancestorBatch.js\":\"cea823cb18dc3a48\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/blockTypeTypeifyProcessor.js\":\"8a4c38529fc228ab\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/clientSchema.js\":\"9128638c5638c8c9\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/commitPipeline.js\":\"877e5a980786c713\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/devAssertions.js\":\"3f26713839816d0b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/firstSync.js\":\"d1f1c355db2894c1\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/freshInitialLoad.js\":\"f5b2a31a07a47725\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/graphBackfillClaim.js\":\"7d5d16db2551ca4c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/handleStore.js\":\"949c98bc27bcbc9d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/idleMarkerJobs.js\":\"7f9ebb762fbea71e\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/initialDownload.js\":\"a57bd75b435c2364\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/initializeClientDatabase.js\":\"1a3757ff60f53962\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/jsonCanonical.js\":\"a8fdd5129d3372b6\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/kernelInvalidation.js\":\"184d58830ad45406\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/kernelProcessors.js\":\"76882be6b17e1ebe\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/kernelQueries.js\":\"833361f2572875ae\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/mergeTypeMembershipProcessor.js\":\"145989a92f4b9531\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/normalizeReferencesProcessor.js\":\"fcd06361b4d25898\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/poolInstrumentation.js\":\"09a05464c889935e\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/processorRunner.js\":\"0aefac1838a3f961\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyCellBackfill.js\":\"7cb28d4dc29d2903\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyChildMint.js\":\"cf64ed04db81be9b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyChildrenProcessor.js\":\"16fb9dbb45223461\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyDefinitionChangeProcessor.js\":\"cf9b5d1a4a2b2888\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyDefinitionSynthesis.js\":\"7db3cd5be1620abb\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyKeyScan.js\":\"db585a18dcce74f5\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertySchemaResolution.js\":\"fcd0af7bf49f2fdc\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyValueEdits.js\":\"afc2e588e8104c4c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/raiseProtocol.js\":\"2ceb4517bfd07b64\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/readBatch.js\":\"aa746463d08147e2\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/readerCatchUp.js\":\"0e78b3e22fe798c3\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/refProjection.js\":\"88e1d3184fcc697d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/referenceTargetLookups.js\":\"b75402dd19a4b3b4\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/referenceTargetProcessor.js\":\"924fc32598029127\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/replayMerge.js\":\"9c67dc5e333a01bc\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/sqlBinds.js\":\"c4d2e8dd275d92cd\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"9858852bc1f86c46\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/arrivalProcessors.js\":\"9adb9295da9a080b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/invalidate.js\":\"b1ae742e9bc44eeb\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/materialize.js\":\"08c92f3d64a22f5d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/observer.js\":\"8ae2e873dd56a4ed\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/reconcile.js\":\"81ba21d223a4ad89\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/timingMetrics.js\":\"fb51011df03ca2b9\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/treeQueries.js\":\"8d7cc273cd897e32\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/txEngine.js\":\"abf61e1b33f26ea8\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/txSnapshots.js\":\"97ec75252f8009ab\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/typedBlockQuery.js\":\"45c3440ab9656095\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/undoManager.js\":\"bfaf5af38d89acff\",\"/knowledge-medium/pr-preview/pr-1958/src/data/invalidation.js\":\"7928ddc96c066cb9\",\"/knowledge-medium/pr-preview/pr-1958/src/data/kernelDataExtension.js\":\"598149dd12eedde7\",\"/knowledge-medium/pr-preview/pr-1958/src/data/kernelPage.js\":\"50075232c184ae05\",\"/knowledge-medium/pr-preview/pr-1958/src/data/kernelValuePresetCores.js\":\"dc50aac6ac1735ab\",\"/knowledge-medium/pr-preview/pr-1958/src/data/localDbCorruptionSignal.js\":\"b4e1abd615259356\",\"/knowledge-medium/pr-preview/pr-1958/src/data/localDbStorage.js\":\"f65da2eba9df63c0\",\"/knowledge-medium/pr-preview/pr-1958/src/data/localDbVfs.js\":\"29c2abb69063eb8d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/localSchema.js\":\"7ee1fb518165a0c5\",\"/knowledge-medium/pr-preview/pr-1958/src/data/maintenance.js\":\"21bb444146797942\",\"/knowledge-medium/pr-preview/pr-1958/src/data/mergeProperties.js\":\"296d5e92bce350c6\",\"/knowledge-medium/pr-preview/pr-1958/src/data/metricsConsoleHook.js\":\"2e46e5023b780537\",\"/knowledge-medium/pr-preview/pr-1958/src/data/migrationsPage.js\":\"0dd25eac09ac5c2e\",\"/knowledge-medium/pr-preview/pr-1958/src/data/mutators.js\":\"5cd76a68eb2d0030\",\"/knowledge-medium/pr-preview/pr-1958/src/data/orderKey.js\":\"b9e8806e8cbaa67b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/orderKeyPlacement.js\":\"3395d4b33d634d31\",\"/knowledge-medium/pr-preview/pr-1958/src/data/outlineSurface.js\":\"49d3107d54647dbf\",\"/knowledge-medium/pr-preview/pr-1958/src/data/pendingEditorContent.js\":\"8c13fbedf0e34a53\",\"/knowledge-medium/pr-preview/pr-1958/src/data/pendingEditorJournal.js\":\"4d9b16b6161caa05\",\"/knowledge-medium/pr-preview/pr-1958/src/data/pendingUploadsSql.js\":\"5e0d50768fa24a6c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/pluginStateExtensions.js\":\"ac2cb02d68462ee7\",\"/knowledge-medium/pr-preview/pr-1958/src/data/powerSyncLogger.js\":\"3ed7a0440f001383\",\"/knowledge-medium/pr-preview/pr-1958/src/data/projectorRuntime.js\":\"001a61a4ad26bbce\",\"/knowledge-medium/pr-preview/pr-1958/src/data/properties.js\":\"5fae62ed22a1abbc\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertiesPage.js\":\"15ed27d10ed2b2a7\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyChildren.js\":\"0d5bb0637f49629f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyDefinitionFanout.js\":\"e7f04ca805fc1258\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyDefinitionMetadata.js\":\"89b279b43fe21de4\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyDefinitionRegistry.js\":\"4e4a0f96dbbe8b43\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyDisplayMode.js\":\"9abf7528cf524981\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyRowCreation.js\":\"1cca549ccfff0122\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertySchemaCreation.js\":\"6b6414a4804e600e\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertySeeds.js\":\"91328fd5b6cccb3c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/recentsPage.js\":\"2daf6c7338096945\",\"/knowledge-medium/pr-preview/pr-1958/src/data/refTargetComparableProperty.js\":\"fec6c7d1184f7540\",\"/knowledge-medium/pr-preview/pr-1958/src/data/referenceBlock.js\":\"0d40dc45740361d4\",\"/knowledge-medium/pr-preview/pr-1958/src/data/rejectedUploads.js\":\"36c16489d50ddaa9\",\"/knowledge-medium/pr-preview/pr-1958/src/data/releasePowerSyncConnection.js\":\"16c9f0bf24bfbf34\",\"/knowledge-medium/pr-preview/pr-1958/src/data/repo.js\":\"881c4d6afab98c28\",\"/knowledge-medium/pr-preview/pr-1958/src/data/repoProvider.js\":\"b8d1249b6b06550b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/rowProperty.js\":\"8723bf28a0c1e9ad\",\"/knowledge-medium/pr-preview/pr-1958/src/data/searchFilter.js\":\"6fd8bf022ec6f076\",\"/knowledge-medium/pr-preview/pr-1958/src/data/seedIdentityLedger.js\":\"d77b872bac6fa4ea\",\"/knowledge-medium/pr-preview/pr-1958/src/data/stateBlocks.js\":\"f6602b01917900ac\",\"/knowledge-medium/pr-preview/pr-1958/src/data/structuralEditPolicy.js\":\"e9327a3659d48760\",\"/knowledge-medium/pr-preview/pr-1958/src/data/structuralInsert.js\":\"5615beb69e89a379\",\"/knowledge-medium/pr-preview/pr-1958/src/data/subtreeDelete.js\":\"1979ee94e356f76e\",\"/knowledge-medium/pr-preview/pr-1958/src/data/syncStreamLock.js\":\"2d4b952f7a8ea57a\",\"/knowledge-medium/pr-preview/pr-1958/src/data/syncedTableSqlRecognizer.js\":\"7207ef10a992f8ac\",\"/knowledge-medium/pr-preview/pr-1958/src/data/syncedTableWriteGuard.js\":\"a06b39aa537df2c6\",\"/knowledge-medium/pr-preview/pr-1958/src/data/targets.js\":\"6ae20b9f5e55c535\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeColors.js\":\"1a0c46a530d149a7\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeDefinitionMetadata.js\":\"c5183adf3bd352df\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeDefinitionRegistry.js\":\"c4162b5912536e44\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeExtraction.js\":\"d3d0379da02b853f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeInitialValues.js\":\"5f643d47a2c1709a\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typePropertyGroups.js\":\"13b091963584c99a\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeSeeds.js\":\"7ad66d4a84cf0726\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeTagger.js\":\"7d0fd4ca03ac4b03\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typedRecords.js\":\"0c86b43a37d90ba7\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typesPage.js\":\"98eb6a200cd6cfd8\",\"/knowledge-medium/pr-preview/pr-1958/src/data/userPrefs.js\":\"d445e5a77181598e\",\"/knowledge-medium/pr-preview/pr-1958/src/data/userSchemasService.js\":\"02c0b554cf77c79e\",\"/knowledge-medium/pr-preview/pr-1958/src/data/userTypesService.js\":\"3db98c9ac907e8cc\",\"/knowledge-medium/pr-preview/pr-1958/src/data/valuePresetRegistry.js\":\"b6fb18493359ed73\",\"/knowledge-medium/pr-preview/pr-1958/src/data/visibleChildren.js\":\"bf46a477bde14466\",\"/knowledge-medium/pr-preview/pr-1958/src/data/workspaceConversion.js\":\"43d6931c9919a84f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/workspaceFirstSync.js\":\"782b3a0291ea2d53\",\"/knowledge-medium/pr-preview/pr-1958/src/data/workspaceIdNamespace.js\":\"f47452e61bfc9d5d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/workspaceSchema.js\":\"6366d0c665e56643\",\"/knowledge-medium/pr-preview/pr-1958/src/data/workspaces.js\":\"65447bbd41092d12\",\"/knowledge-medium/pr-preview/pr-1958/src/data/writeAheadLog.js\":\"20b1db10363731d7\",\"/knowledge-medium/pr-preview/pr-1958/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/BlockPasteShellDecorator.js\":\"8a807041522c2a0a\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/atTrigger.js\":\"6fda8eaa0e5ddb28\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/autocomplete.js\":\"baabae63324e6665\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/codeMirrorExtensions.js\":\"d7921e7411cbed24\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/contentFlush.js\":\"7a46ce5f86fbd48e\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/defaultInteractions.js\":\"ed43afa12b912961\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/editSettleSignal.js\":\"cae7cb23bf3963fe\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/insertImage.js\":\"4b32db9a5ea5af72\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/referenceCompletionRange.js\":\"28a40f23781d2037\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/referenceTargetTypes.js\":\"fd6b9c836996a7a0\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/syntaxContext.js\":\"9591e9c5460fbdaf\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/triggerMatch.js\":\"59b2858770b78c27\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/AppRuntimeProvider.js\":\"a1ae73778dd2f796\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/BlockFocusShellDecorator.js\":\"87b9fbebab0a978a\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/ExtensionRenderBoundary.js\":\"e24daa5769013928\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/PanelContentRecovery.js\":\"6af99f7510ea0be8\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/apiCatalog.js\":\"fe2d4f9d7cf26906\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/appRuntimeController.js\":\"4b42df8f2c42347c\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/approveExtensionHere.js\":\"0ddb4f690881528c\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/armedCutAppMount.js\":\"17118f22d26864c3\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/batchableKeyedStore.js\":\"411f72b644246e03\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/blockInteraction.js\":\"2bc364095398b340\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/blockSelectionAction.js\":\"971c050fb1fd6fc0\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/buildApprovalRecord.js\":\"7a167c3ad8c56330\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/compileExtensionModule.js\":\"90839f3a5042c1b9\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/compiledModuleCache.js\":\"9c0cba0108b34191\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/continuousGestures.js\":\"e091d1656a217c39\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/core.js\":\"ed8a85603fd63ea6\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/defaultRenderers.js\":\"ffe9a45540b57e19\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/definitionFanoutAppMount.js\":\"d139409618d02aee\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/dialogAppMount.js\":\"2e43db65d5680693\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/dynamicExtensionSeeds.js\":\"40c6560681ffddd2\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/dynamicExtensions.js\":\"d806d6b64af1dae9\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/exampleExtensions.js\":\"802d927e7db080de\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionApprovalStatus.js\":\"5c22d37b0113dc21\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionImportPolicy.js\":\"2335cc10c1671c05\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionLoadErrorToast.js\":\"84432476d6f91b3e\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionLoadErrors.js\":\"318ee437cddb0994\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionLookup.js\":\"b318177c4fa5a661\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionToggles.js\":\"73e681795e378cfe\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionUtilitiesCss.js\":\"bf6fb4f71ef53072\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/kernelPageDeletionGuard.js\":\"35d05a87ca1ed64b\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/liveRuntime.js\":\"a943e3e571dcfdb1\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/normalizeExtensionSource.js\":\"9a2a8c7b70003f29\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/openExtensionsSettings.js\":\"ff9f759ac32dd200\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/overridesCache.js\":\"6739eb168278afd9\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/pendingEditorJournalReplay.js\":\"8ab5b5cf3c11091e\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/pluginIds.js\":\"5b3fd6896a34c35e\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/processorRejectionToast.js\":\"2425f4f77026b466\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/runtimeActions.js\":\"04ec37b5b4ef0fdd\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/runtimeContext.js\":\"4fb98a3e6b9581ce\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/staticAppExtensions.js\":\"99896e3ad99c03e2\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/staticDataExtensions.js\":\"2ca0605b9c8a88ae\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/toastAppMount.js\":\"e4feba8bb6f4b86b\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/transpileExtension.js\":\"d75cc210a86d3dfa\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/useOverrides.js\":\"0b7d1be1cb3f1585\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/useShortcutSurfaceActivations.js\":\"51da4c63dbdfe8b5\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/discoverToggleTree.js\":\"6b3fa2e88f9753a1\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/facet.js\":\"73d2457c900de1bb\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/resolveAppRuntime.js\":\"c8c06fe432f221b9\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/runtimeEvents.js\":\"23bfdaabed91c10f\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/togglable.js\":\"bae73f9c82550ccb\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/variantFacet.js\":\"6401c59cc723bedd\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/verbFacet.js\":\"9c2e4265d2251596\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/block.js\":\"c91b45848e618035\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/focusedChild.js\":\"2c0a851bbc04eb11\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/propertySchemas.js\":\"fe9449cf0c735b34\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/typeRegistry.js\":\"3353a1e70efab97e\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useAncestorCrumbs.js\":\"9851f64ebb14ffa5\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useAutocompleteListbox.js\":\"327990ff6e5d7540\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useDebouncedSearch.js\":\"2e62d78026c10aa2\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useDebouncedValue.js\":\"aaf12892ad5a7c47\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useFacetValue.js\":\"6cc8ab601843a9fc\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useIsFocalRender.js\":\"b1c976a31d63b33a\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useIsReadOnly.js\":\"feb7b918d83b4d84\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useMaterializeBacklog.js\":\"c5b3d2d23cabb889\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useMinuteClock.js\":\"0554f784c88e080f\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/usePanelLayoutProjection.js\":\"228d77fc768dd677\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/usePendingInvitations.js\":\"284fa63c4d1d53bc\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useRendererRegistry.js\":\"6824fd6574957ef9\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useRetainedFieldRows.js\":\"f609cffb2ad82604\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useWorkspaces.js\":\"262c42e187470bdf\",\"/knowledge-medium/pr-preview/pr-1958/src/lib/utils.js\":\"ad5e327ce4fb94c7\",\"/knowledge-medium/pr-preview/pr-1958/src/main.js\":\"125b19d69ee1d9bb\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/MarkdownImage.js\":\"43fc711bcc4e1fcf\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/blockSeparators.js\":\"15f50e3489d147a0\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/context.js\":\"1b61c10544bfe349\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/defaultMarkdownExtension.js\":\"aabddfe8d71dcdc4\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/extensions.js\":\"51bde9d39d8fc26e\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/renderMarkdownHtml.js\":\"029442b87d551674\",\"/knowledge-medium/pr-preview/pr-1958/src/minimal-editor.js\":\"00e008276b46307e\",\"/knowledge-medium/pr-preview/pr-1958/src/paste/armedCut.js\":\"a0e78059843f0f59\",\"/knowledge-medium/pr-preview/pr-1958/src/paste/captureMediaVerb.js\":\"e79e7ca93e419255\",\"/knowledge-medium/pr-preview/pr-1958/src/paste/clipboard.js\":\"cbbc8b687c85426c\",\"/knowledge-medium/pr-preview/pr-1958/src/paste/decision.js\":\"8e75743caba785ba\",\"/knowledge-medium/pr-preview/pr-1958/src/paste/operations.js\":\"b043dbf422d7f604\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/account-header/AccountHeaderItem.js\":\"5b07b45d6a65cb42\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/account-header/index.js\":\"2bb4e16bc5b27c86\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"6a5f92d1e41f194d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/askAgent.js\":\"414e5752627fccb7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/askedStore.js\":\"0dbcc0e52fda1c7c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"3ed7cb065c2b2e1b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/chipState.js\":\"52aec8afb2714ace\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/dataExtension.js\":\"13d09332cb8d6aa5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/index.js\":\"3fe3a01c099d0d17\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"ab5a751dba0ea1be\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/retryAgent.js\":\"ee647a753db673d1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/schema.js\":\"bb31e1a9ea44c400\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/AgentTokensDialog.js\":\"1b7ef98f63cbc445\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/BridgePairingDialog.js\":\"23175a242b125fa5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/addMedia.js\":\"3139f0b66c14363f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/backlinks.js\":\"f2226902b1b28cc6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/block.js\":\"b387b0f6c5a4f49f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/context.js\":\"c34d5bdcb5217581\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/displayIds.js\":\"b3b9eec9ecd33c27\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/index.js\":\"a5e702950270ca51\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/outline.js\":\"c3ca9daaa98891fa\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/properties.js\":\"1b492f5b898ad636\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/refs.js\":\"bdae04993a87c253\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"3ec9bca7cb538877\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/search.js\":\"2fdcff712254a38d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/shared.js\":\"44c25b9e7fb4a529\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"83c109b4bc1e0f2b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/text.js\":\"715c1c2ef5807272\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentWrites.js\":\"4d117a510b8bd6d2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/authoringCatalog.js\":\"2ba2012cf5dda1bf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/blockRefTargets.js\":\"623a8606d97fb7c4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/bridge.js\":\"3f0ab601dd230bcb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/bridgeLoop.js\":\"8004374cb23146ae\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/changeHistory.js\":\"6a9043dc958a9c66\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/commands.js\":\"b1633c2fd3751436\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/commentsCommands.js\":\"86f45efa50b4cd10\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/dataExtension.js\":\"dbc44daf6f2af214\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/dataModelGuide.js\":\"99a87dbb23b62013\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/dayPropertyInputs.js\":\"4403820d6b17405a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/describeRuntime.js\":\"4e229aa3b5065450\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/extensionLint.js\":\"d4b7efa59d7b8a3e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/grainAudit.js\":\"ad124bcd5e1eee95\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/healthCommand.js\":\"901cd8a21b815983\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/index.js\":\"127fd0f32582b9b2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/presetIdentity.js\":\"18c2fbeaa2fce269\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"2d79024d32bc030f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/readMedia.js\":\"4e46b9e5d8c2a671\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/schema.js\":\"986c18710a416449\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/serialization.js\":\"3686e36ed89df7d8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/targets.js\":\"dfc4f257d5f87ae2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/tokens.js\":\"c18376e1ba06091e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/watchEvents.js\":\"c9dfd4cf36a43f46\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/workspaceGuard.js\":\"9e0192bdc3a3e966\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/writeCommands.js\":\"d45a44ae2a0efa03\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/AliasCollisionToast.js\":\"edda9b8590d23b05\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/DuplicateNameBanner.js\":\"d69190efe3864236\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/collisionMerge.js\":\"4d7214e95f716f00\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/dataExtension.js\":\"79da361e300c911c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/index.js\":\"d80c202ec28675d2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/mergeCollisionAction.js\":\"ba357ad1199bbd7a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/pageStyling.js\":\"97c53e6da9003161\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/rejectionToast.js\":\"15c54e75fe3077a9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/syncProcessor.js\":\"1bd0289cee539dfb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/actions.js\":\"cba8d8d089e5b922\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/addComment.js\":\"526cee6acfb8299b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/anchor.js\":\"262bb895aef9addb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/anchorState.js\":\"06a186b00bc9f016\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/commentCard.js\":\"a64df831cb5b1210\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/commentLinks.js\":\"135e6302a12149a5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/commentMoveActions.js\":\"0329b1cf10c9b4fe\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/commentTargetPicker.js\":\"9f7d7cb2798ca9dd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/confirmThreadDeletion.js\":\"15e09af1fd09c142\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/container.js\":\"c5401e94594d6187\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/dataExtension.js\":\"5390f4c4e9221a48\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/deleteComment.js\":\"bcd5cd035a992461\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/highlights.js\":\"cf88f9205701aacd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/index.js\":\"05835b7d8d83e272\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/linkedCommentsPill.js\":\"fe29e8857fa66d79\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/margin.js\":\"31f286871ac0283e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/marginAnchorLinks.js\":\"41fa01c877fa0545\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/marginSchema.js\":\"8a96e77950c943f1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/newComment.js\":\"a5dc67d9b75d6a32\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/placement.js\":\"cba6ee432d8d4a73\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/queries.js\":\"813ace3a3af6aeed\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/quotePosition.js\":\"ed4f28e6cb219624\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/quotedIn.js\":\"637f25389085a03f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/quotedRange.js\":\"7ebbc1b5c8b07977\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/rangeRefs.js\":\"5aba3fcafe114684\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/readHighlights.js\":\"0cdb627ca01be20b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/readSelection.js\":\"a4d55438eeeab781\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/readSelectionUi.js\":\"854164b7d6194952\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/reanchor.js\":\"a588f0134254527e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/schema.js\":\"7c5113569afb0f6f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/scope.js\":\"0995b068a2d86751\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/scopeThreads.js\":\"63999b219f1228cd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/splitRetarget.js\":\"b74c2bfa153a384e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/suggestionCard.js\":\"a88df534caf26507\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/suggestions.js\":\"caeb1940be95f837\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/summaries.js\":\"8b5ae42f00769046\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/summaryBatch.js\":\"3a730f70f16a75c4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/surface.js\":\"dd78ee8673817515\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/threadNavigation.js\":\"abd236a3de174cd4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/threads.js\":\"f3ac69df59e055da\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/ui.js\":\"4e18d29449e7660a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/uiStore.js\":\"4fc66906147bbb1f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/app-intents/appIntents.js\":\"285cc5d739f565d6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/app-intents/index.js\":\"8f36b0dedac6395a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/app-update-prompt/index.js\":\"9f7e83e0a7c59d1c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/app-update-prompt/status.js\":\"b0123e0e5c1f8f07\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"7559f2660de67eda\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/MediaBlockRenderer.js\":\"4fbb3a8126520c58\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/MediaDownLaneReplicator.js\":\"812c76de686e41c9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/MediaUploadReconciler.js\":\"fb8ac78e250f8665\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/assetDownLane.js\":\"2a61855c293d2748\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/assetResolver.js\":\"59131add011ad411\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/assetUpload.js\":\"5ed1a8bc72235b38\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/attachmentCleanerIO.js\":\"484648416bac6ce2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/supabaseAuditIO.js\":\"bdc98aa6abe1558d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/blobStore.js\":\"f117883787d088e0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/browserMedia.js\":\"baf5a82724553211\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/byteStore.js\":\"993dcafbdffe50ff\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/cleanerIO.js\":\"70f5bcfbe569bcb0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/cleanupAttachments.js\":\"7fefeff4ff0cb9b9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/dataExtension.js\":\"5ce11bd554c60316\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/downLane.js\":\"6b55635ad4f99caf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/index.js\":\"ccfa03fd5fac2c00\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/insertImageContribution.js\":\"4168b75a4b8d5adc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/laneArming.js\":\"71552d5478eaa5d6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/laneLock.js\":\"f215c6c22d7caba2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/mediaBlock.js\":\"dc76e29643fa1cb0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/mediaCapture.js\":\"c384e72e017074cb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/mediaLanes.js\":\"155e05f4078a344a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/mediaViewers.js\":\"d2d28017fb13b044\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/mediaViewersFacet.js\":\"b14b0dafd7eb4a4e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/pasteCapture.js\":\"72cd7130c38eb544\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/resolver.js\":\"e2b08a59df3d596c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/retryUploadsAction.js\":\"737f8fe53371ca5f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/storagePaths.js\":\"8d80bcc3d73d995c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/uploadDrain.js\":\"21668814fa47211c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/uploadLaneStatus.js\":\"f9140263448778f8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/uploadReconcile.js\":\"fcbdd93b3728858f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/uploadRecovery.js\":\"212e7dcfdd15615a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/uploadStore.js\":\"30ae9cbbf0989728\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/useAssetObjectUrl.js\":\"bbb712c62f002085\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"645f8d7a94fe5104\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks-view/BacklinksViewSection.js\":\"cbc1d48b6477928a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks-view/facet.js\":\"eb9716f1d983e83c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks-view/index.js\":\"950dd602e4fd94f0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks-view/prop.js\":\"1a67addd0d66f2f5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/BacklinkFilters.js\":\"55301ff603606c69\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"12e108afc1c55c49\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/BlockEntry.js\":\"82622b761bd82a1d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/LinkedReferences.js\":\"04b68cb216645b15\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"2ae4e30246c23f1f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/dailyNoteDefaults.js\":\"2d85c94c7601def9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/dataExtension.js\":\"b985c0dc20e0122f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/edgeExclusions.js\":\"9c0c05245519b00f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/filterProperty.js\":\"21b7fabb78d15484\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/index.js\":\"ed07b76680a4be86\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"8e493d8ec687e27f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/applies.js\":\"063618dcb453f576\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/countQuery.js\":\"336965a4dd3d268b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/expansionStore.js\":\"38c0dd32579a772a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/index.js\":\"a4c5703fe7e99440\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"d0421c1494e3accf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/presentationInvalidation.js\":\"d90efccaf887bc3e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/propertyEditorOverride.js\":\"1d32e1d9ec156759\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/propertyFilter.js\":\"8391b852a90243f9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/query.js\":\"b4982b6d34da17a0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/resolveFilter.js\":\"b1553e0a78d3835c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/sourceBatch.js\":\"6cf5b6ec6a3ce7d4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/sources.js\":\"c142849945b1efff\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/useBacklinks.js\":\"a7a69c979b9924ce\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"3aa5888600100b51\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/birthday/BirthdayCelebration.js\":\"7c04f8a40a2e69fe\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/birthday/BirthdayOverlay.js\":\"6b6480a571f4573e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/birthday/gate.js\":\"84e4ba7c0048d86b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/birthday/index.js\":\"aa432b684829c766\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/birthday/wolfTheme.js\":\"eb67d6d02c99387b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-drag/BlockDragLayer.js\":\"2d12de4a9198be43\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-drag/dragController.js\":\"dacdb48d3f0efca3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-drag/dropTarget.js\":\"0e1e14168616f454\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-drag/index.js\":\"868a27100f86441f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-drag/projection.js\":\"d554beadec73cdc4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-info/BlockMetaCard.js\":\"708319e6cf6869d1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-info/index.js\":\"cffea52d7ef56dce\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/AddTagDialog.js\":\"cf0133bb89a8df39\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"c3ab8f130733a643\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/TagNameIssueHint.js\":\"5643dff4c92c8334\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/addTagAction.js\":\"9b065bcee9b511eb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/appendTag.js\":\"64baa308044f3f3e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/config.js\":\"d4752629d738a983\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/dataExtension.js\":\"26c90e454f976632\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/index.js\":\"453faada52a2b7ce\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/propertyEditorOverride.js\":\"a34de16c2986b9b4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/BreadcrumbList.js\":\"df3cd72066300677\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"354df3498a0bc915\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/Breadcrumbs.js\":\"ff13706dd425fd32\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"2802660022e19290\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"02f6bde90e245f64\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/index.js\":\"b5d2f1d0d2309129\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"24fed3d40bec5800\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/CharacterCountItem.js\":\"a9d56b0fbdc3915f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/ProfilePropertyEditor.js\":\"dba728bab110e8e0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/actions.js\":\"a78de68c8f2be126\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/blockType.js\":\"af780d628fd5b110\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/charCount.js\":\"86d7ad42a62a4049\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/dataExtension.js\":\"05833e7e4b2f2866\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/index.js\":\"1cbc9c63db50c048\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/profiles.js\":\"b0aaeea7a56cbb06\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/properties.js\":\"c65c54e98afc5d40\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/subtree.js\":\"7ec36ca3a8b547c4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/textCounts.js\":\"ef5a9d5b3c1fb5e7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/colemak-keybindings/index.js\":\"bab6ed4ed8ddaa43\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/CommandPalette.js\":\"ee84c99fc8fe9a61\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/HeaderItem.js\":\"36b0e4d6998a606b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/context.js\":\"db2037a75bb954cf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/index.js\":\"23c45bac90ba08e0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/selection.js\":\"c35a0924adbfcfba\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/toggleStore.js\":\"092d911444c9e9a5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/useCommandPaletteActions.js\":\"ecca70a4b040f998\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/ContributorBadges.js\":\"037b2c7e850fc170\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/ProfilePicture.js\":\"80e3a061c1c0bc5f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/author.js\":\"5e93672df0a055e7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/codeMirrorExtensions.js\":\"97ad0d3491c04878\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/dataExtension.js\":\"ef0b86d0cd4ee33a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/index.js\":\"e68ac62214115a33\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/mentionAutocomplete.js\":\"96c6ed53e7de86f8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/processor.js\":\"6d5295828a41b6fc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/profiles.js\":\"449920fae3deafbc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/queries.js\":\"15590ffe5ce1d32a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/schema.js\":\"c66a1b6dbf6d57c2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/useCommentAuthor.js\":\"a4533a7f2558c8da\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"35ee6b61d980e8c9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/cursor-follows-scroll/followOrigin.js\":\"82952f65e55cc6f2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/cursor-follows-scroll/index.js\":\"d0de041394915111\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"1e8095df045e92df\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"819d797815b10652\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/CalendarGrid.js\":\"6b470739c6eaa9e9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DailyNotePicker.js\":\"82714cccb52659af\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"69d9bada9af4d0cf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DateNavDecorator.js\":\"db5ab8c841241bab\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DateScrubOverlay.js\":\"50a83ab7e363e7b4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DayPropertyControl.js\":\"624a1f304d99180e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DayValueReferenceControl.js\":\"b44626d5f8ca17dd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/HeaderItem.js\":\"29e470b4fceb5234\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/ReschedulePicker.js\":\"b141c00844adc4a1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/SpreadDatesDialog.js\":\"0e0f0ce3806c6ecd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/actions.js\":\"9e3de7209bdf5899\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/blockDateAdapter.js\":\"5795434614cad7c9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/calendar.js\":\"ec28b4debdd2efb0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dailyNotes.js\":\"d537443053b1e995\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dataExtension.js\":\"96a0d2c14747175a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dateScrubActions.js\":\"5ad84396de09b497\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dateScrubGesture.js\":\"df29fb95da3e7384\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dateScrubGestureActions.js\":\"95e809b700e08cf5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dateScrubRecognizer.js\":\"4fa2588f8ff11627\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dayProperty.js\":\"8f9ff09ea2351eb7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"f75d9cff0d769195\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/deletionGuard.js\":\"29da52fcaa7dea15\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dueQuery.js\":\"782c7638b82330aa\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/index.js\":\"e6a87b6d1d845db5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/landing.js\":\"ad7a8560bfe04d81\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/localSchema.js\":\"243b1172a4ad85f0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/referenceDateAdapter.js\":\"b51c90988fed8ba5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/rescheduleAction.js\":\"e3ead4fccba75fe6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/schema.js\":\"d4a5be5d5ff1ece1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/spreadBlockDates.js\":\"1ed191198662c43e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/spreadDatesAction.js\":\"85ea166ee0746109\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/today.js\":\"5736211964c74ecb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"5384e6e0f88c467b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"8e5c5e91dae6793d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/audit.js\":\"3a10f298cb46e672\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/auditAction.js\":\"137b1354079ca875\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/auditRanges.js\":\"9bb37b6d59d37627\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/diagnosticsSource.js\":\"387d4c9a225264d4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/divergenceScan.js\":\"4fb1e57d94726af8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/index.js\":\"165d0b599baa4af2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/propertyChildrenChecks.js\":\"8ad2f0bf9622f8eb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/referencesMirror.js\":\"2f8c3272418f91e7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/rowJson.js\":\"8b9cd13c09894e6a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/schedule.js\":\"2840752b39f406cd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/store.js\":\"ac9692dbfd8a0736\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-maintenance/action.js\":\"594bbf5c004f78bc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-maintenance/index.js\":\"60b503ac8c3b622d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-maintenance/plugin.js\":\"f90a60908e4662a0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"4344afc52dc575b9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/actions.js\":\"deb311795b4de56d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/changeMarker.js\":\"b3f2bfe6d391ae3c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/diagnostics.js\":\"70ece232fe5c2fa7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/fileSystemAccess.js\":\"98f6d49b324f598c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/filenames.js\":\"845229a7da1dd473\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/index.js\":\"c882482035301c54\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/mirror.js\":\"d8e6f00131c44cc0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/runLock.js\":\"e24355d3f4256651\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/runtimeHealth.js\":\"aa07c9336b70f330\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/schedule.js\":\"aadaf6d895756555\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/store.js\":\"76d175df69d4dd90\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/default-themes/index.js\":\"55d967df74cbeb77\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/default-themes/themes.js\":\"78cdeb3b054d4a6a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/diagnostics/facet.js\":\"4a46d67773b1a724\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/diagnostics/useDiagnostics.js\":\"dbafae1af57541b5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extension-prompts/dismissals.js\":\"e029dc3fc3818dd7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extension-prompts/index.js\":\"3fd667130af9c6c4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extension-prompts/status.js\":\"c7663c8c98c1eef2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extension-prompts/store.js\":\"d4cfb89b13c7dd01\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"74bf97cd8c2e8e50\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/ExtensionsSettings.js\":\"1cefea6a5bb99d96\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/actions.js\":\"500029c6766d6cb5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/config.js\":\"0abacb4481ad6b1b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/dataExtension.js\":\"9030a863190010ec\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/effect.js\":\"9cdc2a48ee8105a1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/index.js\":\"797bc07f28377730\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/propertyEditorOverride.js\":\"730480a675d71ef8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/useToggleTree.js\":\"7cf4c11382a66b9c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extract-type/ExtractTypeDialog.js\":\"948c1c753fef903b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"f0f38f45e199b79b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extract-type/PropertyShapePicker.js\":\"13171e28fa291ba8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extract-type/action.js\":\"532fdf0aaff44c94\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extract-type/index.js\":\"6834dd504af543e2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/FindReplaceDialog.js\":\"558bc5982ea197a8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/HeaderItem.js\":\"3beec0ac3f449e38\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/dataExtension.js\":\"0e60bc0180c571d8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/index.js\":\"e8aafa8797d2c949\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/search.js\":\"514603b509dcfb74\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/toggleStore.js\":\"9a0069a37669f3c9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/LocationPropertyEditor.js\":\"01490a2abda69f95\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/MapView.js\":\"384e7cdea8113f10\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/blockTypes.js\":\"9e4140a5fda7d56e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/codeMirrorExtensions.js\":\"083d0d4981b03e94\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/createOrFindPlace.js\":\"6bc309b571a6b9a6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/currentLocation.js\":\"21ffc5bfd7cfdf0a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/dataExtension.js\":\"64fe7ba1eb74c6f4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/geoContentDecorator.js\":\"59ac86d8b57aa118\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/googlePlacesClient.js\":\"47cf4d9579a85bd7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/index.js\":\"1e80b50b1497f853\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/locationsPage.js\":\"afd5aa665f7d418a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/mapViewport.js\":\"b2c16edabe6c1774\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/pickCurrentLocation.js\":\"1e64550ef23b0abc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/placeAutocomplete.js\":\"66b9c621d8260366\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/placeNameCollision.js\":\"ae34cf136eb6c58a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/properties.js\":\"fceee26fcc1e5506\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/propertyEditorOverrides.js\":\"980428107501f12f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/query.js\":\"1a961d5041757deb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/usePlaceSearch.js\":\"a3bd30e8ca497e48\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"eef0ba54692a0cb3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"567965d88fefa436\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"d961d96dedf252c8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/config.js\":\"bf01dc8688a6447b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/dataExtension.js\":\"dc2ac9bbb147fb35\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/facet.js\":\"956255e5b44af0d6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/grouping.js\":\"68ce010f261d3c04\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/index.js\":\"700c079266c8ad12\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"826541b20c5bc879\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/query.js\":\"241e0357c39b5f01\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/resolveConfig.js\":\"231fc1de1bde118f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"2b99a4d075c66274\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"9c14dab91649baeb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/HtmlDocumentContent.js\":\"3d2db939fc8cde0c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/HtmlFrame.js\":\"1458a2a034a00fd9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/actions.js\":\"5f54fcf5b48bfd07\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/blockType.js\":\"82f114e99029359a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/confirmRunScripts.js\":\"d756432fe79c9d6d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/dataExtension.js\":\"7f10f3184ad1eda6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/frameAnnotations.js\":\"5171c3c34be8b5ee\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/frameDocument.js\":\"92100aad362cbc5a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/frameTheme.js\":\"1492c28b4f8bfb7f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/index.js\":\"7df177962e983a7a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/scriptConsent.js\":\"1a79de854ce51aba\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/sourceMap.js\":\"c9f0d07a0ead2072\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/useDocumentScripts.js\":\"87726292967a5ed3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/index.js\":\"a033e2185cd1c80e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/record.js\":\"05138ead003c7394\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/recordStore.js\":\"91bd731af9f051d9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/responsiveness.js\":\"179e3fd40832a362\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/schedule.js\":\"804e10afbf8f0931\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/sessionContext.js\":\"86758b2d054dec0e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"55a145bdb7790979\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"c4eb1c8e6f74d790\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/actions.js\":\"d993708f8ecd462c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/config.js\":\"81f233a6b731afac\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/dataExtension.js\":\"5ebd7472e67b39bf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/effect.js\":\"8314487c8e570716\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/index.js\":\"9a832b5177f00951\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/keyCapture.js\":\"e476eff8fe94e32e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/overrideStore.js\":\"24cff11a95e236e5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"31abc506724a7b80\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/HeaderItem.js\":\"b7d34fbc7fd0c7ab\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/LeftSidebar.js\":\"8512258f5de9b95d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/actions.js\":\"44650ef2f4eed201\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/facet.js\":\"3117ba321f10472a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/index.js\":\"5e5dc791a94598c1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/shortcuts.js\":\"cc9fc5ae950ba2e9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/toggleStore.js\":\"6723778b8c8dd91b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/merge-blocks/MergePicker.js\":\"23826fea3a927d98\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/merge-blocks/index.js\":\"47c17321101ba14c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/merge-blocks/mergeAction.js\":\"f9c0d5b21a216882\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/merge-blocks/strategy.js\":\"2d730181ec8212a3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-bottom-nav/Button.js\":\"bc9519c239eae3b9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"702e831acaf44d79\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-bottom-nav/defaultItems.js\":\"859323e5ab5c98ac\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-bottom-nav/facet.js\":\"a1d4518f59b947db\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-bottom-nav/index.js\":\"6a96f686f70d4853\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"c73a4652a095044a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-keyboard-toolbar/actions.js\":\"fd043094d6f99d56\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"f482b766fb9d809f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-keyboard-toolbar/facet.js\":\"e5c3385fa31a0b1e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-keyboard-toolbar/index.js\":\"7f4682fa30baaf59\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/MoveDestinationPicker.js\":\"2cbb07b54707a0da\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/blockSubtreeMembership.js\":\"63bf9ba29d98157d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/contextMenuItem.js\":\"f0b7779234cebd16\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/index.js\":\"884781b89a79b53b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/moveAction.js\":\"67df3c3a2c6be39d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/moveBlocks.js\":\"bdd851f888a19853\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/selectionAfterMove.js\":\"4f2f4696a1af7374\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/TutorialBanner.js\":\"65278564fc916ae7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/action.js\":\"166f65658f12528d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/bannerDismissal.js\":\"1398a358068d293b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/documents/cheatSheet.js\":\"a5f36045ed9a998a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/index.js\":\"afdd3c49425522d1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/keys.js\":\"c440800c3f6e1065\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/landing.js\":\"e044919f615347af\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/outline.js\":\"b089a711efac9c35\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/seed.js\":\"9bf28d1dd8267944\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/PerfTrendDialog.js\":\"4f50fc7756cd33b1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/analyze.js\":\"c5cb40d0f44caa1b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/diagnosticsSource.js\":\"97a22f45faffa417\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/index.js\":\"5975c75f9ad487f0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/load.js\":\"a8dbd461c6cb61dc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/monitorRun.js\":\"0ebf9904b3590625\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/schedule.js\":\"e26deda23e5b71d0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/series.js\":\"c3aabd29408dc4a3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/store.js\":\"478e825e0e7e327b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/trendAction.js\":\"6a741d3c0b518e33\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/verdict.js\":\"fcb251c51700c982\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/plain-outliner/clickToEditAction.js\":\"bdb6b3348b1d26be\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/plain-outliner/index.js\":\"9121af0f22040b20\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/plain-outliner/interactions.js\":\"1fc9f10ffd0ba3e1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"b3ac756e6160017a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/MigrationGate.js\":\"522f9129a7991445\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/MigrationGateDialog.js\":\"e18dc06e32a0fe69\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/action.js\":\"8780808877fcc95c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/index.js\":\"a0588d2dfaf2fde2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/localRunMessage.js\":\"9415ec9397b4e493\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/plugin.js\":\"060ecd853cb7ff96\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/progressReport.js\":\"acd672bb6637ac52\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/sweepProgress.js\":\"1ded9c1453393493\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/FieldRowRenderer.js\":\"7a0d50ce3f52d4fb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/ValueRowRenderer.js\":\"4a4b8a556809df87\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/actions.js\":\"1cd088737f85cba5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/autocomplete.js\":\"04f3fe120d741298\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/fieldRow.js\":\"f59796fdbfd7e8de\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/index.js\":\"0ef89745500eb6b8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/referenceWarning.js\":\"ff110d81c42a70ce\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/valueAutocomplete.js\":\"aa91f1574103b9ce\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/valueSchema.js\":\"14a17d8232fae536\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/HeaderItem.js\":\"a14539a3779e9200\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/QuickFind.js\":\"f9fc2d9d59bcd501\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/index.js\":\"80bf31cd46ce4127\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/recents.js\":\"8e3dbc72bea3f8b5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/resultItems.js\":\"5bd59013d6c6f937\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/selection.js\":\"d8a991cbbe94c24d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/toggleStore.js\":\"2d6259f191696ec5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/recents/HeaderItem.js\":\"19faee02f403744e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/recents/RecentsPageBlockRenderer.js\":\"c21348fbaed437f5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/recents/grouping.js\":\"db60d89f84070cd7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/recents/index.js\":\"c3ab58082a47dc0e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/recents/target.js\":\"0075c765099a7a65\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/codeMirrorExtensions.js\":\"81ca60b717c9bcad\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/contentPrefill.js\":\"095377dfbe71beaf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/dataExtension.js\":\"1c06209f95e4de84\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/index.js\":\"1466229ee70d6001\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"5bf2a3db1f7318f0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/invalidation.js\":\"e5fc32f225675a13\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/localSchema.js\":\"a11f678a1c00a89e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/blockrefs/index.js\":\"4dcecf5cdd9720be\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"949bd39ad70400e5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/index.js\":\"1c401b376c5de768\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/referenceNode.js\":\"355c28e2f4f52750\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/remark-reference-occurrences.js\":\"49a17abde222c614\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"2310644f1ecbb725\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/wikilinks/index.js\":\"bd8a00a0d8101b78\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"e7f9262a2b884a75\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"fa52b6f23cb509c0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/mergeRetargetProcessor.js\":\"f3b0a0422ed7caef\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/parseFence.js\":\"f23415aa2ca244dd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/referenceParser.js\":\"95e0fa0fd751d068\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/referenceProjection.js\":\"715ed27f034a728d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/referencesProcessor.js\":\"9f4087ca39c89ed9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/renameProcessor.js\":\"49022367609233c6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/spanReplacement.js\":\"2c9c07d42773e73b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/rich-paste/htmlToOutline.js\":\"146fe62dbd221003\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/rich-paste/index.js\":\"5e87579214f2f8c3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/rich-paste/normalizeClipboardDom.js\":\"3907c75ff5059bee\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/rich-paste/pasteDecision.js\":\"4f46d08767674c6c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/action.js\":\"9994b8d8bd61a36b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/blockIds.js\":\"3b8cec9d14080190\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/content.js\":\"85d46f062913741c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/effect.js\":\"5f264e2ab3a2b793\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/ids.js\":\"3c692de900f9a5fb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/import.js\":\"b7b99b3b46495595\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/index.js\":\"8ca62926efd90467\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/plan.js\":\"1a3a70fe68fc8c82\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/plugin.js\":\"b974d5112ce1845b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/promotion.js\":\"48fed6f89df60d03\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/properties.js\":\"7246d95cf4ecf2b3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/references.js\":\"4fd0d80f6ab2f9cc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/report.js\":\"d6c4504c6bee0718\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/roamMemo.js\":\"2a11a03d95c78d9d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/runtime.js\":\"f4a02dafac20e2b9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/schemaReconciliation.js\":\"6d04f3d4b37e7873\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/srsMarkers.js\":\"33a7042b5a581c71\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/todo.js\":\"04ff95227470bf62\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/typeCandidates.js\":\"3c8cba9727c7a3b7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/types.js\":\"04bfdfa3e5f3588d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/search-health/index.js\":\"11cd49a1bbe2a970\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/search-health/store.js\":\"0e6fd3e00536cf6e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/HeaderItem.js\":\"a7abcc0bf9c1415d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"2fbf1138ebc0cbff\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/index.js\":\"e06a62af439efbf5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/model.js\":\"f5b53d9ffcc8194d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/toggleStore.js\":\"5d6fe8f1701d0b9d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/useKeyInspector.js\":\"ba7a20075ba476dc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"47135d07943a7521\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/ShellDecorator.js\":\"c656908d40172fbd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/actions.js\":\"00b71ee044a58c31\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/exclusionsFacet.js\":\"41b6c72b366b1aae\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/index.js\":\"ef91d5afaf4ce0ca\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/shell.js\":\"b1910bfb3417fac5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/surface.js\":\"24d880af42252c37\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/walker.js\":\"080c6e2bc9a23fff\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/RescheduleToast.js\":\"4cbf57b0297cc897\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/dataExtension.js\":\"7ed0876c9d70dbbc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/index.js\":\"ff5e871858abb9f5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/indicator.js\":\"b25d516cef24f5dc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/moveSrsState.js\":\"35c3c43e1ab36f2c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"7842870fda52109c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/scheduler.js\":\"89d4380873bde2fd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/schema.js\":\"27777a1e264619eb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"5cb222ded92c7d6a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/srsClipboard.js\":\"b9a1322c565b354a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"f9b7cd9b5cb6e1b2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/DailyNoteReviewHint.js\":\"0feb6dc999787707\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/DeckPicker.js\":\"3591f995aa8aa483\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/ReviewControls.js\":\"664272561e14b719\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/ReviewDeckRenderer.js\":\"5003c9e32769f956\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/ReviewSession.js\":\"0de5e7167bb4c2b0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/actions.js\":\"88b94b76b7d340c5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/archive.js\":\"6038f4aec58e58ce\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/dataExtension.js\":\"f45c23583ac18159\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/deck.js\":\"908e79dd87f398bd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/dueQuery.js\":\"c7abb6219afb02f3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/gradeDecision.js\":\"88871ea5eeb2cc82\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/index.js\":\"8ef6445fb9790cbb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/keyHints.js\":\"aed1bccace2d4a8f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/reviewCardLayout.js\":\"6be34949e061fcfc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/reviewProgress.js\":\"c4474ae7feab9675\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/schema.js\":\"20dbf4d6ff70894e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/useDueCards.js\":\"a956fbbfebd31591\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/startup-metrics/index.js\":\"b705b8c37636f62e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/startup-metrics/record.js\":\"32668bc3524fda53\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/storage-persistence/index.js\":\"dcca209b4f02396b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/storage-persistence/persistenceStatus.js\":\"a251ae973a573bb4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/storage-persistence/requestAction.js\":\"3eaa8b1a42a6a419\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/supertags/TypeChipsDecorator.js\":\"2ed17075282417b3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/supertags/codeMirrorExtensions.js\":\"0cb59c72646f2dde\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/supertags/index.js\":\"2a6e6789e7ac69c9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/supertags/typeAutocomplete.js\":\"1c5bb0a8c66ceeed\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"cc606e4051701811\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/actions.js\":\"7294e4dd7b8f120a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/anchor.js\":\"9c0d1a9fe176a47d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/events.js\":\"837c69113d739910\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/gestureActions.js\":\"324a076fd820f92b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/index.js\":\"3f8a97ab3200514e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"25c7c071fbfc3874\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/sync-metrics/collect.js\":\"54e8d5f13b73adf6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/sync-metrics/index.js\":\"2ae6e253b236fa35\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/sync-metrics/record.js\":\"b777105f6d31230c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/RejectionDialog.js\":\"50faecea98a7149a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/SystemStatusHeaderItem.js\":\"6ecbb86e9cde1bc2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/index.js\":\"f36144a64ed2fbc2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/model.js\":\"a5674a902e7a397e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/queueCounts.js\":\"47618d9e43f55505\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/rejectedHelpers.js\":\"955fb2b7d6048f8c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/rematerializeAction.js\":\"2df197ee47134954\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/useHysteresis.js\":\"2653221b2d1a0384\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/ColumnHeaders.js\":\"d1e512bd948ec299\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/QueryUi.js\":\"d68625e6a5659a03\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/TableLayout.js\":\"d5d83a20b65050a9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/actions.js\":\"e01938fc546b402d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/cellEdits.js\":\"ed6935a67e9bd605\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/childrenViews.js\":\"6900bc0edaad77ef\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/columns.js\":\"62b92cdd0aad4456\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/controller.js\":\"cc9704471ab09bc3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/convert.js\":\"41444fcb5502c551\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/dataExtension.js\":\"b170d4eb72fe22df\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/index.js\":\"ddf3183cc4b3c3d5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/keys.js\":\"8d59a808f374e6e9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/model.js\":\"71743b22e15498be\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/QueryText.js\":\"8f48908ab115285e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/backfill.js\":\"0c775a472bef3ec6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/completion.js\":\"c5abdb73d264ecb7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/format.js\":\"f3f39c5e22ef7589\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/parse.js\":\"3e92529a3e8bae91\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/queryValue.js\":\"62983cbe795bb0da\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/registrations.js\":\"45f973ea50e0c125\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/source.js\":\"2d905749c8d1f6cd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/registry.js\":\"44ee16906704dad7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/rowGutter.js\":\"f93c7c657e1c079e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/rowVerbs.js\":\"5201c42e2f5bed33\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/schema.js\":\"5f218c1805dad560\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/sort.js\":\"ebeb243a7a74114f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/theme-toggle/effect.js\":\"580dda4e19fa4fb4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/theme-toggle/index.js\":\"0bf60edd1f93e5af\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/theme-toggle/theme.js\":\"ecc5e1f502ef4d29\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/todo/actions.js\":\"20385419439ea41c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/todo/dataExtension.js\":\"1fefe7858df6ebc7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/todo/index.js\":\"395cf595999c774d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/todo/schema.js\":\"6c648cd95fb1f1e0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/TouchSelectionLayer.js\":\"a8ad3ddeca887c6c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/actions.js\":\"42daa79b843dbc8f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/defaultItems.js\":\"89897428bef0463d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/facet.js\":\"e43c41a046205e9b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/holdRecognizer.js\":\"a9264f61496e2845\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/index.js\":\"dce31e2ca6586768\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/update-indicator/UpdateIndicator.js\":\"f4c7065755d15a4d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/update-indicator/index.js\":\"84c4efbf2cf4c5f5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/update-indicator/loadTimes.js\":\"6f86dbe11f77e9d0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/VideoNotesRenderer.js\":\"3dd938f728efa708\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/VideoPlayerRenderer.js\":\"2329ff976229be17\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/VideoTimeStamp.js\":\"9b09dcb0b0698fb3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/actions.js\":\"1b6aaaefbb62c89c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/index.js\":\"52ffb2d430eeba85\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/markdown.js\":\"d08aa42748f66ee1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/notes.js\":\"08dc12b5ac7d7ec6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/registry.js\":\"828da590169e921c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/remark-timestamps.js\":\"f9dbfdc103629a1e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/view.js\":\"f59801fc18dd6cf7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-link-hints/LinkHints.js\":\"acbf337a1885dfec\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-link-hints/index.js\":\"8e42c777cb619a95\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-link-hints/model.js\":\"bd806f1783e5870e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-link-hints/settings.js\":\"e2b16ccd8cb42769\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-normal-mode/actions.js\":\"a10bfd12595347c8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-normal-mode/index.js\":\"d5f509966aed727e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-normal-mode/interactions.js\":\"8b3ac25764326c6a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/workspace-header/index.js\":\"d9bdc19542596e5d\",\"/knowledge-medium/pr-preview/pr-1958/src/registerServiceWorker.js\":\"71544d1883fa9d9b\",\"/knowledge-medium/pr-preview/pr-1958/src/requestPersistentStorage.js\":\"08e4a4617a97f7f6\",\"/knowledge-medium/pr-preview/pr-1958/src/services/authRequestDeadline.js\":\"5723ea880aded0e7\",\"/knowledge-medium/pr-preview/pr-1958/src/services/authStorage.js\":\"c85d4c2b2ed5571d\",\"/knowledge-medium/pr-preview/pr-1958/src/services/powersync.js\":\"51233e3302daa78f\",\"/knowledge-medium/pr-preview/pr-1958/src/services/supabase.js\":\"17f6ee788b89573d\",\"/knowledge-medium/pr-preview/pr-1958/src/services/uploadErrorClassifier.js\":\"c73686c0355975be\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/ActiveContexts.js\":\"67aaa9ebcc57ba27\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/HotkeyReconciler.js\":\"488aa00e7346f2dc\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/WipeLocalDataDialog.js\":\"5fcfee5c92cb2590\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/actionDispatch.js\":\"f76c59df15fa16fa\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/actionKeyHints.js\":\"a8be59e300917445\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/actionRefItems.js\":\"dfd63f2e0586e0d2\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/applyKeybindingOverrides.js\":\"78ceec797d762798\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/blockActions.js\":\"91a97eb1d572d71a\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/blockMergeGesture.js\":\"ee353d0f43047173\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/canonicalizeChord.js\":\"a1a772ee68fa1f37\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/defaultContexts.js\":\"c9a8a66c5df35c0f\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/defaultShortcuts.js\":\"1fbe557c481f50e2\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/effectiveActions.js\":\"0d9c9eb838a5e6c5\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/formatChord.js\":\"2d6cfb12469c00a0\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/gestureAction.js\":\"7d1348e78cedca21\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/gestureBinding.js\":\"1c61a8dea2c4fc7c\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/holdRegistry.js\":\"0424c0dec303cb26\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/keybindingConflicts.js\":\"5ba14baf4068f1e2\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/keybindingOverrides.js\":\"7052791903b20496\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/pointerAction.js\":\"a89f0881409778a2\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/resolve.js\":\"972a4163ce12c1f6\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/runAction.js\":\"50eb68f2047cbc6f\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/sequenceMatcher.js\":\"ebfbd3ce3a992f82\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/types.js\":\"5ab2bf23e867cb5f\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/useActionContext.js\":\"58b0fffc4541ac40\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/useActionDiscovery.js\":\"8d16b0c7772b0990\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/utils.js\":\"51614284041d7ed2\",\"/knowledge-medium/pr-preview/pr-1958/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1958/src/sw/bootStore.js\":\"c30622d2a417caa1\",\"/knowledge-medium/pr-preview/pr-1958/src/sw/previewDatabases.js\":\"99687c85a834a926\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/byteTransform.js\":\"ce83fcf35881b319\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/attachmentCleaner.js\":\"a3d374f374ac9c3b\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/attachmentParts.js\":\"b699db113d19f644\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/bundleParts.js\":\"fcdecfa7fd603636\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/bundleRecord.js\":\"ab413d060b4b5c7b\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/manifest.js\":\"09b73cb3acfe472d\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/takeBundle.js\":\"72c1760071908d43\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/verifyBundle.js\":\"817a453f013cc06b\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/cleaningStage.js\":\"f32a930bf7ef9a74\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/conversionKey.js\":\"4473f565831d60f8\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/conversionServer.js\":\"2386736246c4ef17\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/flip.js\":\"de7cfadb097516fa\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/flipAttempts.js\":\"7ccd60f2c7f31538\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/pages.js\":\"9696493002dde882\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/preflight.js\":\"0bf637285de5f9a5\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/reseal.js\":\"c92885082bac957d\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/runConversion.js\":\"adae99e89500a414\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/runLock.js\":\"85c37eedf9ac0a5e\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/sealing.js\":\"cc5abdd523734e7e\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/sealingStage.js\":\"25c900899b5c7380\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/stage.js\":\"4e6e48d3ada905ba\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/verifyReseal.js\":\"141ca151b34cea26\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/aad.js\":\"c20ad81afb495407\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/aead.js\":\"a83f5a4b991bab66\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/base32.js\":\"68279527c75c7f8b\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/base64url.js\":\"ec87c4d1aee39c97\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/binaryEnvelope.js\":\"75e1e7076521d428\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/byteAead.js\":\"0f69a215872716d1\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/canary.js\":\"7b86a3a9af0d4114\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/contentHash.js\":\"df014c106ece2aac\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/contentKey.js\":\"e7b28a8e474e94ca\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/derivedIdNamespace.js\":\"efcdd775ea3e0613\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/envelope.js\":\"30e01a0a37cd48d5\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/hex.js\":\"d1994a2b8cd726b1\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/sha256Hex.js\":\"66b0895ed32fb56c\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/workspaceKey.js\":\"3d7c1ee1e91af2a0\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/conversionState.js\":\"9b8578d79c5b9f2a\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/flows/createEncryptedWorkspace.js\":\"17a0c30cf616d6c6\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/flows/pastedKey.js\":\"89ad68fd2be7563e\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"76ce6c8ee6b7a6dc\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/flows/upgradeWorkspacePin.js\":\"f6b329fd3db34039\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/keyStore.js\":\"82b31857ad3c1036\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/mintWorkspaceKey.js\":\"b6ab738bafd53541\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/modePin.js\":\"02f2a72fed5866d7\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/openWorkspaceKeys.js\":\"f292b3d26da80e2c\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/resolveWorkspaceEntry.js\":\"c07eead0b20ffd39\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/resolver.js\":\"4c679920642dcd20\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/workspaceAccess.js\":\"86e4105898ad21f6\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/transform.js\":\"d4f1ee4608c1ca4a\",\"/knowledge-medium/pr-preview/pr-1958/src/themeBootDefaults.js\":\"a482ccd74e54dd15\",\"/knowledge-medium/pr-preview/pr-1958/src/types.js\":\"3e5cc97e761e6e90\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/ClientLocalSettings.js\":\"51322b249b9b24d8\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/abortableSleep.js\":\"b2fcd7f09a3b20e8\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/array.js\":\"b5e64f76295a7c2d\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/backlinkAutocomplete.js\":\"920e89b89a0e0ce4\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/blockCrumbs.js\":\"1466fc6180ee3d54\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/blockrefAutocomplete.js\":\"61107dccfa1c0572\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/cadencedIdleJob.js\":\"4aa6048dd28ffc4b\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/callbackSet.js\":\"5c548468341516d3\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/clientId.js\":\"9577bfb2987b7563\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/codemirror.js\":\"edddcc9f24fbf6cd\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/codemirrorCompletion.js\":\"0ebfd2519b35a5a9\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/copy.js\":\"45e5cdf1ab00324c\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/dailyPage.js\":\"69e8dd4a34114704\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/dbForensics.js\":\"e1f06a22c31ed14b\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/dbForensicsHooks.js\":\"13022a0675157d28\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/deleteBlockThroughUi.js\":\"4a77e71a8d109e62\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/dialogs.js\":\"47c7fcc1703fff34\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/dom.js\":\"e1478972e9c6c6f7\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/downloadBlob.js\":\"798e71fc5fdeb98d\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/drawnWalk.js\":\"94ce5c47ce925ffb\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/exportSqliteDb.js\":\"21f886c676504aef\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/fileSystemAccess.js\":\"21a9b8571f0084d2\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/flipSlide.js\":\"7ba165db869117b6\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/fnv1a.js\":\"befd91af5d21888c\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/formatBytes.js\":\"a716e8ef429d2832\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/fuzzyRank.js\":\"49a82061df8dedea\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/idbKeyedStore.js\":\"50f7851b69562f6a\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/idleCallbackPolyfill.js\":\"a2cc0d0762523cf7\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/keyboardAwareScroll.js\":\"2aee051496f95f7b\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/keyboardViewport.js\":\"f98af013daea5f67\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/lastWorkspace.js\":\"fb37a310be597cbf\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/layoutColumns.js\":\"834c7ee1a7800a62\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/layoutSessionDom.js\":\"ad914798e7c73244\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/layoutSessionId.js\":\"6307a9f0bfd480e4\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/linkClickGestures.js\":\"254c92863c7d6e91\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/linkTargetAutocomplete.js\":\"946efdbbb9e4971d\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/localDbCorruption.js\":\"e655fecdb2385ea8\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/localDbRecovery.js\":\"f105d5bb0932f507\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/markdownParser.js\":\"0c4bc04e3510b4a0\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/memoize.js\":\"f447e48f920d9986\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/nameFieldCommit.js\":\"b065eb3b06beb398\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/nameList.js\":\"ecbeea068f6a5b64\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/navigation.js\":\"628dc21d7ba13449\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/omnilinerNamespace.js\":\"37df14244572acd2\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/opfsPageScan.js\":\"0bf65166582df56f\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelClearance.js\":\"be7dda117cb55f81\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelHistory.js\":\"258f62230f9b443d\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelLanes.js\":\"18737f36bfe19954\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelLayoutProjection.js\":\"0e4ac3a026f9b7b5\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelScrollAnchor.js\":\"8ca84039b39e0ce1\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelUrlFlags.js\":\"410163b0e3331794\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/platform.js\":\"5dd0e3488c9722a8\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/pluralize.js\":\"5945f6866a4b8a37\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/propertyCreation.js\":\"fc9e3b3e184ec030\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/propertyNavigation.js\":\"7ec890a68b57cb7d\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/propertyValueContext.js\":\"93f0c1e9fb8e0756\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/react.js\":\"77b941338dfbeb70\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/relativeDate.js\":\"566d1a0801c8df04\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/relativeTime.js\":\"2558bfb1a83c2795\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/renderScope.js\":\"03d2808b500abf5f\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/resolvedThenable.js\":\"fe1b477b592157f8\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/routing.js\":\"7f711194b9abb1b6\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/safeMode.js\":\"90c5d8c4bf87ad68\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/scheduleIdle.js\":\"b730ce3afd42096d\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/screenWakeLock.js\":\"5132689b07ec1057\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/selection.js\":\"59485ff434cad626\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/softKeyboardGrab.js\":\"c8e86c41ee76511c\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/startupTimeline.js\":\"4760ae5161d600b0\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/state.js\":\"330f405b9817f27e\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/string.js\":\"271e00364fb0a2a9\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/surfaceZoom.js\":\"7961a8280733c3fd\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/time.js\":\"2f5ccd7277fc714c\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/toast.js\":\"85c6a44331e3ed91\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/toggleStore.js\":\"e11a1e75cd593c8e\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/untilStopped.js\":\"084c3bbba574c794\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/userActivity.js\":\"af05c54115be5b7f\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/viewTransition.js\":\"02965b184bebc433\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/viewport.js\":\"0f0db630b13e34d7\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/webLock.js\":\"ea4994bd34f358b9\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/workspaceRecovery.js\":\"1e11837b1a93b4f3\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/workspaceSnapshotStore.js\":\"dc8d59b9c9960809\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-compiler-runtime.js\":\"2f7475c372c884d7\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-client.js\":\"180b4401820aab9d\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-server-edge.js\":\"5c58bdcd608a68e6\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-server.js\":\"cf0aa88a2fa681c6\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-static-edge.js\":\"b88c806aacd879fe\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-static.js\":\"3935c39b52ab3306\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-test-utils.js\":\"ece3ea44e3651f0a\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom.js\":\"05064137f15e7507\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-jsx-runtime.js\":\"4afaa5b96478dcd1\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react.js\":\"612fc62fb1241870\",\"/knowledge-medium/pr-preview/pr-1958/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1958/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1958/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

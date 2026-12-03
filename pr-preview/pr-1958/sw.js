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
		buildId: "502881adbc8d-3dc8a211",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1958/\":\"d1fed0010d9aa228\",\"/knowledge-medium/pr-preview/pr-1958/index.html\":\"d1fed0010d9aa228\",\"/knowledge-medium/pr-preview/pr-1958/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1958/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1958/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1958/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1958/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1958/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1958/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1958/assets/FacadeVFS-UwZh8zew.js\":\"d92684be937f0e42\",\"/knowledge-medium/pr-preview/pr-1958/assets/OPFSCoopSyncVFS-DUeRBrbS.js\":\"ceb0067849ec6ec1\",\"/knowledge-medium/pr-preview/pr-1958/assets/OPFSWriteAheadVFS-Cx69tnRB.js\":\"d4c24beecafcc1a1\",\"/knowledge-medium/pr-preview/pr-1958/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1958/assets/wa-sqlite-D-8vRHkg.js\":\"9fabb1fc448e5058\",\"/knowledge-medium/pr-preview/pr-1958/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1958/assets/wa-sqlite-async-C-nxh3sK.js\":\"481d93debbcc2f1f\",\"/knowledge-medium/pr-preview/pr-1958/assets/worker-D0Z5f4q7.js\":\"0bb11688a3a5b1b1\",\"/knowledge-medium/pr-preview/pr-1958/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1958/chunks/app-CfCdHv16.js\":\"5ad097ca53e39a77\",\"/knowledge-medium/pr-preview/pr-1958/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1958/index.js\":\"7cc6ae87b11dba91\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1958/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1958/assets/AccessHandlePoolVFS-CtHWMZq2.js\":\"bcb2b923d5e3b318\",\"/knowledge-medium/pr-preview/pr-1958/assets/IDBBatchAtomicVFS-BQkxPUK_.js\":\"64b3d21fedf19583\",\"/knowledge-medium/pr-preview/pr-1958/assets/MemoryVFS-CW5gxdTe.js\":\"87523a0ae95fb2f1\",\"/knowledge-medium/pr-preview/pr-1958/assets/SimpleOpfsFileSystem-Dlt_uD-H.js\":\"57df764a97513d0a\",\"/knowledge-medium/pr-preview/pr-1958/assets/mc-wa-sqlite-BFllqXaK.js\":\"6b2a9119cb1c4f83\",\"/knowledge-medium/pr-preview/pr-1958/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1958/assets/mc-wa-sqlite-async-DIKGx6B9.js\":\"a9a9680045c1d77e\",\"/knowledge-medium/pr-preview/pr-1958/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1958/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1958/chunks/AccessHandlePoolVFS-DvxIwAXH.js\":\"f617cea019885256\",\"/knowledge-medium/pr-preview/pr-1958/chunks/FacadeVFS-Cxjv5Nl-.js\":\"d108a9edc882854d\",\"/knowledge-medium/pr-preview/pr-1958/chunks/IDBBatchAtomicVFS-pwaHCaeZ.js\":\"f98660ebc418847e\",\"/knowledge-medium/pr-preview/pr-1958/chunks/MemoryVFS-DgTBMaXM.js\":\"08aa8f1d44018b32\",\"/knowledge-medium/pr-preview/pr-1958/chunks/OPFSCoopSyncVFS-lxU-p0gF.js\":\"38c568de71a7eb56\",\"/knowledge-medium/pr-preview/pr-1958/chunks/OPFSWriteAheadVFS-DZbGY-QM.js\":\"7786f1addb282e2a\",\"/knowledge-medium/pr-preview/pr-1958/chunks/Preview-C4cFPrBc.js\":\"8853338ffdb7ba7f\",\"/knowledge-medium/pr-preview/pr-1958/chunks/SimpleOpfsFileSystem-4Jf7j8XO.js\":\"f246924d0e319c39\",\"/knowledge-medium/pr-preview/pr-1958/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1958/chunks/card-CbghZNhB.js\":\"d5c1a4eccf4da7c0\",\"/knowledge-medium/pr-preview/pr-1958/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1958/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1958/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1958/chunks/dist-CBiTu1tg.js\":\"7691a64f064faab7\",\"/knowledge-medium/pr-preview/pr-1958/chunks/freezeExtensionImports-ctUnykK6.js\":\"af9a6842a6a95b79\",\"/knowledge-medium/pr-preview/pr-1958/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1958/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1958/chunks/mc-wa-sqlite-AEEiEuas.js\":\"3c2d9144d04a90c8\",\"/knowledge-medium/pr-preview/pr-1958/chunks/mc-wa-sqlite-async-BeB3-yTj.js\":\"8d00ccd4c3d2b817\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-B9a6R76a.js\":\"5171833ea3b4c0af\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-BihtEXxG.js\":\"1b0124b30d1b1477\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-C71mScbx.js\":\"fb622da290d6d169\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-CfYBIruh.js\":\"bb696e997ce47f8c\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-CsDMILPC.js\":\"518da8769ca19c68\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-D3yx9Bnz.js\":\"1c16d1a64e53187d\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-Ud0DTvq_.js\":\"4607bfa30e293d13\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-dom-server-legacy.browser.production-CyyxibFn.js\":\"c7414156878018c8\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-dom-server.browser.production-BUCyY7Gu.js\":\"769e077c02001bfc\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-dom-server.edge.production-Dpd1gZAc.js\":\"5083a95053185832\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-liDGkgl3.js\":\"c54ec69f2d157180\",\"/knowledge-medium/pr-preview/pr-1958/chunks/server.browser-Cbe8Ku_D.js\":\"6286b1f77417d9b8\",\"/knowledge-medium/pr-preview/pr-1958/chunks/textarea-CFcUmp1h.js\":\"a5bc9ddb019717ba\",\"/knowledge-medium/pr-preview/pr-1958/chunks/ui-NDRr7Ucl.js\":\"361de0b5485f59a2\",\"/knowledge-medium/pr-preview/pr-1958/chunks/wa-sqlite-DbNerKrY.js\":\"95b11c4f4409e200\",\"/knowledge-medium/pr-preview/pr-1958/chunks/wa-sqlite-async-CMPBXc27.js\":\"1d64871a9b84423c\",\"/knowledge-medium/pr-preview/pr-1958/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1958/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1958/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1958/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1958/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1958/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1958/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1958/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1958/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1958/src/App.js\":\"06a79ae1aed18a4f\",\"/knowledge-medium/pr-preview/pr-1958/src/appUpdate.js\":\"7936a5ac93335602\",\"/knowledge-medium/pr-preview/pr-1958/src/appVersion.js\":\"22a1698848fbdb2c\",\"/knowledge-medium/pr-preview/pr-1958/src/bootstrap/initialLayout.js\":\"2d5595a6e0ebd5da\",\"/knowledge-medium/pr-preview/pr-1958/src/bootstrap/openWorkspaceData.js\":\"6253adb075c8ea52\",\"/knowledge-medium/pr-preview/pr-1958/src/bootstrap/resolveWorkspace.js\":\"00e20fac7cc8e073\",\"/knowledge-medium/pr-preview/pr-1958/src/bootstrap/workspaceBootstrap.js\":\"64ba5ea23fca0490\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockComponent.js\":\"49020d5960864ec8\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockCrumbs.js\":\"1ba46ebda3c1bff6\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockEditor.js\":\"2382ccc4195ec6fb\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockLoadingPlaceholder.js\":\"3066a0122f4c1ded\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockProperties.js\":\"69d5f25a65faab82\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockSearchPicker.js\":\"643a1d378032bf6c\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ConfirmBulkDeleteDialog.js\":\"5648d0455204afcc\",\"/knowledge-medium/pr-preview/pr-1958/src/components/DividerHandle.js\":\"715acb0891a9e85f\",\"/knowledge-medium/pr-preview/pr-1958/src/components/DraftEditor.js\":\"6ea8b9ce72d41b99\",\"/knowledge-medium/pr-preview/pr-1958/src/components/GutterPill.js\":\"89054618fbe50283\",\"/knowledge-medium/pr-preview/pr-1958/src/components/Header.js\":\"ff312c12b28fd6fb\",\"/knowledge-medium/pr-preview/pr-1958/src/components/LazyBlockComponent.js\":\"cdb366a53ac5035a\",\"/knowledge-medium/pr-preview/pr-1958/src/components/Login.js\":\"af3817d834244883\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ZoomableSurface.js\":\"a04b5240a7e5f178\",\"/knowledge-medium/pr-preview/pr-1958/src/components/editModeKeepalive.js\":\"85ac46a395178305\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyDisplay/PropertyDisplayScope.js\":\"c3d9a67264d5a093\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"8b59b1240ce3dc56\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/RefPropertyEditor.js\":\"5612273609a7369e\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/RefTargetTypePicker.js\":\"c98ff11b1767e324\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/SelectPropertyEditor.js\":\"ddcf852288670c1c\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/TypesPropertyEditor.js\":\"fe0ffdffe0e54bca\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/defaults.js\":\"1322b3dce10e7bde\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/kernelValuePresets.js\":\"f1e2d12535392f59\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/selectablePresets.js\":\"47354c063ab12c6d\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/typesPropertyUi.js\":\"c7f1b747fa040fc6\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/AddPropertyForm.js\":\"7852999b499af4df\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/PropertyPicker.js\":\"9c321b00345a0507\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/PropertyRow.js\":\"2b49c5c6b4298579\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/Rows.js\":\"82982462256372ad\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/actions.js\":\"37d97b57075bc26b\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/declarationOnly.js\":\"f38465c99ad21167\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/layout.js\":\"b57ca117d256ebde\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/model.js\":\"358a4f7275c924f6\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/shapeUi.js\":\"0041781037131f68\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/shapes.js\":\"d52534269c9038fe\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/usePropertyEditingActivation.js\":\"0309e9ae10f6b169\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/visibility.js\":\"f172052994482e30\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanelSections.js\":\"41f16d5ac1a8de75\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/BlockEmbed.js\":\"c64e3084c111174b\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/BlockLink.js\":\"76bd6b8c98607aa5\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/BlockRef.js\":\"c58519ce044d11f1\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/CompactReferenceLink.js\":\"f4a53e86e13df5c9\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/ReferenceLink.js\":\"6f20693e3f57835c\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/cycleGuard.js\":\"b44127a5a20535e2\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/cycleGuardContext.js\":\"eb808e3d5da48ae6\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/linkInteraction.js\":\"f52f7fcddaa765eb\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/referenceLayout.js\":\"acf72dd1bbacedda\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/useBlockRefAncestors.js\":\"d5571d6630e16311\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/BlockGutter.js\":\"e7a0698fc403cc19\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/BlockInfoDialog.js\":\"fdec62bf18deceb0\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/BlockReadText.js\":\"0f3937cd5e360177\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/BlockTypeBlockRenderer.js\":\"02a914c491261ebf\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/BulletHoverCard.js\":\"243d7c98b5c93788\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/CodeMirrorContentRenderer.js\":\"491f7d741e945f6d\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"5e84bcaaed74f473\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/ColumnResizeHandles.js\":\"0702b28d6d18bde7\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"55b1087d6d9727cc\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/DefaultBlockRenderer.js\":\"46659d9a80ca42ec\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/LayoutRenderer.js\":\"22566f8f180bfc63\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/MarkdownContentRenderer.js\":\"6623180dcd61363b\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/MissingDataRenderer.js\":\"89e67b8ea7f1ed98\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/PanelRenderer.js\":\"2a4aaac97f42cc1d\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/PropertySchemaBlockRenderer.js\":\"962d507665e325e1\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/TopLevelRenderer.js\":\"66f1c757f989508d\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/blockGutterMode.js\":\"688b5d975a077ab1\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/blockTitleText.js\":\"6d8fa93e412902e2\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/fieldCreationKeydown.js\":\"2a73ea723331663c\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/layoutRootContext.js\":\"0ed73e92659c3776\",\"/knowledge-medium/pr-preview/pr-1958/src/components/typeChip/TypeChip.js\":\"dabd63f2975287c9\",\"/knowledge-medium/pr-preview/pr-1958/src/components/typeChip/chipStyle.js\":\"344ca3b3e750c3ef\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/anchored-floating.js\":\"be8317136daa142f\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/button.js\":\"641000d57410e68e\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/card.js\":\"b0bf8f8b0600be59\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/checkbox.js\":\"b7a916c45bfec994\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/collapsible.js\":\"dd0a40c190f4d595\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/command.js\":\"6586d0076e3c9055\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/context-menu.js\":\"2d48e12b9f01fc96\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/dialog.js\":\"273f5c34f6e3c7e0\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/dropdown-menu.js\":\"b05d9918ecd427c7\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/floating-listbox.js\":\"a9caf9c00c9d3256\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/index.js\":\"5f1ebd260295a39c\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/input.js\":\"969ae8e11508762f\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/kbd.js\":\"33cca115a6659a73\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/label.js\":\"f2684f51941a3e6f\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/textarea.js\":\"46a9a38d49392486\",\"/knowledge-medium/pr-preview/pr-1958/src/components/unsavedEditorText.js\":\"9a9645afe6d3d630\",\"/knowledge-medium/pr-preview/pr-1958/src/components/useEditModeYieldKeepalive.js\":\"394e47c1be208169\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/BootFallback.js\":\"6e722c5101a9f5d8\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/FocusedRowLazyMount.js\":\"3273b2d7581060cf\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/LazyViewportMount.js\":\"02e157e58893f571\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/LocalDbCorruptionFallback.js\":\"d4fa57e4cee9ee91\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/error.js\":\"cdc852f586b50aaa\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/lazyMountRegistry.js\":\"f7dd4b4008301365\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/suspense.js\":\"986af32437aeea37\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/CreateWorkspaceDialog.js\":\"4271d6e37206da4c\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/PendingInvitations.js\":\"f4ee4c82b31218c0\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/SyncProgress.js\":\"63dd9893b5b28220\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/UnlockProgress.js\":\"75861d481cf695d4\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/WorkspaceKeyGate.js\":\"ad71373341592e17\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/WorkspaceSettingsDialog.js\":\"03a423acf9d88706\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/WorkspaceSwitcher.js\":\"9305764ac535b42a\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/WorkspaceSyncGate.js\":\"168d06ab65ad2180\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/ConversionFlow.js\":\"9d6aeb9dcfd94930\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/ConversionFlowHost.js\":\"a73d7d69ee69c2c5\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/EncryptionSection.js\":\"a5e7ae497d17c2d7\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/attachmentPrompts.js\":\"2ba06639524ef66a\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/bundleFolderPrompts.js\":\"0eca92fbbd4ea817\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/conversionFlowDeps.js\":\"45cbc6a06351798d\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/conversionFlowStore.js\":\"16a51669efa253fd\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/flowUi.js\":\"ab728764cf1e15bb\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/useConversionRun.js\":\"655544ed758fadf7\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/keyUi.js\":\"ed6514a9672a0e30\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/useCloseOnKeyLoss.js\":\"ca7079bf4b785f27\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/useCloseOnServerE2ee.js\":\"f290e371cad1c39f\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/workspaceUnlocked.js\":\"cdeed642518f1643\",\"/knowledge-medium/pr-preview/pr-1958/src/context/backgroundSubtree.js\":\"015211692b08f904\",\"/knowledge-medium/pr-preview/pr-1958/src/context/block.js\":\"900604a2ed7c58f1\",\"/knowledge-medium/pr-preview/pr-1958/src/context/layoutWsContext.js\":\"a127cf82265084c9\",\"/knowledge-medium/pr-preview/pr-1958/src/context/propertyDisplay.js\":\"9377dd7d69a21cdf\",\"/knowledge-medium/pr-preview/pr-1958/src/context/repo.js\":\"79e04650136a2aa6\",\"/knowledge-medium/pr-preview/pr-1958/src/data/aliasClaim.js\":\"e99e7a5d13062bf1\",\"/knowledge-medium/pr-preview/pr-1958/src/data/aliasSeatNamespace.js\":\"06cb6c3f12d7b80a\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/blockData.js\":\"1c4086d940da6e36\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/blockType.js\":\"58abfaa912fe5041\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/changeScope.js\":\"9d7ef5cfa1144240\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/codecs.js\":\"8e1885e44e4c806c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/derivedData.js\":\"9b84c5b04fba3fc1\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/errors.js\":\"18496caf784db1b3\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/events.js\":\"8346def7fe064691\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/handle.js\":\"018cf47217354315\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/index.js\":\"499d76bde0b0e983\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/mutator.js\":\"d051b83b35afe987\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/processor.js\":\"4f8b048ef1803cf7\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/propertySchema.js\":\"0e17fe864768a2b4\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/query.js\":\"461091683bebf379\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/sameTxProcessor.js\":\"b6d7500665f3af5c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/schema.js\":\"018cf47217354315\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/tx.js\":\"018cf47217354315\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/typedBlockQuery.js\":\"837a814746caf4e3\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/user.js\":\"58ae5972abd81935\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/valuePresetCore.js\":\"8bde94199cc62cc0\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/valuePresets.js\":\"3227619897cc4391\",\"/knowledge-medium/pr-preview/pr-1958/src/data/attachmentCleanerIOVerb.js\":\"14c445eb47714d06\",\"/knowledge-medium/pr-preview/pr-1958/src/data/block.js\":\"745ed861cbf59096\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockCache.js\":\"6b664c031d10dcba\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockId.js\":\"70a8d1a164dc70d7\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockLiveness.js\":\"7b6b544df99c67d4\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockMerge.js\":\"cc11776190754019\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockSchema.js\":\"8bbcb580aa08bce3\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockTypeLookup.js\":\"036cf7f8a442c042\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockTypes.js\":\"86228c6db387bc31\",\"/knowledge-medium/pr-preview/pr-1958/src/data/childrenView.js\":\"7f65c56af9a14696\",\"/knowledge-medium/pr-preview/pr-1958/src/data/clientContext.js\":\"1d78baa8bfa6c983\",\"/knowledge-medium/pr-preview/pr-1958/src/data/dbFileSiblings.js\":\"ed4736ef599fcf0a\",\"/knowledge-medium/pr-preview/pr-1958/src/data/definitionSeeds.js\":\"31ecaef6aaaa7024\",\"/knowledge-medium/pr-preview/pr-1958/src/data/derivedIds.js\":\"7ecdb7beb9c62c90\",\"/knowledge-medium/pr-preview/pr-1958/src/data/drawnSubtree.js\":\"e554a1a1c19b5092\",\"/knowledge-medium/pr-preview/pr-1958/src/data/facetBridge.js\":\"4e1c78735367d93c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/facets.js\":\"1b77081dc00968b4\",\"/knowledge-medium/pr-preview/pr-1958/src/data/globalState.js\":\"1f448518c15d28f3\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/aliasClaimRederiveProcessor.js\":\"626ab6fd4c48bcd1\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/ancestorBatch.js\":\"4a11f8a581e8d487\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/blockTypeTypeifyProcessor.js\":\"61c35bb59ec3c60b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/clientSchema.js\":\"82a077dd6a2d9e83\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/commitPipeline.js\":\"31551dba5d9b23dc\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/devAssertions.js\":\"678b27ae7511b9e1\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/firstSync.js\":\"c02142f9e3eadb2e\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/freshInitialLoad.js\":\"145e8d07770fc1e6\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/graphBackfillClaim.js\":\"42501eb53eeb3039\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/handleStore.js\":\"7b7cd79c1be0888b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/idleMarkerJobs.js\":\"60bb6d64a19da5ff\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/initialDownload.js\":\"2e9b4f0a756ca9c0\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/initializeClientDatabase.js\":\"86610ad4d6716c9f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/jsonCanonical.js\":\"c41823c54f590309\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/kernelInvalidation.js\":\"cbe43a69d2bd41e0\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/kernelProcessors.js\":\"e806ff53fb78c065\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/kernelQueries.js\":\"3d369c2defc84f37\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/mergeTypeMembershipProcessor.js\":\"cbc9f36c3bbe56a7\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/normalizeReferencesProcessor.js\":\"4bf537d5628b4529\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/poolInstrumentation.js\":\"6d0078ff7c79b30f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/processorRunner.js\":\"26c45abfd80be811\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyCellBackfill.js\":\"891c47aa6779d16f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyChildMint.js\":\"a7e6adc9b01cf172\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyChildrenProcessor.js\":\"d069a4c136420f61\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyDefinitionChangeProcessor.js\":\"c4a6ed186a84e343\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyDefinitionSynthesis.js\":\"e1f5e130c707e0d5\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyKeyScan.js\":\"11b4b47edfa9747e\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertySchemaResolution.js\":\"b140f19aac4a711c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyValueEdits.js\":\"266f7fa1485def62\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/raiseProtocol.js\":\"78adfa69fada4ce6\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/readBatch.js\":\"f10b554bf3844489\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/readerCatchUp.js\":\"c5e5672ab25413c3\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/refProjection.js\":\"514e30ca07511d82\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/referenceTargetLookups.js\":\"d21b0987309c1660\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/referenceTargetProcessor.js\":\"3549b92610c573c1\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/replayMerge.js\":\"c430f40691f88ca4\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/sqlBinds.js\":\"815813efd1be29ee\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"5cd50849395de9b2\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/arrivalProcessors.js\":\"88d928641a040384\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/invalidate.js\":\"92e00d656bb38781\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/materialize.js\":\"6a225c303a05c79d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/observer.js\":\"862a1345e821737d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/reconcile.js\":\"4f0fa92777a8da69\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/timingMetrics.js\":\"16ba5f8892e3a82d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/treeQueries.js\":\"deb92c35f9c6f671\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/txEngine.js\":\"fcb5faeec9d63bc0\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/txSnapshots.js\":\"b5326a2c13d8c869\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/typedBlockQuery.js\":\"cfb8ef948dbe959d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/undoManager.js\":\"c57aa0199b0c076c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/invalidation.js\":\"20704e83f41d7a4f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/kernelDataExtension.js\":\"720b1550d93cff2e\",\"/knowledge-medium/pr-preview/pr-1958/src/data/kernelPage.js\":\"ee3849b59544e2ac\",\"/knowledge-medium/pr-preview/pr-1958/src/data/kernelValuePresetCores.js\":\"bf2580ad9f302380\",\"/knowledge-medium/pr-preview/pr-1958/src/data/localDbCorruptionSignal.js\":\"273ab661d2bb2cf1\",\"/knowledge-medium/pr-preview/pr-1958/src/data/localDbStorage.js\":\"7b9368208935a4fb\",\"/knowledge-medium/pr-preview/pr-1958/src/data/localDbVfs.js\":\"e44920fef6c54f99\",\"/knowledge-medium/pr-preview/pr-1958/src/data/localSchema.js\":\"0657908c63133016\",\"/knowledge-medium/pr-preview/pr-1958/src/data/maintenance.js\":\"3a5fe50d1b38946f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/mergeProperties.js\":\"dbbd56b9b4f41da5\",\"/knowledge-medium/pr-preview/pr-1958/src/data/metricsConsoleHook.js\":\"e1e217e584539ee9\",\"/knowledge-medium/pr-preview/pr-1958/src/data/migrationsPage.js\":\"ab777a841947d4ca\",\"/knowledge-medium/pr-preview/pr-1958/src/data/mutators.js\":\"eec05bc7bafb4c74\",\"/knowledge-medium/pr-preview/pr-1958/src/data/orderKey.js\":\"538ee66d27d91b52\",\"/knowledge-medium/pr-preview/pr-1958/src/data/orderKeyPlacement.js\":\"17f73e0b8e28eecb\",\"/knowledge-medium/pr-preview/pr-1958/src/data/outlineSurface.js\":\"bd8a971a8e30b193\",\"/knowledge-medium/pr-preview/pr-1958/src/data/pendingEditorContent.js\":\"9f177291d0f74d7f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/pendingEditorJournal.js\":\"27f834331b160339\",\"/knowledge-medium/pr-preview/pr-1958/src/data/pendingUploadsSql.js\":\"352aa26e62981dc8\",\"/knowledge-medium/pr-preview/pr-1958/src/data/pluginStateExtensions.js\":\"650c3f9e10b266b2\",\"/knowledge-medium/pr-preview/pr-1958/src/data/powerSyncLogger.js\":\"05821ad52ca742c7\",\"/knowledge-medium/pr-preview/pr-1958/src/data/projectorRuntime.js\":\"25788d6ec90b7582\",\"/knowledge-medium/pr-preview/pr-1958/src/data/properties.js\":\"53b23d4f7a899514\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertiesPage.js\":\"8422feafebdaf574\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyChildren.js\":\"b03ec9bd1d93e985\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyDefinitionFanout.js\":\"12439cbb3e9a7174\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyDefinitionMetadata.js\":\"48160d057e8d77f4\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyDefinitionRegistry.js\":\"e24b4cef9b1b68c6\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyDisplayMode.js\":\"d3761a54adbf4957\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyRowCreation.js\":\"3ea9783c8f23fc59\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertySchemaCreation.js\":\"434d7b8a599f00f7\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertySeeds.js\":\"b78e1efb0a04bfd5\",\"/knowledge-medium/pr-preview/pr-1958/src/data/recentsPage.js\":\"8ee11a01a408d31b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/refTargetComparableProperty.js\":\"0323fc85781ca093\",\"/knowledge-medium/pr-preview/pr-1958/src/data/referenceBlock.js\":\"3fc9d67bc51f244c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/rejectedUploads.js\":\"5ad0f7f84cb3fb5b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/releasePowerSyncConnection.js\":\"c73cbc44ed5c47c3\",\"/knowledge-medium/pr-preview/pr-1958/src/data/repo.js\":\"51e7e68a2dcbba2a\",\"/knowledge-medium/pr-preview/pr-1958/src/data/repoProvider.js\":\"f269fd23db2975c6\",\"/knowledge-medium/pr-preview/pr-1958/src/data/rowProperty.js\":\"e52caca435423e61\",\"/knowledge-medium/pr-preview/pr-1958/src/data/searchFilter.js\":\"0fc9ad0d4feaa0aa\",\"/knowledge-medium/pr-preview/pr-1958/src/data/seedIdentityLedger.js\":\"2233062c901d3724\",\"/knowledge-medium/pr-preview/pr-1958/src/data/stateBlocks.js\":\"f3c81d819d4b0dc1\",\"/knowledge-medium/pr-preview/pr-1958/src/data/structuralEditPolicy.js\":\"5eb37d276ec3dae3\",\"/knowledge-medium/pr-preview/pr-1958/src/data/structuralInsert.js\":\"7c3eb13c77e15759\",\"/knowledge-medium/pr-preview/pr-1958/src/data/subtreeDelete.js\":\"d5a8ab18f9ae2191\",\"/knowledge-medium/pr-preview/pr-1958/src/data/syncStreamLock.js\":\"f8cfcb562e226c7e\",\"/knowledge-medium/pr-preview/pr-1958/src/data/syncedTableSqlRecognizer.js\":\"efc11c473573b36a\",\"/knowledge-medium/pr-preview/pr-1958/src/data/syncedTableWriteGuard.js\":\"fbf2289011c3f0d4\",\"/knowledge-medium/pr-preview/pr-1958/src/data/targets.js\":\"32d2dc71c3a98e8b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeColors.js\":\"74ebe18114525bc3\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeDefinitionMetadata.js\":\"5810fd4e7b38e24f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeDefinitionRegistry.js\":\"04ec0b4648488278\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeExtraction.js\":\"286ba2fdb0412ac1\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeInitialValues.js\":\"ec471f8b2335d0dc\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typePropertyGroups.js\":\"ea2c83d6421e25b9\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeSeeds.js\":\"7a29dba2a9b92623\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeTagger.js\":\"758f8db229f7da18\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typedRecords.js\":\"7b7a5302bdc2fa9f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typesPage.js\":\"d320278ac7170f08\",\"/knowledge-medium/pr-preview/pr-1958/src/data/userPrefs.js\":\"790c91f7bb10e5c3\",\"/knowledge-medium/pr-preview/pr-1958/src/data/userSchemasService.js\":\"651d2eebf66893cc\",\"/knowledge-medium/pr-preview/pr-1958/src/data/userTypesService.js\":\"c076fbc5cc0ad6a0\",\"/knowledge-medium/pr-preview/pr-1958/src/data/valuePresetRegistry.js\":\"bc44774953528aa2\",\"/knowledge-medium/pr-preview/pr-1958/src/data/visibleChildren.js\":\"5e3e2c833b656e5e\",\"/knowledge-medium/pr-preview/pr-1958/src/data/workspaceConversion.js\":\"6178aae8d11cef11\",\"/knowledge-medium/pr-preview/pr-1958/src/data/workspaceFirstSync.js\":\"8782ccaa1c9ff242\",\"/knowledge-medium/pr-preview/pr-1958/src/data/workspaceIdNamespace.js\":\"f895032afc7eb0ad\",\"/knowledge-medium/pr-preview/pr-1958/src/data/workspaceSchema.js\":\"65e407a1b47d110e\",\"/knowledge-medium/pr-preview/pr-1958/src/data/workspaces.js\":\"349ba8a3f2bc1641\",\"/knowledge-medium/pr-preview/pr-1958/src/data/writeAheadLog.js\":\"76b86ec6ec294046\",\"/knowledge-medium/pr-preview/pr-1958/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/BlockPasteShellDecorator.js\":\"bd220e33fc9e18e7\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/atTrigger.js\":\"eb4b71f8159c90bb\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/autocomplete.js\":\"1664cca363725b0e\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/codeMirrorExtensions.js\":\"fbbd00eac2cc5b82\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/contentFlush.js\":\"1bad4715252fd741\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/defaultInteractions.js\":\"05c9f5365be18b4f\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/editSettleSignal.js\":\"80b319338a565630\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/insertImage.js\":\"5c6beea92e13705c\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/referenceCompletionRange.js\":\"48ce6f90de0035c1\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/referenceTargetTypes.js\":\"a7c181f0ff3dbe5c\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/syntaxContext.js\":\"0863f902c83f4f24\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/triggerMatch.js\":\"1c100569a25c15e6\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/AppRuntimeProvider.js\":\"9bcab1acc483aa0a\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/BlockFocusShellDecorator.js\":\"bf11cb4da9f395b1\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/ExtensionRenderBoundary.js\":\"1b51359890535e65\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/PanelContentRecovery.js\":\"a6b3dcc0f9ad76fc\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/apiCatalog.js\":\"fa35d3a21ca9a0b6\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/appRuntimeController.js\":\"f3e1f4f917104c09\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/approveExtensionHere.js\":\"3d6ec8d43a0c0433\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/armedCutAppMount.js\":\"a0193fe57aee8fa5\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/batchableKeyedStore.js\":\"56423c81d0d9e8e7\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/blockInteraction.js\":\"8087517d1c9f4166\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/blockSelectionAction.js\":\"ebd56614d31ca4ee\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/buildApprovalRecord.js\":\"591956f9ee8f09b8\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/compileExtensionModule.js\":\"a0788da0d203dd73\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/compiledModuleCache.js\":\"ef98220a99daa8e1\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/continuousGestures.js\":\"6d82576d98a4096f\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/core.js\":\"395af19ffaf7c577\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/defaultRenderers.js\":\"4aa876e7d7f2f886\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/definitionFanoutAppMount.js\":\"37f577abd2f2b25b\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/dialogAppMount.js\":\"ffe1ffe818c071fb\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/dynamicExtensionSeeds.js\":\"a62716a58c65e9a9\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/dynamicExtensions.js\":\"b43f6a14ce80280c\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/exampleExtensions.js\":\"c69dd374590ddfd9\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionApprovalStatus.js\":\"8b25e336a1ea8e77\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionImportPolicy.js\":\"c665e524046ec14d\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionLoadErrorToast.js\":\"a14502353b768659\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionLoadErrors.js\":\"c7d0d3d21644e36d\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionLookup.js\":\"b7aca2e40c81b408\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionToggles.js\":\"646b6f4518aeb291\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionUtilitiesCss.js\":\"a9a064f7520cc7d5\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/kernelPageDeletionGuard.js\":\"7fcc664d6b86c93e\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/liveRuntime.js\":\"0364ec5126a48a5f\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/normalizeExtensionSource.js\":\"f709c7205326eba0\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/openExtensionsSettings.js\":\"b4bd62f67c7c7b03\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/overridesCache.js\":\"ea83908a9c1c9a7b\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/pendingEditorJournalReplay.js\":\"66b5b84b7892ada0\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/pluginIds.js\":\"d24011307bbe23ed\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/processorRejectionToast.js\":\"3517094db67aa0d8\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/runtimeActions.js\":\"dc14e55f2993014c\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/runtimeContext.js\":\"f769e4142aa01346\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/staticAppExtensions.js\":\"19b4c5ce6d5287ed\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/staticDataExtensions.js\":\"e7ca70b33b7a082e\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/toastAppMount.js\":\"1e641fed8faf6cc2\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/transpileExtension.js\":\"1bfb97f57c2fcbf3\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/useOverrides.js\":\"e89239bda6aa0a75\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/useShortcutSurfaceActivations.js\":\"3d4037af14c2289a\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/discoverToggleTree.js\":\"f84848d34c437824\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/facet.js\":\"b7a87174c0f44367\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/resolveAppRuntime.js\":\"c5f2f90602c15b16\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/runtimeEvents.js\":\"a0319f607f65b81a\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/togglable.js\":\"ca9b6ce090561723\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/variantFacet.js\":\"6a0d18e90e3716f1\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/verbFacet.js\":\"c836891ace2a523d\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/block.js\":\"0189d5f9217d371d\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/focusedChild.js\":\"dadfbd3a99cc4a78\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/propertySchemas.js\":\"9c7a5f480fe06194\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/typeRegistry.js\":\"800083cf3102d304\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useAncestorCrumbs.js\":\"e3fa44e0afb24ab8\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useAutocompleteListbox.js\":\"a029fbcf09e5cd72\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useDebouncedSearch.js\":\"e597ffb348f2f153\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useDebouncedValue.js\":\"d4f4e3776d45b0aa\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useFacetValue.js\":\"825a58793821f82b\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useIsFocalRender.js\":\"bdbe158499dca377\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useIsReadOnly.js\":\"a5c594b588ae0eba\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useMaterializeBacklog.js\":\"3ab54456ce60d702\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useMinuteClock.js\":\"84479698595ddd87\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/usePanelLayoutProjection.js\":\"61ecb4fe2349ff29\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/usePendingInvitations.js\":\"7f055d911b99360d\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useRendererRegistry.js\":\"13f099542c18785c\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useRetainedFieldRows.js\":\"f10c1f3549abbdaa\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useWorkspaces.js\":\"ac6a49427d01e254\",\"/knowledge-medium/pr-preview/pr-1958/src/lib/utils.js\":\"2ff78433cd8dcd4c\",\"/knowledge-medium/pr-preview/pr-1958/src/main.js\":\"301439902f0b8502\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/MarkdownImage.js\":\"f41eb82625d97775\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/blockSeparators.js\":\"8e52102303bf6834\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/context.js\":\"61fa23325f2a7228\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/defaultMarkdownExtension.js\":\"3cb41290e6711a63\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/extensions.js\":\"f084e4cbacf15999\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/renderMarkdownHtml.js\":\"6b350a1722285dea\",\"/knowledge-medium/pr-preview/pr-1958/src/minimal-editor.js\":\"15321b775ad928a8\",\"/knowledge-medium/pr-preview/pr-1958/src/paste/armedCut.js\":\"d8939fadb781feac\",\"/knowledge-medium/pr-preview/pr-1958/src/paste/captureMediaVerb.js\":\"5b8c99b386cf0108\",\"/knowledge-medium/pr-preview/pr-1958/src/paste/clipboard.js\":\"d5fb45658eebd52e\",\"/knowledge-medium/pr-preview/pr-1958/src/paste/decision.js\":\"1d3892276d00e6ad\",\"/knowledge-medium/pr-preview/pr-1958/src/paste/operations.js\":\"7e8d09b1e0c66703\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/account-header/AccountHeaderItem.js\":\"ab9d3741ab9fef48\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/account-header/index.js\":\"228353488c91a841\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"3a844f6fa1f9fec3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/askAgent.js\":\"be2d339928410c27\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/askedStore.js\":\"c2af8049d53b902e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"92f426eece00d84c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/chipState.js\":\"149492621d00e023\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/dataExtension.js\":\"d608ed91e98240a0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/index.js\":\"d1b02a3e74872ef1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"c6b372ff5cf498da\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/retryAgent.js\":\"f70ebd8a78cbb013\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/schema.js\":\"b5295752bdbde68b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/AgentTokensDialog.js\":\"ae0c65d93b7b9b20\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/BridgePairingDialog.js\":\"859b86cfee348546\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/addMedia.js\":\"12a8420dab275de4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/backlinks.js\":\"4d1d412fa7ee9c53\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/block.js\":\"5a437fd10e0d6f23\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/context.js\":\"904bcc82f01172fe\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/displayIds.js\":\"800b255a509f2135\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/index.js\":\"b78473a418de80c8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/outline.js\":\"994eb7d554dddde2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/properties.js\":\"646dfbba9d3ac186\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/refs.js\":\"891e974382428c2b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"f6312673d6185d24\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/search.js\":\"22d71746f5e49c95\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/shared.js\":\"e5c6c8a34a033468\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"79a6693795c411d4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/text.js\":\"3b879cebe5fd0066\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentWrites.js\":\"cfb4ac1513a7db28\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/authoringCatalog.js\":\"4386702712bc9674\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/blockRefTargets.js\":\"e275c057968e0a71\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/bridge.js\":\"b48b932552821544\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/bridgeLoop.js\":\"cd9f77b00764fa55\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/changeHistory.js\":\"815d3e4439c86472\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/commands.js\":\"f9ad17d3c92037e8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/commentsCommands.js\":\"b60868e5749c46b3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/dataExtension.js\":\"8cf43707c91ea14a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/dataModelGuide.js\":\"8965fa26a2dfd04d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/dayPropertyInputs.js\":\"16885516c8a2a9b0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/describeRuntime.js\":\"0cb6f3db302df2b0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/extensionLint.js\":\"9b8b787654566c70\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/grainAudit.js\":\"78f89bf88fdb54ad\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/healthCommand.js\":\"437db0abd9d8a36a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/index.js\":\"2b9e4cb528f303ea\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/presetIdentity.js\":\"ec9841eb1b5006cf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"0107ce25be672b24\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/readMedia.js\":\"5a4cd4a873c85eed\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/schema.js\":\"39e0a14b36a9e3cb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/serialization.js\":\"27806b2ce6f5efd3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/targets.js\":\"884fac87fe5ca8fd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/tokens.js\":\"a2f7a9d1ba295859\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/watchEvents.js\":\"79e97c9957bcebbb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/workspaceGuard.js\":\"763fc04dfacd72b7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/writeCommands.js\":\"867a01e76fd0d351\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/AliasCollisionToast.js\":\"aea06a17f951befc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/DuplicateNameBanner.js\":\"cadd3fd1db8e3d75\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/collisionMerge.js\":\"6f1301f607b29dc2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/dataExtension.js\":\"60d647ad0a970629\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/index.js\":\"e10112992b3321d1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/mergeCollisionAction.js\":\"bf16a35c041efee1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/pageStyling.js\":\"b1b0c32cad7ce7a5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/rejectionToast.js\":\"f08aae5d82fd836a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/syncProcessor.js\":\"2c44c186b6ac0a91\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/actions.js\":\"44a5e72efb21b147\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/addComment.js\":\"13b687099345ea1f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/anchor.js\":\"fa8b89004593876f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/anchorState.js\":\"e86b925f8d5dfb43\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/commentCard.js\":\"463c575aea104923\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/commentLinks.js\":\"4a44b5b17dae747f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/commentMoveActions.js\":\"62971de298929936\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/commentTargetPicker.js\":\"608b7cb5880725c9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/confirmThreadDeletion.js\":\"333b36cad03888b3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/container.js\":\"a49cd1dac8080253\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/dataExtension.js\":\"ef4e17fba6c87cfc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/deleteComment.js\":\"a8caa13ed87147c0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/highlights.js\":\"0d68f9ca2d563f95\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/index.js\":\"eee81571294b9390\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/linkedCommentsPill.js\":\"d665d9bfbd6e6ae2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/margin.js\":\"1bf14334f326e817\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/marginAnchorLinks.js\":\"ceb2bc02395b2493\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/marginSchema.js\":\"6ab206261a9c03b5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/newComment.js\":\"4ff1606db44df7b7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/placement.js\":\"c8313e9dd9f0354c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/queries.js\":\"0ed31550bf212ac1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/quotePosition.js\":\"17461e01539fcd24\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/quotedIn.js\":\"573a18b0b1b18d97\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/quotedRange.js\":\"c1608b23428969d7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/rangeRefs.js\":\"ce38cae8e45614aa\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/readHighlights.js\":\"b1d79976118fbbdb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/readSelection.js\":\"7f39e22cfb2d6015\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/readSelectionUi.js\":\"0aac4a11d4d9a3d1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/reanchor.js\":\"d633bc315d687813\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/schema.js\":\"b735f287aed05158\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/scope.js\":\"2bb51625a2910605\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/scopeThreads.js\":\"10e21522d4043e51\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/splitRetarget.js\":\"855177a0ec785023\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/suggestionCard.js\":\"d1b053505d73432c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/suggestions.js\":\"18f31640f00af7e2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/summaries.js\":\"fb4598555b148eea\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/summaryBatch.js\":\"b098fc3fcf206741\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/surface.js\":\"a1ff3a375b45ff3e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/threadNavigation.js\":\"78fee043fa4e4749\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/threads.js\":\"99fbe04ecc4c3258\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/ui.js\":\"fad0560a800f428d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/uiStore.js\":\"4c0852efb8cd035b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/app-intents/appIntents.js\":\"87671c8e29f20058\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/app-intents/index.js\":\"7ea816a6676a2988\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/app-update-prompt/index.js\":\"a69999435f2a723a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/app-update-prompt/status.js\":\"128abc6fdc962008\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"6fe720308b41f8fd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/MediaBlockRenderer.js\":\"3db206d5db4523ce\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/MediaDownLaneReplicator.js\":\"8af38661c0b1c7a7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/MediaUploadReconciler.js\":\"a2b6d324a09eaa25\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/assetDownLane.js\":\"4d69bff424382461\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/assetResolver.js\":\"e299e7020a379506\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/assetUpload.js\":\"101c5f2d6e18c2bd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/attachmentCleanerIO.js\":\"0f9cdb9af6780b35\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/supabaseAuditIO.js\":\"eaaeade8187802b9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/blobStore.js\":\"39f0ba830ea2efe2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/browserMedia.js\":\"60881ad8e8a277cb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/byteStore.js\":\"e67aaaea131e5de2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/cleanerIO.js\":\"d6936dd77aae4a3d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/cleanupAttachments.js\":\"1ab1728a4cf7271f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/dataExtension.js\":\"dc356eda122550c6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/downLane.js\":\"9afff8e28ee6b249\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/index.js\":\"5475412cbd078805\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/insertImageContribution.js\":\"c5a5d76918e12a70\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/laneArming.js\":\"9e01924a8d8cf38e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/laneLock.js\":\"20e0fad10898f031\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/mediaBlock.js\":\"8918b29fed8bb4ce\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/mediaCapture.js\":\"97cda39910baadd2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/mediaLanes.js\":\"cc269d85bb6bfde9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/mediaViewers.js\":\"7d912905575f5f1a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/mediaViewersFacet.js\":\"0024c6c4e32bdacb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/pasteCapture.js\":\"c20bdf1c2ecffe77\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/resolver.js\":\"a99e27b098688231\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/retryUploadsAction.js\":\"36bc03155723097d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/storagePaths.js\":\"dd2828e5b331ebfd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/uploadDrain.js\":\"c3f3e7b73a1d47f4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/uploadLaneStatus.js\":\"d08d77a4df33907e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/uploadReconcile.js\":\"f356f33997990daf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/uploadRecovery.js\":\"47a9945839ef1935\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/uploadStore.js\":\"101212a8fe3b4966\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/useAssetObjectUrl.js\":\"eb3206e5968edcfe\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"cea5d853fda956e2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks-view/BacklinksViewSection.js\":\"24cad601b29ddd56\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks-view/facet.js\":\"68deb409adfc189c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks-view/index.js\":\"7eb21463c8845a72\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks-view/prop.js\":\"6a2f918fa90d9f4d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/BacklinkFilters.js\":\"4ae45f30e1b651f1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"91d6a88eb4c57989\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/BlockEntry.js\":\"9a10fb9313a70131\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/LinkedReferences.js\":\"b7cbd7c7e68f826f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"14fe7586b905c2ba\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/dailyNoteDefaults.js\":\"6f749fb2e21c855f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/dataExtension.js\":\"6a89c7560cd8464c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/edgeExclusions.js\":\"f635d2b8ef105fe6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/filterProperty.js\":\"fba1f01b80365343\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/index.js\":\"db98e3c197d8c35a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"8199bee2e677b628\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/applies.js\":\"318cee53334dc13d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/countQuery.js\":\"d820157af1697c95\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/expansionStore.js\":\"3932d97bc737e5ac\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/index.js\":\"92dff6298e652a3f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"25b7e8a839108812\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/presentationInvalidation.js\":\"46c107e630676632\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/propertyEditorOverride.js\":\"af945f25b90ad9b6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/propertyFilter.js\":\"fd273ab0492c5ab2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/query.js\":\"d900766e50e88f99\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/resolveFilter.js\":\"e6e400bc5fd467cc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/sourceBatch.js\":\"b463ea1f4a16ab79\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/sources.js\":\"03c1e95320a32c98\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/useBacklinks.js\":\"47a4d3c0ba0de291\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"c779c0ebeee76767\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/birthday/BirthdayCelebration.js\":\"1edf26b06bb7ee1c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/birthday/BirthdayOverlay.js\":\"d2d6fac66581be4b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/birthday/gate.js\":\"70fda6f6c7f62a04\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/birthday/index.js\":\"8b5c751be787bfa4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/birthday/wolfTheme.js\":\"78c5188714ee53e3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-drag/BlockDragLayer.js\":\"141dbec872274757\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-drag/dragController.js\":\"c8a24799869ca58f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-drag/dropTarget.js\":\"f9725e49073f3056\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-drag/index.js\":\"b752b5820b715c6b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-drag/projection.js\":\"2370d6027861fd92\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-info/BlockMetaCard.js\":\"1b1e89208b9bd3c4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-info/index.js\":\"21aa0ba780917bb3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/AddTagDialog.js\":\"fc2e08a96883876f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"b7ba3a08bf12ac8f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/TagNameIssueHint.js\":\"23f51ba55b6ab66e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/addTagAction.js\":\"02584f9db97a94dc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/appendTag.js\":\"1b5fd941d4f43695\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/config.js\":\"c8b4dd322e255ed8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/dataExtension.js\":\"5d3e9ae9e9ef0ac0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/index.js\":\"e2c46f4ce1f5754e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/propertyEditorOverride.js\":\"f5fc7b9aac8109e1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/BreadcrumbList.js\":\"19c3a015bbb59e8e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"d99319c703d091af\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/Breadcrumbs.js\":\"983a3623b64377e1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"76ce23fbee25349a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"c9934c331df1a361\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/index.js\":\"70a44780b3153942\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"3f6d8b9835ba4925\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/CharacterCountItem.js\":\"98320b35dc5cc2a0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/ProfilePropertyEditor.js\":\"a6d3b4c3249f4dbc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/actions.js\":\"92efa20fb3e9782a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/blockType.js\":\"8cba1cbceb43df17\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/charCount.js\":\"8272d523182b4718\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/dataExtension.js\":\"57b6405815e4a66c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/index.js\":\"5e43fea37f8f6a95\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/profiles.js\":\"d65f4d1bd14da4bf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/properties.js\":\"1fa6a29d41843678\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/subtree.js\":\"486cd0456105d351\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/textCounts.js\":\"60ad74ab229748a4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/colemak-keybindings/index.js\":\"6ae61de0674e01d2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/CommandPalette.js\":\"a5591cec09af7cfd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/HeaderItem.js\":\"9079be010781ba28\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/context.js\":\"b77783ef8f42226d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/index.js\":\"893ce069700dc1d6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/selection.js\":\"e097cab2a443a566\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/toggleStore.js\":\"6f0d3f4b3f6a2ce9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/useCommandPaletteActions.js\":\"d5085994612e20cf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/ContributorBadges.js\":\"890fc6f63f84f23d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/ProfilePicture.js\":\"a6b56f35f0e34aa7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/author.js\":\"888c6c2cd3026cfa\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/codeMirrorExtensions.js\":\"c928fc6313f5237a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/dataExtension.js\":\"5d74dd78b712258b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/index.js\":\"f476258a498eafe2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/mentionAutocomplete.js\":\"bf671f9851cb8525\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/processor.js\":\"881ad3d09a1ea068\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/profiles.js\":\"3d6bd0b7256fad52\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/queries.js\":\"896e9d8480351bbc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/schema.js\":\"d39537146953182c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/useCommentAuthor.js\":\"c489d5af08ccd625\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"69efebef3d6ea69f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/cursor-follows-scroll/followOrigin.js\":\"622e442cfade352c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/cursor-follows-scroll/index.js\":\"8b167855ea969d3a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"d14e67be8fd8906b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"0f7038ce04afa41a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/CalendarGrid.js\":\"a7c3122853853db6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DailyNotePicker.js\":\"7b505e71484aaa0c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"be99860991864c3c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DateNavDecorator.js\":\"394bff3a36e83c06\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DateScrubOverlay.js\":\"040349506754b36c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DayPropertyControl.js\":\"38c1ed15bc555383\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DayValueReferenceControl.js\":\"2e357765d5cd07ea\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/HeaderItem.js\":\"56cd8132f8ec7d16\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/ReschedulePicker.js\":\"106744cb73ee7305\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/SpreadDatesDialog.js\":\"1d53d151812bea08\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/actions.js\":\"f2abb4388e427fb9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/blockDateAdapter.js\":\"89b13a1d547449bd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/calendar.js\":\"28299dd19d73e85a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dailyNotes.js\":\"a5452d93e7c37f87\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dataExtension.js\":\"c3614aeb084a9f20\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dateScrubActions.js\":\"253d29c8cd4a794d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dateScrubGesture.js\":\"f6700588adc84957\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dateScrubGestureActions.js\":\"0bedc85f292a226b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dateScrubRecognizer.js\":\"9124672659ee39e6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dayProperty.js\":\"3c0c4efae83d0846\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"c97bff8c3e760dc9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/deletionGuard.js\":\"7d2c454c639fe7a4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dueQuery.js\":\"c26c63505e73b5a5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/index.js\":\"bf926449f4123e6d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/landing.js\":\"7dc21ced790b8435\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/localSchema.js\":\"5d6da739748ccfbf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/referenceDateAdapter.js\":\"57159968ee9668d0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/rescheduleAction.js\":\"22ec23b36ffbd3e3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/schema.js\":\"e0ce5dcf29551a0c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/spreadBlockDates.js\":\"3387f37c988405fd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/spreadDatesAction.js\":\"fce90c79c1e289a5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/today.js\":\"b192076c35a7f2ca\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"5cee65ee9d9398f8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"cb0d46665878d7ea\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/audit.js\":\"123ea95b8bf71e0f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/auditAction.js\":\"843f453a3c2415b1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/auditRanges.js\":\"db3ca1dc8c89c98c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/diagnosticsSource.js\":\"f822364fb397f717\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/divergenceScan.js\":\"e1595f56e56e5b29\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/index.js\":\"980182fca1ce9b8d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/propertyChildrenChecks.js\":\"2cc2e54c62cfc67f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/referencesMirror.js\":\"1383d90e82f1c35b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/rowJson.js\":\"ebcade5938bd3b06\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/schedule.js\":\"7a339d8a77998441\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/store.js\":\"0b283a15138a45fb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-maintenance/action.js\":\"95e05f0c4e54ce9e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-maintenance/index.js\":\"2a5ca062d93897df\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-maintenance/plugin.js\":\"c51c3a2c318319a9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"f73d8ef4080bff03\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/actions.js\":\"3cb6780135e3f77e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/changeMarker.js\":\"85a20a81ec62a93a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/diagnostics.js\":\"de03a9740e5cd113\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/fileSystemAccess.js\":\"d65bf4da0df488e4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/filenames.js\":\"a8e96bf806477a74\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/index.js\":\"89d032f73d54c5b3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/mirror.js\":\"b4c95b840be9c889\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/runLock.js\":\"56f93c2a2de3012d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/runtimeHealth.js\":\"f3f252119de968a8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/schedule.js\":\"9bc25c2e76485ff6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/store.js\":\"6592849feee52a09\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/default-themes/index.js\":\"8bbecde358afc8cd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/default-themes/themes.js\":\"e92d32e36cb3e8bf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/diagnostics/facet.js\":\"1a2056696627a437\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/diagnostics/useDiagnostics.js\":\"d032a0b29a1bc57e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extension-prompts/dismissals.js\":\"1c4f8e93049b7183\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extension-prompts/index.js\":\"30e4088da04c0dd4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extension-prompts/status.js\":\"5c7ab17ca0572b25\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extension-prompts/store.js\":\"7a7c0c5fdd586703\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"a37113a7b8f846fb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/ExtensionsSettings.js\":\"5e61cc6fc5938fde\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/actions.js\":\"c1cd106df9e54a2c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/config.js\":\"b7ca99cae829c307\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/dataExtension.js\":\"869ca56f7fb48466\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/effect.js\":\"b9bda46579d46834\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/index.js\":\"c4d550ae4113888b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/propertyEditorOverride.js\":\"c043856dd5aa9ed2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/useToggleTree.js\":\"f19ab2e17003b368\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extract-type/ExtractTypeDialog.js\":\"4ac2f17cb57b2015\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"76f05826741f3f02\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extract-type/PropertyShapePicker.js\":\"ac2853b402aac91b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extract-type/action.js\":\"00acf91b95837149\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extract-type/index.js\":\"a4584039d25ae109\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/FindReplaceDialog.js\":\"951913ca2cafa570\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/HeaderItem.js\":\"6d1a12bf1c480a23\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/dataExtension.js\":\"b9c80e3cf86216f4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/index.js\":\"6a95023cff684037\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/search.js\":\"4c1fa3f1951fe1f5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/toggleStore.js\":\"df9bf14c4c4d0494\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/LocationPropertyEditor.js\":\"f2f19a62ed6f791c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/MapView.js\":\"0e4016c8763b40e4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/blockTypes.js\":\"94d41a339e792e92\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/codeMirrorExtensions.js\":\"d485144ba1eacec1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/createOrFindPlace.js\":\"7d00bf99daa467ec\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/currentLocation.js\":\"06fbbacd1114a0e7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/dataExtension.js\":\"498c22b49f0be774\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/geoContentDecorator.js\":\"1684d8895e775f39\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/googlePlacesClient.js\":\"507873f625c3c860\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/index.js\":\"c8e0456905c8cc02\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/locationsPage.js\":\"c5948efc7aaa4c0b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/mapViewport.js\":\"1e11b3388f8c0887\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/pickCurrentLocation.js\":\"88be137694a6ed24\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/placeAutocomplete.js\":\"0724edc81ce62605\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/placeNameCollision.js\":\"ac4b580d27da480b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/properties.js\":\"5dc219ef65776e17\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/propertyEditorOverrides.js\":\"cdc8197c8ad74d58\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/query.js\":\"f9c74742cc9b8433\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/usePlaceSearch.js\":\"9eb3c1f850c04fa5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"0be40009b94bedb2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"bd2132e6749db123\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"e9c0e533c2f04be5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/config.js\":\"f33977a2bcfcf270\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/dataExtension.js\":\"4112d509db6acaa0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/facet.js\":\"13e07afda557afa9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/grouping.js\":\"f9ddf336af159e37\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/index.js\":\"69a723680bb4d74d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"8eea7108afb2cc2e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/query.js\":\"66f1e123f85dc42c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/resolveConfig.js\":\"42d814ac018a5a9a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"f1d284c00d7cfb7f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"18711bad424fc2dc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/HtmlDocumentContent.js\":\"784cb105f2203e96\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/HtmlFrame.js\":\"76d85c4930843b17\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/actions.js\":\"4aac863bb46b5ec4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/blockType.js\":\"770cba2d9f866b0c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/confirmRunScripts.js\":\"2f94feffc10fd9e1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/dataExtension.js\":\"4ec84dc50618963d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/frameAnnotations.js\":\"37238dd8d8a7d1de\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/frameDocument.js\":\"d0b8a73feab5d4f3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/frameTheme.js\":\"ba52e16e4ceb60f7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/index.js\":\"1febc4214e7e3fdf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/scriptConsent.js\":\"e289fa829a495930\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/sourceMap.js\":\"19f8138f3ed48bd4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/useDocumentScripts.js\":\"d67eccc7b9a29096\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/index.js\":\"bfb2a008add17934\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/record.js\":\"270bfccad56864a6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/recordStore.js\":\"bcf2ac4de3a15b7d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/responsiveness.js\":\"b21526d0217e8a04\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/schedule.js\":\"ac10e8e50e9fd94a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/sessionContext.js\":\"18f5335bb4c00c33\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"934b8325b7349586\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"3b6948ac4c3cf8ca\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/actions.js\":\"65a9de52c6e0f16c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/config.js\":\"8064c0e5ae89c873\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/dataExtension.js\":\"f46372067989b69d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/effect.js\":\"8bf884ca61b4858d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/index.js\":\"1b8c913874e8afa2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/keyCapture.js\":\"b8dcd252688f667a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/overrideStore.js\":\"a39fddca96c05e52\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"55df5647d53b972a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/HeaderItem.js\":\"6f4b4bc27c9e779a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/LeftSidebar.js\":\"4f641cc741dbdddc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/actions.js\":\"0f6329a0fb8d9824\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/facet.js\":\"fa8677bac94b5f1f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/index.js\":\"6487840e262926c5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/shortcuts.js\":\"e4535ac04d776b3f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/toggleStore.js\":\"23bcc7a638041a7f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/merge-blocks/MergePicker.js\":\"3aede321220a21d6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/merge-blocks/index.js\":\"8474ef0aab89d71b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/merge-blocks/mergeAction.js\":\"870d41243cbbc198\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/merge-blocks/strategy.js\":\"6ad2a78c10dea4b0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-bottom-nav/Button.js\":\"c4a2bdc794142525\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"61014c0ff62eac1a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-bottom-nav/defaultItems.js\":\"289875ef86afaf94\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-bottom-nav/facet.js\":\"f2206eada566b272\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-bottom-nav/index.js\":\"ff09b65a8680c775\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"ba24a74550455cbd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-keyboard-toolbar/actions.js\":\"80e53d91ec4d12c1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"781cb1e4f7c4d40e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-keyboard-toolbar/facet.js\":\"7d4927cdc77e3b87\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-keyboard-toolbar/index.js\":\"f5585a8c84e438ea\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/MoveDestinationPicker.js\":\"4491a80b1837f655\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/blockSubtreeMembership.js\":\"937b0476324f58fe\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/contextMenuItem.js\":\"d3cb240ea8e8f55e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/index.js\":\"ea65a3045d36c1ad\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/moveAction.js\":\"8ab0001a458168ec\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/moveBlocks.js\":\"9ca27a8dc23c6d9e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/selectionAfterMove.js\":\"89eda5535f26cbd4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/TutorialBanner.js\":\"a3fc10a48f974c0c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/action.js\":\"6be9982d465b2f49\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/bannerDismissal.js\":\"093a927c7de26a12\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/documents/cheatSheet.js\":\"3027f6e5631cc560\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/index.js\":\"ce63399b861df0ba\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/keys.js\":\"49f20ee18d2f7392\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/landing.js\":\"84724132d882dc70\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/outline.js\":\"f8a3899082a15a53\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/seed.js\":\"e6d5fcfd35eb22fc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/PerfTrendDialog.js\":\"b55ba2f959e2943c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/analyze.js\":\"a1c9d69cb4e871e3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/diagnosticsSource.js\":\"fb20050bb1d72a3f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/index.js\":\"43fadc22527f4585\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/load.js\":\"a2107106c13a2f41\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/monitorRun.js\":\"48b1ba55a0520187\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/schedule.js\":\"f16569844bb746be\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/series.js\":\"6aa31a5850d94b27\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/store.js\":\"ee3b8b3e704fa382\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/trendAction.js\":\"0a3b45170bed2221\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/verdict.js\":\"6126833836deb591\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/plain-outliner/clickToEditAction.js\":\"bfc3cfd7903117da\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/plain-outliner/index.js\":\"d234d1b470066a16\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/plain-outliner/interactions.js\":\"704a3d11004337c3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"c3970b4bed8a4d27\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/MigrationGate.js\":\"122888064c48c529\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/MigrationGateDialog.js\":\"eb773dc88ac48acd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/action.js\":\"f0a54d3d608f2d1b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/index.js\":\"ceba3375b8d0bf61\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/localRunMessage.js\":\"219d4bbf95d51d80\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/plugin.js\":\"113cd6c7540d906c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/progressReport.js\":\"9f8502dd965ad7bd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/sweepProgress.js\":\"d318eff58079a78e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/FieldRowRenderer.js\":\"1e195af21cc91ff4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/ValueRowRenderer.js\":\"90b8eb766622c127\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/actions.js\":\"470166ced1adad4f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/autocomplete.js\":\"0471609eb64ac4fd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/fieldRow.js\":\"a91c4148581c8ff6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/index.js\":\"c1a18979d68cff26\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/referenceWarning.js\":\"68cbb6927d16a749\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/valueAutocomplete.js\":\"da1fcdc765c35dce\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/valueSchema.js\":\"a20f42b982777b03\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/HeaderItem.js\":\"91836f0ae7115f4a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/QuickFind.js\":\"2b05ef72697c10e6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/index.js\":\"1c6f33324940a3c1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/recents.js\":\"f6a0c407564903f9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/resultItems.js\":\"06b2446482d2702e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/selection.js\":\"e7abdde2c5b7abe8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/toggleStore.js\":\"89042d2203e751ed\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/recents/HeaderItem.js\":\"29fb9a8929a8b838\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/recents/RecentsPageBlockRenderer.js\":\"69cc64581006c3ec\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/recents/grouping.js\":\"05472b0df4008a96\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/recents/index.js\":\"90ee0929c5c916dd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/recents/target.js\":\"5f34c6c306b35281\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/codeMirrorExtensions.js\":\"76711a4c245a309a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/contentPrefill.js\":\"2680295022491ddf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/dataExtension.js\":\"32c3fabbfa7effa0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/index.js\":\"708ffb34b317090b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"138ac51c0aad8ac7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/invalidation.js\":\"23971792c3c90dc9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/localSchema.js\":\"97eb8edac4ce9689\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/blockrefs/index.js\":\"54f7c2445909776c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"2de261ae4d9db0da\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/index.js\":\"235c8f43a5f5d985\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/referenceNode.js\":\"67f9d51a64615bb8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/remark-reference-occurrences.js\":\"9d56e77c47be2eeb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"b137d550f9547429\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/wikilinks/index.js\":\"60db6765393fa670\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"d0bbf7db6c4a2f6e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"8f4f8d38d412df6d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/mergeRetargetProcessor.js\":\"888327643d42d247\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/parseFence.js\":\"d1b1a69b71149ac6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/referenceParser.js\":\"3b571101ab6509c2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/referenceProjection.js\":\"a6d5e68cb5335b12\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/referencesProcessor.js\":\"73aa480b17c72d34\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/renameProcessor.js\":\"27081698b48b05b7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/spanReplacement.js\":\"5e5bd85b78cd4976\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/rich-paste/htmlToOutline.js\":\"49fa94f94c70a71f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/rich-paste/index.js\":\"ab85ebfc12e7a1b8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/rich-paste/normalizeClipboardDom.js\":\"0c24dc75051beaba\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/rich-paste/pasteDecision.js\":\"ce04d0f9e93b4feb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/action.js\":\"fff8ac31e0cf9ce5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/blockIds.js\":\"d177c5e06190cbd0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/content.js\":\"6234acf15fbdfcd3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/effect.js\":\"6ffafa3b81379b21\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/ids.js\":\"0ef43595c5f78ad0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/import.js\":\"c50a504f14eb64fe\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/index.js\":\"0463af800c4599d3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/plan.js\":\"29f31bd8fe7c6c83\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/plugin.js\":\"4c469b9d247c2c1a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/promotion.js\":\"ba4a2b2165c96312\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/properties.js\":\"b6c673e649192989\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/references.js\":\"219e6a6a88bc4590\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/report.js\":\"28fb7fc7ce9298d8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/roamMemo.js\":\"aad5274d4079c48f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/runtime.js\":\"dd4569fd5d5982dd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/schemaReconciliation.js\":\"20b6eeecf5e94506\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/srsMarkers.js\":\"d24813fe60f16fb4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/todo.js\":\"335883e2fcc35648\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/typeCandidates.js\":\"775925420f09d27e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/types.js\":\"42d668f92fa304ec\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/search-health/index.js\":\"402d0705e278bc76\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/search-health/store.js\":\"f2b60f955d8bbc51\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/HeaderItem.js\":\"2534fc20289d99fe\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"264a6934b694782f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/index.js\":\"d614d63558766dcb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/model.js\":\"92539c992a1c352b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/toggleStore.js\":\"9e1473211f7c5d80\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/useKeyInspector.js\":\"aa7a9f39202f0d8e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"b060e8b4f8097676\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/ShellDecorator.js\":\"81c073e4ecd0479d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/actions.js\":\"8822547c32455dc5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/exclusionsFacet.js\":\"a819ac3622bc0275\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/index.js\":\"e4a91995bc07eb66\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/shell.js\":\"1dfa56ca527b61fc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/surface.js\":\"bd66459f6cc9b125\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/walker.js\":\"5ae6bb8397a8518d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/RescheduleToast.js\":\"be2b3fc873ec5f50\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/dataExtension.js\":\"fc9b42e90ce45907\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/index.js\":\"2d1347216537de4e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/indicator.js\":\"91df11b74a84dbd8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/moveSrsState.js\":\"dc26f0c503df32ce\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"22c1ffab2d9c3745\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/scheduler.js\":\"64ce46ae611fd07a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/schema.js\":\"8d3a76913bfff72c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"613a6db3f6eea33a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/srsClipboard.js\":\"2dc56d2c8528a9ac\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"3f95a31fcd797d29\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/DailyNoteReviewHint.js\":\"a979168a4cc05518\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/DeckPicker.js\":\"b74530307003f543\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/ReviewControls.js\":\"3e390e8425231116\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/ReviewDeckRenderer.js\":\"e17d524207e82622\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/ReviewSession.js\":\"294f49b6e8d1bc54\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/actions.js\":\"e39405f762e110b7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/archive.js\":\"11efbdf8edb42f8f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/dataExtension.js\":\"0c0a044bc5592b7b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/deck.js\":\"8dd0c95bebc1f7aa\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/dueQuery.js\":\"b8de7d6357664015\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/gradeDecision.js\":\"ec53a4edbe41f36f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/index.js\":\"325bdf8a115c26a0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/keyHints.js\":\"bfe50b4dafa99aef\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/reviewCardLayout.js\":\"3647b0a650af97af\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/reviewProgress.js\":\"003c98b602e0964f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/schema.js\":\"e02ee598d85dce00\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/useDueCards.js\":\"d840095919b6ac81\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/startup-metrics/index.js\":\"a64783fc560292b0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/startup-metrics/record.js\":\"c42bfd9c5e735cf1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/storage-persistence/index.js\":\"94adf32b1795f692\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/storage-persistence/persistenceStatus.js\":\"fe4f84a8e1807047\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/storage-persistence/requestAction.js\":\"62a41c5fee694a52\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/supertags/TypeChipsDecorator.js\":\"1ef14764159d3c7f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/supertags/codeMirrorExtensions.js\":\"162a24dcfc8b3085\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/supertags/index.js\":\"d9a462ba3f144be7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/supertags/typeAutocomplete.js\":\"8282c0bd45f2b786\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"33567853b4264bcb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/actions.js\":\"cd72e90848128bae\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/anchor.js\":\"1a23596109b13676\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/events.js\":\"ee582e3651210418\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/gestureActions.js\":\"d37d05c4d938ea0a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/index.js\":\"a8125cc144409beb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"0f823e1fe5461e7a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/sync-metrics/collect.js\":\"616e18a583ce97be\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/sync-metrics/index.js\":\"0c73c04e0582e52d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/sync-metrics/record.js\":\"87e63c052c8d01be\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/RejectionDialog.js\":\"2426fd740be87afc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/SystemStatusHeaderItem.js\":\"c92ff1ddfb71981a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/index.js\":\"b511eb55be266136\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/model.js\":\"2ef700fd1192ad94\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/queueCounts.js\":\"c29adbcfcecf802b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/rejectedHelpers.js\":\"f0a7624481271c73\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/rematerializeAction.js\":\"47a791eed8a296d9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/useHysteresis.js\":\"aafec07d360e3490\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/ColumnHeaders.js\":\"536aa00bd6558f8c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/QueryUi.js\":\"2888675d1cfea87a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/TableLayout.js\":\"ecb56bb038485be6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/actions.js\":\"7ace59adea290995\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/cellEdits.js\":\"d8ab46a8fa73ef7e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/childrenViews.js\":\"9115f5e04d0d1a97\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/columns.js\":\"801aadf79fa8f531\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/controller.js\":\"9f4a4e510a9eb397\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/convert.js\":\"78823dcb6f6e2029\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/dataExtension.js\":\"4ea3eb5f5684a0c5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/index.js\":\"b2049ce4bef4a380\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/keys.js\":\"bef00690322550df\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/model.js\":\"1f39415a00cdc94b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/QueryText.js\":\"9254517ba95850ac\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/backfill.js\":\"5ab10931ac61bbd2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/completion.js\":\"23ba16c49a99d46a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/format.js\":\"b11ee0b623f7322d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/parse.js\":\"8b285d766a73c3b3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/queryValue.js\":\"c251e62827e20bf2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/registrations.js\":\"55944a98c493302f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/source.js\":\"614501e15ab067bf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/registry.js\":\"45857506bd023a9d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/rowGutter.js\":\"269779c213cb5717\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/rowVerbs.js\":\"22ed5df7fe9cbed3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/schema.js\":\"8536f9c094498c85\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/sort.js\":\"e246c4c2c5060a48\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/theme-toggle/effect.js\":\"d1c4d58f6df794cc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/theme-toggle/index.js\":\"a0e007dde229bab3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/theme-toggle/theme.js\":\"445fc36bb98f1495\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/todo/actions.js\":\"3407b2713dfb2e95\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/todo/dataExtension.js\":\"3477ef29f64b935c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/todo/index.js\":\"38665b92f37ba981\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/todo/schema.js\":\"b1fea8df1322807a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/TouchSelectionLayer.js\":\"83e898590cf4260c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/actions.js\":\"daacfaddd0a64441\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/defaultItems.js\":\"eae1150f5238a5eb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/facet.js\":\"2fdcc2afd2366a22\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/holdRecognizer.js\":\"e356a9192a3077a0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/index.js\":\"fdd5ab6d25217b39\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/update-indicator/UpdateIndicator.js\":\"18d5fd457d98287a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/update-indicator/index.js\":\"86704429eb3caf87\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/update-indicator/loadTimes.js\":\"e644200f38269614\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/VideoNotesRenderer.js\":\"d5c31ef58217b09c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/VideoPlayerRenderer.js\":\"c5ae0b27eebc3275\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/VideoTimeStamp.js\":\"636a7eb9d0804b8c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/actions.js\":\"214a6727a038a8f1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/index.js\":\"402c3e6fde1ff151\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/markdown.js\":\"0c460bc1b4139634\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/notes.js\":\"d1f95c512b71de9a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/registry.js\":\"04e7ff0e5f39f50d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/remark-timestamps.js\":\"0d7c85af3faf16c8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/view.js\":\"53f4800668cb0413\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-link-hints/LinkHints.js\":\"3db5e3d0239c41cd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-link-hints/index.js\":\"90c7c8042d130a11\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-link-hints/model.js\":\"4b1395ad2932a215\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-link-hints/settings.js\":\"e552a94cc784a32f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-normal-mode/actions.js\":\"3830d8d9c537eb37\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-normal-mode/index.js\":\"46a8db8d5a9882b1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-normal-mode/interactions.js\":\"a63f753c5cdac888\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/workspace-header/index.js\":\"149497883f7ea537\",\"/knowledge-medium/pr-preview/pr-1958/src/registerServiceWorker.js\":\"dce392701e193faf\",\"/knowledge-medium/pr-preview/pr-1958/src/requestPersistentStorage.js\":\"92481fc0f48edd56\",\"/knowledge-medium/pr-preview/pr-1958/src/services/authRequestDeadline.js\":\"cf1881e79447f21d\",\"/knowledge-medium/pr-preview/pr-1958/src/services/authStorage.js\":\"86d5c6f12e4b73d8\",\"/knowledge-medium/pr-preview/pr-1958/src/services/powersync.js\":\"f1fb89cdb66e6486\",\"/knowledge-medium/pr-preview/pr-1958/src/services/supabase.js\":\"86f8ac43a5b9304b\",\"/knowledge-medium/pr-preview/pr-1958/src/services/uploadErrorClassifier.js\":\"310e04d3cbaba793\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/ActiveContexts.js\":\"ee383ef1600d4bc8\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/HotkeyReconciler.js\":\"cc06aab990fb89e6\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/WipeLocalDataDialog.js\":\"a1a7e33d00abf8b0\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/actionDispatch.js\":\"2c6485c5a0b0b4f1\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/actionKeyHints.js\":\"f9c48c211af12399\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/actionRefItems.js\":\"0e4713a21c55aed2\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/applyKeybindingOverrides.js\":\"9950e1165e9d75f6\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/blockActions.js\":\"e7c68bed23417d07\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/blockMergeGesture.js\":\"9b5f338ca34cfd45\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/canonicalizeChord.js\":\"67f878c961c49cf7\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/defaultContexts.js\":\"5e587e92f08e9714\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/defaultShortcuts.js\":\"0f3f84dd59f8d423\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/effectiveActions.js\":\"a807d0399b7cda96\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/formatChord.js\":\"0dca6e92b0ea69a1\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/gestureAction.js\":\"8f7721dd0afc0f41\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/gestureBinding.js\":\"f143d07748034367\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/holdRegistry.js\":\"8b4a12d61b069569\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/keybindingConflicts.js\":\"b46041e098a9769a\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/keybindingOverrides.js\":\"a438aea11bfd36b5\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/pointerAction.js\":\"47b8620ed4a8271a\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/resolve.js\":\"48854088cad3a92a\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/runAction.js\":\"74245789e66810c2\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/sequenceMatcher.js\":\"9e371cd6baa81880\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/types.js\":\"a8caf394b3f4713f\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/useActionContext.js\":\"a6c69f151dd7175f\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/useActionDiscovery.js\":\"719929474652d00e\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/utils.js\":\"80fd54cddf34e6e5\",\"/knowledge-medium/pr-preview/pr-1958/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1958/src/sw/bootStore.js\":\"24fc15cc8fdee3ce\",\"/knowledge-medium/pr-preview/pr-1958/src/sw/previewDatabases.js\":\"574c815ab69639e0\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/byteTransform.js\":\"a6fc8435ec73d7ab\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/attachmentCleaner.js\":\"1543201f3250ac03\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/attachmentParts.js\":\"1a27ee860ba36ebc\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/bundleParts.js\":\"58193e6c87b78551\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/bundleRecord.js\":\"3c2fe372b663a074\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/manifest.js\":\"5818e4ed4ccd5c86\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/takeBundle.js\":\"084a0692a75c11db\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/verifyBundle.js\":\"5f216146451e81c3\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/cleaningStage.js\":\"73f3cd6de513e82f\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/conversionKey.js\":\"367edbc9b79a72a0\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/conversionServer.js\":\"c7c46e1154cd5174\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/flip.js\":\"e2fa3ae0783b4243\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/flipAttempts.js\":\"04bceb9357f94b11\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/pages.js\":\"28c62b5ac0a7f98d\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/preflight.js\":\"e3e1a675a9f37906\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/reseal.js\":\"f329e32f3ed583fc\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/runConversion.js\":\"a7d6476267ae34d1\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/runLock.js\":\"513c59243116b2bf\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/sealing.js\":\"ebf61042c072e6b8\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/sealingStage.js\":\"c301ba2fe0f70e95\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/stage.js\":\"2d942ecf3fcdbb87\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/verifyReseal.js\":\"93886ac0d9e5b9b3\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/aad.js\":\"9946e0423236bb1e\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/aead.js\":\"5ce945ada9e5ccbd\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/base32.js\":\"7b530c56851728f9\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/base64url.js\":\"5dd0d425f8388e29\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/binaryEnvelope.js\":\"cff9a093cd4c50fe\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/byteAead.js\":\"bdbb8a8d9a01cef2\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/canary.js\":\"4bc1ec77727dbb46\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/contentHash.js\":\"9312c6e3941e2476\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/contentKey.js\":\"94225512859d4451\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/derivedIdNamespace.js\":\"bfacb49e9d35add1\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/envelope.js\":\"7c1398bcf4f5276c\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/hex.js\":\"b61a1bd6d8925577\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/sha256Hex.js\":\"f22455d2d4bda7ad\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/workspaceKey.js\":\"f14f633ee0b4d6da\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/conversionState.js\":\"ce1f6ca91b65fd55\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/flows/createEncryptedWorkspace.js\":\"d07aeb30f262dfd5\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/flows/pastedKey.js\":\"20b5c4128fc2251b\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"8a60088c69a5d709\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/flows/upgradeWorkspacePin.js\":\"25a2938aef274170\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/keyStore.js\":\"a3f9aa108991afcc\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/mintWorkspaceKey.js\":\"cc47e17367013190\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/modePin.js\":\"2310ebe4d7049123\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/openWorkspaceKeys.js\":\"2eb21c67c6124b23\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/resolveWorkspaceEntry.js\":\"b2a5c67a45e684c8\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/resolver.js\":\"a15e6b46e97ceff9\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/workspaceAccess.js\":\"2d8261c2080e341f\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/transform.js\":\"b380c2fc0799ccef\",\"/knowledge-medium/pr-preview/pr-1958/src/themeBootDefaults.js\":\"8c4834d0aa039322\",\"/knowledge-medium/pr-preview/pr-1958/src/types.js\":\"0fd4ecf9d27f8314\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/ClientLocalSettings.js\":\"d6661c1d7a378da1\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/abortableSleep.js\":\"b613761454823eb5\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/array.js\":\"39d729f186bb3c23\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/backlinkAutocomplete.js\":\"a48d9d7be8c601ff\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/blockCrumbs.js\":\"33fc8cdbaee7a270\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/blockrefAutocomplete.js\":\"63e0bf78891a1ac0\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/cadencedIdleJob.js\":\"bbb0344817a09fe6\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/callbackSet.js\":\"f9f20a2edb8ea325\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/clientId.js\":\"f3db605ca8378a61\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/codemirror.js\":\"5e6730d0e95b2aae\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/codemirrorCompletion.js\":\"846903eb3b3503fd\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/copy.js\":\"389a10a180efab45\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/dailyPage.js\":\"5cd3fae2473653dc\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/dbForensics.js\":\"24d0f81ffd8ffc56\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/dbForensicsHooks.js\":\"8f5d1892aff6d989\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/deleteBlockThroughUi.js\":\"70eae071ebf07a00\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/dialogs.js\":\"13a566e85a5647cb\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/dom.js\":\"b98aa02017880a77\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/downloadBlob.js\":\"9005b9dac562c508\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/drawnWalk.js\":\"ae349b4b63f43952\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/exportSqliteDb.js\":\"b06583b51eec56cd\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/fileSystemAccess.js\":\"143fb61b8b201988\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/flipSlide.js\":\"b3033f306069c2aa\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/fnv1a.js\":\"b26db1b5ed81d414\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/formatBytes.js\":\"0e08bec6fe662b7c\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/fuzzyRank.js\":\"362008c864e5eaa8\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/idbKeyedStore.js\":\"7dcc36a2e58adcbe\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/idleCallbackPolyfill.js\":\"88e32c9a28fd3e49\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/keyboardAwareScroll.js\":\"f8262bb70884b917\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/keyboardViewport.js\":\"21e653c2fb70f928\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/lastWorkspace.js\":\"6064044686497721\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/layoutColumns.js\":\"ade638684a897051\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/layoutSessionDom.js\":\"9f59661b33980143\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/layoutSessionId.js\":\"c84ee6c97af4c466\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/linkClickGestures.js\":\"96c1a21b4d157a5e\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/linkTargetAutocomplete.js\":\"0af416bbf691e20b\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/localDbCorruption.js\":\"bdecda54dd910bd1\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/localDbRecovery.js\":\"2b8a3121c6dd616f\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/markdownParser.js\":\"dde1dba6516e62ee\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/memoize.js\":\"a630eb5816e8932f\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/nameFieldCommit.js\":\"0809b437dc4c65f8\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/nameList.js\":\"612e6909b41382a8\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/navigation.js\":\"11f3b7fdb1a8a226\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/omnilinerNamespace.js\":\"e8f930025aa5bc56\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/opfsPageScan.js\":\"54451bda37b2ac95\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelClearance.js\":\"c652c1bd8bf4776f\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelHistory.js\":\"c61b1d22dbf7bdd9\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelLanes.js\":\"5c75b5f9cfe5b2a9\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelLayoutProjection.js\":\"31d742c071783617\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelScrollAnchor.js\":\"ec23c4cd6a83986b\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelUrlFlags.js\":\"78d18b869a034d8e\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/platform.js\":\"20b8635b4288142a\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/pluralize.js\":\"ae16172e98befd7c\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/propertyCreation.js\":\"8e55bd7337d39b33\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/propertyNavigation.js\":\"1fc9c9f043ca0ddd\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/propertyValueContext.js\":\"7337729dd44399fe\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/react.js\":\"c9279bf0bc4ba511\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/relativeDate.js\":\"21fa289eb15ced4b\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/relativeTime.js\":\"d72cb0a3b41174e1\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/renderScope.js\":\"487a44fdbe0b9e07\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/resolvedThenable.js\":\"8db85a5d3d714762\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/routing.js\":\"8dcfea1bcd6423d5\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/safeMode.js\":\"d513b402b10651b8\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/scheduleIdle.js\":\"28024a39faac7ba8\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/screenWakeLock.js\":\"3d8a42eebdf03154\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/selection.js\":\"9d7190566e222c22\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/softKeyboardGrab.js\":\"c35a27791b22b332\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/startupTimeline.js\":\"a2cb54b451ece562\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/state.js\":\"2d6d873c48e03bdc\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/string.js\":\"fc0dd926e8b3e9ca\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/surfaceZoom.js\":\"3dc735d79d91beb5\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/time.js\":\"32f2dab2b28f3142\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/toast.js\":\"74e284d205d25bff\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/toggleStore.js\":\"058cd666dc57d0d7\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/untilStopped.js\":\"14a47cfdfdfbb243\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/userActivity.js\":\"6890a3368bb3e262\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/viewTransition.js\":\"821a092146ad5095\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/viewport.js\":\"0f2c0319d4f762af\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/webLock.js\":\"234019b9752571c7\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/workspaceRecovery.js\":\"f1856ce04fb02f1b\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/workspaceSnapshotStore.js\":\"47b69b86ef93aa5a\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-compiler-runtime.js\":\"1aaa8bef205b28cc\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-client.js\":\"f29eb27e8c75836c\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-server-edge.js\":\"011e981f47f30d4d\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-server.js\":\"179879a862278dd0\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-static-edge.js\":\"6c57fbef58b7b358\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-static.js\":\"0d59b4c828212953\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-test-utils.js\":\"820c35c0630f7e53\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom.js\":\"b8669aa3bc9b1bc9\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-jsx-runtime.js\":\"a27f62a5378171b3\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react.js\":\"d5236610469d441e\",\"/knowledge-medium/pr-preview/pr-1958/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1958/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1958/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

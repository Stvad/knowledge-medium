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
		buildId: "037f0358fa17-8809a9b3",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1958/\":\"415c7c907b7a0876\",\"/knowledge-medium/pr-preview/pr-1958/index.html\":\"415c7c907b7a0876\",\"/knowledge-medium/pr-preview/pr-1958/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1958/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1958/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1958/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1958/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1958/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1958/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1958/assets/FacadeVFS-UwZh8zew.js\":\"d92684be937f0e42\",\"/knowledge-medium/pr-preview/pr-1958/assets/OPFSCoopSyncVFS-DUeRBrbS.js\":\"ceb0067849ec6ec1\",\"/knowledge-medium/pr-preview/pr-1958/assets/OPFSWriteAheadVFS-Cx69tnRB.js\":\"d4c24beecafcc1a1\",\"/knowledge-medium/pr-preview/pr-1958/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1958/assets/wa-sqlite-D-8vRHkg.js\":\"9fabb1fc448e5058\",\"/knowledge-medium/pr-preview/pr-1958/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1958/assets/wa-sqlite-async-C-nxh3sK.js\":\"481d93debbcc2f1f\",\"/knowledge-medium/pr-preview/pr-1958/assets/worker-D0Z5f4q7.js\":\"0bb11688a3a5b1b1\",\"/knowledge-medium/pr-preview/pr-1958/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1958/chunks/app-uS6bU-ej.js\":\"b58c1a1f092528a0\",\"/knowledge-medium/pr-preview/pr-1958/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1958/index.js\":\"0f7f6a443c493b7d\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1958/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1958/assets/AccessHandlePoolVFS-CtHWMZq2.js\":\"bcb2b923d5e3b318\",\"/knowledge-medium/pr-preview/pr-1958/assets/IDBBatchAtomicVFS-BQkxPUK_.js\":\"64b3d21fedf19583\",\"/knowledge-medium/pr-preview/pr-1958/assets/MemoryVFS-CW5gxdTe.js\":\"87523a0ae95fb2f1\",\"/knowledge-medium/pr-preview/pr-1958/assets/SimpleOpfsFileSystem-Dlt_uD-H.js\":\"57df764a97513d0a\",\"/knowledge-medium/pr-preview/pr-1958/assets/mc-wa-sqlite-BFllqXaK.js\":\"6b2a9119cb1c4f83\",\"/knowledge-medium/pr-preview/pr-1958/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1958/assets/mc-wa-sqlite-async-DIKGx6B9.js\":\"a9a9680045c1d77e\",\"/knowledge-medium/pr-preview/pr-1958/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1958/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1958/chunks/AccessHandlePoolVFS-BDNOV6fv.js\":\"f38d62ef7a8b7770\",\"/knowledge-medium/pr-preview/pr-1958/chunks/FacadeVFS-Rv-jbjJR.js\":\"9fc0d6f92deb55cc\",\"/knowledge-medium/pr-preview/pr-1958/chunks/IDBBatchAtomicVFS-B8m5DWL1.js\":\"0fac3c93b1f54f42\",\"/knowledge-medium/pr-preview/pr-1958/chunks/MemoryVFS-B1LudGd3.js\":\"25daac16ea3d89b3\",\"/knowledge-medium/pr-preview/pr-1958/chunks/OPFSCoopSyncVFS-CO4Eog_F.js\":\"3fea2ef3322e99cf\",\"/knowledge-medium/pr-preview/pr-1958/chunks/OPFSWriteAheadVFS-K6Jfx07P.js\":\"1479e08b6875da38\",\"/knowledge-medium/pr-preview/pr-1958/chunks/Preview-DoNJlHix.js\":\"fe7ffa9dfafb8f83\",\"/knowledge-medium/pr-preview/pr-1958/chunks/SimpleOpfsFileSystem-Dm4W2wqq.js\":\"b17b5815944aee4e\",\"/knowledge-medium/pr-preview/pr-1958/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1958/chunks/card-BFoysj0X.js\":\"1eb782269a93e18b\",\"/knowledge-medium/pr-preview/pr-1958/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1958/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1958/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1958/chunks/dist-DP3kpkWf.js\":\"a4725c9a294d6b27\",\"/knowledge-medium/pr-preview/pr-1958/chunks/freezeExtensionImports-eeHjaMSx.js\":\"0a9eab5ed0b04a45\",\"/knowledge-medium/pr-preview/pr-1958/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1958/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1958/chunks/mc-wa-sqlite-AEEiEuas.js\":\"3c2d9144d04a90c8\",\"/knowledge-medium/pr-preview/pr-1958/chunks/mc-wa-sqlite-async-BeB3-yTj.js\":\"8d00ccd4c3d2b817\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-B6noavTQ.js\":\"a6cd8a8bdec71c94\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-BVHqpvNS.js\":\"64c3f6012c617bc8\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-BsDM0BfR.js\":\"a77932363d7deb39\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-Bu25QQI6.js\":\"dd929ba54c7d4fe5\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-CT9fju6O.js\":\"3805459a839bc98c\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-D_g9maBT.js\":\"b63d5b01b2a9c5c9\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-UCZA6qnZ.js\":\"c3d6fdc3c26b31ad\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-dom-server-legacy.browser.production-CF6dBO1B.js\":\"a673590ef33fe1e6\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-dom-server.browser.production-arOM9hAY.js\":\"3a30939187ace7a6\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-dom-server.edge.production-CS5u0XvV.js\":\"507e2ec32f72fcbb\",\"/knowledge-medium/pr-preview/pr-1958/chunks/react-iGxVpoHq.js\":\"d9bdde5083b0746d\",\"/knowledge-medium/pr-preview/pr-1958/chunks/server.browser-DdMihzSE.js\":\"c7edb95d52da4c49\",\"/knowledge-medium/pr-preview/pr-1958/chunks/textarea-CDMmXgIo.js\":\"9a82017a1e04cfc7\",\"/knowledge-medium/pr-preview/pr-1958/chunks/ui-5FqDdiwu.js\":\"5d378e1273961e52\",\"/knowledge-medium/pr-preview/pr-1958/chunks/wa-sqlite-DbNerKrY.js\":\"95b11c4f4409e200\",\"/knowledge-medium/pr-preview/pr-1958/chunks/wa-sqlite-async-CMPBXc27.js\":\"1d64871a9b84423c\",\"/knowledge-medium/pr-preview/pr-1958/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1958/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1958/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1958/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1958/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1958/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1958/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1958/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1958/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1958/src/App.js\":\"2ac6e7a04f7c42ce\",\"/knowledge-medium/pr-preview/pr-1958/src/appUpdate.js\":\"2b85a4d52c2d88ac\",\"/knowledge-medium/pr-preview/pr-1958/src/appVersion.js\":\"45cce85fd1da867f\",\"/knowledge-medium/pr-preview/pr-1958/src/bootstrap/initialLayout.js\":\"3b7a9d7cc03779d1\",\"/knowledge-medium/pr-preview/pr-1958/src/bootstrap/openWorkspaceData.js\":\"4c9d78d1d1bb906a\",\"/knowledge-medium/pr-preview/pr-1958/src/bootstrap/resolveWorkspace.js\":\"2351b5454eb02277\",\"/knowledge-medium/pr-preview/pr-1958/src/bootstrap/workspaceBootstrap.js\":\"875f467019a70b8f\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockComponent.js\":\"08fa475b38a693ab\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockCrumbs.js\":\"6884ca823434d9b7\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockEditor.js\":\"aaf20208d8e67ada\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockLoadingPlaceholder.js\":\"df584d3e451a955f\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockProperties.js\":\"a6070fb6fafd6b19\",\"/knowledge-medium/pr-preview/pr-1958/src/components/BlockSearchPicker.js\":\"1ab6d1819268b0fc\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ConfirmBulkDeleteDialog.js\":\"1e83af77001dbd90\",\"/knowledge-medium/pr-preview/pr-1958/src/components/DividerHandle.js\":\"04fcc44501fb5e62\",\"/knowledge-medium/pr-preview/pr-1958/src/components/DraftEditor.js\":\"85ee8d6e57f6f1c6\",\"/knowledge-medium/pr-preview/pr-1958/src/components/GutterPill.js\":\"91363f150ff3497f\",\"/knowledge-medium/pr-preview/pr-1958/src/components/Header.js\":\"57e6c1c1c4a40ea0\",\"/knowledge-medium/pr-preview/pr-1958/src/components/LazyBlockComponent.js\":\"ea3a5b537e2d025f\",\"/knowledge-medium/pr-preview/pr-1958/src/components/Login.js\":\"83d6ebe27e01a9d2\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ZoomableSurface.js\":\"5c7065c9e4f6cb6b\",\"/knowledge-medium/pr-preview/pr-1958/src/components/editModeKeepalive.js\":\"24861985cd7e3e00\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyDisplay/PropertyDisplayScope.js\":\"d94a0cc67bb63e24\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"694037f68c7b093c\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/RefPropertyEditor.js\":\"3d0818f948a688d7\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/RefTargetTypePicker.js\":\"cde4032b7efea263\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/SelectPropertyEditor.js\":\"767a9915a87f3acc\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/TypesPropertyEditor.js\":\"ababe9cca11e7ec6\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/defaults.js\":\"cf6e711690cf0bee\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/kernelValuePresets.js\":\"1efcae103187b94b\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/selectablePresets.js\":\"f17918d94a223c65\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyEditors/typesPropertyUi.js\":\"b615a9480bc8b766\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/AddPropertyForm.js\":\"b216e43a500786af\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/PropertyPicker.js\":\"2abf993535065167\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/PropertyRow.js\":\"ad25dcae7d02b20d\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/Rows.js\":\"c975de6219ef7ec7\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/actions.js\":\"51df59a511407021\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/declarationOnly.js\":\"a581baf74fd2dbb1\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/layout.js\":\"5e01ff3aacb5fcea\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/model.js\":\"0ab2d4d32096941e\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/shapeUi.js\":\"ff416908ab1d83cb\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/shapes.js\":\"9f7bb819392fb862\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/usePropertyEditingActivation.js\":\"309590c9d1d8a427\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanel/visibility.js\":\"4ee188ec7c8a22e8\",\"/knowledge-medium/pr-preview/pr-1958/src/components/propertyPanelSections.js\":\"ac9e562786b51860\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/BlockEmbed.js\":\"a36741a49d46e197\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/BlockLink.js\":\"1823ac796baee1b4\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/BlockRef.js\":\"069ca2560060f70a\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/CompactReferenceLink.js\":\"2d69616d84d59071\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/ReferenceLink.js\":\"326e0045f12ec966\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/cycleGuard.js\":\"6979f18cdadc48ce\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/cycleGuardContext.js\":\"6a2ad5447097b7ff\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/linkInteraction.js\":\"8cdbd003e3014c74\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/referenceLayout.js\":\"6deced62301ef2a0\",\"/knowledge-medium/pr-preview/pr-1958/src/components/references/useBlockRefAncestors.js\":\"481178dfb6ded17e\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/BlockGutter.js\":\"375df1e227731c9a\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/BlockInfoDialog.js\":\"3c52011107063d61\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/BlockReadText.js\":\"f302cc182481272d\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/BlockTypeBlockRenderer.js\":\"00d98b308624436c\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/BulletHoverCard.js\":\"ff3f3f98014eef15\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/CodeMirrorContentRenderer.js\":\"37e93cf6750b2c6c\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"ebf21110762a442c\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/ColumnResizeHandles.js\":\"ee0a45d67f9d5522\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"047e2a34ee8756c9\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/DefaultBlockRenderer.js\":\"b65c5c1390f873e7\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/LayoutRenderer.js\":\"5d4bca9c62acf691\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/MarkdownContentRenderer.js\":\"91b8f4804d6ac408\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/MissingDataRenderer.js\":\"2d57c42cc4065ae0\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/PanelRenderer.js\":\"a08d3a3b4f161a62\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/PropertySchemaBlockRenderer.js\":\"34139e2ff258912c\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/TopLevelRenderer.js\":\"b0c20c3f47932029\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/blockGutterMode.js\":\"9b264aa28d5f501f\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/blockTitleText.js\":\"069a902a2613790f\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/fieldCreationKeydown.js\":\"5964023b974063c0\",\"/knowledge-medium/pr-preview/pr-1958/src/components/renderer/layoutRootContext.js\":\"a310f4ff839e4360\",\"/knowledge-medium/pr-preview/pr-1958/src/components/typeChip/TypeChip.js\":\"90dd2bf414c6832e\",\"/knowledge-medium/pr-preview/pr-1958/src/components/typeChip/chipStyle.js\":\"91b50613fc5555d6\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/anchored-floating.js\":\"eb794a561ce27538\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/button.js\":\"7f74d349533ab268\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/card.js\":\"714a0bf20abecb40\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/checkbox.js\":\"d569add00a1bd88b\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/collapsible.js\":\"6d142005666f24b9\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/command.js\":\"8644a1585a6a0519\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/context-menu.js\":\"afb285c2bba16b78\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/dialog.js\":\"5f69d752b5f57f15\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/dropdown-menu.js\":\"a405c368a7bc093e\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/floating-listbox.js\":\"ad49e30731f202f6\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/index.js\":\"6b844201313d2273\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/input.js\":\"bc2c352f6194c37a\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/kbd.js\":\"eecd0f8d222a1bca\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/label.js\":\"5d6aaa38e1f47838\",\"/knowledge-medium/pr-preview/pr-1958/src/components/ui/textarea.js\":\"4a2d6c97e464ec7b\",\"/knowledge-medium/pr-preview/pr-1958/src/components/unsavedEditorText.js\":\"c5735cfd15800afb\",\"/knowledge-medium/pr-preview/pr-1958/src/components/useEditModeYieldKeepalive.js\":\"8e6ded202ca34f76\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/BootFallback.js\":\"c65a5a0ba086d6f8\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/FocusedRowLazyMount.js\":\"0e91517a0317145a\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/LazyViewportMount.js\":\"6313e0b050a28d78\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/LocalDbCorruptionFallback.js\":\"c1281e1eded0dda6\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/error.js\":\"5975d5bf6c7fe6f4\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/lazyMountRegistry.js\":\"6c718ee977aa41f9\",\"/knowledge-medium/pr-preview/pr-1958/src/components/util/suspense.js\":\"480a7d9554381341\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/CreateWorkspaceDialog.js\":\"16794f564b18e7df\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/PendingInvitations.js\":\"bfc29b440ecf7e57\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/SyncProgress.js\":\"28dec3c8f867762f\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/UnlockProgress.js\":\"f429b327bdb709bc\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/WorkspaceKeyGate.js\":\"c983fe1c4cfaf2e7\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/WorkspaceSettingsDialog.js\":\"80359e1d1942cca4\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/WorkspaceSwitcher.js\":\"0f8b6acf6071da6c\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/WorkspaceSyncGate.js\":\"687d5f87382147e5\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/ConversionFlow.js\":\"4951835013e685b7\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/ConversionFlowHost.js\":\"082ccfd98cd8dfda\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/EncryptionSection.js\":\"ee82c3d97e0a6489\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/attachmentPrompts.js\":\"c010c85464797f31\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/bundleFolderPrompts.js\":\"dfa6d599c16fd47b\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/conversionFlowDeps.js\":\"04438ef2bdf9b44e\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/conversionFlowStore.js\":\"97e7ad0c819212c3\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/flowUi.js\":\"298c2566688b7a2a\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/conversion/useConversionRun.js\":\"752208eeb3bc5b37\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/keyUi.js\":\"70569f1085422740\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/useCloseOnKeyLoss.js\":\"bf088ff8ebcc8aed\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/useCloseOnServerE2ee.js\":\"e7832b7e08c43243\",\"/knowledge-medium/pr-preview/pr-1958/src/components/workspace/workspaceUnlocked.js\":\"7866105c2acbb3eb\",\"/knowledge-medium/pr-preview/pr-1958/src/context/backgroundSubtree.js\":\"5a7f3613a9c33ae4\",\"/knowledge-medium/pr-preview/pr-1958/src/context/block.js\":\"7f84625b4468adc7\",\"/knowledge-medium/pr-preview/pr-1958/src/context/layoutWsContext.js\":\"bfd7e17f4232538f\",\"/knowledge-medium/pr-preview/pr-1958/src/context/propertyDisplay.js\":\"d9eeb448af5a0127\",\"/knowledge-medium/pr-preview/pr-1958/src/context/repo.js\":\"220e52b89db2068c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/aliasClaim.js\":\"e9b608b0c60fcb26\",\"/knowledge-medium/pr-preview/pr-1958/src/data/aliasSeatNamespace.js\":\"6ae0459406e54ab8\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/blockData.js\":\"88f509229b7f546f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/blockType.js\":\"35fcc4f5d5da79e7\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/changeScope.js\":\"121e97b544db4efb\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/codecs.js\":\"2c468bef368200aa\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/derivedData.js\":\"f7c0b970f6235cdc\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/errors.js\":\"5487fb0703a1381b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/events.js\":\"aa3c3d3564ecc32f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/handle.js\":\"6cf7fb8c9f3c59a6\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/index.js\":\"79b17a153ef196b9\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/mutator.js\":\"b8e517e095c67d9c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/processor.js\":\"b74d0aeb14980be3\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/propertySchema.js\":\"37b309ecf50956a0\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/query.js\":\"5c80eb02fbed7187\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/sameTxProcessor.js\":\"4371a4a4fc95bbb3\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/schema.js\":\"6cf7fb8c9f3c59a6\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/tx.js\":\"6cf7fb8c9f3c59a6\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/typedBlockQuery.js\":\"54036b340bb63cef\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/user.js\":\"c027c7603c4ce609\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/valuePresetCore.js\":\"4e1d74a42b1f52be\",\"/knowledge-medium/pr-preview/pr-1958/src/data/api/valuePresets.js\":\"3e8f952fb23992ff\",\"/knowledge-medium/pr-preview/pr-1958/src/data/attachmentCleanerIOVerb.js\":\"5764b393089f2c33\",\"/knowledge-medium/pr-preview/pr-1958/src/data/block.js\":\"f585cd79f97bd0b3\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockCache.js\":\"99a94db115c53200\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockId.js\":\"33b7e88700833c47\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockLiveness.js\":\"f751cba4e022b711\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockMerge.js\":\"39f6016a2a561333\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockSchema.js\":\"e7a10b2d5c2298b7\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockTypeLookup.js\":\"ad0d95bb14d89d2b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/blockTypes.js\":\"297628c12cfc1431\",\"/knowledge-medium/pr-preview/pr-1958/src/data/childrenView.js\":\"6bf92398798dbb87\",\"/knowledge-medium/pr-preview/pr-1958/src/data/clientContext.js\":\"78b266247a624ee0\",\"/knowledge-medium/pr-preview/pr-1958/src/data/dbFileSiblings.js\":\"e0720c016810bf75\",\"/knowledge-medium/pr-preview/pr-1958/src/data/definitionSeeds.js\":\"49d79da99a6dfb39\",\"/knowledge-medium/pr-preview/pr-1958/src/data/derivedIds.js\":\"6747bb25b31d0356\",\"/knowledge-medium/pr-preview/pr-1958/src/data/drawnSubtree.js\":\"cc5198bd63151306\",\"/knowledge-medium/pr-preview/pr-1958/src/data/facetBridge.js\":\"2e3230ea4cadd0c9\",\"/knowledge-medium/pr-preview/pr-1958/src/data/facets.js\":\"6799bbc674e294f5\",\"/knowledge-medium/pr-preview/pr-1958/src/data/globalState.js\":\"1e3933e9f1faad16\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/aliasClaimRederiveProcessor.js\":\"e16bd4a7acb42b82\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/ancestorBatch.js\":\"5c5fbfbb07282f04\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/blockTypeTypeifyProcessor.js\":\"777d77e8f0f86eff\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/clientSchema.js\":\"6ebb7e6d0812eb26\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/commitPipeline.js\":\"00938a2d9c55f806\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/devAssertions.js\":\"71c467b001058792\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/firstSync.js\":\"5cec4552c6a29eb6\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/freshInitialLoad.js\":\"943bfae1d731391a\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/graphBackfillClaim.js\":\"5e779d771e039d03\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/handleStore.js\":\"2fa49fe107ab2bc2\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/idleMarkerJobs.js\":\"d1af0dbd03700f18\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/initialDownload.js\":\"9aaad4d620793118\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/initializeClientDatabase.js\":\"8ec00692f1773e19\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/jsonCanonical.js\":\"ce45035ad03ffaf1\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/kernelInvalidation.js\":\"2bcc816765a017bb\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/kernelProcessors.js\":\"d4b22e3dc8f1de4d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/kernelQueries.js\":\"ba4af4dc17897dd0\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/mergeTypeMembershipProcessor.js\":\"6d549077382deefe\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/normalizeReferencesProcessor.js\":\"b2a229b0af65ff3f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/poolInstrumentation.js\":\"1951161c52c35bea\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/processorRunner.js\":\"ed1a6ded774e902b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyCellBackfill.js\":\"5f1d0f5ecdcb5d9c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyChildMint.js\":\"ef1d3add79674b6c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyChildrenProcessor.js\":\"65f8cf4891c2797c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyDefinitionChangeProcessor.js\":\"6f39df126c60331b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyDefinitionSynthesis.js\":\"964099b28e66de46\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyKeyScan.js\":\"e3b8ac3a359767a3\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertySchemaResolution.js\":\"f85737fb1e1d6191\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/propertyValueEdits.js\":\"9b60c76f4a3d4768\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/raiseProtocol.js\":\"f5f766576b8c5fd9\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/readBatch.js\":\"7a14ffc00f9a9815\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/readerCatchUp.js\":\"33ad1b7c6318b171\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/refProjection.js\":\"9c9a64adbecc7065\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/referenceTargetLookups.js\":\"0802aea93080c7e5\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/referenceTargetProcessor.js\":\"6583326bd0a2e96c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/replayMerge.js\":\"f4c53b6dcf8112c9\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/sqlBinds.js\":\"032acc342988ce30\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"b71700e77f0c8925\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/arrivalProcessors.js\":\"b637a3ccc8610871\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/invalidate.js\":\"a7835ad571731beb\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/materialize.js\":\"5117e1b1b742877f\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/observer.js\":\"c5a06764c1f5f98d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/syncObserver/reconcile.js\":\"5f14272b0d00105c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/timingMetrics.js\":\"92c5228d942c06a7\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/treeQueries.js\":\"2b98bc332fdf6c88\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/txEngine.js\":\"303f4e604423183b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/txSnapshots.js\":\"941edcf831e84a9d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/typedBlockQuery.js\":\"119780ca750bccc3\",\"/knowledge-medium/pr-preview/pr-1958/src/data/internals/undoManager.js\":\"53b8f24ea9dd8085\",\"/knowledge-medium/pr-preview/pr-1958/src/data/invalidation.js\":\"aa65dbc42cd45a27\",\"/knowledge-medium/pr-preview/pr-1958/src/data/kernelDataExtension.js\":\"c0a85a3d220a9fbf\",\"/knowledge-medium/pr-preview/pr-1958/src/data/kernelPage.js\":\"bc4c78811cee07a8\",\"/knowledge-medium/pr-preview/pr-1958/src/data/kernelValuePresetCores.js\":\"67e33fccaf8bfc66\",\"/knowledge-medium/pr-preview/pr-1958/src/data/localDbCorruptionSignal.js\":\"1e07988f65800c8c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/localDbStorage.js\":\"ce44498e7fcecaf6\",\"/knowledge-medium/pr-preview/pr-1958/src/data/localDbVfs.js\":\"db7654277d8198ff\",\"/knowledge-medium/pr-preview/pr-1958/src/data/localSchema.js\":\"2e7da30f4f7e0479\",\"/knowledge-medium/pr-preview/pr-1958/src/data/maintenance.js\":\"e6d5861da8836a17\",\"/knowledge-medium/pr-preview/pr-1958/src/data/mergeProperties.js\":\"7057649b7d330d97\",\"/knowledge-medium/pr-preview/pr-1958/src/data/metricsConsoleHook.js\":\"1915058fcfb12521\",\"/knowledge-medium/pr-preview/pr-1958/src/data/migrationsPage.js\":\"d27fc3f6de7b05b6\",\"/knowledge-medium/pr-preview/pr-1958/src/data/mutators.js\":\"0913b943d13dfe10\",\"/knowledge-medium/pr-preview/pr-1958/src/data/orderKey.js\":\"c66e274a0cf0c73a\",\"/knowledge-medium/pr-preview/pr-1958/src/data/orderKeyPlacement.js\":\"cd0d34269db62279\",\"/knowledge-medium/pr-preview/pr-1958/src/data/outlineSurface.js\":\"f1d3404b48e240f2\",\"/knowledge-medium/pr-preview/pr-1958/src/data/pendingEditorContent.js\":\"ea9ea93cb05375e0\",\"/knowledge-medium/pr-preview/pr-1958/src/data/pendingEditorJournal.js\":\"7fa5f1016fed6b34\",\"/knowledge-medium/pr-preview/pr-1958/src/data/pendingUploadsSql.js\":\"398057b25f5f7dde\",\"/knowledge-medium/pr-preview/pr-1958/src/data/pluginStateExtensions.js\":\"e5df79c03cc777cb\",\"/knowledge-medium/pr-preview/pr-1958/src/data/powerSyncLogger.js\":\"004b48d6d1c11aff\",\"/knowledge-medium/pr-preview/pr-1958/src/data/projectorRuntime.js\":\"98291c4250f69514\",\"/knowledge-medium/pr-preview/pr-1958/src/data/properties.js\":\"df02c9f55d069fa3\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertiesPage.js\":\"9c0b7bf26a85dcc0\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyChildren.js\":\"f735f66cc5892399\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyDefinitionFanout.js\":\"37d61798454c0b01\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyDefinitionMetadata.js\":\"d3dd7a1c823f2268\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyDefinitionRegistry.js\":\"cf383d67dc2b393c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyDisplayMode.js\":\"1331eb25ddf0bc01\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertyRowCreation.js\":\"0313603382b701fd\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertySchemaCreation.js\":\"1f788b4aae9b6de5\",\"/knowledge-medium/pr-preview/pr-1958/src/data/propertySeeds.js\":\"b356e64aceaa80fa\",\"/knowledge-medium/pr-preview/pr-1958/src/data/recentsPage.js\":\"980f6c9daf9ad602\",\"/knowledge-medium/pr-preview/pr-1958/src/data/refTargetComparableProperty.js\":\"e8c6b28cd3d04da5\",\"/knowledge-medium/pr-preview/pr-1958/src/data/referenceBlock.js\":\"59fc5b6984fe7f08\",\"/knowledge-medium/pr-preview/pr-1958/src/data/rejectedUploads.js\":\"b0ee2c3fe18c9f0c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/releasePowerSyncConnection.js\":\"15fd64b5237baca6\",\"/knowledge-medium/pr-preview/pr-1958/src/data/repo.js\":\"ba06834a0b11045d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/repoProvider.js\":\"2684c5d3484c4e29\",\"/knowledge-medium/pr-preview/pr-1958/src/data/rowProperty.js\":\"21daa2a50a1eef07\",\"/knowledge-medium/pr-preview/pr-1958/src/data/searchFilter.js\":\"2215e0e1ea44cccc\",\"/knowledge-medium/pr-preview/pr-1958/src/data/seedIdentityLedger.js\":\"95e01937cf8e5185\",\"/knowledge-medium/pr-preview/pr-1958/src/data/stateBlocks.js\":\"89b278264b02d986\",\"/knowledge-medium/pr-preview/pr-1958/src/data/structuralEditPolicy.js\":\"2875813a88db7c46\",\"/knowledge-medium/pr-preview/pr-1958/src/data/structuralInsert.js\":\"7d39a6dfced08061\",\"/knowledge-medium/pr-preview/pr-1958/src/data/subtreeDelete.js\":\"80a4b92e8630013b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/syncStreamLock.js\":\"6152bb836892050c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/syncedTableSqlRecognizer.js\":\"66e772a59fe5f774\",\"/knowledge-medium/pr-preview/pr-1958/src/data/syncedTableWriteGuard.js\":\"5923f8dcfb9df018\",\"/knowledge-medium/pr-preview/pr-1958/src/data/targets.js\":\"b63821aa9cf834a0\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeColors.js\":\"499f83dc7b976ed5\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeDefinitionMetadata.js\":\"64efc8d85a98f5f5\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeDefinitionRegistry.js\":\"50c1733b0593e5c0\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeExtraction.js\":\"59dcdca4e83d504a\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeInitialValues.js\":\"697f23367a1c42c9\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typePropertyGroups.js\":\"45913938ccfbaad2\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeSeeds.js\":\"e7ec97780ff29016\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typeTagger.js\":\"d8f42681e32fd63d\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typedRecords.js\":\"cb086453fa245673\",\"/knowledge-medium/pr-preview/pr-1958/src/data/typesPage.js\":\"b2a31c47bc9b762c\",\"/knowledge-medium/pr-preview/pr-1958/src/data/userPrefs.js\":\"b029534b9811853b\",\"/knowledge-medium/pr-preview/pr-1958/src/data/userSchemasService.js\":\"86d9fe62c9ec8a87\",\"/knowledge-medium/pr-preview/pr-1958/src/data/userTypesService.js\":\"a8cbba46bf9de9bb\",\"/knowledge-medium/pr-preview/pr-1958/src/data/valuePresetRegistry.js\":\"f00b08a6e6c05a95\",\"/knowledge-medium/pr-preview/pr-1958/src/data/visibleChildren.js\":\"d9035fc3c0cc792e\",\"/knowledge-medium/pr-preview/pr-1958/src/data/workspaceConversion.js\":\"76c9887d40cac263\",\"/knowledge-medium/pr-preview/pr-1958/src/data/workspaceFirstSync.js\":\"405afb829b0900b4\",\"/knowledge-medium/pr-preview/pr-1958/src/data/workspaceIdNamespace.js\":\"1c31c84c1dc297f6\",\"/knowledge-medium/pr-preview/pr-1958/src/data/workspaceSchema.js\":\"b6f608d2ad6944e0\",\"/knowledge-medium/pr-preview/pr-1958/src/data/workspaces.js\":\"8c1f1c6ca7422ed7\",\"/knowledge-medium/pr-preview/pr-1958/src/data/writeAheadLog.js\":\"cefeb0b299f68c4a\",\"/knowledge-medium/pr-preview/pr-1958/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/BlockPasteShellDecorator.js\":\"f26c227a342da8a2\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/atTrigger.js\":\"45901c25c7385cdb\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/autocomplete.js\":\"dc7177d123eb9d5f\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/codeMirrorExtensions.js\":\"f1aa88eee4caf6bc\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/contentFlush.js\":\"98d61d5b884af844\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/defaultInteractions.js\":\"a37d69252f5cb046\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/editSettleSignal.js\":\"9120bab4f6fdbb73\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/insertImage.js\":\"f2981527fc80e6db\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/referenceCompletionRange.js\":\"063b74cf49423d51\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/referenceTargetTypes.js\":\"732fb6cc502e57a8\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/syntaxContext.js\":\"03d35f03d129c5b4\",\"/knowledge-medium/pr-preview/pr-1958/src/editor/triggerMatch.js\":\"770704563140ef6e\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/AppRuntimeProvider.js\":\"cf883705a2a8eee1\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/BlockFocusShellDecorator.js\":\"b9c1be1c60862159\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/ExtensionRenderBoundary.js\":\"b5556266407aaa83\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/PanelContentRecovery.js\":\"659a264e728525c8\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/apiCatalog.js\":\"6ef966317be5fe26\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/appRuntimeController.js\":\"39cfcee894b2014d\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/approveExtensionHere.js\":\"d2703fa44fb2cf64\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/armedCutAppMount.js\":\"f2583b6768081f95\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/batchableKeyedStore.js\":\"f53c1ad9d5be0ce7\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/blockInteraction.js\":\"039e5dac9dc1a558\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/blockSelectionAction.js\":\"6ebc1f75eaf7f1c1\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/buildApprovalRecord.js\":\"6011b8ccf873e1a2\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/compileExtensionModule.js\":\"ac9fe70a6d07b9e2\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/compiledModuleCache.js\":\"884f9307c40edd80\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/continuousGestures.js\":\"3068f70c9f3a4bff\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/core.js\":\"a8460978d0d702e5\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/defaultRenderers.js\":\"bde2eda92ed64576\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/definitionFanoutAppMount.js\":\"8597ed04edd7ed71\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/dialogAppMount.js\":\"e66f5b6b532ad375\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/dynamicExtensionSeeds.js\":\"474d3d77d52177f5\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/dynamicExtensions.js\":\"ea112d6b2b791cee\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/exampleExtensions.js\":\"3db3e9b6bb4f54ca\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionApprovalStatus.js\":\"d5d019b87ce5f238\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionImportPolicy.js\":\"76ed629b49e5fab3\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionLoadErrorToast.js\":\"b8103767b112a390\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionLoadErrors.js\":\"a8fb5419fde8c887\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionLookup.js\":\"80c24ccde973eb0a\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionToggles.js\":\"c8e1a673153e88f5\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/extensionUtilitiesCss.js\":\"fc913a8631c13bd1\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/kernelPageDeletionGuard.js\":\"591ee92b1768f8ab\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/liveRuntime.js\":\"425480f351c9c372\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/normalizeExtensionSource.js\":\"1b54dc6004384319\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/openExtensionsSettings.js\":\"8ebd10fc400b5ad2\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/overridesCache.js\":\"4175734e19dcdcfe\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/pendingEditorJournalReplay.js\":\"af2a8a3f3dc32b26\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/pluginIds.js\":\"22c98d53b9b3e9c3\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/processorRejectionToast.js\":\"c7c3e5bffb0aabf8\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/runtimeActions.js\":\"e0394145927df99c\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/runtimeContext.js\":\"abf39458929ff46a\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/staticAppExtensions.js\":\"7c3188654abb113a\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/staticDataExtensions.js\":\"7962d8a96eb3a6fe\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/toastAppMount.js\":\"fda78cb46e9096d1\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/transpileExtension.js\":\"84f1da6ae032768c\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/useOverrides.js\":\"cf6fc2ed0defefdf\",\"/knowledge-medium/pr-preview/pr-1958/src/extensions/useShortcutSurfaceActivations.js\":\"726aacca2d5458e5\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/discoverToggleTree.js\":\"2c6a9a265ca1bf95\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/facet.js\":\"60cdbaeba15ec366\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/resolveAppRuntime.js\":\"bdd32c532504c1c5\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/runtimeEvents.js\":\"1f0053c04cee154e\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/togglable.js\":\"eec0d51683a53420\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/variantFacet.js\":\"7f8113385b8c4536\",\"/knowledge-medium/pr-preview/pr-1958/src/facets/verbFacet.js\":\"34691d2002e1f326\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/block.js\":\"830122f8afedc96b\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/focusedChild.js\":\"d483b5f1251e2602\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/propertySchemas.js\":\"7d62bb12dee503c9\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/typeRegistry.js\":\"7829ed9d09aad7b0\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useAncestorCrumbs.js\":\"064a7b495b2eeae1\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useAutocompleteListbox.js\":\"658bfa2b115b8359\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useDebouncedSearch.js\":\"34b5ef833c14151c\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useDebouncedValue.js\":\"1719aef7073fe3bb\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useFacetValue.js\":\"b6deec48d47a48af\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useIsFocalRender.js\":\"cbe1444b618f9650\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useIsReadOnly.js\":\"319472143dd56c80\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useMaterializeBacklog.js\":\"6b01548245886a7e\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useMinuteClock.js\":\"68e2925d27f49513\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/usePanelLayoutProjection.js\":\"8683606285823e45\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/usePendingInvitations.js\":\"251c94d2e2956728\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useRendererRegistry.js\":\"db2ef6c52ec40da3\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useRetainedFieldRows.js\":\"07572c0cbbb3e03e\",\"/knowledge-medium/pr-preview/pr-1958/src/hooks/useWorkspaces.js\":\"66e72a9ff02cb0dd\",\"/knowledge-medium/pr-preview/pr-1958/src/lib/utils.js\":\"2c4c059ccfd76b02\",\"/knowledge-medium/pr-preview/pr-1958/src/main.js\":\"c4c1050a5ab722f0\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/MarkdownImage.js\":\"4b3b44ae3af09823\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/blockSeparators.js\":\"d4df3f9c1a0e8414\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/context.js\":\"96c03b782acc73df\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/defaultMarkdownExtension.js\":\"e0a3564ad379c21b\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/extensions.js\":\"e192fd2593a002d5\",\"/knowledge-medium/pr-preview/pr-1958/src/markdown/renderMarkdownHtml.js\":\"ef59eeaf9447836a\",\"/knowledge-medium/pr-preview/pr-1958/src/minimal-editor.js\":\"4610ba9b141a0b12\",\"/knowledge-medium/pr-preview/pr-1958/src/paste/armedCut.js\":\"f910639e3fe6c7c0\",\"/knowledge-medium/pr-preview/pr-1958/src/paste/captureMediaVerb.js\":\"8188e15fea2aa31b\",\"/knowledge-medium/pr-preview/pr-1958/src/paste/clipboard.js\":\"7a9ac9103af9be4d\",\"/knowledge-medium/pr-preview/pr-1958/src/paste/decision.js\":\"3cd5d461ad77680e\",\"/knowledge-medium/pr-preview/pr-1958/src/paste/operations.js\":\"a5a1f0c58c101e13\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/account-header/AccountHeaderItem.js\":\"6e3038272b177aed\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/account-header/index.js\":\"e4103fe581f2ba90\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"5a2d4e022ae1ef93\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/askAgent.js\":\"0962caecf99d8dcc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/askedStore.js\":\"0b846104e44601fa\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"68035ab7f7f86e53\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/chipState.js\":\"7f1f3119a0f68c82\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/dataExtension.js\":\"f6bd9bd1728e5ab5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/index.js\":\"2e2f64eb85ebe758\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"4074a0e3b22b5549\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/retryAgent.js\":\"532968b63e0f0fa0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-dispatch-companion/schema.js\":\"e773cdea4716c77a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/AgentTokensDialog.js\":\"cdb1b23c0a38a9aa\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/BridgePairingDialog.js\":\"415a513c128011b5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/addMedia.js\":\"4f0fca3446cf5dac\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/backlinks.js\":\"abb46803823e42aa\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/block.js\":\"b2ab8c7bc9e17bc7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/context.js\":\"25a56873997191c9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/displayIds.js\":\"8a1b3b4d4a8b1a59\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/index.js\":\"a35e8ce21e0ff00f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/outline.js\":\"bd5ceafc9f937169\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/properties.js\":\"8fe51f4935038e09\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/refs.js\":\"0fd951bf124ca9a4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"0dd7443f36085c0f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/search.js\":\"ff5486cc075418fa\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/shared.js\":\"3899ef41b97f9551\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"45ae2d8c9769523d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentViews/text.js\":\"37f464fb5fc04922\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/agentWrites.js\":\"f0276560b50c6d6b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/authoringCatalog.js\":\"8eaaf50a84c1e914\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/blockRefTargets.js\":\"671df5a394f08b59\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/bridge.js\":\"d7b689311300291d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/bridgeLoop.js\":\"efa75bebb6aa8171\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/changeHistory.js\":\"6855f1df67beec14\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/commands.js\":\"593b29343783c2eb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/commentsCommands.js\":\"a32448547b1798f5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/dataExtension.js\":\"76939c441a30e36b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/dataModelGuide.js\":\"daa28440c8b9cbf3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/dayPropertyInputs.js\":\"b510cfeef4347863\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/describeRuntime.js\":\"ab50085c869ecd20\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/extensionLint.js\":\"073b84c0557e87a8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/grainAudit.js\":\"81401ee1ffde0d21\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/healthCommand.js\":\"baa1eec97d9d5e48\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/index.js\":\"a06a89b8434c4702\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/presetIdentity.js\":\"368ad67e1162916f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"a94291cd8121540c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/readMedia.js\":\"11957ba8a0a42d6e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/schema.js\":\"388dc1eebb1ea8f3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/serialization.js\":\"ef5b0e5a317332d7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/targets.js\":\"16036509ee91d91e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/tokens.js\":\"3e35f741f43f296b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/watchEvents.js\":\"f64e3e1f4a4166bb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/workspaceGuard.js\":\"a368675566efccf0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/agent-runtime/writeCommands.js\":\"e9d7998e469a6b97\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/AliasCollisionToast.js\":\"1c4823b3a494ed2e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/DuplicateNameBanner.js\":\"84383c11be87e170\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/collisionMerge.js\":\"baff284c420ddf8e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/dataExtension.js\":\"aec6decf1cdb6df5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/index.js\":\"daeaffdb83b16211\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/mergeCollisionAction.js\":\"389e967f8c8176c7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/pageStyling.js\":\"2056665072d830cb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/rejectionToast.js\":\"3ef4df82f24e3b3a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/alias/syncProcessor.js\":\"ae4453d16414836b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/actions.js\":\"9a3a7f5857846243\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/addComment.js\":\"edb6540be61f62a6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/anchor.js\":\"5ff636bce8b2f085\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/anchorState.js\":\"fdbfbf808228375f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/commentCard.js\":\"1a420121c48f87a5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/commentLinks.js\":\"d96693ac7e755179\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/commentMoveActions.js\":\"9883781c2207da7b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/commentTargetPicker.js\":\"5b3ff52207219a4d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/confirmThreadDeletion.js\":\"0a6421f006bcbb90\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/container.js\":\"dea51fbcab60c013\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/dataExtension.js\":\"35baf064ab5fd8a9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/deleteComment.js\":\"7c09a6313668f928\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/highlights.js\":\"74a5af5302606373\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/index.js\":\"571897251e8fb271\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/linkedCommentsPill.js\":\"2a72ce3c15dc54b7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/margin.js\":\"82157f7272f537e4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/marginAnchorLinks.js\":\"42999a7ecc88b735\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/marginSchema.js\":\"39397d09dd404635\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/newComment.js\":\"6196eebd9352cfcd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/placement.js\":\"4ed2c034cbde0195\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/queries.js\":\"d0254d9df5321427\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/quotePosition.js\":\"b51310d1d2c15972\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/quotedIn.js\":\"0e48a31f9c53f6e8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/quotedRange.js\":\"77e4bd34e7fa81bf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/rangeRefs.js\":\"33bcbc44ae68bcc0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/readHighlights.js\":\"60e32a733ed2fbb9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/readSelection.js\":\"4448e8382b67b708\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/readSelectionUi.js\":\"8b8b2b2a309207d1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/reanchor.js\":\"eaaaa86e81c1ce64\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/schema.js\":\"d4d8f589a3012f02\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/scope.js\":\"b439df4290a596be\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/scopeThreads.js\":\"158e8c528a9185c0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/splitRetarget.js\":\"84c5d4cb3f7b7d0d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/suggestionCard.js\":\"99833560c1a83265\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/suggestions.js\":\"5c22ef2aeae6dbd4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/summaries.js\":\"58a8d0729ae42fb0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/summaryBatch.js\":\"80665bec3c8b3b67\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/surface.js\":\"8c67bfe6d7e16dfa\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/threadNavigation.js\":\"7de2abaae36b1fa5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/threads.js\":\"1022b5e4a9b69cb0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/ui.js\":\"4e2038e85ce1c50e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/annotations/uiStore.js\":\"7082967afb419f41\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/app-intents/appIntents.js\":\"b6d5e4b5590ef6bc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/app-intents/index.js\":\"6a344c7257a71952\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/app-update-prompt/index.js\":\"d67495f676f0802c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/app-update-prompt/status.js\":\"0f4b4ea3467c1b91\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"3247d2e775b7f188\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/MediaBlockRenderer.js\":\"124a2fce8dc51ca1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/MediaDownLaneReplicator.js\":\"5d7080e262e4e46d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/MediaUploadReconciler.js\":\"308412639ac71f13\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/assetDownLane.js\":\"fadb24f7acedc27d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/assetResolver.js\":\"365b3f02892cea27\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/assetUpload.js\":\"ff33aa52eb438c9a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/attachmentCleanerIO.js\":\"9d155713213f4260\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/supabaseAuditIO.js\":\"349610b1904d7820\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/blobStore.js\":\"383da827383d88dc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/browserMedia.js\":\"8da7bb331cdcab1a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/byteStore.js\":\"b5ebf36f675eec89\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/cleanerIO.js\":\"cbe0c0f1911660e5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/cleanupAttachments.js\":\"e5f6b4bb0084f5ec\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/dataExtension.js\":\"8e9448441a20eafd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/downLane.js\":\"1308738602fc1794\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/index.js\":\"3114b4b22a44f3fb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/insertImageContribution.js\":\"a594f2ab220dd2bd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/laneArming.js\":\"e6fecce74916a850\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/laneLock.js\":\"23d2b55d23b1037e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/mediaBlock.js\":\"7bbc62876075d9f5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/mediaCapture.js\":\"8910ee38f68c9c8e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/mediaLanes.js\":\"855dfd276240d2e4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/mediaViewers.js\":\"64a043e88dd8a15e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/mediaViewersFacet.js\":\"76ebe3855762793f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/pasteCapture.js\":\"afd4a9dc6a89dd32\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/resolver.js\":\"49f20b1a8d168cef\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/retryUploadsAction.js\":\"f47869dc14ec2edb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/storagePaths.js\":\"41fdc07f1a7606bd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/uploadDrain.js\":\"2951a244754d7ba7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/uploadLaneStatus.js\":\"9692bfefd77e6c01\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/uploadReconcile.js\":\"03e16af810650cd9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/uploadRecovery.js\":\"f58bcbc4cfe044ad\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/uploadStore.js\":\"313eeb3abe796369\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/attachments/useAssetObjectUrl.js\":\"426c91ec19ba5f44\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"fb3e616f7cd91916\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks-view/BacklinksViewSection.js\":\"e56e241dba7cfd01\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks-view/facet.js\":\"8068a6222608ecdc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks-view/index.js\":\"b51a2543a79e749a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks-view/prop.js\":\"7bb333fb02516c8f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/BacklinkFilters.js\":\"793fdb434e0715d2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"399f9b2c02a16271\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/BlockEntry.js\":\"1a385fc3a767b4db\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/LinkedReferences.js\":\"78de4fbb814a0ef7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"cefbb0789f27fd43\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/dailyNoteDefaults.js\":\"a0fab26f38db3538\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/dataExtension.js\":\"7b3e98bfbdb1d8d2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/edgeExclusions.js\":\"3002192a0f0eb28e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/filterProperty.js\":\"3ce5bf129c55a5d9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/index.js\":\"db70a6d7c4966bce\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"73967b3da1b93876\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/applies.js\":\"a1375096f3075a2f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/countQuery.js\":\"a22efaed752e5a34\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/expansionStore.js\":\"458c10a99ef2fada\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/index.js\":\"5a4656f0a4e014b7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"16fdd9ce609c3e73\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/presentationInvalidation.js\":\"1c638f3724d60ce4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/propertyEditorOverride.js\":\"7aab20715c57855c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/propertyFilter.js\":\"2fe16eba8b813811\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/query.js\":\"b3c9cd77c6917973\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/resolveFilter.js\":\"1c0e08a5b436de82\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/sourceBatch.js\":\"c8d6f7f04677760f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/sources.js\":\"62718725373b0614\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/useBacklinks.js\":\"cb9160f9a4cfa640\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"c09b5c21ecd75ebb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/birthday/BirthdayCelebration.js\":\"e11f462cf34b96c3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/birthday/BirthdayOverlay.js\":\"0af4d29daeadb1b2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/birthday/gate.js\":\"e081c09ef9e5def9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/birthday/index.js\":\"f62662af6bd4255f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/birthday/wolfTheme.js\":\"a7dd2ca716d0be76\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-drag/BlockDragLayer.js\":\"3e82373c18770d5c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-drag/dragController.js\":\"9471f38019d7f97a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-drag/dropTarget.js\":\"768ee58ff745e2bc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-drag/index.js\":\"1e687ce2dc62bef8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-drag/projection.js\":\"580035c709450039\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-info/BlockMetaCard.js\":\"117ca5bfb4d5beee\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-info/index.js\":\"cf4fbd80b3cd5dac\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/AddTagDialog.js\":\"a24fd3f65b667c41\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"f3adbd0dc610fcb1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/TagNameIssueHint.js\":\"14cb552aa93200e2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/addTagAction.js\":\"7c013f8da9f80edb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/appendTag.js\":\"83cfd7eb22e7e9e9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/config.js\":\"62ad2174c1a79141\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/dataExtension.js\":\"9e2ee1d31f8a62a4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/index.js\":\"54339cbb5a71c4f1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/block-tagging/propertyEditorOverride.js\":\"9354f232ff1a4ddd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/BreadcrumbList.js\":\"171a36fb11abbf21\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"ae97a04939637799\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/Breadcrumbs.js\":\"afdadff5930b9229\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"b1dc4d64b1646cde\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"72d4f9f7fd96efbf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/index.js\":\"45b0ad479bebdca0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"3b772ffbe84f6a53\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/CharacterCountItem.js\":\"a5d4f54825242938\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/ProfilePropertyEditor.js\":\"1549ddd2761fb195\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/actions.js\":\"51bf530128ca1f86\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/blockType.js\":\"de670cc8d34cb3e8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/charCount.js\":\"b93ceaadbae7944e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/dataExtension.js\":\"d7c661ed4f3b680b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/index.js\":\"173ddb835cc14801\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/profiles.js\":\"6e3fc96db2cf2177\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/properties.js\":\"a0f795aa4b164408\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/subtree.js\":\"7e7a722cd3c2d5a3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/character-counter/textCounts.js\":\"53e3b54141e205a2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/colemak-keybindings/index.js\":\"b9abc84d547d2bd7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/CommandPalette.js\":\"faff0349cdadab16\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/HeaderItem.js\":\"e0021217f9e5deae\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/context.js\":\"cbcdf51d24e0c023\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/index.js\":\"a887164ec99ebcfc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/selection.js\":\"c4fd8ac26ffdad2f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/toggleStore.js\":\"4b4cd84831ba236b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/command-palette/useCommandPaletteActions.js\":\"aeb34d51c8838462\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/ContributorBadges.js\":\"361863eef128169e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/ProfilePicture.js\":\"118682261b95cf04\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/author.js\":\"5edae2832a7949b4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/codeMirrorExtensions.js\":\"3d85ac7380f95df3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/dataExtension.js\":\"dc21f742da527616\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/index.js\":\"42189ca692c210ec\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/mentionAutocomplete.js\":\"ef47b77671ead3e9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/processor.js\":\"2398099f28604c01\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/profiles.js\":\"2c5ec51ffdba5b2e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/queries.js\":\"2305dfec3cce3215\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/schema.js\":\"c50fbe0eae86c58f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/contributors/useCommentAuthor.js\":\"821d8b930a419ab6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"f2ab97fe69d8b1d8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/cursor-follows-scroll/followOrigin.js\":\"036abbc6e48893f3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/cursor-follows-scroll/index.js\":\"0342d60250ed18f2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"37bf625464ac2428\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"d53b4c603b179887\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/CalendarGrid.js\":\"36cacc01219beaf9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DailyNotePicker.js\":\"d1ee72539bb29682\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"f9f321b476013ee5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DateNavDecorator.js\":\"c565b497b897775f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DateScrubOverlay.js\":\"6292bda3ddcda396\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DayPropertyControl.js\":\"850abbf319c8b4f4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/DayValueReferenceControl.js\":\"3ac13a4b89d00571\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/HeaderItem.js\":\"2a09da5833b0df48\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/ReschedulePicker.js\":\"ff5c42c3be6d728d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/SpreadDatesDialog.js\":\"1f7b789fbf9c687c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/actions.js\":\"5ec3d60f30f11b5b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/blockDateAdapter.js\":\"8e3a088fc827f717\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/calendar.js\":\"f9bdec942da25899\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dailyNotes.js\":\"e3b536ccb3461dbc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dataExtension.js\":\"16a0005263948aca\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dateScrubActions.js\":\"2395801a4fe1135e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dateScrubGesture.js\":\"e09b34e0f96162c5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dateScrubGestureActions.js\":\"e753582740f9717b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dateScrubRecognizer.js\":\"adacd2695692b3d1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dayProperty.js\":\"c2b88cd6472e1eeb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"733813207b554807\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/deletionGuard.js\":\"49fbec4a42dc3296\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/dueQuery.js\":\"65b179e47882aef0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/index.js\":\"e701ff03cf155ba4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/landing.js\":\"1ad6a46ce35ef3d0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/localSchema.js\":\"0542c3176118dc66\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/referenceDateAdapter.js\":\"f0dd1cbe1162b8eb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/rescheduleAction.js\":\"8d791a72170b856c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/schema.js\":\"da83c439368c2d51\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/spreadBlockDates.js\":\"b2542145ece1806f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/spreadDatesAction.js\":\"1ded01b3193b19a8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/today.js\":\"7306b7307d1caaea\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"fa1333d7d5ea469e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"6576e7fb18313cec\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/audit.js\":\"12e69c9f7699c9a5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/auditAction.js\":\"9243faf5bd85ed4b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/auditRanges.js\":\"9c76fd3da735d3f0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/diagnosticsSource.js\":\"be52ff290cef4069\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/divergenceScan.js\":\"ef7532ee572e6fac\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/index.js\":\"e44bd69ad581bac9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/propertyChildrenChecks.js\":\"ef4602b554cb9951\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/referencesMirror.js\":\"e099c293767c458d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/rowJson.js\":\"035512fdba87d0bd\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/schedule.js\":\"48bbce26bd2c0291\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/data-integrity/store.js\":\"5ad1a46fcb27b90f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-maintenance/action.js\":\"a85887c28367ca22\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-maintenance/index.js\":\"b58bfcdf3a01815f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-maintenance/plugin.js\":\"bf7a0131e54331d0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"0e0a2247ffec614f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/actions.js\":\"453115e46c06673b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/changeMarker.js\":\"41c4f16167547416\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/diagnostics.js\":\"8416a77519ba9626\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/fileSystemAccess.js\":\"43c698b011485e44\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/filenames.js\":\"c56639f98d117cd4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/index.js\":\"e383da066d758797\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/mirror.js\":\"190b5365031b6c99\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/runLock.js\":\"b1989cc5ea2786ea\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/runtimeHealth.js\":\"3211858ecc138326\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/schedule.js\":\"7468601a718ffbdf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/db-mirror/store.js\":\"5ccad5b070c0674a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/default-themes/index.js\":\"bb521804a61d7ae3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/default-themes/themes.js\":\"828d4e9f1c914be9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/diagnostics/facet.js\":\"455c18ef57b6e251\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/diagnostics/useDiagnostics.js\":\"651dbc77cde437a0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extension-prompts/dismissals.js\":\"225acb36cf3feeaf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extension-prompts/index.js\":\"12a3f89c3606ff0f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extension-prompts/status.js\":\"54088f57623d2c6f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extension-prompts/store.js\":\"ab2bc59bb8d1b163\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"b732c97a854b9d3e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/ExtensionsSettings.js\":\"bcf99dfbfaf636da\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/actions.js\":\"1b9e9f64d63d5440\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/config.js\":\"72ff18be76f9033b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/dataExtension.js\":\"8a5d3ab745e8b4e2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/effect.js\":\"772342f2b150ec23\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/index.js\":\"04274abd0ae93974\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/propertyEditorOverride.js\":\"d50fe2c2db001903\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extensions-settings/useToggleTree.js\":\"80ac0e859a454d12\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extract-type/ExtractTypeDialog.js\":\"6ce9f5c34aaa0ef7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"6e9809549c8e9bf8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extract-type/PropertyShapePicker.js\":\"a02adec26f589d68\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extract-type/action.js\":\"fc80d37f8b3d95af\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/extract-type/index.js\":\"f99db319869367ad\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/FindReplaceDialog.js\":\"93ddc28ae1bf0bae\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/HeaderItem.js\":\"04a8ffaefdfccd57\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/dataExtension.js\":\"e8ce0edca3afdd96\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/index.js\":\"8487abf86624e439\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/search.js\":\"b38e1b1cdf6ac096\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/toggleStore.js\":\"2b46d2b481d7826a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/LocationPropertyEditor.js\":\"57512368e7c4b5fc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/MapView.js\":\"4717d8ad4077f73d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/blockTypes.js\":\"a9c09faa997a1483\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/codeMirrorExtensions.js\":\"e55519c3a828cb56\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/createOrFindPlace.js\":\"2795d5e9ecd1fe7a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/currentLocation.js\":\"582551e0911e2e89\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/dataExtension.js\":\"0a3d5abf81af34da\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/geoContentDecorator.js\":\"c046a61e7534d025\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/googlePlacesClient.js\":\"1c07fa0de5b09527\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/index.js\":\"e7eace127af4b57a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/locationsPage.js\":\"0fa21dc022755fe9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/mapViewport.js\":\"2f12461bd4af88d2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/pickCurrentLocation.js\":\"161e278bb86c488d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/placeAutocomplete.js\":\"808dbe8b6284a155\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/placeNameCollision.js\":\"5ce1b198625baf76\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/properties.js\":\"34e3ac9bff05304a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/propertyEditorOverrides.js\":\"4596cf8536a9b1fe\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/query.js\":\"e7645521d7454048\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/geo/usePlaceSearch.js\":\"b2ec4cc9cc0a59b6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"676fa271595ba76b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"f43a1bf3d9e6a117\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"fb638f50dd311608\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/config.js\":\"88ac78c8afea6ffa\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/dataExtension.js\":\"ef610e35fe1050cc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/facet.js\":\"61136ed6145a5e8b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/grouping.js\":\"3186cf82267a87c2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/index.js\":\"3f4782f6d590533c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"09bfa9a424ff32b5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/query.js\":\"4f08ce8b67c3b299\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/resolveConfig.js\":\"1ce4cc1acfc2d2b9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"679401cdbcfd00e5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"bc0521d3c35f893d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/HtmlDocumentContent.js\":\"2754b4279c5e84c3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/HtmlFrame.js\":\"fb5584abf34eef02\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/actions.js\":\"600be4ef28f75c60\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/blockType.js\":\"8f70a6776e00b324\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/confirmRunScripts.js\":\"697bbca8c96d63fa\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/dataExtension.js\":\"3e8b66744451cc45\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/frameAnnotations.js\":\"18c296e48c43a1eb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/frameDocument.js\":\"f1f064fc7935a528\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/frameTheme.js\":\"fd2978f0664dafa8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/index.js\":\"d1f7fb181b32a1f0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/scriptConsent.js\":\"c164d22fff7cd49a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/sourceMap.js\":\"d2cc5dd9838a95d3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/html-document/useDocumentScripts.js\":\"f497b14b781dedb0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/index.js\":\"b88303f1790c99fc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/record.js\":\"29ec6173fadf2e32\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/recordStore.js\":\"c387e4379b7af73a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/responsiveness.js\":\"5b9d83389c592626\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/schedule.js\":\"edd3f8cbe8f1636f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/interaction-metrics/sessionContext.js\":\"162ac8d95e6831c1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"ef20871df98fbeaa\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"53c67c91dfc73b2d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/actions.js\":\"24e4957c38cfbbba\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/config.js\":\"110f2bf3dd810dcb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/dataExtension.js\":\"9ce86acbf8c743b8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/effect.js\":\"3a2c457038096b59\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/index.js\":\"c27e02a5e56cf34f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/keyCapture.js\":\"a97fe710b5e0cb11\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/overrideStore.js\":\"1a45acdac4f19617\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"0597f7e8156c7f2a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/HeaderItem.js\":\"f136a08f55826dec\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/LeftSidebar.js\":\"7b4932f435ac923a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/actions.js\":\"cd0ac5f743293286\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/facet.js\":\"3b28feeec9a3cab9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/index.js\":\"799855c8f0158565\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/shortcuts.js\":\"844a4b03f9b9b83e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/left-sidebar/toggleStore.js\":\"2dd8d7c601faa148\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/merge-blocks/MergePicker.js\":\"66209f95dabea3b5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/merge-blocks/index.js\":\"0dd4f599117f2d19\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/merge-blocks/mergeAction.js\":\"8407afecfebda893\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/merge-blocks/strategy.js\":\"ba22fa3a88e9e182\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-bottom-nav/Button.js\":\"a4565630edf0c977\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"e82fc53c08fad7ce\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-bottom-nav/defaultItems.js\":\"9cd9aed1fd110675\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-bottom-nav/facet.js\":\"3059ffbcb288b68b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-bottom-nav/index.js\":\"67fdefcfc94fd2e2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"2266ee9f986f1dda\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-keyboard-toolbar/actions.js\":\"266a9eb0587339ca\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"8d1c4dc33d3e900f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-keyboard-toolbar/facet.js\":\"fe73e47026c9cf66\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/mobile-keyboard-toolbar/index.js\":\"efee66f8272cacc1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/MoveDestinationPicker.js\":\"ce847e146d636f05\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/blockSubtreeMembership.js\":\"99da49ce126cd89b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/contextMenuItem.js\":\"f0745e0702521253\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/index.js\":\"3ccb2dea49f29f6b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/moveAction.js\":\"61e4bc374d58f691\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/moveBlocks.js\":\"0dffa3688f0bc17d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/move-blocks/selectionAfterMove.js\":\"8192c860061a876b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/TutorialBanner.js\":\"e60e6f91bfb13084\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/action.js\":\"744f90de0032384f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/bannerDismissal.js\":\"cbd7aa1263fd1b9e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/documents/cheatSheet.js\":\"2cc188d5b6c28639\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/index.js\":\"09da702ae3a0b5ba\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/keys.js\":\"1af6d9abcb285daf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/landing.js\":\"a8f2169ca50ade81\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/outline.js\":\"7feea971278c2011\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/onboarding/seed.js\":\"c5a8a4456387d869\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/PerfTrendDialog.js\":\"b92e281a0b331095\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/analyze.js\":\"7c8c42f5d5e2ba01\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/diagnosticsSource.js\":\"2dffa020e7084555\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/index.js\":\"8dfa7293421dc74e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/load.js\":\"4ac31bacc7702155\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/monitorRun.js\":\"5241f4a960bf5946\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/schedule.js\":\"c98d88af91c13041\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/series.js\":\"eef7e200ed0e3641\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/store.js\":\"0feab4e8d36a543b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/trendAction.js\":\"daa035f40a00bbac\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/perf-monitor/verdict.js\":\"f64b31efb629cf45\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/plain-outliner/clickToEditAction.js\":\"9c47b633c7496a99\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/plain-outliner/index.js\":\"a6f6be26bd5ad4f9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/plain-outliner/interactions.js\":\"ec9dea0859c42175\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"eeeee35bbe3772d9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/MigrationGate.js\":\"693c22cd7b2136c2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/MigrationGateDialog.js\":\"099db38ec7f58df4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/action.js\":\"8b8e407b6d1760b8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/index.js\":\"ed882ececc5fb040\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/localRunMessage.js\":\"f2ac129c8af22b13\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/plugin.js\":\"2c5d5f8fa7891a24\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/progressReport.js\":\"0840d571be810213\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/properties-migration/sweepProgress.js\":\"8d04756ee027ca42\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/FieldRowRenderer.js\":\"00b48edb063888a8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/ValueRowRenderer.js\":\"97429f89239a8db8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/actions.js\":\"64642dd0b9e02e7e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/autocomplete.js\":\"8985648af82607e3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/fieldRow.js\":\"47fa52ba794d870f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/index.js\":\"a2508976f6ca3e59\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/referenceWarning.js\":\"a25437c669bfbc49\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/valueAutocomplete.js\":\"13dd234a4236a73a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/property-rows/valueSchema.js\":\"caebb08658b9ddf3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/HeaderItem.js\":\"1811422c741c18af\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/QuickFind.js\":\"4c3ded895698029f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/index.js\":\"bd953642b3a8ca46\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/recents.js\":\"74b28ccead9ea2db\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/resultItems.js\":\"8de031655096779d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/selection.js\":\"e5b8854defb0e828\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/quick-find/toggleStore.js\":\"c21db65c85a2dfd2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/recents/HeaderItem.js\":\"473157b434008702\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/recents/RecentsPageBlockRenderer.js\":\"680a3398f2fc53d5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/recents/grouping.js\":\"6a42f4f24900c798\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/recents/index.js\":\"f65822e6c0aec703\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/recents/target.js\":\"d64859bdf3269ef2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/codeMirrorExtensions.js\":\"6795903a218ac6dc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/contentPrefill.js\":\"882104893d1dd24b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/dataExtension.js\":\"af6df45f04eb9757\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/index.js\":\"c32117605cb12a5f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"7aea1ed52d94d5f8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/invalidation.js\":\"2b59b7b31a08ca4d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/localSchema.js\":\"8a1012984aff164f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/blockrefs/index.js\":\"889030533c4689b8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"7217508da4ea0854\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/index.js\":\"609fa1d9ac89bfc0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/referenceNode.js\":\"b370f10fa447f879\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/remark-reference-occurrences.js\":\"6937e68fb54b2c68\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"ba905318dcb0e0e3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/wikilinks/index.js\":\"0b46eea44af105e2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"cfa0697da062e629\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"2a19370dc1e39a7c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/mergeRetargetProcessor.js\":\"e66a973238b5c7aa\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/parseFence.js\":\"0c7cfb0e15f2057d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/referenceParser.js\":\"bc48e897f7b9207e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/referenceProjection.js\":\"27c02c98e486c4d0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/referencesProcessor.js\":\"d10b23b62243d117\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/renameProcessor.js\":\"6c4d9f11c4128862\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/references/spanReplacement.js\":\"3d47c72a22bd9472\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/rich-paste/htmlToOutline.js\":\"141df67396377105\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/rich-paste/index.js\":\"a8fcf719d4587718\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/rich-paste/normalizeClipboardDom.js\":\"d0e0bd37a6cdf5b9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/rich-paste/pasteDecision.js\":\"2b38235495aa93dc\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/action.js\":\"513b54a350081b05\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/blockIds.js\":\"f00b4d59e28b2a7a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/content.js\":\"f5d03aba39ef5c8f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/effect.js\":\"ed061edec8301543\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/ids.js\":\"a40b5182c6d50a3b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/import.js\":\"4c5be119ec7bb370\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/index.js\":\"cad79d72762846d3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/plan.js\":\"9047cdb6d7877072\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/plugin.js\":\"8e10921544655af6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/promotion.js\":\"742808b2d9f00ab7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/properties.js\":\"e5a076ece71eb9c5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/references.js\":\"7c473c8af1300b0c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/report.js\":\"67fcbf49ad142eb7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/roamMemo.js\":\"5d70e20946f1e44e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/runtime.js\":\"e695ca16097b5505\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/schemaReconciliation.js\":\"70fb87be57364aca\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/srsMarkers.js\":\"e60379bd06760552\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/todo.js\":\"47b507385785e9ad\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/typeCandidates.js\":\"e22b73a027b421c5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/roam-import/types.js\":\"96b0ff3de15f3f77\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/search-health/index.js\":\"8c9e69cf2af04a71\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/search-health/store.js\":\"7ab40801b4b812b2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/HeaderItem.js\":\"2d6144851bcb2730\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"67864feb35f04330\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/index.js\":\"8b7f91d0e98300a5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/model.js\":\"a700f9e736791e2d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/toggleStore.js\":\"d504f82eb98277d7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/shortcut-help/useKeyInspector.js\":\"13baf67523eaa279\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"b8768d53cd070fef\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/ShellDecorator.js\":\"cd42b0079dde4a96\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/actions.js\":\"3a730350320484d6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/exclusionsFacet.js\":\"16dddd1cc8a97818\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/index.js\":\"b50d925567e56858\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/shell.js\":\"02c27bf15cfc1b11\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/surface.js\":\"f992b572d4733d60\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/spatial-navigation/walker.js\":\"6be413366418958c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/RescheduleToast.js\":\"ffaf1202960c8ef5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/dataExtension.js\":\"bc24487b88bdcc0f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/index.js\":\"7d3a2264a18fc98e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/indicator.js\":\"68764f0b4c0e2541\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/moveSrsState.js\":\"ee646fe11e66cba8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"4cd5bf3cd1148335\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/scheduler.js\":\"333a8683990f17ea\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/schema.js\":\"4fa4a88cafdc28df\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"5eb623d11a909633\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/srsClipboard.js\":\"d9ca408d0aca7ced\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"7c04ebd612412810\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/DailyNoteReviewHint.js\":\"a07063c02f1a4294\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/DeckPicker.js\":\"cf35adebee485aaf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/ReviewControls.js\":\"c3315b4d67fae8e5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/ReviewDeckRenderer.js\":\"f252cfd96fe24041\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/ReviewSession.js\":\"8738cedb8bc3050c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/actions.js\":\"5db18e0034f4109d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/archive.js\":\"a2f8553d44c87a08\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/dataExtension.js\":\"4a1ff422c717cc7b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/deck.js\":\"4a21f4a9921243cb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/dueQuery.js\":\"c4f4bc6436fb1307\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/gradeDecision.js\":\"4f19ec29525d60f4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/index.js\":\"7d5b77a71cc1c442\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/keyHints.js\":\"2ab7a20117b3ba66\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/reviewCardLayout.js\":\"e4e2bebba976f975\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/reviewProgress.js\":\"7f9dd617966ea48a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/schema.js\":\"e259dbaf0c92baf6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/srs-review/useDueCards.js\":\"faf00408d9355d30\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/startup-metrics/index.js\":\"bb7b2bd7e31bfdf0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/startup-metrics/record.js\":\"2e776ee69d907969\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/storage-persistence/index.js\":\"32657109eaccd315\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/storage-persistence/persistenceStatus.js\":\"573357a9a40ca955\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/storage-persistence/requestAction.js\":\"c2658f61bc1ebb59\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/supertags/TypeChipsDecorator.js\":\"1c6ed3115f385d58\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/supertags/codeMirrorExtensions.js\":\"501db436be69be3f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/supertags/index.js\":\"ad93a210c54414a1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/supertags/typeAutocomplete.js\":\"3d378504dc2ff35b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"398d4a4dab7f8cca\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/actions.js\":\"1ff86d873463662c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/anchor.js\":\"044a1389e70a4a56\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/events.js\":\"413e58e54f9ba02e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/gestureActions.js\":\"da0610f92c28b934\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/index.js\":\"cda617aaae23641f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"8009f1e9734311d3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/sync-metrics/collect.js\":\"cf756ba5a1beb897\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/sync-metrics/index.js\":\"84f317e1db4d5bbe\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/sync-metrics/record.js\":\"28c481030c1724b0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/RejectionDialog.js\":\"4018c4436a16ac57\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/SystemStatusHeaderItem.js\":\"0f4b595e0e009a39\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/index.js\":\"f506b5b40bdd9012\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/model.js\":\"7fee84cc37426a89\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/queueCounts.js\":\"43a945c11c2d38de\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/rejectedHelpers.js\":\"c8e1b57c56dc875c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/rematerializeAction.js\":\"2fd09de31836e992\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/system-status/useHysteresis.js\":\"82c896856307205c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/ColumnHeaders.js\":\"b35415b59b1aa2a5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/QueryUi.js\":\"e75513eaa56efbeb\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/TableLayout.js\":\"106c3fa3dc46cf5f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/actions.js\":\"f629c1b7916d62d0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/cellEdits.js\":\"aeb9f1c8abc049ae\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/childrenViews.js\":\"debfc9fa041e6dd1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/columns.js\":\"fa1254a016ae0030\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/controller.js\":\"ab158f1bb2778618\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/convert.js\":\"2f5151d35a68c1f0\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/dataExtension.js\":\"50a8740ddd6472ea\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/index.js\":\"620637153059c8ed\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/keys.js\":\"2ce64f1d395881df\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/model.js\":\"be3fb026aa4914ac\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/QueryText.js\":\"2124aa70271796c7\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/backfill.js\":\"ef458c98cb3de5a4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/completion.js\":\"9b244fd039fc75c6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/format.js\":\"c96f4b50d6ac6731\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/parse.js\":\"8d65c332cca84daf\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/queryValue.js\":\"7ccc56a0885eff43\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/registrations.js\":\"e6189c13de0acf8b\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/query/source.js\":\"413aa4e964d3b587\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/registry.js\":\"152bd96f0a42f2a3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/rowGutter.js\":\"b57c132a39de8bc4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/rowVerbs.js\":\"c708a8c28f6c9c63\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/schema.js\":\"88a2a044a8015f23\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/tables/sort.js\":\"1d9e9d3647bb79b6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/theme-toggle/effect.js\":\"f088fb8114016b06\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/theme-toggle/index.js\":\"f62a25d0ebb36c3e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/theme-toggle/theme.js\":\"ba531b93c87c6cc3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/todo/actions.js\":\"20eb5ecba701465e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/todo/dataExtension.js\":\"0afb1bbdeef51aa6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/todo/index.js\":\"ea49b8d7a38c9cc8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/todo/schema.js\":\"5a827fefd01be5f8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/TouchSelectionLayer.js\":\"af55e7757182f5c5\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/actions.js\":\"ef9068726c974f54\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/defaultItems.js\":\"a5677cd7faf986b8\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/facet.js\":\"8601a8e5687a47c6\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/holdRecognizer.js\":\"eaeee36233c92647\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/touch-selection/index.js\":\"372440a6941e24ee\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/update-indicator/UpdateIndicator.js\":\"9642956979a4c8f9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/update-indicator/index.js\":\"5b2d197efa22f0d2\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/update-indicator/loadTimes.js\":\"c8092231eb612e88\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/VideoNotesRenderer.js\":\"dc79c27da25ea8e3\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/VideoPlayerRenderer.js\":\"b57b5b5bf1321b5c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/VideoTimeStamp.js\":\"04b477d552e3a32c\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/actions.js\":\"8566b61a2e5a0288\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/index.js\":\"ec3d31e190426dff\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/markdown.js\":\"950e509607d234c9\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/notes.js\":\"f23b17e48191a125\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/registry.js\":\"0ef4db081654adb1\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/remark-timestamps.js\":\"1cd1f5eca3a210b4\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/video-player/view.js\":\"3537fe8d7f2467ef\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-link-hints/LinkHints.js\":\"69ebf8a924e0bd1f\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-link-hints/index.js\":\"60e5ec58aef7b2ae\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-link-hints/model.js\":\"ddf9e81cb579304e\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-link-hints/settings.js\":\"83a8b67a5fdaae5a\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-normal-mode/actions.js\":\"6ea0a7a65e6a335d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-normal-mode/index.js\":\"fb5b14a4faad923d\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/vim-normal-mode/interactions.js\":\"cc0613ae7d237f64\",\"/knowledge-medium/pr-preview/pr-1958/src/plugins/workspace-header/index.js\":\"f190f453834a1c97\",\"/knowledge-medium/pr-preview/pr-1958/src/registerServiceWorker.js\":\"214dd5a6aca717bb\",\"/knowledge-medium/pr-preview/pr-1958/src/requestPersistentStorage.js\":\"0a0b503256b3afe5\",\"/knowledge-medium/pr-preview/pr-1958/src/services/authRequestDeadline.js\":\"5b5614f935ccf939\",\"/knowledge-medium/pr-preview/pr-1958/src/services/authStorage.js\":\"e5093e84d2c57158\",\"/knowledge-medium/pr-preview/pr-1958/src/services/powersync.js\":\"128a442aaea9e763\",\"/knowledge-medium/pr-preview/pr-1958/src/services/supabase.js\":\"c0a7c04174ce78fc\",\"/knowledge-medium/pr-preview/pr-1958/src/services/uploadErrorClassifier.js\":\"9e3310ad90463f01\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/ActiveContexts.js\":\"70cb9c9493b1561f\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/HotkeyReconciler.js\":\"7d4f40344c3cd834\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/WipeLocalDataDialog.js\":\"8a46aa164476f1e8\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/actionDispatch.js\":\"0e881808e0a67f24\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/actionKeyHints.js\":\"2ac50630c96991d9\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/actionRefItems.js\":\"000d2a3bb4470be7\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/applyKeybindingOverrides.js\":\"560c1e8e09161fca\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/blockActions.js\":\"0ba0d071b8d6bd29\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/blockMergeGesture.js\":\"71826bb817d94865\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/canonicalizeChord.js\":\"584b697436e0cf76\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/defaultContexts.js\":\"943faae10a275e75\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/defaultShortcuts.js\":\"eb4a0595ded48765\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/effectiveActions.js\":\"045b3d5722114b72\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/formatChord.js\":\"de35eb0f37c707ac\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/gestureAction.js\":\"237254e70b011403\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/gestureBinding.js\":\"11e66b8a8ba0a8c1\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/holdRegistry.js\":\"d6b56a135a0850a3\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/keybindingConflicts.js\":\"6ca13ff6243eb6c6\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/keybindingOverrides.js\":\"d973ad8a18030bcb\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/pointerAction.js\":\"8bc36b48cf9b24b6\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/resolve.js\":\"cabd4cdac632e41c\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/runAction.js\":\"b4581b4274982a6d\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/sequenceMatcher.js\":\"40ecb2fe60a440ce\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/types.js\":\"273f918b455ba26c\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/useActionContext.js\":\"ef095bd3b5a793b3\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/useActionDiscovery.js\":\"bb631fe81d930cd6\",\"/knowledge-medium/pr-preview/pr-1958/src/shortcuts/utils.js\":\"b8e7139119174081\",\"/knowledge-medium/pr-preview/pr-1958/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1958/src/sw/bootStore.js\":\"47fc744dd2696f91\",\"/knowledge-medium/pr-preview/pr-1958/src/sw/previewDatabases.js\":\"d5766bda6f7f3876\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/byteTransform.js\":\"8068e0cda44f8528\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/attachmentCleaner.js\":\"11b067b8da21367f\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/attachmentParts.js\":\"fa3f567fa4ecfa4a\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/bundleParts.js\":\"5b46cd6d5ffadc76\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/bundleRecord.js\":\"71c2ed1d0da3abc5\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/manifest.js\":\"7d9f93c3633aa826\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/takeBundle.js\":\"9bb95e98b27e52d2\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/bundle/verifyBundle.js\":\"8e9c1697625d2ab2\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/cleaningStage.js\":\"da2e2e7774131fc3\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/conversionKey.js\":\"b351eca88bb70c18\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/conversionServer.js\":\"45ca38b292bda935\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/flip.js\":\"c88f8d2b98ee8e2a\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/flipAttempts.js\":\"cc28758f6a527906\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/pages.js\":\"9908eca329fa3b76\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/preflight.js\":\"eabf2d3713266cf1\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/reseal.js\":\"e89a62ba90df03ef\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/runConversion.js\":\"8707264852bf250c\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/runLock.js\":\"f9cebdea61d4c25e\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/sealing.js\":\"14d8247fa54a5557\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/sealingStage.js\":\"71bf18b52a236827\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/stage.js\":\"015dec4382f495e4\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/conversion/verifyReseal.js\":\"55a9fecefe5ebc45\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/aad.js\":\"6f2d7e6703cc8d5d\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/aead.js\":\"4d1fb566880561a1\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/base32.js\":\"4148e9f44b7ef6b2\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/base64url.js\":\"0fd7a5fda42d690b\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/binaryEnvelope.js\":\"ce7a5e1c34b4a495\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/byteAead.js\":\"f65a1e052f50d068\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/canary.js\":\"22912e618ec22050\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/contentHash.js\":\"8c45fca455a2cbfb\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/contentKey.js\":\"2e32010aa6fbf46a\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/derivedIdNamespace.js\":\"83c881c3c4127938\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/envelope.js\":\"15352fcc862c3383\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/hex.js\":\"089482bac628b98c\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/sha256Hex.js\":\"f540d7cd6d43133c\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/crypto/workspaceKey.js\":\"e2fd7d483af069fe\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/conversionState.js\":\"ed68043b715b29d8\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/flows/createEncryptedWorkspace.js\":\"c68abf0f846fceec\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/flows/pastedKey.js\":\"28942b15795f96b8\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"85470bb87158f3c5\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/flows/upgradeWorkspacePin.js\":\"b1b3bead4a8591f3\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/keyStore.js\":\"ee01628565347332\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/mintWorkspaceKey.js\":\"6f9502e2382a95f9\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/modePin.js\":\"bf7ac5908ff89280\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/openWorkspaceKeys.js\":\"25201e77b693f426\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/resolveWorkspaceEntry.js\":\"c45526a43715642b\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/resolver.js\":\"f88f3357a099bda1\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/keys/workspaceAccess.js\":\"e674939a8c09c58d\",\"/knowledge-medium/pr-preview/pr-1958/src/sync/transform.js\":\"81a42e3d890e1e10\",\"/knowledge-medium/pr-preview/pr-1958/src/themeBootDefaults.js\":\"d5b01c1278e0f11e\",\"/knowledge-medium/pr-preview/pr-1958/src/types.js\":\"e3b7b680cd3373b5\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/ClientLocalSettings.js\":\"ea9f559978013f22\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/abortableSleep.js\":\"1e0af47543844b62\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/array.js\":\"b6a5fdcded976978\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/backlinkAutocomplete.js\":\"09f8b9cd5b8e53ab\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/blockCrumbs.js\":\"d4a3347e5b7cd663\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/blockrefAutocomplete.js\":\"51d00a85db1843aa\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/cadencedIdleJob.js\":\"49fa9090f64a208e\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/callbackSet.js\":\"e36a95e122c7d0b3\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/clientId.js\":\"b37763fe0eeabb60\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/codemirror.js\":\"647459bd4b007be9\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/codemirrorCompletion.js\":\"2fce1fbcc8b08965\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/copy.js\":\"86e3ff701f064a48\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/dailyPage.js\":\"e56516ac6d5d1be5\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/dbForensics.js\":\"da6cb81e22cbf887\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/dbForensicsHooks.js\":\"23fd0f7133215084\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/deleteBlockThroughUi.js\":\"7105d3f9931b437e\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/dialogs.js\":\"1d3c10988f9777c1\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/dom.js\":\"6edfbbe1d34611fe\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/downloadBlob.js\":\"9f3c215500739064\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/drawnWalk.js\":\"a2a70a835589dfde\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/exportSqliteDb.js\":\"617990a2b9515fcd\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/fileSystemAccess.js\":\"bb3af5ebdf8a6835\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/flipSlide.js\":\"b977b94f2b59d238\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/fnv1a.js\":\"da2c2e69266a1075\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/formatBytes.js\":\"42f01029f3eef1bb\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/fuzzyRank.js\":\"5a8d28768e3a1d64\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/idbKeyedStore.js\":\"10b38a274fb85bad\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/idleCallbackPolyfill.js\":\"187276da3069d996\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/keyboardAwareScroll.js\":\"0329fbaa6ed87c1a\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/keyboardViewport.js\":\"05e90e233bd080ed\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/lastWorkspace.js\":\"0dd1e690fcea1476\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/layoutColumns.js\":\"03c9ab777ef47b73\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/layoutSessionDom.js\":\"ba7ff9eb8e16e4d4\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/layoutSessionId.js\":\"fba1afab5e9064ac\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/linkClickGestures.js\":\"851626c345aca6db\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/linkTargetAutocomplete.js\":\"c421b57d6c04d149\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/localDbCorruption.js\":\"12195f9b50c81fb5\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/localDbRecovery.js\":\"84959f5c3f0c03e2\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/markdownParser.js\":\"98ffb5a5029ac8e6\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/memoize.js\":\"68f67966ad345a29\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/nameFieldCommit.js\":\"567ca57a13785864\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/nameList.js\":\"ec577b49c5053f87\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/navigation.js\":\"d37c076fa79cfe28\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/omnilinerNamespace.js\":\"b8d0cd67e339eee3\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/opfsPageScan.js\":\"863d6c48c2eeccc9\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelClearance.js\":\"2a7f6c8ba88163ae\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelHistory.js\":\"eed3786a0b97f28d\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelLanes.js\":\"318a108022e9f1e9\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelLayoutProjection.js\":\"a1a9ee5f31148e1a\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelScrollAnchor.js\":\"be969c37ef83bfc0\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/panelUrlFlags.js\":\"5ec571db60050037\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/platform.js\":\"6fa8409c5a59640c\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/pluralize.js\":\"66f5e4447b6da497\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/propertyCreation.js\":\"a9e656234924029e\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/propertyNavigation.js\":\"8b003648c82e37a5\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/propertyValueContext.js\":\"296e0a0dcd637e03\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/react.js\":\"cd3da09640169fb5\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/relativeDate.js\":\"93fa93bf01aaa8d3\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/relativeTime.js\":\"b1beef979ac52c6a\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/renderScope.js\":\"8c90547687875c43\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/resolvedThenable.js\":\"3a149311489de130\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/routing.js\":\"4e5a02e955139c98\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/safeMode.js\":\"31f799fa3cf4ce34\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/scheduleIdle.js\":\"9a2836d4eadba16c\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/screenWakeLock.js\":\"50a2bd5f14269120\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/selection.js\":\"d63121b256798baa\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/softKeyboardGrab.js\":\"0dfbef7737fa62ba\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/startupTimeline.js\":\"3e3dbdb1a511052d\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/state.js\":\"442c10f83e4a3b28\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/string.js\":\"8ef4bd3fd89f2b5f\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/surfaceZoom.js\":\"49e9295928f56764\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/time.js\":\"7a73579433b8d458\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/toast.js\":\"3fec8e7b43db950c\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/toggleStore.js\":\"93dea4aea4abf28a\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/untilStopped.js\":\"e0800d9c1b68fbb6\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/userActivity.js\":\"3318885909046af3\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/viewTransition.js\":\"30b548c56d84da84\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/viewport.js\":\"014ca0edb867eb92\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/webLock.js\":\"693ab1f2853a465b\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/workspaceRecovery.js\":\"ab6fa3b565a1c83a\",\"/knowledge-medium/pr-preview/pr-1958/src/utils/workspaceSnapshotStore.js\":\"7e3a5911f1b0ae3e\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-compiler-runtime.js\":\"def6120082b47055\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-client.js\":\"ee6842bcac4e44f8\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-server-edge.js\":\"2908214e97dc2944\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-server.js\":\"e1923a0d4020e3f2\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-static-edge.js\":\"225eb38d7ca8bd86\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-static.js\":\"f1f87c5bbfa84359\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom-test-utils.js\":\"328d826352073010\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-dom.js\":\"0514e13a799ad7af\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react-jsx-runtime.js\":\"53c993e63bca89a6\",\"/knowledge-medium/pr-preview/pr-1958/src/vendor/react.js\":\"8501a11b03651353\",\"/knowledge-medium/pr-preview/pr-1958/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1958/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1958/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

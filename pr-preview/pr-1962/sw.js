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
		buildId: "879be37bd735-21e6ef43",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1962/\":\"d3d9fddd7961592d\",\"/knowledge-medium/pr-preview/pr-1962/index.html\":\"d3d9fddd7961592d\",\"/knowledge-medium/pr-preview/pr-1962/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1962/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1962/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1962/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1962/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1962/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1962/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1962/assets/FacadeVFS-DrYt6pm2.js\":\"00b6271c4c55c392\",\"/knowledge-medium/pr-preview/pr-1962/assets/OPFSCoopSyncVFS-DFNoQMGi.js\":\"8a29da5ed9a2dab1\",\"/knowledge-medium/pr-preview/pr-1962/assets/OPFSWriteAheadVFS-BxjnpJXW.js\":\"adde0e01c6c379cb\",\"/knowledge-medium/pr-preview/pr-1962/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1962/assets/wa-sqlite-CtubSDu_.js\":\"7cd9bfa06201a838\",\"/knowledge-medium/pr-preview/pr-1962/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1962/assets/wa-sqlite-async-Cn78QEC2.js\":\"1b97ffa9f51ac7eb\",\"/knowledge-medium/pr-preview/pr-1962/assets/worker-5j0783V9.js\":\"369a9c0a57d55213\",\"/knowledge-medium/pr-preview/pr-1962/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1962/chunks/app-C7FTcYQV.js\":\"9c5b186a16bd60e6\",\"/knowledge-medium/pr-preview/pr-1962/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1962/index.js\":\"9e558ced28b2b055\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1962/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1962/assets/AccessHandlePoolVFS-CT6gqv57.js\":\"dc6cf645180dfc10\",\"/knowledge-medium/pr-preview/pr-1962/assets/IDBBatchAtomicVFS-B_z_aMhv.js\":\"45b32b5b850fdfa1\",\"/knowledge-medium/pr-preview/pr-1962/assets/MemoryVFS-DLsq17vl.js\":\"69412afb820e6e44\",\"/knowledge-medium/pr-preview/pr-1962/assets/SimpleOpfsFileSystem-DKRXeJRq.js\":\"4b988666729ed556\",\"/knowledge-medium/pr-preview/pr-1962/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1962/assets/mc-wa-sqlite-DXtES0ND.js\":\"0d5429f1da55a1ce\",\"/knowledge-medium/pr-preview/pr-1962/assets/mc-wa-sqlite-async-BLtblj2w.js\":\"b5a46ca75241c1ec\",\"/knowledge-medium/pr-preview/pr-1962/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1962/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1962/chunks/AccessHandlePoolVFS-lNb7puv6.js\":\"49f0722c33aad1b7\",\"/knowledge-medium/pr-preview/pr-1962/chunks/FacadeVFS-B6Xmu7ZY.js\":\"2a30741c9df3927c\",\"/knowledge-medium/pr-preview/pr-1962/chunks/IDBBatchAtomicVFS-DXVm_6rJ.js\":\"8ed676bdf78bf478\",\"/knowledge-medium/pr-preview/pr-1962/chunks/MemoryVFS-CaUSxDoK.js\":\"c9b9aabb101f3097\",\"/knowledge-medium/pr-preview/pr-1962/chunks/OPFSCoopSyncVFS-CUoo9Iz6.js\":\"a8768d3614c876c6\",\"/knowledge-medium/pr-preview/pr-1962/chunks/OPFSWriteAheadVFS-B9ivbsAg.js\":\"6ee6ab13ed99eb04\",\"/knowledge-medium/pr-preview/pr-1962/chunks/Preview-deRmJKWc.js\":\"49a55514a7edb571\",\"/knowledge-medium/pr-preview/pr-1962/chunks/SimpleOpfsFileSystem-2oluVx7F.js\":\"56081bd3a5ef3154\",\"/knowledge-medium/pr-preview/pr-1962/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1962/chunks/card-BsjAwInb.js\":\"fa7fe8085992b584\",\"/knowledge-medium/pr-preview/pr-1962/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1962/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1962/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1962/chunks/dist-Ds_RTi5r.js\":\"71a09a4603b24208\",\"/knowledge-medium/pr-preview/pr-1962/chunks/freezeExtensionImports-6gkqyLds.js\":\"8cb7ceb93b740790\",\"/knowledge-medium/pr-preview/pr-1962/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1962/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1962/chunks/mc-wa-sqlite-DdJ_-UZt.js\":\"81171d915b7e25ac\",\"/knowledge-medium/pr-preview/pr-1962/chunks/mc-wa-sqlite-async-CApJ9R4S.js\":\"bb7092234ba33971\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-B96zWnvR.js\":\"bd7b9199649287bb\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-CVGGsO7s.js\":\"82dbc20a3b98abb8\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-DKciAJak.js\":\"44fbbc49aabb860e\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-DLn_wjD_.js\":\"7340335b7d9da4a7\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-DMBB-xQr.js\":\"a14c3590d5ba3605\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-Dez0UmBv.js\":\"51b9aa0a6733ea85\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-Dgkyyqnn.js\":\"669490244f45fcb3\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-Dxe7Q4y2.js\":\"f5f63b0e1707a86c\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-dom-server-legacy.browser.production-VDVsRSO3.js\":\"2b2e7cc0d5962ab2\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-dom-server.browser.production-BzQFgL21.js\":\"99f45425a78efa3f\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-dom-server.edge.production-u3Mer4oe.js\":\"ef9ab755803e98fd\",\"/knowledge-medium/pr-preview/pr-1962/chunks/server.browser-D_MrsbDY.js\":\"fbe7175175d304cc\",\"/knowledge-medium/pr-preview/pr-1962/chunks/textarea-DBQL7hYE.js\":\"c6446ac472129a8d\",\"/knowledge-medium/pr-preview/pr-1962/chunks/ui-CpxU2yNl.js\":\"44da0953a8fd62b0\",\"/knowledge-medium/pr-preview/pr-1962/chunks/wa-sqlite-C_JYz_28.js\":\"a71a3dbad67c2432\",\"/knowledge-medium/pr-preview/pr-1962/chunks/wa-sqlite-async-CxpnYJMT.js\":\"ddf4068a46442078\",\"/knowledge-medium/pr-preview/pr-1962/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1962/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1962/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1962/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1962/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1962/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1962/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1962/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1962/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1962/src/App.js\":\"c5971c1773cfcdc3\",\"/knowledge-medium/pr-preview/pr-1962/src/appUpdate.js\":\"bcc6d3e31b37357b\",\"/knowledge-medium/pr-preview/pr-1962/src/appVersion.js\":\"d4456d14b2d6b62a\",\"/knowledge-medium/pr-preview/pr-1962/src/bootstrap/initialLayout.js\":\"86399d72d8ceb073\",\"/knowledge-medium/pr-preview/pr-1962/src/bootstrap/openWorkspaceData.js\":\"66e2d577d30045e6\",\"/knowledge-medium/pr-preview/pr-1962/src/bootstrap/resolveWorkspace.js\":\"0e5419528341c5e0\",\"/knowledge-medium/pr-preview/pr-1962/src/bootstrap/workspaceBootstrap.js\":\"959379ad70ba0acc\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockComponent.js\":\"85aeaf540c7bec06\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockCrumbs.js\":\"13897f496b6f8cc0\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockEditor.js\":\"87ee33b719fc5bc9\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockLoadingPlaceholder.js\":\"49d746e0ba0af71d\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockProperties.js\":\"f94bf82b055c5ce8\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockSearchPicker.js\":\"4dfb1f7efb636add\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ConfirmBulkDeleteDialog.js\":\"b93294ac987c0476\",\"/knowledge-medium/pr-preview/pr-1962/src/components/DividerHandle.js\":\"cadc77a8d59c5155\",\"/knowledge-medium/pr-preview/pr-1962/src/components/DraftEditor.js\":\"68c18f6a636f7d05\",\"/knowledge-medium/pr-preview/pr-1962/src/components/GutterPill.js\":\"75db77b00f3dcd1d\",\"/knowledge-medium/pr-preview/pr-1962/src/components/Header.js\":\"dd06305439cf3ade\",\"/knowledge-medium/pr-preview/pr-1962/src/components/LazyBlockComponent.js\":\"a54a72e50fc1125d\",\"/knowledge-medium/pr-preview/pr-1962/src/components/Login.js\":\"1d358cf0955218fb\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ZoomableSurface.js\":\"efaddcce4131eee2\",\"/knowledge-medium/pr-preview/pr-1962/src/components/editModeKeepalive.js\":\"d3c484b642b13720\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyDisplay/PropertyDisplayScope.js\":\"7a84e065f66919aa\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"8a5f282dfca87fe1\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/RefPropertyEditor.js\":\"6602712d2422c68a\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/RefTargetTypePicker.js\":\"5657322f1dfcc0cc\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/SelectPropertyEditor.js\":\"52ce65282f8cd8b7\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/TypesPropertyEditor.js\":\"e344e0cb2f3b6c01\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/defaults.js\":\"83f5d07013199df3\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/kernelValuePresets.js\":\"30498a77bbb06778\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/selectablePresets.js\":\"4f2b8a8608e155d6\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/typesPropertyUi.js\":\"1e933f6393addd33\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/AddPropertyForm.js\":\"cb64670f7bcb25f6\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/PropertyPicker.js\":\"cb83dc1c61a902dd\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/PropertyRow.js\":\"b9bcf11f1fde2f5b\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/Rows.js\":\"42fcaf41b1db08d2\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/actions.js\":\"7b8affb07a3244de\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/declarationOnly.js\":\"36f1b3061b21b31f\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/layout.js\":\"111644630914a708\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/model.js\":\"fa9004d53e6be6fd\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/shapeUi.js\":\"9abceaee525523c7\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/shapes.js\":\"61b6e04c5518a911\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/usePropertyEditingActivation.js\":\"ebdc88bab9752ec9\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/visibility.js\":\"b6450b5593e2a6f9\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanelSections.js\":\"894038ba57b91da2\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/BlockEmbed.js\":\"bafeb52a14fc3ff0\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/BlockLink.js\":\"337149b41d2cc3bf\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/BlockRef.js\":\"be558ead93aa0a2b\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/CompactReferenceLink.js\":\"dfeb398c7cb59082\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/ReferenceLink.js\":\"4357391bafae12eb\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/cycleGuard.js\":\"443098762dec186d\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/cycleGuardContext.js\":\"bfcc89e14885175a\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/linkInteraction.js\":\"d804f49be5a673b2\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/referenceLayout.js\":\"630db65c06e67a85\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/useBlockRefAncestors.js\":\"61004fc56a9a7d17\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/BlockGutter.js\":\"9726be7c40709913\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/BlockInfoDialog.js\":\"9c8acaac08b576f6\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/BlockReadText.js\":\"c1b36cbd43b73525\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/BlockTypeBlockRenderer.js\":\"671990c7c2b14d14\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/BulletHoverCard.js\":\"9bd621764e9b55af\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/CodeMirrorContentRenderer.js\":\"1bf630c9f75e67b2\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"4d295ee350566311\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/ColumnResizeHandles.js\":\"e970b38cee757dc7\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"64530dfcae4099e8\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/DefaultBlockRenderer.js\":\"c30113eb192fe12c\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/LayoutRenderer.js\":\"49d2754a53bffed9\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/MarkdownContentRenderer.js\":\"d360b7844cde475c\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/MissingDataRenderer.js\":\"b59323d62a316a25\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/PanelRenderer.js\":\"b44368703a2846f6\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/PropertySchemaBlockRenderer.js\":\"3c79b82b4a8a8ffe\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/TopLevelRenderer.js\":\"a9d5e0b8684c2023\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/blockGutterMode.js\":\"a83de7d7cc1b7d8e\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/blockTitleText.js\":\"b67fcb75cdcf69b8\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/fieldCreationKeydown.js\":\"aa8677355e3dfbea\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/layoutRootContext.js\":\"64721e139a3119d9\",\"/knowledge-medium/pr-preview/pr-1962/src/components/typeChip/TypeChip.js\":\"eabbd1c42e2e8218\",\"/knowledge-medium/pr-preview/pr-1962/src/components/typeChip/chipStyle.js\":\"37043cf394672a16\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/anchored-floating.js\":\"a807a49ae195d313\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/button.js\":\"659a2b0066a311ed\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/card.js\":\"433c3738d53cfb6d\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/checkbox.js\":\"516af1a232b47665\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/collapsible.js\":\"4d7024f95199321e\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/command.js\":\"2c6985f9655ce017\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/context-menu.js\":\"4eae67d7933fd60d\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/dialog.js\":\"ad7cf8915f61bc0a\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/dropdown-menu.js\":\"32d11a03632d3668\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/floating-listbox.js\":\"2600f6095bd4ccf5\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/index.js\":\"31f77ea3659c0ae6\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/input.js\":\"daa32b368d7707ff\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/kbd.js\":\"92d19c104fb7706b\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/label.js\":\"be9d56c0db89a662\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/textarea.js\":\"46d986e234c19698\",\"/knowledge-medium/pr-preview/pr-1962/src/components/useEditModeYieldKeepalive.js\":\"602a337af1a63f55\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/BootFallback.js\":\"f98e03e978e01195\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/FocusedRowLazyMount.js\":\"ab8777e9078b38c2\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/LazyViewportMount.js\":\"a7a8c198e900d2e2\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/LocalDbCorruptionFallback.js\":\"dfa0b6c229c70b8f\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/error.js\":\"31fa930ac68b2954\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/lazyMountRegistry.js\":\"6dd603af5b6de105\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/suspense.js\":\"c0fae37bc60417a1\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/CreateWorkspaceDialog.js\":\"5f03a6867b39038f\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/PendingInvitations.js\":\"d2fdfc6d9d82eeb1\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/SyncProgress.js\":\"357c448e19fd505e\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/UnlockProgress.js\":\"cca8e6318fe89dfe\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/WorkspaceKeyGate.js\":\"41ea3d841b7ef32d\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/WorkspaceSettingsDialog.js\":\"25545b267538a5fd\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/WorkspaceSwitcher.js\":\"126b3b08d80b8192\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/WorkspaceSyncGate.js\":\"ed3169670eb0d60f\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/ConversionFlow.js\":\"179d7c644e5b9dd8\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/ConversionFlowHost.js\":\"80818c81fe5826e7\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/EncryptionSection.js\":\"faa634c7571205af\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/attachmentPrompts.js\":\"5fc99069c8045b40\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/bundleFolderPrompts.js\":\"54091266d4296c59\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/conversionFlowDeps.js\":\"7ce2a35de2f384ae\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/conversionFlowStore.js\":\"fdaf82088102fb0c\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/flowUi.js\":\"0e3443494dccbffa\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/useConversionRun.js\":\"dd9de966d552544e\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/keyUi.js\":\"ac1cd4b89f94c6c8\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/useCloseOnKeyLoss.js\":\"c1a2d78eb231962c\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/useCloseOnServerE2ee.js\":\"637a6b29fc855d6c\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/workspaceUnlocked.js\":\"eae55c5e83930e5f\",\"/knowledge-medium/pr-preview/pr-1962/src/context/backgroundSubtree.js\":\"370e671bfaadb08f\",\"/knowledge-medium/pr-preview/pr-1962/src/context/block.js\":\"01dd8b3d05972809\",\"/knowledge-medium/pr-preview/pr-1962/src/context/layoutWsContext.js\":\"ddaa692127201b92\",\"/knowledge-medium/pr-preview/pr-1962/src/context/propertyDisplay.js\":\"4aca7dce0587389d\",\"/knowledge-medium/pr-preview/pr-1962/src/context/repo.js\":\"53cc52c7a3b38f75\",\"/knowledge-medium/pr-preview/pr-1962/src/data/aliasClaim.js\":\"4351d76c9dab5eab\",\"/knowledge-medium/pr-preview/pr-1962/src/data/aliasSeatNamespace.js\":\"39032d118c4bc069\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/blockData.js\":\"7fb6ad2e175f8f32\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/blockType.js\":\"10b093885ae6db67\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/changeScope.js\":\"897322d5ee4e2df6\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/codecs.js\":\"386ad5e095e01460\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/derivedData.js\":\"6c27afd53a0ba1c1\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/errors.js\":\"8378240867b61101\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/events.js\":\"5e722d716ff67a63\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/handle.js\":\"28bfc0d9864b091e\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/index.js\":\"a9bddc0cbb2d8cb3\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/mutator.js\":\"55bba2562146b9ec\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/processor.js\":\"79562a6ca54f0474\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/propertySchema.js\":\"6585fbba80df74d2\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/query.js\":\"4cdbbc4eb59daac9\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/sameTxProcessor.js\":\"0291167b9b1fc8e7\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/schema.js\":\"28bfc0d9864b091e\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/tx.js\":\"28bfc0d9864b091e\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/typedBlockQuery.js\":\"92327126dd33c06d\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/user.js\":\"595dfb3b7d2d42ee\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/valuePresetCore.js\":\"40e98beb4e749810\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/valuePresets.js\":\"27955786dff2a888\",\"/knowledge-medium/pr-preview/pr-1962/src/data/attachmentCleanerIOVerb.js\":\"91b712422e0303fd\",\"/knowledge-medium/pr-preview/pr-1962/src/data/block.js\":\"36882949721ed808\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockCache.js\":\"ee8300d93ae05fd6\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockId.js\":\"90d0fefe2b1231db\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockLiveness.js\":\"a89f590e246b0dda\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockMerge.js\":\"1b6927b54cd2998f\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockSchema.js\":\"32a182d8dcc372d1\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockTypeLookup.js\":\"b903257d0f8b8eae\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockTypes.js\":\"ab102b08139b04ed\",\"/knowledge-medium/pr-preview/pr-1962/src/data/childrenView.js\":\"ba17fa4d146480af\",\"/knowledge-medium/pr-preview/pr-1962/src/data/clientContext.js\":\"716e5d9b87bf13b2\",\"/knowledge-medium/pr-preview/pr-1962/src/data/dbFileSiblings.js\":\"e44b1089408ec26f\",\"/knowledge-medium/pr-preview/pr-1962/src/data/definitionSeeds.js\":\"0b4da14026c87533\",\"/knowledge-medium/pr-preview/pr-1962/src/data/derivedIds.js\":\"4e17337a79fea440\",\"/knowledge-medium/pr-preview/pr-1962/src/data/drawnSubtree.js\":\"9a976eab7d92256b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/facetBridge.js\":\"ff9e577d63b758af\",\"/knowledge-medium/pr-preview/pr-1962/src/data/facets.js\":\"b407868cca6d46a8\",\"/knowledge-medium/pr-preview/pr-1962/src/data/globalState.js\":\"4b65af2ea8fe6127\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/aliasClaimRederiveProcessor.js\":\"a19b371a1f27595a\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/ancestorBatch.js\":\"409ac1c9abc29938\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/blockTypeTypeifyProcessor.js\":\"c39cbccf71208657\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/clientSchema.js\":\"7aade28d02405c72\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/commitPipeline.js\":\"2a585bfa7bb71b50\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/devAssertions.js\":\"0e1836845324d02e\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/firstSync.js\":\"fd0085ca318b88da\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/freshInitialLoad.js\":\"c96dfcf3957eb125\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/graphBackfillClaim.js\":\"8833c78423a55077\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/handleStore.js\":\"ceeb9785ef0c9e29\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/idleMarkerJobs.js\":\"cc6d8b513284092a\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/initialDownload.js\":\"9933ba4a0e08a862\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/initializeClientDatabase.js\":\"4987180efb5a4212\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/jsonCanonical.js\":\"f76240e19df7b049\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/kernelInvalidation.js\":\"20bca150900d43e9\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/kernelProcessors.js\":\"77844f125b162ebc\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/kernelQueries.js\":\"0dd99ac108a7152e\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/mergeTypeMembershipProcessor.js\":\"825f2caec9e993a2\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/normalizeReferencesProcessor.js\":\"d117b412378c555d\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/poolInstrumentation.js\":\"41ab1fb14c5f3a75\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/processorRunner.js\":\"b394f05bd367c512\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyCellBackfill.js\":\"5777c5cc1647321d\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyChildMint.js\":\"4444e3802de53975\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyChildrenProcessor.js\":\"192e7447a4a73371\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyDefinitionChangeProcessor.js\":\"ef5d8c55bb68cd49\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyDefinitionSynthesis.js\":\"0ff6183942f73662\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyKeyScan.js\":\"90b2d09be2f58d75\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertySchemaResolution.js\":\"2fd14d89fb22b881\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyValueEdits.js\":\"12112eadae360229\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/raiseProtocol.js\":\"58b867cab6116464\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/readBatch.js\":\"0362083c97c78eda\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/readerCatchUp.js\":\"8e4a9292b000c86e\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/refProjection.js\":\"633d1716699b85ff\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/referenceTargetLookups.js\":\"03a4fb02da1151f1\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/referenceTargetProcessor.js\":\"6766dec5261f647f\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/replayMerge.js\":\"cd6b9aba6370bdaa\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/sqlBinds.js\":\"7752ee2dd2d77df6\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"90441201b35cf878\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/arrivalProcessors.js\":\"9867d2ad75ccb5e0\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/invalidate.js\":\"ea27fcc856b0321a\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/materialize.js\":\"ffdcb36076059dcf\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/observer.js\":\"741c172e69baf20a\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/reconcile.js\":\"da5b9d290858573f\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/timingMetrics.js\":\"8ff3c8fac5c1cbaf\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/treeQueries.js\":\"c668af9cecd2b49b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/txEngine.js\":\"b08d77cff6ca79cc\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/txSnapshots.js\":\"01da6c6781b765a3\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/typedBlockQuery.js\":\"10fa8af6a1828cc1\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/undoManager.js\":\"a5d4b0e8a0dc0388\",\"/knowledge-medium/pr-preview/pr-1962/src/data/invalidation.js\":\"cdf0886b2b494ace\",\"/knowledge-medium/pr-preview/pr-1962/src/data/kernelDataExtension.js\":\"ef2f9bf7f0dd4fba\",\"/knowledge-medium/pr-preview/pr-1962/src/data/kernelPage.js\":\"7b4068aeef6c8f88\",\"/knowledge-medium/pr-preview/pr-1962/src/data/kernelValuePresetCores.js\":\"c18a050e24f58672\",\"/knowledge-medium/pr-preview/pr-1962/src/data/localDbCorruptionSignal.js\":\"28932d3dca1252dc\",\"/knowledge-medium/pr-preview/pr-1962/src/data/localDbStorage.js\":\"a73fd0d06d3d16a0\",\"/knowledge-medium/pr-preview/pr-1962/src/data/localDbVfs.js\":\"28a22c78ccca50e6\",\"/knowledge-medium/pr-preview/pr-1962/src/data/localSchema.js\":\"7f2f535711a97d81\",\"/knowledge-medium/pr-preview/pr-1962/src/data/maintenance.js\":\"ebb52a3bbfa947fd\",\"/knowledge-medium/pr-preview/pr-1962/src/data/mergeProperties.js\":\"8aa98f6c394d5bfb\",\"/knowledge-medium/pr-preview/pr-1962/src/data/metricsConsoleHook.js\":\"1e3fe56d8ec44501\",\"/knowledge-medium/pr-preview/pr-1962/src/data/migrationsPage.js\":\"eca19d68c6ae65c8\",\"/knowledge-medium/pr-preview/pr-1962/src/data/mutators.js\":\"ce844937513da0e8\",\"/knowledge-medium/pr-preview/pr-1962/src/data/orderKey.js\":\"f59d9cdb023b0263\",\"/knowledge-medium/pr-preview/pr-1962/src/data/orderKeyPlacement.js\":\"498a045278ed4da6\",\"/knowledge-medium/pr-preview/pr-1962/src/data/outlineSurface.js\":\"57e6bc57cf573330\",\"/knowledge-medium/pr-preview/pr-1962/src/data/pendingEditorContent.js\":\"03739a953089aa05\",\"/knowledge-medium/pr-preview/pr-1962/src/data/pendingUploadsSql.js\":\"3e0f215b54d4a872\",\"/knowledge-medium/pr-preview/pr-1962/src/data/pluginStateExtensions.js\":\"da9eac2a103cb53c\",\"/knowledge-medium/pr-preview/pr-1962/src/data/powerSyncLogger.js\":\"3bdbc6671eafe84e\",\"/knowledge-medium/pr-preview/pr-1962/src/data/projectorRuntime.js\":\"a08bcee45ef6a1da\",\"/knowledge-medium/pr-preview/pr-1962/src/data/properties.js\":\"71245b6f6a8033f9\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertiesPage.js\":\"5eb74145389cc051\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyChildren.js\":\"bebb35e9b5700a66\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyDefinitionFanout.js\":\"f72504b009f7681c\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyDefinitionMetadata.js\":\"203d291449408c47\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyDefinitionRegistry.js\":\"0feab03116f7ae5e\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyDisplayMode.js\":\"a77fe6b5f3085565\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyRowCreation.js\":\"79f260544927c5ef\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertySchemaCreation.js\":\"a1db653fdd27b783\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertySeeds.js\":\"fb674ac8928acf47\",\"/knowledge-medium/pr-preview/pr-1962/src/data/recentsPage.js\":\"77029a3676d7499e\",\"/knowledge-medium/pr-preview/pr-1962/src/data/refTargetComparableProperty.js\":\"d6cf8818753202dc\",\"/knowledge-medium/pr-preview/pr-1962/src/data/referenceBlock.js\":\"3c32e54c50bcfcdd\",\"/knowledge-medium/pr-preview/pr-1962/src/data/rejectedUploads.js\":\"c4f4a5b256e8ec32\",\"/knowledge-medium/pr-preview/pr-1962/src/data/releasePowerSyncConnection.js\":\"5a806b2cc2e90c83\",\"/knowledge-medium/pr-preview/pr-1962/src/data/repo.js\":\"89c07157413bc64b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/repoProvider.js\":\"895fbd4a6e39b737\",\"/knowledge-medium/pr-preview/pr-1962/src/data/rowProperty.js\":\"73bfd10a17353bc1\",\"/knowledge-medium/pr-preview/pr-1962/src/data/searchFilter.js\":\"5f2f2fed5a717bd7\",\"/knowledge-medium/pr-preview/pr-1962/src/data/seedIdentityLedger.js\":\"9914b4cc729a5bac\",\"/knowledge-medium/pr-preview/pr-1962/src/data/stateBlocks.js\":\"af978746e4cf00c1\",\"/knowledge-medium/pr-preview/pr-1962/src/data/structuralEditPolicy.js\":\"1fb9b6739dc94eae\",\"/knowledge-medium/pr-preview/pr-1962/src/data/structuralInsert.js\":\"1a064acb437fb0e6\",\"/knowledge-medium/pr-preview/pr-1962/src/data/subtreeDelete.js\":\"df7fea794b56baa5\",\"/knowledge-medium/pr-preview/pr-1962/src/data/syncStreamLock.js\":\"3a6cd43f4b6b83c3\",\"/knowledge-medium/pr-preview/pr-1962/src/data/syncedTableSqlRecognizer.js\":\"9309e68ea75fd266\",\"/knowledge-medium/pr-preview/pr-1962/src/data/syncedTableWriteGuard.js\":\"6fdb9ab7508c34a6\",\"/knowledge-medium/pr-preview/pr-1962/src/data/targets.js\":\"fa7eb030e96a706c\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeColors.js\":\"b317cceb28e70959\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeDefinitionMetadata.js\":\"f7006029797cdabd\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeDefinitionRegistry.js\":\"a189030b64273287\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeExtraction.js\":\"75e6f1d49a7be1eb\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeInitialValues.js\":\"00fee613514554cf\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typePropertyGroups.js\":\"c79e38ff6c36f595\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeSeeds.js\":\"684f596700bb5251\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeTagger.js\":\"b3a7de2f25e03af9\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typedRecords.js\":\"7936778e0ce7b107\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typesPage.js\":\"3e3522a8a1b9e441\",\"/knowledge-medium/pr-preview/pr-1962/src/data/userPrefs.js\":\"60bf6bb4eec73903\",\"/knowledge-medium/pr-preview/pr-1962/src/data/userSchemasService.js\":\"808b8453c3c7dfb2\",\"/knowledge-medium/pr-preview/pr-1962/src/data/userTypesService.js\":\"f1d252ef015f61c1\",\"/knowledge-medium/pr-preview/pr-1962/src/data/valuePresetRegistry.js\":\"190cc2198f0ab0d0\",\"/knowledge-medium/pr-preview/pr-1962/src/data/visibleChildren.js\":\"2fa8f929c92d1c39\",\"/knowledge-medium/pr-preview/pr-1962/src/data/workspaceConversion.js\":\"d2b8be6ce5d50667\",\"/knowledge-medium/pr-preview/pr-1962/src/data/workspaceFirstSync.js\":\"0f8a17894a62c7b0\",\"/knowledge-medium/pr-preview/pr-1962/src/data/workspaceIdNamespace.js\":\"72e7e1e274964c0e\",\"/knowledge-medium/pr-preview/pr-1962/src/data/workspaceSchema.js\":\"04bff87d29d6b13f\",\"/knowledge-medium/pr-preview/pr-1962/src/data/workspaces.js\":\"7ced9369056eab87\",\"/knowledge-medium/pr-preview/pr-1962/src/data/writeAheadLog.js\":\"a104ddc516a2c479\",\"/knowledge-medium/pr-preview/pr-1962/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/BlockPasteShellDecorator.js\":\"3602bd7543e88fae\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/atTrigger.js\":\"5bff33629cbfa412\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/autocomplete.js\":\"7a9f9d3f1d5b4a35\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/codeMirrorExtensions.js\":\"fe4c5729d0f15961\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/contentFlush.js\":\"c2cf152c21719301\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/defaultInteractions.js\":\"a24291588af3131e\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/editSettleSignal.js\":\"e1d8eadf12489f78\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/insertImage.js\":\"f86382d9c3f1a514\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/referenceCompletionRange.js\":\"1c7f7d23fb33dedd\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/referenceTargetTypes.js\":\"71274bb42b8cc3c5\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/syntaxContext.js\":\"45f5d9ea17e478b3\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/triggerMatch.js\":\"5da5e62e883c0b7c\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/AppRuntimeProvider.js\":\"083d51b177692b51\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/BlockFocusShellDecorator.js\":\"927c1c436c4a800b\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/ExtensionRenderBoundary.js\":\"7690677d2caa72ed\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/PanelContentRecovery.js\":\"afb8781c06cbe974\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/apiCatalog.js\":\"f4852fc44bc61088\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/appRuntimeController.js\":\"3205a25466b1353b\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/approveExtensionHere.js\":\"7decc71f8a5c4081\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/armedCutAppMount.js\":\"372527883f958884\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/batchableKeyedStore.js\":\"bf0b5518d058f522\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/blockInteraction.js\":\"f4bc62f51935f62b\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/blockSelectionAction.js\":\"97797cc4db2ebf40\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/buildApprovalRecord.js\":\"a88289d6bc482ee1\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/compileExtensionModule.js\":\"d6e251b58e3afc9e\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/compiledModuleCache.js\":\"e30af9313e763284\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/continuousGestures.js\":\"48df5beafc08e5cb\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/core.js\":\"3013b19a13a0cb72\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/defaultRenderers.js\":\"5429057cd4e520c1\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/definitionFanoutAppMount.js\":\"6c535b4e319972c6\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/dialogAppMount.js\":\"51d1b880a92f6a9b\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/dynamicExtensionSeeds.js\":\"49d3a35e26a60908\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/dynamicExtensions.js\":\"d1162253e02c5e44\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/exampleExtensions.js\":\"c043bb8c6baf3b09\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionApprovalStatus.js\":\"d43510df5fae4320\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionImportPolicy.js\":\"c7309a94d46d9fb4\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionLoadErrorToast.js\":\"3802768546134f90\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionLoadErrors.js\":\"6af2ceae779337fe\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionLookup.js\":\"e528178209aa99a9\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionToggles.js\":\"705d13802c794af9\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionUtilitiesCss.js\":\"b6b43a8a4e952946\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/kernelPageDeletionGuard.js\":\"0e119d239a15eda9\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/liveRuntime.js\":\"b0a4c6e1dc31b24b\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/normalizeExtensionSource.js\":\"95f14b9af145b60a\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/openExtensionsSettings.js\":\"89424d4cbc3793d6\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/overridesCache.js\":\"169f8d28368d1b10\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/pluginIds.js\":\"fa70d349f76003b0\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/processorRejectionToast.js\":\"926fb3b200fe17d7\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/runtimeActions.js\":\"101754f37a7dcbf4\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/runtimeContext.js\":\"705d5aaf4d47412f\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/staticAppExtensions.js\":\"b48d4cdc8be6467d\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/staticDataExtensions.js\":\"012bfa351fc5cf60\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/toastAppMount.js\":\"76b4c2516b331ce9\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/transpileExtension.js\":\"04550178a5cc0238\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/useOverrides.js\":\"aa539549abe3542f\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/useShortcutSurfaceActivations.js\":\"ba3101e99130ecd0\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/discoverToggleTree.js\":\"93973d6e8eed8c0c\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/facet.js\":\"c73155f348aaaef7\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/resolveAppRuntime.js\":\"7f3c2c68f0603889\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/runtimeEvents.js\":\"4079264d1d1e647f\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/togglable.js\":\"524c97111bbf31dc\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/variantFacet.js\":\"c7ffccdbed7214a9\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/verbFacet.js\":\"064629041253495e\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/block.js\":\"5f40979a3d9e38ea\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/focusedChild.js\":\"59f85fd4f2797be5\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/propertySchemas.js\":\"8cc0bbb2318483b9\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/typeRegistry.js\":\"d36599d9e3722111\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useAncestorCrumbs.js\":\"952c015a3db45421\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useAutocompleteListbox.js\":\"01ec0dc4d46695f4\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useDebouncedSearch.js\":\"440759d1bc4bc003\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useDebouncedValue.js\":\"71357bc72b0bb994\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useFacetValue.js\":\"d68b238a7158e82d\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useIsFocalRender.js\":\"1675e55ca5bdcbbe\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useIsReadOnly.js\":\"70902922422994ec\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useMaterializeBacklog.js\":\"df5948efc7749ba2\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useMinuteClock.js\":\"a77f23b7de5feff2\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/usePanelLayoutProjection.js\":\"c9570cf4fa7a0565\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/usePendingInvitations.js\":\"1ca4d88ea030b98f\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useRendererRegistry.js\":\"0a0328d200a1448e\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useRetainedFieldRows.js\":\"cdf8c1bd0a0974ea\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useWorkspaces.js\":\"573cc704defd6d31\",\"/knowledge-medium/pr-preview/pr-1962/src/lib/utils.js\":\"200a774be9fcdc56\",\"/knowledge-medium/pr-preview/pr-1962/src/main.js\":\"b5ba8d2530dbcf00\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/MarkdownImage.js\":\"940387700e376d4c\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/blockSeparators.js\":\"6446e4fb0b379e17\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/context.js\":\"80837a3a2dc063ba\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/defaultMarkdownExtension.js\":\"d96b80d5883c81c2\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/extensions.js\":\"24da9e5f17d8d0d6\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/renderMarkdownHtml.js\":\"30d80536b059e3d6\",\"/knowledge-medium/pr-preview/pr-1962/src/minimal-editor.js\":\"5853c52d1bdf468d\",\"/knowledge-medium/pr-preview/pr-1962/src/paste/armedCut.js\":\"a18317c7b3bcb372\",\"/knowledge-medium/pr-preview/pr-1962/src/paste/captureMediaVerb.js\":\"4dea1d92121d1049\",\"/knowledge-medium/pr-preview/pr-1962/src/paste/clipboard.js\":\"396b8c170dcd6a54\",\"/knowledge-medium/pr-preview/pr-1962/src/paste/decision.js\":\"b6391691f2b9b651\",\"/knowledge-medium/pr-preview/pr-1962/src/paste/operations.js\":\"a8f81cd188e1ec0e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/account-header/AccountHeaderItem.js\":\"5c520ee43563ab6d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/account-header/index.js\":\"e6fd9a5289cae84b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"daca86edf25e7ea4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/askAgent.js\":\"4d223a8e0d8ec8a4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/askedStore.js\":\"ba25098a53447a0b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"63ac0e1282341ec7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/chipState.js\":\"97abee6d9db7a8ad\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/dataExtension.js\":\"0093c1d329ab3489\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/index.js\":\"71aa367506a4dd1c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"ca1bcb437a9a922c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/retryAgent.js\":\"a0fd3dd8e5cd0483\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/schema.js\":\"fbeb9c6d4d568031\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/AgentTokensDialog.js\":\"e39b1a94910d9270\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/BridgePairingDialog.js\":\"35bf66cb90bd3e94\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/addMedia.js\":\"f5c518ee32b5f2a6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/backlinks.js\":\"200365b5253050a1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/block.js\":\"3d548011951dbf3b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/context.js\":\"a9477ad160f17b96\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/displayIds.js\":\"a870fed6fcc92af2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/index.js\":\"2b602dfe9377dd43\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/outline.js\":\"5b3cbe9fd77a53e2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/properties.js\":\"f8f9227bdf2759d0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/refs.js\":\"bd562963a8070051\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"53961ea3dc83aa0d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/search.js\":\"fb499445275a248f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/shared.js\":\"571b074398a46bf3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"10fada264a2ec11d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/text.js\":\"47be726aa3177c6c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentWrites.js\":\"a1ed1c005e877e22\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/authoringCatalog.js\":\"67ae6861f7a39756\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/blockRefTargets.js\":\"89c7d4fecfdba7e4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/bridge.js\":\"87bfb3ffcb127fb3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/bridgeLoop.js\":\"b7c62884f74c53c7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/changeHistory.js\":\"e9bcf5ff8070cab1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/commands.js\":\"41a17fe332314abd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/commentsCommands.js\":\"cd66d55ee62aa0d2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/dataExtension.js\":\"b9dbd335a9ab3c62\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/dataModelGuide.js\":\"1e36c22c3d060582\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/dayPropertyInputs.js\":\"0138ac29127e0ab8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/describeRuntime.js\":\"43449ff4661751e2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/extensionLint.js\":\"a1f30f430abbaaa7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/grainAudit.js\":\"b29e4182d44c73df\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/healthCommand.js\":\"285d2878d273e004\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/index.js\":\"81c6a7ccdf28b413\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/presetIdentity.js\":\"ade0eb1725b48cb3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"e02e3f48f32b742a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/readMedia.js\":\"472f46704df18125\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/schema.js\":\"0980346507d5f026\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/serialization.js\":\"3331880c99fc93f8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/targets.js\":\"6646fafefefe8d21\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/tokens.js\":\"08ef4cf8bbdd27a4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/watchEvents.js\":\"ec33130012416e8d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/workspaceGuard.js\":\"2edf8d35f635cbf5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/writeCommands.js\":\"06fb3f6a05622f4b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/AliasCollisionToast.js\":\"4dee9c1011d96e1c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/DuplicateNameBanner.js\":\"8ad56e63164a137b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/collisionMerge.js\":\"3d523b42d71530b4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/dataExtension.js\":\"81b6bd5299752c16\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/index.js\":\"40f0c41cf0a1f74a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/mergeCollisionAction.js\":\"2eb802dc81c4b116\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/pageStyling.js\":\"723de023eeddd39f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/rejectionToast.js\":\"2d87baf70b871916\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/syncProcessor.js\":\"023fa76398f63b17\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/actions.js\":\"3921012b49773ac1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/addComment.js\":\"bb321a387b4c9234\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/anchor.js\":\"bdd7651db6c000f6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/anchorState.js\":\"52f7ca08e33afdd9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/commentCard.js\":\"7b769498e9d08265\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/commentLinks.js\":\"63cb3873bd384670\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/commentMoveActions.js\":\"fd54e175dd5c1e20\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/commentTargetPicker.js\":\"041796c5d89075cd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/confirmThreadDeletion.js\":\"d1e1278dfa37b16d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/container.js\":\"b7e36a66c7facdb9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/dataExtension.js\":\"cffabae1fa269b7d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/deleteComment.js\":\"2cb2cfe52e9a1662\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/highlights.js\":\"942b2135392e27db\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/index.js\":\"642c5f3d413c5edd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/linkedCommentsPill.js\":\"216300c5dd7cd35f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/margin.js\":\"3d363a2caa730271\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/marginAnchorLinks.js\":\"40ba795ec4fe30e3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/marginSchema.js\":\"57e06b4216fdb4f4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/newComment.js\":\"e637ab3a4b119e97\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/placement.js\":\"406d5700dbce9e6c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/queries.js\":\"47a5f43e7f71a9e2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/quotePosition.js\":\"d64c39049c545dda\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/quotedIn.js\":\"75de8de8e6ee0f88\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/quotedRange.js\":\"81cf59e6e59a124f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/rangeRefs.js\":\"ecd91de9e9a269de\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/readHighlights.js\":\"add04809e51882b6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/readSelection.js\":\"2e5c52e6e3dd0acd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/readSelectionUi.js\":\"e6c33ab71badf676\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/reanchor.js\":\"52e0e99528e26fa4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/schema.js\":\"5580acddc310fb6f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/scope.js\":\"c79f645379df3445\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/scopeThreads.js\":\"00b4998b5cabf1ac\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/splitRetarget.js\":\"4d5d33f90ac42dac\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/suggestionCard.js\":\"65fd062130467893\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/suggestions.js\":\"e9c00eb18ee0e875\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/summaries.js\":\"4756bf51eba5e895\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/summaryBatch.js\":\"a2128816d1fe1c16\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/surface.js\":\"9d5b7751696b4a61\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/threadNavigation.js\":\"92a6b558c2ac6e4b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/threads.js\":\"980749f808028184\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/ui.js\":\"e341e8207c11479e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/uiStore.js\":\"adbe15cd4c97d9ee\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/app-intents/appIntents.js\":\"8610205a11806b58\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/app-intents/index.js\":\"8204c317015b3f33\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/app-update-prompt/index.js\":\"432d771678c248f9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/app-update-prompt/status.js\":\"6bc95ff8867c4c87\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"625652a1dcda91d8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/MediaBlockRenderer.js\":\"08af0aea27d51ff0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/MediaDownLaneReplicator.js\":\"5e9aee4b0b16205d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/MediaUploadReconciler.js\":\"50f162b62f9a2604\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/assetDownLane.js\":\"4badbc7d800505c9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/assetResolver.js\":\"e7929807e9e4ed0d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/assetUpload.js\":\"3385584419ed6049\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/attachmentCleanerIO.js\":\"8999b6042a8689d9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/supabaseAuditIO.js\":\"dc75f4125df39ca7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/blobStore.js\":\"e33ff9c8c095014d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/browserMedia.js\":\"4e6886c1fe0d484d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/byteStore.js\":\"f8b793d9fdea8a4b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/cleanerIO.js\":\"ef41b864e2d07700\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/cleanupAttachments.js\":\"8dfbcfaa85680166\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/dataExtension.js\":\"6a3d4ac475996026\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/downLane.js\":\"bef82f01a15e3f18\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/index.js\":\"e104d26386c14986\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/insertImageContribution.js\":\"9d40d88a4f2df6bf\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/laneArming.js\":\"620de2b678b4a2c7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/laneLock.js\":\"2f3eb8cb07279096\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/mediaBlock.js\":\"b13055a836cc2745\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/mediaCapture.js\":\"3f00d3c25b61ae93\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/mediaLanes.js\":\"6b83bb289ef7524c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/mediaViewers.js\":\"461769bc9b40c5b7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/mediaViewersFacet.js\":\"2d67740c7c06d154\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/pasteCapture.js\":\"dea37b95d28406b0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/resolver.js\":\"f47730391b1ed89d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/retryUploadsAction.js\":\"8eb346c6808522ab\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/storagePaths.js\":\"d15b45356f0b0abd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/uploadDrain.js\":\"93cdde95de431ef7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/uploadLaneStatus.js\":\"51f92544dc80d1db\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/uploadReconcile.js\":\"e7a70feddb33ac13\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/uploadRecovery.js\":\"499c5b26d2f89322\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/uploadStore.js\":\"8180d99be1ab8e9f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/useAssetObjectUrl.js\":\"44cc780874d1e54f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"ca8be21c18a377f2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks-view/BacklinksViewSection.js\":\"6b1fd780b34b41b6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks-view/facet.js\":\"83cf04e9b7ecba8b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks-view/index.js\":\"21306205a1f11ddf\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks-view/prop.js\":\"a62e40a63376f049\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/BacklinkFilters.js\":\"849bc78671d227e9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"179a36fe29ee71a9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/BlockEntry.js\":\"fedc0f3c0b931da8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/LinkedReferences.js\":\"fd3365db2e6d632b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"b13d21e8e3792260\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/dailyNoteDefaults.js\":\"9c864b7288cbce60\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/dataExtension.js\":\"e4a2b3f1c26c807f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/edgeExclusions.js\":\"3138e4dd6cb8227c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/filterProperty.js\":\"ccb33f24f64e8eaf\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/index.js\":\"77f80d8edaa0b56d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"988d11a2e5e0d719\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/applies.js\":\"90d0074955a98259\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/countQuery.js\":\"11c1ceb59b0a48c0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/expansionStore.js\":\"e7e0ed1780bf4e45\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/index.js\":\"6a399b71f29e88ed\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"ed3dfd80b42c8035\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/presentationInvalidation.js\":\"54675ea54d50b67f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/propertyEditorOverride.js\":\"fcf50523243e32da\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/propertyFilter.js\":\"dfa3d5158e3e5287\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/query.js\":\"d22273b79d3b6eff\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/resolveFilter.js\":\"4d4175db28013e99\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/sourceBatch.js\":\"11908afe211935ca\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/sources.js\":\"780e205ab5ef9465\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/useBacklinks.js\":\"099451b39e645c82\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"50e2a2eb6f036ed5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/birthday/BirthdayCelebration.js\":\"d221041a47b1e307\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/birthday/BirthdayOverlay.js\":\"c0dbd869b917db68\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/birthday/gate.js\":\"96b244fba0552e51\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/birthday/index.js\":\"c244d98af061de2e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/birthday/wolfTheme.js\":\"2e9a0c2a7544cfc8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-drag/BlockDragLayer.js\":\"e28bb2418a06de39\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-drag/dragController.js\":\"3631a4e672a81fb2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-drag/dropTarget.js\":\"d48f50b536fd2f6e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-drag/index.js\":\"75f34b80f3509e55\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-drag/projection.js\":\"47e34a2d244043ac\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-info/BlockMetaCard.js\":\"6a720e79e485f340\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-info/index.js\":\"f9ef73a9939d2c7d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/AddTagDialog.js\":\"2f5c6f47fcf08ccc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"18f31c52835cd0a1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/TagNameIssueHint.js\":\"aea53b62e7d92112\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/addTagAction.js\":\"9a00f55c7d738481\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/appendTag.js\":\"87044771aaf7596f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/config.js\":\"71d7e38d5136d939\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/dataExtension.js\":\"50d900e2650da446\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/index.js\":\"dc33eb6be1670696\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/propertyEditorOverride.js\":\"d0dfaae2b42e6633\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/BreadcrumbList.js\":\"eb8af11b929b466b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"dc9758a95b08a263\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/Breadcrumbs.js\":\"739ba4af96d715d8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"91730d82dd6158be\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"6d31d20272dd7ee6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/index.js\":\"4d485e496cb27a16\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"ddd4ac84c30a792a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/CharacterCountItem.js\":\"b1e5f430221d4369\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/ProfilePropertyEditor.js\":\"24aa46c5e04d2864\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/actions.js\":\"185df1ad0a00f583\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/blockType.js\":\"5f86e3dc5255e24a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/charCount.js\":\"3d7e9d060f02940f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/dataExtension.js\":\"f1139407e8616042\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/index.js\":\"13d3e17f8adbc955\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/profiles.js\":\"e5904c17ae1c3078\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/properties.js\":\"1afcd53d87777cbf\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/subtree.js\":\"49f2d90e07b6c399\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/textCounts.js\":\"424466a9c5a7b2d4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/colemak-keybindings/index.js\":\"3f658295863a4a97\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/CommandPalette.js\":\"43c38279c668e4bc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/HeaderItem.js\":\"d41dbbbcd27344d6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/context.js\":\"fa5eb1c3976e7128\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/index.js\":\"d35a695217e3e2a4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/selection.js\":\"f2fbf8eaca13ff50\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/toggleStore.js\":\"cb0485ff835fcd3a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/useCommandPaletteActions.js\":\"1aad988e2c0a87b6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/ContributorBadges.js\":\"1f4b263d1f4f9211\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/ProfilePicture.js\":\"5dbc24a85c40e5bd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/author.js\":\"89a5ad9e4513d32f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/codeMirrorExtensions.js\":\"ba59de6dfe451990\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/dataExtension.js\":\"f3b2ba6d058d63d2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/index.js\":\"721d6fa75d95cc3d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/mentionAutocomplete.js\":\"10aa5a540a6c36ae\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/processor.js\":\"2a85ee5a05e0cf18\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/profiles.js\":\"7b8056cbcd9690ba\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/queries.js\":\"df9f58c091ddde5b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/schema.js\":\"2a2e77e9051dbf0c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/useCommentAuthor.js\":\"acee685fdeeb273c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"143392de8141a7d1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/cursor-follows-scroll/followOrigin.js\":\"0f091becbc76440e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/cursor-follows-scroll/index.js\":\"6f2002bbc8e9a848\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"9a3b4eb1751bbf1c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"7216923484c943b9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/CalendarGrid.js\":\"b26df4484177d2eb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DailyNotePicker.js\":\"6cdea08d8813bc81\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"cc3621cca6a15480\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DateNavDecorator.js\":\"ffecaa5140ec06d1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DateScrubOverlay.js\":\"0dbe814fb4dcc41d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DayPropertyControl.js\":\"b92072b372516d5a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DayValueReferenceControl.js\":\"32e21f141f179a4e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/HeaderItem.js\":\"94c98e400109415f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/ReschedulePicker.js\":\"fae3e973e768654b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/SpreadDatesDialog.js\":\"49efcfbb0c93133a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/actions.js\":\"1ee0a947c00cbf24\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/blockDateAdapter.js\":\"1de5a55c814a7b25\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/calendar.js\":\"27d5beaaad983a86\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dailyNotes.js\":\"0b36cf9f54428777\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dataExtension.js\":\"9383a0409b092430\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dateScrubActions.js\":\"9c8e72a7c4d7c5fa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dateScrubGesture.js\":\"175ecff9184f7655\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dateScrubGestureActions.js\":\"7868c545a69f0def\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dateScrubRecognizer.js\":\"cbf8f9c4405ffc54\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dayProperty.js\":\"1d859e1fcacd25d7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"6dab56295ef27b09\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/deletionGuard.js\":\"31518aa31f6401bd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dueQuery.js\":\"8318883c40fb4a5b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/index.js\":\"a7fd2cb15e720a51\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/landing.js\":\"fb10e6c182f66ac2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/localSchema.js\":\"69b3201643ad09c9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/referenceDateAdapter.js\":\"8b29507e6d03f03c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/rescheduleAction.js\":\"d2827497dd476991\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/schema.js\":\"e7f96ba064915a47\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/spreadBlockDates.js\":\"47025795997af71b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/spreadDatesAction.js\":\"eea0e05e30edee2a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/today.js\":\"485962fe29c55a03\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"0dec50f092113b65\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"52544ade9b593e45\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/audit.js\":\"eebfb2fda427976c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/auditAction.js\":\"7c9751e1a781d5d8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/auditRanges.js\":\"d6519476182d0f1e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/diagnosticsSource.js\":\"9f97dfce6b07a08d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/divergenceScan.js\":\"b4690b530cc23a8d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/index.js\":\"1cb4abbfbc680293\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/propertyChildrenChecks.js\":\"c319939b3100fc6a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/referencesMirror.js\":\"9d853f71b66c2b7e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/rowJson.js\":\"767ed56d263b04e2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/schedule.js\":\"d6a07271438cc8b7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/store.js\":\"174cf1dfc3a0e982\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-maintenance/action.js\":\"030d3697ac6e1a2d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-maintenance/index.js\":\"e76bfe2d8779cec9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-maintenance/plugin.js\":\"e9bb61c27a06762b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"a2cca4d2d13f247c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/actions.js\":\"cbf84bf62d18663d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/changeMarker.js\":\"b5afa74d411f07dc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/diagnostics.js\":\"4d19d22d2928494f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/fileSystemAccess.js\":\"2631e23619de42e2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/filenames.js\":\"9b46ed86437db005\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/index.js\":\"57c215c6e27b2e0a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/mirror.js\":\"e41f99871f2dbc0c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/runLock.js\":\"da735f6b28aee253\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/runtimeHealth.js\":\"a3381b43aa2119fa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/schedule.js\":\"ec9f534893a50c5a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/store.js\":\"b44aded0eae281aa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/default-themes/index.js\":\"e03ea3a14744d6fb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/default-themes/themes.js\":\"dbf3ddfa5b7a3789\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/diagnostics/facet.js\":\"a24e86120d6a09af\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/diagnostics/useDiagnostics.js\":\"c2098e2d218088bc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extension-prompts/dismissals.js\":\"61d399c5edc6777e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extension-prompts/index.js\":\"d2549d0b9da09800\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extension-prompts/status.js\":\"31a18a4199bb9d0f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extension-prompts/store.js\":\"ec9f94d6e98ec7d6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"ab27493d4e8bf8eb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/ExtensionsSettings.js\":\"7fa4c3820b82fdf2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/actions.js\":\"3d4cdd19de11ebd2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/config.js\":\"cce8598bc2dfb7a3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/dataExtension.js\":\"11a9da0bc45afe00\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/effect.js\":\"24d365a9c12a3ccc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/index.js\":\"44dc5fc944006df6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/propertyEditorOverride.js\":\"8a8fd078f20aa5a6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/useToggleTree.js\":\"43a5f283219a90f0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extract-type/ExtractTypeDialog.js\":\"ebd3ccd15d99c392\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"95ae041445ac70d1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extract-type/PropertyShapePicker.js\":\"057f000849899bc8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extract-type/action.js\":\"b4f93815884c2ed7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extract-type/index.js\":\"f2fc694c018690b4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/FindReplaceDialog.js\":\"a96c90d012d95cd0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/HeaderItem.js\":\"cf515d663a1796c3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/dataExtension.js\":\"0754abf03ec4e397\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/index.js\":\"1a6966e460460942\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/search.js\":\"a4d819f6b9585215\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/toggleStore.js\":\"e6ee238f04f6ccac\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/LocationPropertyEditor.js\":\"9be294681341181f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/MapView.js\":\"c350641fe19f30a7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/blockTypes.js\":\"535280dd08ffb062\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/codeMirrorExtensions.js\":\"030e28d3e3033c0c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/createOrFindPlace.js\":\"d3608480f223ef4a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/currentLocation.js\":\"649fe7f70b808f65\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/dataExtension.js\":\"a3bd428f7c4b59f8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/geoContentDecorator.js\":\"010a03415f42a362\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/googlePlacesClient.js\":\"2e29a61d631a2946\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/index.js\":\"ded126a0a8ffc256\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/locationsPage.js\":\"8146d29667a1596b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/mapViewport.js\":\"3a7d90892007073d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/pickCurrentLocation.js\":\"c3310be2df2ca013\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/placeAutocomplete.js\":\"6f9365a86701a3ca\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/placeNameCollision.js\":\"7298646a5926d9fa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/properties.js\":\"deefe574cddaf0b5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/propertyEditorOverrides.js\":\"05512ec5ae7a9a2a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/query.js\":\"ca8f0f2b9720dca9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/usePlaceSearch.js\":\"f0eb6a9413238d0e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"741a21c15b244a58\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"402fa314b1b3bb42\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"8910d18db22e8e8e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/config.js\":\"1c7a37929d8761ff\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/dataExtension.js\":\"b9c8ba6b340de43b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/facet.js\":\"4aac95ffc2fda7c2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/grouping.js\":\"18b65549e16298c6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/index.js\":\"850abf434b82fa0e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"5e6d03723da5eabd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/query.js\":\"f60b06dd453ab3bd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/resolveConfig.js\":\"de798c55dda56628\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"6ae99e2ff15b051b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"0990667657674533\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/HtmlDocumentContent.js\":\"2532fa3159467d3c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/HtmlFrame.js\":\"9ac8257a17e52241\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/actions.js\":\"d117457feae110fa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/blockType.js\":\"097727645fdf39e1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/confirmRunScripts.js\":\"7c2b54b040327285\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/dataExtension.js\":\"a826114d3beec021\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/frameAnnotations.js\":\"566e40df90925d81\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/frameDocument.js\":\"ac945fea10923cb3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/frameTheme.js\":\"fdf6c1c3896550bc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/index.js\":\"c3a7da599dc2926c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/scriptConsent.js\":\"51f96dfa006415bf\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/sourceMap.js\":\"c6db1c3ac81e20b6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/useDocumentScripts.js\":\"51299ff58c1324f1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/index.js\":\"ad1f922afd0e974c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/record.js\":\"82a1960e5d2cf479\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/recordStore.js\":\"bccb891c118e0340\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/responsiveness.js\":\"584a2211ba41a362\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/schedule.js\":\"1c8103bc3ff62987\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/sessionContext.js\":\"cfd6660f28e884fc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"94e01a07010f0e9e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"942f787af60efa41\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/actions.js\":\"d4261b86776bb85a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/config.js\":\"6d53bfdc8391180e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/dataExtension.js\":\"c0b68dd6d82dbf4c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/effect.js\":\"86079378c404029a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/index.js\":\"58dd256688d17345\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/keyCapture.js\":\"a88acec4aec50429\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/overrideStore.js\":\"58787a183abe13f7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"553b462bec7a396d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/HeaderItem.js\":\"469696a1fb18cb65\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/LeftSidebar.js\":\"c7e309d1c50e4638\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/actions.js\":\"05f81e81d2d1e775\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/facet.js\":\"6bc29a749f3851f9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/index.js\":\"775b9354fd403ea2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/shortcuts.js\":\"4c959d69e2281708\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/toggleStore.js\":\"800748369dd9158e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/merge-blocks/MergePicker.js\":\"33c4277f331dd56f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/merge-blocks/index.js\":\"3724c03b35a3d89b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/merge-blocks/mergeAction.js\":\"f28a0e46f981b838\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/merge-blocks/strategy.js\":\"2c247de8115d4563\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-bottom-nav/Button.js\":\"3106df0643c5ed98\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"eaade600decc0a5a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-bottom-nav/defaultItems.js\":\"2945d93c33e16382\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-bottom-nav/facet.js\":\"e7013ab1d246575c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-bottom-nav/index.js\":\"0590f8969219b482\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"2630afc905696c8e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-keyboard-toolbar/actions.js\":\"e6da3a1096cca5dc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"8ace6abad0011e87\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-keyboard-toolbar/facet.js\":\"39306d2c3cd36382\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-keyboard-toolbar/index.js\":\"68bfef4b2c57aaca\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/MoveDestinationPicker.js\":\"59a8a9c2836d2e6a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/blockSubtreeMembership.js\":\"cbb4b8fe364528b4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/contextMenuItem.js\":\"cb59343a64f6fd3c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/index.js\":\"449d48ecc5653a8d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/moveAction.js\":\"c1d989d075643c27\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/moveBlocks.js\":\"7217598a0db54f8e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/selectionAfterMove.js\":\"d646987156cd238b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/TutorialBanner.js\":\"3237fb2ba33427b0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/action.js\":\"90246ea839b00fe9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/bannerDismissal.js\":\"f802caf5d6eac811\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/documents/cheatSheet.js\":\"f3b773b130ee736b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/index.js\":\"47275a96ef15d3c3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/keys.js\":\"699d2dc697b42c96\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/landing.js\":\"31532d0c3c60a620\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/outline.js\":\"965d19702f414494\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/seed.js\":\"08f55cc989e3c860\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/PerfTrendDialog.js\":\"f960d0b1d626afd5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/analyze.js\":\"2d9d163a86eb308b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/diagnosticsSource.js\":\"8f3f0b1a5995e5e2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/index.js\":\"07345508053591a6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/load.js\":\"054f851f0807f71a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/monitorRun.js\":\"264e9441d37f29dc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/schedule.js\":\"093826191f591108\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/series.js\":\"e2ff837de30ad5a4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/store.js\":\"1a5a1130570e8a5d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/trendAction.js\":\"4d93c8d35cbec2a5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/verdict.js\":\"1dd0803449c8172a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/plain-outliner/clickToEditAction.js\":\"1b14601c86939d99\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/plain-outliner/index.js\":\"c69010063cfbc948\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/plain-outliner/interactions.js\":\"fce589687982437b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"2c6e7dbdb157053a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/MigrationGate.js\":\"b9c7a31f3e8610ee\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/MigrationGateDialog.js\":\"a30283a283bda56e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/action.js\":\"6594dc6c3db826f1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/index.js\":\"7369a86e7add07a4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/localRunMessage.js\":\"3356d6dc8e319f4b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/plugin.js\":\"32d6a595617cffa7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/progressReport.js\":\"433fa2054c0f9dad\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/sweepProgress.js\":\"b439509ff69d7e0c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/FieldRowRenderer.js\":\"18c1ebefeb0f6090\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/ValueRowRenderer.js\":\"59ac8548f82226dd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/actions.js\":\"fd15236c2c957ff4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/autocomplete.js\":\"3b43c626cdb182c4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/fieldRow.js\":\"74bb746188357ebd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/index.js\":\"8cd36237c41037c0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/referenceWarning.js\":\"0dc754ab2272d194\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/valueAutocomplete.js\":\"70e0606b09e57d27\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/valueSchema.js\":\"7e7c41d138fa87b8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/HeaderItem.js\":\"7aa4fca3833cb39b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/QuickFind.js\":\"7eafb1cad8890dc0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/index.js\":\"58df36c020eabee6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/recents.js\":\"bfec3f8d1c88e48d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/resultItems.js\":\"b572861d2ad8e744\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/selection.js\":\"0098cf77353bd2f2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/toggleStore.js\":\"6509db95b81096a1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/recents/HeaderItem.js\":\"93cd14ff70f31800\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/recents/RecentsPageBlockRenderer.js\":\"290a8a34ae3c4a99\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/recents/grouping.js\":\"a7c50022555c6bd0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/recents/index.js\":\"496420ab8bc8c702\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/recents/target.js\":\"0f6152914b0a0a9b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/codeMirrorExtensions.js\":\"243cb2babf66522e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/contentPrefill.js\":\"9f17edc49d0b3a93\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/dataExtension.js\":\"38e20d8f9c1e8cf2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/index.js\":\"626c92b7c1202160\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"889d8c5c9d680f3b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/invalidation.js\":\"caa260451d0537ca\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/localSchema.js\":\"d80b62cd2ef27e28\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/blockrefs/index.js\":\"4ae78e92e4e16763\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"1b316b4ed747c11b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/index.js\":\"68d4e3fc0cc6a949\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/referenceNode.js\":\"23f12b26da67516d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/remark-reference-occurrences.js\":\"b0c37317b3a099a3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"b4d107c100135fad\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/wikilinks/index.js\":\"b05959a928d5637b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"f99086cf51bb03b5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"0d0feac0ff07e99c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/mergeRetargetProcessor.js\":\"bb7938634c456af0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/parseFence.js\":\"c3518f10be857497\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/referenceParser.js\":\"f338a569c81d4379\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/referenceProjection.js\":\"75f7881018cc7fe8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/referencesProcessor.js\":\"6428edde7c2ba445\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/renameProcessor.js\":\"16839fd3518f812a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/spanReplacement.js\":\"bf7c745cfe8e2fb4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/rich-paste/htmlToOutline.js\":\"82b69d777f226355\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/rich-paste/index.js\":\"a355f0a95aa8cfd4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/rich-paste/normalizeClipboardDom.js\":\"966d951db73ae305\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/rich-paste/pasteDecision.js\":\"b6a33c307e8fa6f8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/action.js\":\"0f18705be05c0336\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/blockIds.js\":\"6cd04542dbf46f88\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/content.js\":\"ff7e91a0777a12dd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/effect.js\":\"3ed928447e712b3a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/ids.js\":\"c8ef86f0f6ab6a30\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/import.js\":\"308653ab12aa7afb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/index.js\":\"00bf83987026feb6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/plan.js\":\"d162485fe14f4540\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/plugin.js\":\"e94f398b5c0db389\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/promotion.js\":\"38b0a26a141c8705\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/properties.js\":\"f87c61ab31116e05\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/references.js\":\"d7459d8f40d32552\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/report.js\":\"6dd9e68f23a2838a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/roamMemo.js\":\"e0ed27a87f1a9ec7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/runtime.js\":\"63b34d71e9456e11\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/schemaReconciliation.js\":\"1e3a66a6e1c8f7ae\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/srsMarkers.js\":\"00361c0d70a66691\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/todo.js\":\"c498080472929b23\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/typeCandidates.js\":\"9b4425e0f864509d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/types.js\":\"b12e837d87469278\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/search-health/index.js\":\"8580788cd8862364\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/search-health/store.js\":\"c4be6f6cf7e57930\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/HeaderItem.js\":\"cd3a1798055db8fe\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"85b0c13488a18e4b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/index.js\":\"7b2efc7c0f32270b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/model.js\":\"f61e051ad49560a6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/toggleStore.js\":\"7baf5996c456497b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/useKeyInspector.js\":\"8474dd3a28b8ab12\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"ba0a7f4f48813c82\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/ShellDecorator.js\":\"ba84a4a1b4145e7d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/actions.js\":\"f0c87dc5d3752cec\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/exclusionsFacet.js\":\"031f240d6fc8ace9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/index.js\":\"a642bf4fc370a08f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/shell.js\":\"f5dfb4bb87553867\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/surface.js\":\"055c9fe41ab58e19\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/walker.js\":\"eefbd5d5b790e014\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/RescheduleToast.js\":\"822bea6687a221e7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/dataExtension.js\":\"71b019078976451d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/index.js\":\"645fa865bbe61596\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/indicator.js\":\"e01f5904e06cf0b4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/moveSrsState.js\":\"5715a53bcfae6e3f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"16fa586103d3bfb0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/scheduler.js\":\"56fc53130a2a2968\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/schema.js\":\"2983b4f4160c105d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"cd201115a90c136a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/srsClipboard.js\":\"3f916aef33658478\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"c2a3a282b4035199\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/DailyNoteReviewHint.js\":\"d0fe1cc81226fbb8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/DeckPicker.js\":\"eb398c8bcac1528c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/ReviewControls.js\":\"cbd7a52483a0f62c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/ReviewDeckRenderer.js\":\"91ef916c3395194d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/ReviewSession.js\":\"524fd357256e64a7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/actions.js\":\"e3807f9b449bd91a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/archive.js\":\"553f054ad0cecfa4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/dataExtension.js\":\"9aa81933eccee7f5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/deck.js\":\"2a9d4c0d8cfc59c0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/dueQuery.js\":\"49f6b853c379df6d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/gradeDecision.js\":\"dda2fed2d299bd46\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/index.js\":\"55e53cb8cdfd2165\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/keyHints.js\":\"930ccd949e328d28\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/reviewCardLayout.js\":\"320cbf18aeca48f5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/reviewProgress.js\":\"3adc9825a6b21081\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/schema.js\":\"c692168a5344a123\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/useDueCards.js\":\"9385e552cce1d932\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/startup-metrics/index.js\":\"ced3ec15ac0ffa9b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/startup-metrics/record.js\":\"9c47afe60b6a8ced\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/storage-persistence/index.js\":\"1ea7ae27e5798bfa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/storage-persistence/persistenceStatus.js\":\"40d65925e87c35c9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/storage-persistence/requestAction.js\":\"ce86a426bf7ede7f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/supertags/TypeChipsDecorator.js\":\"e9a4b043771f1328\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/supertags/codeMirrorExtensions.js\":\"5c2a2182b814c5d0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/supertags/index.js\":\"0da62ba09fd47f43\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/supertags/typeAutocomplete.js\":\"f28643ba26ebb21b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"6a13d5c425782700\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/actions.js\":\"d5f044d1d6ea0bfe\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/anchor.js\":\"83141036e338bb84\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/events.js\":\"92bb110e6e26630d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/gestureActions.js\":\"3c2ce1b906f2d4da\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/index.js\":\"ddaba16ddf763efb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"12a9ab8107ccf715\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/sync-metrics/collect.js\":\"41bd0cfefa4ce83a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/sync-metrics/index.js\":\"726484768f2031d7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/sync-metrics/record.js\":\"39f1e19ef2c10ec6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/RejectionDialog.js\":\"2d47e163e380d7e9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/SystemStatusHeaderItem.js\":\"d1948aaf43387b84\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/index.js\":\"7bb4b92151b82bc7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/model.js\":\"5456cd930e74fa8f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/queueCounts.js\":\"4593b16e5524240e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/rejectedHelpers.js\":\"35b157d7c85ef1b7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/rematerializeAction.js\":\"8889cf9fad38910d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/useHysteresis.js\":\"16ac84a115c23705\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/ColumnHeaders.js\":\"167a53e098f24e65\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/QueryUi.js\":\"81c3458c7079ac10\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/TableLayout.js\":\"d70841b3e8f97985\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/actions.js\":\"8f5faa44aea2d39f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/cellEdits.js\":\"d6faf6369907a4c4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/childrenViews.js\":\"1d8bfebf64183b39\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/columns.js\":\"1eda4fa7aae29f9d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/controller.js\":\"3dd5cf52ecfc3aa7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/convert.js\":\"eb0ca32a5fd09ec2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/dataExtension.js\":\"ae4050da272063bc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/index.js\":\"0d11305d4a681d25\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/keys.js\":\"d15a78962fdf7527\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/model.js\":\"acde168fbd65af68\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/QueryText.js\":\"ae0c88c3d9d20c90\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/backfill.js\":\"a87a0d73bc7c3258\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/completion.js\":\"97777ff7104506d6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/format.js\":\"e0a66d2147d69d60\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/parse.js\":\"d00d9a7e69f76c3a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/queryValue.js\":\"edd43aa94ead4f9d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/registrations.js\":\"bd0f9aebb78b4496\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/source.js\":\"df11762c43b7fee2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/registry.js\":\"38e10937eb477db0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/rowGutter.js\":\"6cfdf15ee8a340e0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/rowVerbs.js\":\"2ad7c3e95fb46fc8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/schema.js\":\"9d981fc4061df9cf\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/sort.js\":\"35d289cc7ea9ead9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/theme-toggle/effect.js\":\"dd00788dd92e7ded\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/theme-toggle/index.js\":\"5c765dd7110fda01\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/theme-toggle/theme.js\":\"caf46cba3c34b250\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/todo/actions.js\":\"de3823ce4153302b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/todo/dataExtension.js\":\"d2177e1233296f3f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/todo/index.js\":\"e6f5eb30dd586fea\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/todo/schema.js\":\"f58d3f00c91b9adf\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/TouchSelectionLayer.js\":\"a2033d7f442d9ac3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/actions.js\":\"727af9c1c14d3bdc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/defaultItems.js\":\"92fd8b65a6a2759e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/facet.js\":\"2a46db86556bd3c9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/holdRecognizer.js\":\"54b58fb9a95fad28\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/index.js\":\"bdf637c4f9c8b25e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/update-indicator/UpdateIndicator.js\":\"326201226b9d7e1c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/update-indicator/index.js\":\"d3d5317556d4cefb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/update-indicator/loadTimes.js\":\"0e3bb29ef22d40c4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/VideoNotesRenderer.js\":\"f247d66d501c0622\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/VideoPlayerRenderer.js\":\"77ca83140f9b234f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/VideoTimeStamp.js\":\"f8eedec2e924a65f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/actions.js\":\"39b68b988ca9524a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/index.js\":\"641d2ca8fbd42f93\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/markdown.js\":\"dc049c16cbb40654\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/notes.js\":\"1de85615af124ed9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/registry.js\":\"1b3c7819f30d1661\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/remark-timestamps.js\":\"fd1dece5163e3b7f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/view.js\":\"3bc7945703176279\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-link-hints/LinkHints.js\":\"a8f7576298d64d75\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-link-hints/index.js\":\"05956b2fc7c57dff\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-link-hints/model.js\":\"41fb78c2c2a37d24\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-link-hints/settings.js\":\"18ca2e1c6eafb0aa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-normal-mode/actions.js\":\"395dd745e0c0ec6f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-normal-mode/index.js\":\"cb5f75aa22ed1827\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-normal-mode/interactions.js\":\"a24ac16435bcef7c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/workspace-header/index.js\":\"baf96045dae18c20\",\"/knowledge-medium/pr-preview/pr-1962/src/registerServiceWorker.js\":\"f1da77fe6634e4b3\",\"/knowledge-medium/pr-preview/pr-1962/src/requestPersistentStorage.js\":\"24b520ad1aed8435\",\"/knowledge-medium/pr-preview/pr-1962/src/services/authRequestDeadline.js\":\"5d87c0912e754a73\",\"/knowledge-medium/pr-preview/pr-1962/src/services/authStorage.js\":\"03a5b9514de207f9\",\"/knowledge-medium/pr-preview/pr-1962/src/services/powersync.js\":\"7409e8be0e823d5c\",\"/knowledge-medium/pr-preview/pr-1962/src/services/supabase.js\":\"d0ddc307a6c82286\",\"/knowledge-medium/pr-preview/pr-1962/src/services/uploadErrorClassifier.js\":\"a80ab38f6080c4b1\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/ActiveContexts.js\":\"011a5e94f8794f89\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/HotkeyReconciler.js\":\"ca1f4012dddfa031\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/WipeLocalDataDialog.js\":\"1d87cd2f1dd43d5c\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/actionDispatch.js\":\"fe882dc4f0dd3c0c\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/actionKeyHints.js\":\"6057d5d657e7dd41\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/actionRefItems.js\":\"f2a5d5a749b143a7\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/applyKeybindingOverrides.js\":\"06ee223f06b514eb\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/blockActions.js\":\"0ceb3e4fb92e9677\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/blockMergeGesture.js\":\"162ebfbdb918925f\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/canonicalizeChord.js\":\"f70b618da155b329\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/defaultContexts.js\":\"e19ea70a9daf35f8\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/defaultShortcuts.js\":\"8f1d04e284459a81\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/effectiveActions.js\":\"6cfc7374d82cd79b\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/formatChord.js\":\"5b3873110f3e5669\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/gestureAction.js\":\"cc924244545dccae\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/gestureBinding.js\":\"db526732905e5d8f\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/holdRegistry.js\":\"b7e48b572ed955ef\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/keybindingConflicts.js\":\"2fb8a2687f3b6275\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/keybindingOverrides.js\":\"b3a49e01d1982330\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/pointerAction.js\":\"7fff2716c3078864\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/resolve.js\":\"d942b1032fc226e3\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/runAction.js\":\"5cce5893f8f979af\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/sequenceMatcher.js\":\"e5da718a6fe842d2\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/types.js\":\"bfe3ea26dc72bfa6\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/useActionContext.js\":\"c0599ec414a24674\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/useActionDiscovery.js\":\"910a3368764c3eb1\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/utils.js\":\"53d02f4a2b978087\",\"/knowledge-medium/pr-preview/pr-1962/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1962/src/sw/bootStore.js\":\"a8c3d71cdc318a2b\",\"/knowledge-medium/pr-preview/pr-1962/src/sw/previewDatabases.js\":\"2821dd1a62599651\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/byteTransform.js\":\"eca1cc7edf33b140\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/attachmentCleaner.js\":\"b884f3fbd0201de3\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/attachmentParts.js\":\"e56e06e5b92a2635\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/bundleParts.js\":\"55f204aee2ca6198\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/bundleRecord.js\":\"03afe859906cb282\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/manifest.js\":\"d77492f5ac335e17\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/takeBundle.js\":\"312bcebdb0feef8c\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/verifyBundle.js\":\"b336d2656faa8e99\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/cleaningStage.js\":\"6ee7fa79c912cd89\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/conversionKey.js\":\"7d83d94489b891b4\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/conversionServer.js\":\"2ee68b644fd673d4\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/flip.js\":\"1cb0120704c8bdf1\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/flipAttempts.js\":\"343da663cb0fea77\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/pages.js\":\"331d604bd55d749f\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/preflight.js\":\"2ed508798df6aa56\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/reseal.js\":\"6ba085f7a1552b3b\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/runConversion.js\":\"4718e6952d39dbb2\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/runLock.js\":\"83b3f609e6274b4b\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/sealing.js\":\"e02056841c75239a\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/sealingStage.js\":\"62dd10dee3025b48\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/stage.js\":\"ce1cb4df6bf11745\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/verifyReseal.js\":\"efdde77edc05c378\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/aad.js\":\"8819642a93fd88d6\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/aead.js\":\"dd07a76e5aff5561\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/base32.js\":\"8ca63b7cfa2fd489\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/base64url.js\":\"4e016d1c264589a0\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/binaryEnvelope.js\":\"e6281bd7f1e21756\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/byteAead.js\":\"7c3113e507b40b64\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/canary.js\":\"2fd4f9211564f6d3\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/contentHash.js\":\"c0c3e5a54b5256ce\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/contentKey.js\":\"5850bb86d00ef156\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/derivedIdNamespace.js\":\"0da0728bc96a860e\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/envelope.js\":\"c66230804d266453\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/hex.js\":\"6a1d147b13d92515\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/sha256Hex.js\":\"105dc496bf416703\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/workspaceKey.js\":\"62f8adbfe0ad1097\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/conversionState.js\":\"62e49250b4636d7f\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/flows/createEncryptedWorkspace.js\":\"b5fb1500e428f918\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/flows/pastedKey.js\":\"a35cd9ae3219748c\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"be42d1fc400665c0\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/flows/upgradeWorkspacePin.js\":\"4fac2c4a62c4e9b4\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/keyStore.js\":\"e1bc9a2463e1fb86\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/mintWorkspaceKey.js\":\"afd1f1bd1b117a12\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/modePin.js\":\"649c487466845bf9\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/openWorkspaceKeys.js\":\"a2417729f6109d3c\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/resolveWorkspaceEntry.js\":\"50f2974de7327991\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/resolver.js\":\"699dc5988f4f0fef\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/workspaceAccess.js\":\"fb7f2defa8590f15\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/transform.js\":\"729c095335b5bd1b\",\"/knowledge-medium/pr-preview/pr-1962/src/themeBootDefaults.js\":\"217a6551972e1bfa\",\"/knowledge-medium/pr-preview/pr-1962/src/types.js\":\"053e4453a8faff26\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/ClientLocalSettings.js\":\"3a227298a37a6b1c\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/abortableSleep.js\":\"90947f3ee965e03d\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/array.js\":\"0db3e305f87729c1\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/backlinkAutocomplete.js\":\"5297fb01ba1bbda4\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/blockCrumbs.js\":\"4585d0b45979cf11\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/blockrefAutocomplete.js\":\"8d6a5933a4577d16\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/cadencedIdleJob.js\":\"0c412af8dfc30551\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/callbackSet.js\":\"f557f21efb3867e4\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/clientId.js\":\"054c607f753d634e\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/codemirror.js\":\"87f563b16f3df610\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/codemirrorCompletion.js\":\"ae8837685f41557b\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/copy.js\":\"d93f042e7dda78e6\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/dailyPage.js\":\"4bdb533d634d9367\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/dbForensics.js\":\"fc9ba95551bfe299\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/dbForensicsHooks.js\":\"c86f2a834dd1b5e6\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/deleteBlockThroughUi.js\":\"3f8c68bf32e7f80c\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/dialogs.js\":\"47398dcf24ee6df1\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/dom.js\":\"8ce260ac02e98032\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/downloadBlob.js\":\"405f106301fbd139\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/drawnWalk.js\":\"428e18ae8eea7773\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/exportSqliteDb.js\":\"ed26342ae4d5bd0a\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/fileSystemAccess.js\":\"b4e1f12f471247ce\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/flipSlide.js\":\"f2eed50796273759\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/fnv1a.js\":\"c55797c8d90d83cd\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/formatBytes.js\":\"b659b5204d415032\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/fuzzyRank.js\":\"a0403048f10c3dcf\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/idbKeyedStore.js\":\"4e16494a8351b846\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/idleCallbackPolyfill.js\":\"f363404439f9b927\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/keyboardAwareScroll.js\":\"59a1e7b5c5246725\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/keyboardViewport.js\":\"5d07c376650e9631\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/lastWorkspace.js\":\"03bd67b4decd0a52\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/layoutColumns.js\":\"a984e58cf1975654\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/layoutSessionDom.js\":\"4ee092c60cbf035e\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/layoutSessionId.js\":\"40e4c69f3b33282d\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/linkClickGestures.js\":\"bc09375bdb2ec9f2\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/linkTargetAutocomplete.js\":\"2882b632ef9a00e7\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/localDbCorruption.js\":\"7f027e3863d8e798\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/localDbRecovery.js\":\"8065ff502b428c7f\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/markdownParser.js\":\"50763cca14766b25\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/memoize.js\":\"60d7bd15e7178305\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/nameFieldCommit.js\":\"5c80ff305126dbdc\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/nameList.js\":\"2934c4189937a379\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/navigation.js\":\"76b6a5aaa11584e1\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/omnilinerNamespace.js\":\"1657eb47eeeeda32\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/opfsPageScan.js\":\"f7c31a3073242c07\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelClearance.js\":\"7c76ead5a4da8c91\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelHistory.js\":\"9d04d7cfafaae055\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelLanes.js\":\"254fd76417e3f085\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelLayoutProjection.js\":\"718c87d78710a987\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelScrollAnchor.js\":\"952ba747b21a234e\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelUrlFlags.js\":\"c8ac0d9213583ad9\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/platform.js\":\"25ae046f3d44ee4c\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/pluralize.js\":\"9cce94812f436c0a\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/propertyCreation.js\":\"f30b19a53ceb0936\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/propertyNavigation.js\":\"c6b660c182236d9f\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/propertyValueContext.js\":\"7f797628a57540f5\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/react.js\":\"6a77c0eb0ee53ab4\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/relativeDate.js\":\"3551e7054f57767b\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/relativeTime.js\":\"94340dfe67c1de36\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/renderScope.js\":\"af449149b6c32b79\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/resolvedThenable.js\":\"4b02bb847528a2d3\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/routing.js\":\"6ea7a47825884700\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/safeMode.js\":\"2ba4c46393402578\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/scheduleIdle.js\":\"7599e6fc869569b2\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/screenWakeLock.js\":\"a7628246c3c0eb0e\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/selection.js\":\"83374c41c09acbfe\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/softKeyboardGrab.js\":\"9a533daf337f4083\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/startupTimeline.js\":\"668116f032656dba\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/state.js\":\"3760e31066d9e174\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/string.js\":\"b619bee743341b9f\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/surfaceZoom.js\":\"0e6b1c3ceb4aff24\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/time.js\":\"2ebf3e638009fb91\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/toast.js\":\"6586d925c1144123\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/toggleStore.js\":\"5bf21fc799529ba0\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/untilStopped.js\":\"aa5a7d60566f465c\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/userActivity.js\":\"e45708b1363cf0aa\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/viewTransition.js\":\"b1374575b8af578e\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/viewport.js\":\"63d7529f897e17e1\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/webLock.js\":\"7fae504ef11db55c\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/workspaceRecovery.js\":\"3ebeda02a63d2e8f\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/workspaceSnapshotStore.js\":\"78fbbe1990c728af\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-compiler-runtime.js\":\"bb36bd051ab63190\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-client.js\":\"487c534403fc3005\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-server-edge.js\":\"4e04ddd1ff2b5758\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-server.js\":\"e04cb3c8fa72086e\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-static-edge.js\":\"06ff633a9eba60fc\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-static.js\":\"ec60ff46e4ef2d0f\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-test-utils.js\":\"0b203816bf8319e1\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom.js\":\"2137ad6be8679a6f\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-jsx-runtime.js\":\"0e5e39d4355ab940\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react.js\":\"e602251a3f08a146\",\"/knowledge-medium/pr-preview/pr-1962/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1962/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1962/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

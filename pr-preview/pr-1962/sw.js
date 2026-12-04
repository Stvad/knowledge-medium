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
		buildId: "1a0b7f27176e-ffc8319c",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1962/\":\"7595dc38837e9b75\",\"/knowledge-medium/pr-preview/pr-1962/index.html\":\"7595dc38837e9b75\",\"/knowledge-medium/pr-preview/pr-1962/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1962/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1962/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1962/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1962/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1962/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1962/app.css\":\"aecd838431901431\",\"/knowledge-medium/pr-preview/pr-1962/assets/FacadeVFS-DrYt6pm2.js\":\"00b6271c4c55c392\",\"/knowledge-medium/pr-preview/pr-1962/assets/OPFSCoopSyncVFS-DFNoQMGi.js\":\"8a29da5ed9a2dab1\",\"/knowledge-medium/pr-preview/pr-1962/assets/OPFSWriteAheadVFS-BxjnpJXW.js\":\"adde0e01c6c379cb\",\"/knowledge-medium/pr-preview/pr-1962/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1962/assets/wa-sqlite-CtubSDu_.js\":\"7cd9bfa06201a838\",\"/knowledge-medium/pr-preview/pr-1962/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1962/assets/wa-sqlite-async-Cn78QEC2.js\":\"1b97ffa9f51ac7eb\",\"/knowledge-medium/pr-preview/pr-1962/assets/worker-5j0783V9.js\":\"369a9c0a57d55213\",\"/knowledge-medium/pr-preview/pr-1962/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1962/chunks/app-BdIjWyA4.js\":\"9182a5db2e6e3ccb\",\"/knowledge-medium/pr-preview/pr-1962/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1962/index.js\":\"0b889245d486f182\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1962/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1962/assets/AccessHandlePoolVFS-CT6gqv57.js\":\"dc6cf645180dfc10\",\"/knowledge-medium/pr-preview/pr-1962/assets/IDBBatchAtomicVFS-B_z_aMhv.js\":\"45b32b5b850fdfa1\",\"/knowledge-medium/pr-preview/pr-1962/assets/MemoryVFS-DLsq17vl.js\":\"69412afb820e6e44\",\"/knowledge-medium/pr-preview/pr-1962/assets/SimpleOpfsFileSystem-DKRXeJRq.js\":\"4b988666729ed556\",\"/knowledge-medium/pr-preview/pr-1962/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1962/assets/mc-wa-sqlite-DXtES0ND.js\":\"0d5429f1da55a1ce\",\"/knowledge-medium/pr-preview/pr-1962/assets/mc-wa-sqlite-async-BLtblj2w.js\":\"b5a46ca75241c1ec\",\"/knowledge-medium/pr-preview/pr-1962/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1962/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1962/chunks/AccessHandlePoolVFS-BDudWDPC.js\":\"2d78943fa865885a\",\"/knowledge-medium/pr-preview/pr-1962/chunks/FacadeVFS-BR2I0-nI.js\":\"d4f718a8c1635fad\",\"/knowledge-medium/pr-preview/pr-1962/chunks/IDBBatchAtomicVFS-DBs2o9uy.js\":\"7b8bf9be1e02de38\",\"/knowledge-medium/pr-preview/pr-1962/chunks/MemoryVFS-D3ASN4s0.js\":\"4f5e9a41cadad1c8\",\"/knowledge-medium/pr-preview/pr-1962/chunks/OPFSCoopSyncVFS-BGIX1RNH.js\":\"601f8648c81a7a4f\",\"/knowledge-medium/pr-preview/pr-1962/chunks/OPFSWriteAheadVFS-DvY9FVwL.js\":\"11e97b3ef2100b67\",\"/knowledge-medium/pr-preview/pr-1962/chunks/Preview-BvaGXNyE.js\":\"c8405c3f1dd8c71a\",\"/knowledge-medium/pr-preview/pr-1962/chunks/SimpleOpfsFileSystem-BIIH893Q.js\":\"4de6a3fe3dac96dd\",\"/knowledge-medium/pr-preview/pr-1962/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1962/chunks/card-BAt89Y7-.js\":\"31ddb35e1bebd9a2\",\"/knowledge-medium/pr-preview/pr-1962/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1962/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1962/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1962/chunks/dist-C1SYmf6r.js\":\"752e9bf15c84323f\",\"/knowledge-medium/pr-preview/pr-1962/chunks/freezeExtensionImports-Cq_6W8aP.js\":\"382ef91ebe8a9e69\",\"/knowledge-medium/pr-preview/pr-1962/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1962/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1962/chunks/mc-wa-sqlite-DdJ_-UZt.js\":\"81171d915b7e25ac\",\"/knowledge-medium/pr-preview/pr-1962/chunks/mc-wa-sqlite-async-CApJ9R4S.js\":\"bb7092234ba33971\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-B4u6QeS7.js\":\"7361085215d90758\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-CaJg_vua.js\":\"15c993c3a2d6a12e\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-CvwsYnWI.js\":\"6a75fd0b925ed101\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-DC9LGc3r.js\":\"2343d0f6d0c7dc92\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-DR8CFqbf.js\":\"bfd36a76ff8da14c\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-DTSKwNnk.js\":\"40967851b0de89c4\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-D_PO4Lpn.js\":\"1a818be05297cc46\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-dom-server-legacy.browser.production-CtFSFE7D.js\":\"79565835cd9ce71a\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-dom-server.browser.production-CPpDGxOh.js\":\"8ea5ee51fef1321e\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-dom-server.edge.production-Cdo1sdU_.js\":\"2fe046ac632fd777\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-qJ9IXYVZ.js\":\"16c22e514688af5e\",\"/knowledge-medium/pr-preview/pr-1962/chunks/server.browser-DgUpa7F4.js\":\"112fe06a26f79ab2\",\"/knowledge-medium/pr-preview/pr-1962/chunks/textarea-Vdx76TPg.js\":\"a2398bf811d71ae7\",\"/knowledge-medium/pr-preview/pr-1962/chunks/ui-CrQu7_pr.js\":\"7d109f808c4d064b\",\"/knowledge-medium/pr-preview/pr-1962/chunks/wa-sqlite-C_JYz_28.js\":\"a71a3dbad67c2432\",\"/knowledge-medium/pr-preview/pr-1962/chunks/wa-sqlite-async-CxpnYJMT.js\":\"ddf4068a46442078\",\"/knowledge-medium/pr-preview/pr-1962/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1962/extension-utilities.css\":\"be3ad3b7890ad79c\",\"/knowledge-medium/pr-preview/pr-1962/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1962/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1962/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1962/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1962/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1962/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1962/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1962/src/App.js\":\"516be4f976277fe8\",\"/knowledge-medium/pr-preview/pr-1962/src/appUpdate.js\":\"38b066c9bd8b6d21\",\"/knowledge-medium/pr-preview/pr-1962/src/appVersion.js\":\"7e77b448a18a01f4\",\"/knowledge-medium/pr-preview/pr-1962/src/bootstrap/initialLayout.js\":\"e73d3f58e4b53d41\",\"/knowledge-medium/pr-preview/pr-1962/src/bootstrap/openWorkspaceData.js\":\"e77b25ac4c495885\",\"/knowledge-medium/pr-preview/pr-1962/src/bootstrap/resolveWorkspace.js\":\"b36d528ca1b7a761\",\"/knowledge-medium/pr-preview/pr-1962/src/bootstrap/workspaceBootstrap.js\":\"3d88195b028ecf27\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockComponent.js\":\"66a96a6cf54151fc\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockCrumbs.js\":\"16e91fb449028e5c\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockEditor.js\":\"89b2215d87989111\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockLoadingPlaceholder.js\":\"4da1ade08f684d39\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockProperties.js\":\"492d4730744549c7\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockSearchPicker.js\":\"c0f1917d8f8e645a\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ConfirmBulkDeleteDialog.js\":\"29a1d9e4b21bb11b\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ConsentDialog.js\":\"57ce021842d2b526\",\"/knowledge-medium/pr-preview/pr-1962/src/components/DividerHandle.js\":\"97e1559992aac9ce\",\"/knowledge-medium/pr-preview/pr-1962/src/components/DraftEditor.js\":\"ae122b2f56d8918d\",\"/knowledge-medium/pr-preview/pr-1962/src/components/GutterPill.js\":\"1cc969e78dea1723\",\"/knowledge-medium/pr-preview/pr-1962/src/components/Header.js\":\"530a0a30c3f4a75a\",\"/knowledge-medium/pr-preview/pr-1962/src/components/LazyBlockComponent.js\":\"a476b73e9cd7c856\",\"/knowledge-medium/pr-preview/pr-1962/src/components/Login.js\":\"cf9d20e7e27f7257\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ZoomableSurface.js\":\"4f65f8c522c183c1\",\"/knowledge-medium/pr-preview/pr-1962/src/components/editModeKeepalive.js\":\"85f22ff5c33db86d\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyDisplay/PropertyDisplayScope.js\":\"ad4f8e35eabe8d07\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"a854d8d0dfa58220\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/RefPropertyEditor.js\":\"adbabb29cbf8e444\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/RefTargetTypePicker.js\":\"e160c473e59d18e0\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/SelectPropertyEditor.js\":\"eee595d2ad3b452d\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/TypesPropertyEditor.js\":\"3f1e06bff8fbe9fa\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/defaults.js\":\"b778f1c444edd6c2\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/kernelValuePresets.js\":\"febc917a9f5956df\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/selectablePresets.js\":\"9834d6b348309857\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/typesPropertyUi.js\":\"709132c306acc6f0\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/AddPropertyForm.js\":\"8bade43a55c3cd9b\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/PropertyPicker.js\":\"dd8d656641b37ca2\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/PropertyRow.js\":\"2149e997e571f1fc\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/Rows.js\":\"263a8739bffc5568\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/actions.js\":\"9c0ae1ee1bf22817\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/declarationOnly.js\":\"553b14a5f74e673d\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/layout.js\":\"b53d2921087e00f1\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/model.js\":\"2caf85b70f7670ce\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/shapeUi.js\":\"6cd307ae149af322\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/shapes.js\":\"e6e3be1f855a80e5\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/usePropertyEditingActivation.js\":\"6277cc7725051759\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/visibility.js\":\"c7189c49362703f7\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanelSections.js\":\"7a6365b92f742728\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/BlockEmbed.js\":\"180d7e21cbe0b214\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/BlockLink.js\":\"72bee7cf98b95f4a\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/BlockRef.js\":\"9c3868cfb1b799b6\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/CompactReferenceLink.js\":\"085887836cd31fd7\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/ReferenceLink.js\":\"697bce74cd112178\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/cycleGuard.js\":\"bc94941620a542a2\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/cycleGuardContext.js\":\"bc5f4d188e747ae6\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/linkInteraction.js\":\"d17781fad5de1a30\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/referenceLayout.js\":\"7976ba2d15b5f2b7\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/useBlockRefAncestors.js\":\"18a392fd036b1145\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/BlockGutter.js\":\"9ee9f384e9ae6c38\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/BlockInfoDialog.js\":\"72e24c92b3752b97\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/BlockReadText.js\":\"0667fa9eedf2227c\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/BlockTypeBlockRenderer.js\":\"37b487c362069f6e\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/BulletHoverCard.js\":\"8bddab4a285bad0b\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/CodeMirrorContentRenderer.js\":\"ede82c749f4d34ca\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"0ad10ecd8e5d1647\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/ColumnResizeHandles.js\":\"4e6a6e7028ba444f\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"baebb4ede59ad5d7\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/DefaultBlockRenderer.js\":\"e5d0ebd3ccc4e477\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/LayoutRenderer.js\":\"87c64fa71d47d209\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/MarkdownContentRenderer.js\":\"e643fe371cb2c5b9\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/MissingDataRenderer.js\":\"4b45404b680ec2ad\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/PanelRenderer.js\":\"a778401cdd5cdc4c\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/PropertySchemaBlockRenderer.js\":\"9c014f0c00c788f3\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/TopLevelRenderer.js\":\"21931dacc54e9e77\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/blockGutterMode.js\":\"19d9078aafca54be\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/blockTitleText.js\":\"83d0d34667ec09af\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/layoutRootContext.js\":\"0256ec2698aa5c94\",\"/knowledge-medium/pr-preview/pr-1962/src/components/typeChip/TypeChip.js\":\"c9eac485053d50cf\",\"/knowledge-medium/pr-preview/pr-1962/src/components/typeChip/chipStyle.js\":\"dd75fc19b02b48bd\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/anchored-floating.js\":\"b4a88ad18fd54bc5\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/button.js\":\"c2d73f5a41a1f7c1\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/card.js\":\"55e5d16bf812fc04\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/checkbox.js\":\"a45a023d8156f222\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/collapsible.js\":\"2d3a64685989a94c\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/command.js\":\"ad1aa59ef087a349\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/context-menu.js\":\"289e4610b940ea7d\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/dialog.js\":\"0b89d20156d567e3\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/dropdown-menu.js\":\"30f3c43fae7fa855\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/floating-listbox.js\":\"ee9b49c900ca55cc\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/index.js\":\"0ed529267cc813df\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/input.js\":\"df6410fc9495e98d\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/kbd.js\":\"3b6765e5f32bb872\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/label.js\":\"a35fa9dc969fa7d7\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/textarea.js\":\"d5bdded0ce9130c9\",\"/knowledge-medium/pr-preview/pr-1962/src/components/useEditModeYieldKeepalive.js\":\"a3ddf05042c112fc\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/BootFallback.js\":\"c873e25760d95182\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/FocusedRowLazyMount.js\":\"f2ee2643b73e04bb\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/LazyViewportMount.js\":\"59dbb4b3190b744e\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/LocalDbCorruptionFallback.js\":\"349f9bb180ad2b15\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/error.js\":\"c65a4e6995bd2de0\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/lazyMountRegistry.js\":\"db508765a9a515cd\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/suspense.js\":\"764ed7bde21eed11\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/CreateWorkspaceDialog.js\":\"a85ee07d02af61f8\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/PendingInvitations.js\":\"c0f0ea21e4f450d2\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/SyncProgress.js\":\"3f3aef5b7683e01e\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/UnlockProgress.js\":\"18a48cc6951e1c59\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/WorkspaceKeyGate.js\":\"b528d76927e94b84\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/WorkspaceSettingsDialog.js\":\"105fb890717d65e5\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/WorkspaceSwitcher.js\":\"d2783315c48947f3\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/WorkspaceSyncGate.js\":\"07a27203ed784688\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/ConversionFlow.js\":\"8fc10ca675164f3d\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/ConversionFlowHost.js\":\"6e1cc1257ca06c6d\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/EncryptionSection.js\":\"d58e4a15a15e322b\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/attachmentPrompts.js\":\"cb25c6caed8f1a3f\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/bundleFolderPrompts.js\":\"e4ac5c9675e9a8eb\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/conversionFlowDeps.js\":\"ce491d90be8e245e\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/conversionFlowStore.js\":\"c3bf97d125cc7375\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/flowUi.js\":\"c71a6d9652918172\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/useConversionRun.js\":\"058d54b6fbdb96a6\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/keyUi.js\":\"7ba6e40b48872752\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/useCloseOnKeyLoss.js\":\"622e023a42e0d8ce\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/useCloseOnServerE2ee.js\":\"a1580f7959cc8e16\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/workspaceUnlocked.js\":\"3ae65e26770a2ef1\",\"/knowledge-medium/pr-preview/pr-1962/src/context/backgroundSubtree.js\":\"e5950fe1de9772f2\",\"/knowledge-medium/pr-preview/pr-1962/src/context/block.js\":\"59c7970435be1251\",\"/knowledge-medium/pr-preview/pr-1962/src/context/layoutWsContext.js\":\"04d8e9c6ac168e3c\",\"/knowledge-medium/pr-preview/pr-1962/src/context/propertyDisplay.js\":\"88a74e6b04f2d2e0\",\"/knowledge-medium/pr-preview/pr-1962/src/context/repo.js\":\"74f5d6886ba4a60e\",\"/knowledge-medium/pr-preview/pr-1962/src/data/aliasClaim.js\":\"f4d817d5a4545f16\",\"/knowledge-medium/pr-preview/pr-1962/src/data/aliasSeatNamespace.js\":\"74d2c896dc6a52e4\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/blockData.js\":\"f92a25d870cb57d0\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/blockType.js\":\"c5be13bd9a38a3ad\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/changeScope.js\":\"8bcdcaa49b51dde8\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/codecs.js\":\"35a0a9a3ef757c61\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/derivedData.js\":\"31509d00ef095090\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/errors.js\":\"1a626ef4a537e18c\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/events.js\":\"4821d66a4a24c8a7\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/handle.js\":\"8620c8eb02a82b54\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/index.js\":\"a10f25a148ff77c6\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/mutator.js\":\"a1a9468ce4a6c156\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/processor.js\":\"438591f792d151cf\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/propertySchema.js\":\"7746ed7411d44346\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/query.js\":\"e8cdbd11c22602cb\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/sameTxProcessor.js\":\"c08e979640372ca0\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/schema.js\":\"8620c8eb02a82b54\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/tx.js\":\"8620c8eb02a82b54\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/typedBlockQuery.js\":\"464bf28c3cfca16a\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/user.js\":\"501a095dead8fde3\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/valuePresetCore.js\":\"5856997dc04e2658\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/valuePresets.js\":\"fa97aa07ee1b1dad\",\"/knowledge-medium/pr-preview/pr-1962/src/data/attachmentCleanerIOVerb.js\":\"aba5a602304436ad\",\"/knowledge-medium/pr-preview/pr-1962/src/data/block.js\":\"05183e95e4998ecc\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockCache.js\":\"599c50680164e6dd\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockId.js\":\"d647cb6292dcc8e5\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockLiveness.js\":\"551d5d9892000409\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockMerge.js\":\"ecfc8e69d8438220\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockSchema.js\":\"04537d0cfec535b8\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockTypeLookup.js\":\"f2b9c4bd348a509a\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockTypes.js\":\"9cdd6b9750905a7b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/childrenView.js\":\"dc69a5da1d1d1a27\",\"/knowledge-medium/pr-preview/pr-1962/src/data/clientContext.js\":\"32dae3d27de0f3a9\",\"/knowledge-medium/pr-preview/pr-1962/src/data/dbFileSiblings.js\":\"a7f2b81522b9f8b3\",\"/knowledge-medium/pr-preview/pr-1962/src/data/definitionSeeds.js\":\"912e4db2ac552a60\",\"/knowledge-medium/pr-preview/pr-1962/src/data/derivedIds.js\":\"3a0ac1b3253dd473\",\"/knowledge-medium/pr-preview/pr-1962/src/data/drawnSubtree.js\":\"a4b51581a4227407\",\"/knowledge-medium/pr-preview/pr-1962/src/data/facetBridge.js\":\"282a92bcf2d0b7f9\",\"/knowledge-medium/pr-preview/pr-1962/src/data/facets.js\":\"283ab5a500c6e978\",\"/knowledge-medium/pr-preview/pr-1962/src/data/globalState.js\":\"753fb4c9f8dd24f8\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/aliasClaimRederiveProcessor.js\":\"63129a425d38a5e1\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/ancestorBatch.js\":\"9c3d89fbfe4b3b33\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/blockTypeTypeifyProcessor.js\":\"f53c440282e017ec\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/clientSchema.js\":\"3d9b9aa36ca8c6c5\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/commitPipeline.js\":\"59e95eae28b37b84\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/devAssertions.js\":\"26e584be917aca4f\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/firstSync.js\":\"bccd3bbc81316663\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/freshInitialLoad.js\":\"a4c77c5ca2af9f95\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/graphBackfillClaim.js\":\"3f28ffc663eff872\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/handleStore.js\":\"1d8379dd8a90c910\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/idleMarkerJobs.js\":\"06449c3a67ff8797\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/initialDownload.js\":\"2604898b2b295198\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/initializeClientDatabase.js\":\"a70ceec10939cd98\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/jsonCanonical.js\":\"6c47c0290c02898c\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/kernelInvalidation.js\":\"a1cd03968063aa88\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/kernelProcessors.js\":\"6f7679959b890145\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/kernelQueries.js\":\"8a769606f2c3755b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/mergeTypeMembershipProcessor.js\":\"3a7a1a446951ffea\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/normalizeReferencesProcessor.js\":\"b60041b7ec2e81e6\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/poolInstrumentation.js\":\"e949347cc756e63a\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/processorRunner.js\":\"eac2e4ade4c1e22e\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyCellBackfill.js\":\"0b891e4b8ad82192\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyChildMint.js\":\"80d2814784d0aa39\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyChildrenProcessor.js\":\"c1fbada88562d2ad\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyDefinitionChangeProcessor.js\":\"13a77a27e18bcfc3\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyDefinitionSynthesis.js\":\"79662036253ed9fe\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyKeyScan.js\":\"b2ed7d83eee9f4d8\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertySchemaResolution.js\":\"b06bd3827f954614\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyValueEdits.js\":\"02079f4ea327143f\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/raiseProtocol.js\":\"f6c5d7c96d8dc668\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/readBatch.js\":\"97175af288349922\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/readerCatchUp.js\":\"3f1c376c8d636e83\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/refProjection.js\":\"acbc510797b9d872\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/referenceTargetLookups.js\":\"b4320f738990185d\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/referenceTargetProcessor.js\":\"d8d3680420795b15\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/replayMerge.js\":\"bfb21b2086e67453\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/sqlBinds.js\":\"7d0ae3e81a98c3ea\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"9e875f5f54265a96\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/arrivalProcessors.js\":\"8e1d4afc7240e04b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/invalidate.js\":\"3450a60f021e2344\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/materialize.js\":\"29f0c5be006abca6\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/observer.js\":\"df2805f4d227938c\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/reconcile.js\":\"c3b91154ff882894\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/timingMetrics.js\":\"b0ad82396c620a89\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/treeQueries.js\":\"75954ea7f99d13cb\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/txEngine.js\":\"36add6963454fb8d\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/txSnapshots.js\":\"3ebf62e08fdb10b2\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/typedBlockQuery.js\":\"c06132e257e7a87d\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/undoManager.js\":\"5ef937bc64b1af2f\",\"/knowledge-medium/pr-preview/pr-1962/src/data/invalidation.js\":\"83649193451cd0c6\",\"/knowledge-medium/pr-preview/pr-1962/src/data/kernelDataExtension.js\":\"98a45aa2232a6d48\",\"/knowledge-medium/pr-preview/pr-1962/src/data/kernelPage.js\":\"7b06d82f3d56872c\",\"/knowledge-medium/pr-preview/pr-1962/src/data/kernelValuePresetCores.js\":\"b0482a8f28cd40a2\",\"/knowledge-medium/pr-preview/pr-1962/src/data/localDbCorruptionSignal.js\":\"b68273c71da49c5c\",\"/knowledge-medium/pr-preview/pr-1962/src/data/localDbStorage.js\":\"efa24cc041175c65\",\"/knowledge-medium/pr-preview/pr-1962/src/data/localDbVfs.js\":\"e4246a7591c07952\",\"/knowledge-medium/pr-preview/pr-1962/src/data/localSchema.js\":\"79750642714f017a\",\"/knowledge-medium/pr-preview/pr-1962/src/data/maintenance.js\":\"8d6e930a8b66cc98\",\"/knowledge-medium/pr-preview/pr-1962/src/data/mergeProperties.js\":\"082304c61ad56abc\",\"/knowledge-medium/pr-preview/pr-1962/src/data/metricsConsoleHook.js\":\"abf6ccf787dd13e3\",\"/knowledge-medium/pr-preview/pr-1962/src/data/migrationsPage.js\":\"06c9df636033df3a\",\"/knowledge-medium/pr-preview/pr-1962/src/data/mutators.js\":\"7df326b6cfc00143\",\"/knowledge-medium/pr-preview/pr-1962/src/data/orderKey.js\":\"8f86ad855ba22e06\",\"/knowledge-medium/pr-preview/pr-1962/src/data/orderKeyPlacement.js\":\"108a56205f0b9e66\",\"/knowledge-medium/pr-preview/pr-1962/src/data/outlineSurface.js\":\"4ad4edaec391c288\",\"/knowledge-medium/pr-preview/pr-1962/src/data/pendingEditorContent.js\":\"f71666372d0096f8\",\"/knowledge-medium/pr-preview/pr-1962/src/data/pendingUploadsSql.js\":\"fd78ca573db84cd3\",\"/knowledge-medium/pr-preview/pr-1962/src/data/pluginStateExtensions.js\":\"4d91467f08bd7128\",\"/knowledge-medium/pr-preview/pr-1962/src/data/powerSyncLogger.js\":\"5d553fbb71530457\",\"/knowledge-medium/pr-preview/pr-1962/src/data/projectorRuntime.js\":\"5e164c912732a793\",\"/knowledge-medium/pr-preview/pr-1962/src/data/properties.js\":\"f79ae959446dbf00\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertiesPage.js\":\"6b59bd9049d95dfc\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyChildren.js\":\"4154e8b3b57da721\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyDefinitionFanout.js\":\"93334e9c9fafa2ee\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyDefinitionMetadata.js\":\"c214505c222d28a2\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyDefinitionRegistry.js\":\"aad35f1a6db435a4\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyDisplayMode.js\":\"c35412aa8eed2d23\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyRowCreation.js\":\"7682fde6a5dc88a7\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertySchemaCreation.js\":\"9462a11757124a56\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertySeeds.js\":\"92c06822060487ba\",\"/knowledge-medium/pr-preview/pr-1962/src/data/recentsPage.js\":\"0a5e0d29c89dcfab\",\"/knowledge-medium/pr-preview/pr-1962/src/data/refTargetComparableProperty.js\":\"bf32d11d930e37fb\",\"/knowledge-medium/pr-preview/pr-1962/src/data/referenceBlock.js\":\"ab2d778260815d78\",\"/knowledge-medium/pr-preview/pr-1962/src/data/rejectedUploads.js\":\"04fe83d19d849cbb\",\"/knowledge-medium/pr-preview/pr-1962/src/data/releasePowerSyncConnection.js\":\"15dd925d94353119\",\"/knowledge-medium/pr-preview/pr-1962/src/data/repo.js\":\"1e1e2e196db85930\",\"/knowledge-medium/pr-preview/pr-1962/src/data/repoProvider.js\":\"7f677054dcaa46a4\",\"/knowledge-medium/pr-preview/pr-1962/src/data/rowProperty.js\":\"451842a343556fdb\",\"/knowledge-medium/pr-preview/pr-1962/src/data/searchFilter.js\":\"d99c1f4f7298ea71\",\"/knowledge-medium/pr-preview/pr-1962/src/data/seedIdentityLedger.js\":\"730a32cfe1fe76e6\",\"/knowledge-medium/pr-preview/pr-1962/src/data/stateBlocks.js\":\"15d34ae1257402a6\",\"/knowledge-medium/pr-preview/pr-1962/src/data/structuralEditPolicy.js\":\"17942820dbf5b79d\",\"/knowledge-medium/pr-preview/pr-1962/src/data/structuralInsert.js\":\"bea32e1d758cae21\",\"/knowledge-medium/pr-preview/pr-1962/src/data/subtreeDelete.js\":\"66f9a53ad0dbf3d6\",\"/knowledge-medium/pr-preview/pr-1962/src/data/syncStreamLock.js\":\"d8a3e5ffc7b1c9d0\",\"/knowledge-medium/pr-preview/pr-1962/src/data/syncedTableSqlRecognizer.js\":\"c3c056d73c60af1d\",\"/knowledge-medium/pr-preview/pr-1962/src/data/syncedTableWriteGuard.js\":\"1340446d9f46144b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/targets.js\":\"aa2f7e8dcaccf21e\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeColors.js\":\"6f71ff78ddfc49fe\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeDefinitionMetadata.js\":\"ba2837ff4ccd1e85\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeDefinitionRegistry.js\":\"db885acaeab8d7ad\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeExtraction.js\":\"210681b6ba3c8a5c\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeInitialValues.js\":\"332e88a3ac9b3191\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typePropertyGroups.js\":\"7ac143681535ea8b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeSeeds.js\":\"293456e771aee7f3\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeTagger.js\":\"2efb790404abbabe\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typedRecords.js\":\"ce757c7b3c84bfb5\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typesPage.js\":\"538d4c97af95a60c\",\"/knowledge-medium/pr-preview/pr-1962/src/data/userPrefs.js\":\"e410d7b3b135e7e1\",\"/knowledge-medium/pr-preview/pr-1962/src/data/userSchemasService.js\":\"df7652ba6cf8cf9f\",\"/knowledge-medium/pr-preview/pr-1962/src/data/userTypesService.js\":\"3ecb9507d4759b3a\",\"/knowledge-medium/pr-preview/pr-1962/src/data/valuePresetRegistry.js\":\"82bd96c1843c2704\",\"/knowledge-medium/pr-preview/pr-1962/src/data/visibleChildren.js\":\"64a5fe1627fd6230\",\"/knowledge-medium/pr-preview/pr-1962/src/data/workspaceConversion.js\":\"17480f270dec1d97\",\"/knowledge-medium/pr-preview/pr-1962/src/data/workspaceFirstSync.js\":\"e58ca3a21884c6f5\",\"/knowledge-medium/pr-preview/pr-1962/src/data/workspaceIdNamespace.js\":\"b38535e8729ca590\",\"/knowledge-medium/pr-preview/pr-1962/src/data/workspaceSchema.js\":\"f7e5afc7372ae672\",\"/knowledge-medium/pr-preview/pr-1962/src/data/workspaces.js\":\"e9566e074d7599b6\",\"/knowledge-medium/pr-preview/pr-1962/src/data/writeAheadLog.js\":\"e545b19bf6879fe0\",\"/knowledge-medium/pr-preview/pr-1962/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/BlockPasteShellDecorator.js\":\"761011dce847c5c0\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/atTrigger.js\":\"098f51944f32a494\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/autocomplete.js\":\"c617f7558beb5ec3\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/codeMirrorExtensions.js\":\"df8144bb9fb168ac\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/contentFlush.js\":\"58ff5df61658155d\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/defaultInteractions.js\":\"208cd0e4e834d43c\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/editSettleSignal.js\":\"cb8cf2e7692b4ce2\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/insertImage.js\":\"5bd7d030c6aad57c\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/referenceCompletionRange.js\":\"2e1fa25e0ef1546a\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/referenceTargetTypes.js\":\"5bf2651461cc905d\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/syntaxContext.js\":\"3604feb9c66b06ec\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/triggerMatch.js\":\"472a017b42d2c2f9\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/AppRuntimeProvider.js\":\"c1e3b32fa6d3b685\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/BlockFocusShellDecorator.js\":\"f522aa02e9813e36\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/ExtensionRenderBoundary.js\":\"1d219cc0c836fe67\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/PanelContentRecovery.js\":\"5ed62432a90a91cf\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/apiCatalog.js\":\"0830f0dd72b041be\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/appRuntimeController.js\":\"44423f86001331ee\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/approveExtensionHere.js\":\"c05b4066b1ceefba\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/armedCutAppMount.js\":\"b0d6301f71427277\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/batchableKeyedStore.js\":\"685b71dcc6faccad\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/blockInteraction.js\":\"06e40ee08fe4a9f4\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/blockSelectionAction.js\":\"a840d7322a165db4\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/buildApprovalRecord.js\":\"179a767b0f0729c0\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/compileExtensionModule.js\":\"c3d8bfe1efc381b6\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/compiledModuleCache.js\":\"97827dbbcff8634f\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/confirmExtensionApproval.js\":\"258857ad6e47cd02\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/continuousGestures.js\":\"0f3341f91bab9c32\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/core.js\":\"5c48a7bbbd15c0ac\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/defaultRenderers.js\":\"fbb1f7893503d8e2\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/definitionFanoutAppMount.js\":\"a705caec7174ffc1\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/dialogAppMount.js\":\"c7e45671aad449b4\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/dynamicExtensionSeeds.js\":\"02e52c49be95bcd6\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/dynamicExtensions.js\":\"42a28c9356196bd5\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/exampleExtensions.js\":\"fa4aef3539b7280a\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionApprovalStatus.js\":\"7ba81fc83e5b55dd\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionImportPolicy.js\":\"5a0457382810887e\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionLoadErrorToast.js\":\"cc17cd7933e4e5f6\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionLoadErrors.js\":\"eb5450961e9350b8\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionLookup.js\":\"8c5be927c5d12f22\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionToggles.js\":\"4377a8100df069be\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionUtilitiesCss.js\":\"78dc7cf57d87e939\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/kernelPageDeletionGuard.js\":\"072298d11bc60fd2\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/liveRuntime.js\":\"f1dea5bded8a1b31\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/normalizeExtensionSource.js\":\"1fc1feb28049cdc0\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/openExtensionsSettings.js\":\"30012d3c0104fc0a\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/overridesCache.js\":\"d1b675beae8ada7a\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/pluginIds.js\":\"d8c3af680741ef16\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/processorRejectionToast.js\":\"a39dc75d3d7b168e\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/runtimeActions.js\":\"dc1121c795e993dc\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/runtimeContext.js\":\"7bbb5f672d8fd392\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/staticAppExtensions.js\":\"f1454e494119530a\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/staticDataExtensions.js\":\"e5176635c44c39cf\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/toastAppMount.js\":\"6b472909559bdb48\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/transpileExtension.js\":\"193b5c208f8b7712\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/useOverrides.js\":\"1ef3179fbb4a3cd1\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/useShortcutSurfaceActivations.js\":\"1b005c0a476b8476\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/discoverToggleTree.js\":\"f9adc7e6e356baea\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/facet.js\":\"4d68618f4d45539b\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/resolveAppRuntime.js\":\"bb172f8a0393daa4\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/runtimeEvents.js\":\"8770a5ff26c5e29e\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/togglable.js\":\"d5c28e2ca1d2d971\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/variantFacet.js\":\"4ea7540d9fb41416\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/verbFacet.js\":\"dff4bc33c68243e2\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/block.js\":\"6bb8e66263b74765\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/focusedChild.js\":\"2feac8cbc63bad5d\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/propertySchemas.js\":\"58e602af9efd4342\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/typeRegistry.js\":\"02a8002f8b698012\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useAncestorCrumbs.js\":\"776333c671c3d255\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useAutocompleteListbox.js\":\"cc1041d12bdb9a2d\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useDebouncedSearch.js\":\"4a2b635fdc1d286f\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useDebouncedValue.js\":\"5ff6e75601735813\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useFacetValue.js\":\"af261f6e9e46227e\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useIsFocalRender.js\":\"b0446428786e7dd7\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useIsReadOnly.js\":\"3eb7375c5bf61187\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useMaterializeBacklog.js\":\"738eb9f0d87ef9f3\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useMinuteClock.js\":\"148f0d27cce9efb1\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/usePanelLayoutProjection.js\":\"e5ab425fc2c524e9\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/usePendingInvitations.js\":\"8120e54c97ed8f0a\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useRendererRegistry.js\":\"5c3f9d184a45c5c2\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useRetainedFieldRows.js\":\"eb960e9f3594e369\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useWorkspaces.js\":\"b9fbcfccdf5286db\",\"/knowledge-medium/pr-preview/pr-1962/src/lib/utils.js\":\"b39c354745741500\",\"/knowledge-medium/pr-preview/pr-1962/src/main.js\":\"96642135e88aadb5\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/MarkdownImage.js\":\"e7fe7187d2d0cd61\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/blockSeparators.js\":\"036206b513d91963\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/context.js\":\"0cf6eba2108b8878\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/defaultMarkdownExtension.js\":\"1a5aa8e1e94eecc7\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/extensions.js\":\"bec5494c8496269e\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/renderMarkdownHtml.js\":\"4b2426f314d22dc2\",\"/knowledge-medium/pr-preview/pr-1962/src/minimal-editor.js\":\"ad72c3294c94fc99\",\"/knowledge-medium/pr-preview/pr-1962/src/paste/armedCut.js\":\"3619815ab96baa3e\",\"/knowledge-medium/pr-preview/pr-1962/src/paste/captureMediaVerb.js\":\"58f93bad3d8f2c13\",\"/knowledge-medium/pr-preview/pr-1962/src/paste/clipboard.js\":\"6f99033ff8cf94ff\",\"/knowledge-medium/pr-preview/pr-1962/src/paste/decision.js\":\"d718dbcbea419003\",\"/knowledge-medium/pr-preview/pr-1962/src/paste/operations.js\":\"d2a40f91d1072f4e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/account-header/AccountHeaderItem.js\":\"9e35d2dbd98e75d7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/account-header/index.js\":\"724509a74bccb5ba\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"148e7021c86c3f4a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/askAgent.js\":\"4c860b585b7539f0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/askedStore.js\":\"c9b6a24e7849aa67\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"caa997d07e67db85\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/chipState.js\":\"bcfdfdcfb8a3ef17\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/dataExtension.js\":\"1242509079d744c7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/index.js\":\"716576599cde40e7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"fd18fba1e531e73e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/retryAgent.js\":\"b05311c01e4156e2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/schema.js\":\"840c5609179216fe\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/AgentTokensDialog.js\":\"c99d2ac173d45871\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/BridgePairingDialog.js\":\"e1b66732ff33d4ed\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/addMedia.js\":\"8af9814d41758916\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/backlinks.js\":\"62541444bbf57033\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/block.js\":\"0165435213d2512e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/context.js\":\"c6f81eba15842035\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/displayIds.js\":\"357aebcc96aacc05\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/index.js\":\"0ca6b9424bdd8199\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/outline.js\":\"98f8c7eaa88fd656\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/properties.js\":\"2920f6887aa172dd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/refs.js\":\"85f41e8439f70611\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"2ee7a246bfd5a1cc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/search.js\":\"6f75518e076401b0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/shared.js\":\"d4b7fed0fdfad91b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"ce28bf8f9116d61b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/text.js\":\"176b1a73cc5f9fb6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentWrites.js\":\"b341350803aa8b33\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/authoringCatalog.js\":\"fdf81d55518cfebb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/blockRefTargets.js\":\"27ff27cbbc96a6dd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/bridge.js\":\"4c728eebf0af6d6c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/bridgeLoop.js\":\"afd660376a148901\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/changeHistory.js\":\"b8a89d7d01dd4a4c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/commands.js\":\"f4edc28535c4c560\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/commentsCommands.js\":\"bd3f40c0c031614f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/dataExtension.js\":\"74dbed16227b9780\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/dataModelGuide.js\":\"03c2bcf0c9a8e5d4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/dayPropertyInputs.js\":\"5f78a41ebee5af21\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/describeRuntime.js\":\"85ec2dcb71daea8f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/extensionLint.js\":\"004c302420cab1d4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/grainAudit.js\":\"3070b2a6547147d9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/healthCommand.js\":\"85e1b935f7ce30f2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/index.js\":\"3aa68bc8b58c651b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/presetIdentity.js\":\"cf88c34f79f12c9c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"fb6549f22899a254\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/readMedia.js\":\"5003dc499a43168f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/schema.js\":\"758d2a9fc6785ecf\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/serialization.js\":\"10c0a195e43a8ff5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/targets.js\":\"3283dff56cb18993\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/tokens.js\":\"48c1e1007c76ccf3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/watchEvents.js\":\"3535c4664eed071c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/workspaceGuard.js\":\"530bf7689ee82535\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/writeCommands.js\":\"170882e21b6d0869\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/AliasCollisionToast.js\":\"44bcec424b0cb695\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/DuplicateNameBanner.js\":\"08e9fac510d40fec\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/collisionMerge.js\":\"0b6be422d445d6a6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/dataExtension.js\":\"534d5b0655e44a15\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/index.js\":\"97e1ac5b6f7326e1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/mergeCollisionAction.js\":\"99d2990e4c36ae88\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/pageStyling.js\":\"b5dc283917b04dcd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/rejectionToast.js\":\"68ce7aa82e34808c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/syncProcessor.js\":\"6b2980711b5d8bbb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/actions.js\":\"964d867221c1b5cc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/addComment.js\":\"7224f5b914e7f849\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/anchor.js\":\"e73091f1d26aa46a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/anchorState.js\":\"a6c6d6378fe7c5d8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/commentCard.js\":\"314c4ab3f31dda54\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/commentLinks.js\":\"a537b69a4fde2885\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/commentMoveActions.js\":\"47c263de92f7e2f8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/commentTargetPicker.js\":\"df3d29cbfbac32ae\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/confirmThreadDeletion.js\":\"07dbd6216f67fb3c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/container.js\":\"86cb4030ce9fb9a8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/dataExtension.js\":\"1cae5aa8166eec3a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/deleteComment.js\":\"0dca04935086c7a0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/highlights.js\":\"77bc3ed23e53e0f4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/index.js\":\"ad7bb4bc6172dab5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/linkedCommentsPill.js\":\"e5ebf9397b45a382\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/margin.js\":\"e26044676f5bef66\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/marginAnchorLinks.js\":\"ad3053e967f0335b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/marginSchema.js\":\"532afb7331ae891e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/newComment.js\":\"f34ba70248ef67a6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/placement.js\":\"127d3b8ae111d0aa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/queries.js\":\"920cdb5f82690424\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/quotePosition.js\":\"fb21eda034c4cff1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/quotedIn.js\":\"73d62a840df6cbe0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/quotedRange.js\":\"e80ec028591d2ba3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/rangeRefs.js\":\"43f217b96676cdc3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/readHighlights.js\":\"cbb731e67ab9138f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/readSelection.js\":\"db78238cd2118921\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/readSelectionUi.js\":\"e9acea06afd7bde2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/reanchor.js\":\"604279a18379e34b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/schema.js\":\"1fe464cde31e32c6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/scope.js\":\"2aacb00a3a0d5576\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/scopeThreads.js\":\"f96ea959753137ae\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/splitRetarget.js\":\"08afec4fc39bf129\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/suggestionCard.js\":\"71baf7fcac2eb691\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/suggestions.js\":\"d6acf4b4acd8608f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/summaries.js\":\"fb66092f49bd8a25\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/summaryBatch.js\":\"16b287dc26933945\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/surface.js\":\"766e549c4e1c743f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/threadNavigation.js\":\"9404ffcae808f22e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/threads.js\":\"710de484ce2a4f21\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/ui.js\":\"5f6fbd9768afb809\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/uiStore.js\":\"98acdd40fb540a50\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/app-intents/appIntents.js\":\"a01125454079517f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/app-intents/confirmSharedContent.js\":\"7f211e0c9c9d1d44\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/app-intents/index.js\":\"fff46ff39598104b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/app-update-prompt/index.js\":\"695f7c22a08571bd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/app-update-prompt/status.js\":\"a292245d385e90bf\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"cc9f294494edce0d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/MediaBlockRenderer.js\":\"6d2adc985ea41f49\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/MediaDownLaneReplicator.js\":\"6f480b69224702a5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/MediaUploadReconciler.js\":\"e6e7e755064739ed\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/assetDownLane.js\":\"9292296090c030f4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/assetResolver.js\":\"1e57342f670d29af\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/assetUpload.js\":\"31f9f1679efc2d39\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/attachmentCleanerIO.js\":\"6565461859992732\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/supabaseAuditIO.js\":\"81f79faf20c5de0f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/blobStore.js\":\"ddb7e12129b31239\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/browserMedia.js\":\"193129712371fee1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/byteStore.js\":\"ba17468f7e44873c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/cleanerIO.js\":\"064b470ef389ef57\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/cleanupAttachments.js\":\"7ec17409cda3be48\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/dataExtension.js\":\"fc2fb6726e1dd43a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/downLane.js\":\"9d37803aed495e6e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/index.js\":\"63a4d69402d3ffea\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/insertImageContribution.js\":\"925d56bec573adf7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/laneArming.js\":\"7a0e7a4a936cfe5f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/laneLock.js\":\"0faf9cd8f18e3e04\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/mediaBlock.js\":\"f438e2e5b7250003\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/mediaCapture.js\":\"00d1b7ecbda616c4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/mediaLanes.js\":\"55e98ba5a161eebc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/mediaViewers.js\":\"cb5fca9a9e08e864\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/mediaViewersFacet.js\":\"cf6c41fad84c5900\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/pasteCapture.js\":\"ec558ce42589e54b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/resolver.js\":\"c13f798306d61576\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/retryUploadsAction.js\":\"4373b9b57917138a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/storagePaths.js\":\"de476d9f6954d09c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/uploadDrain.js\":\"dca4a2bd8ea6a560\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/uploadLaneStatus.js\":\"5fa7b388bacece4b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/uploadReconcile.js\":\"f4c9a7f9dbeb2a13\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/uploadRecovery.js\":\"dea143cdf6fc329e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/uploadStore.js\":\"72d17bfbd80933de\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/useAssetObjectUrl.js\":\"3955d095e4e8a899\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"a491d0311445f591\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks-view/BacklinksViewSection.js\":\"0e1a0fc01a6e0f67\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks-view/facet.js\":\"8ad4735b2377bf6e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks-view/index.js\":\"572e3b99a2f642cb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks-view/prop.js\":\"d674d2d69cdab374\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/BacklinkFilters.js\":\"5b20ffa80e9f1a6b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"01d6af548992d73b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/BlockEntry.js\":\"f0fe2d8bd8e13cfd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/LinkedReferences.js\":\"9de2efb828f0a2e5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"ebc2ed0f189389b6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/dailyNoteDefaults.js\":\"f8841580459d5164\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/dataExtension.js\":\"e194e185beedd013\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/edgeExclusions.js\":\"1a03d1d111af6d0d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/filterProperty.js\":\"85e43ec30b345421\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/index.js\":\"1024e08f0f11ab62\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"8c55650db66e2c70\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/applies.js\":\"f2e89f541c74c620\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/countQuery.js\":\"8fe873aba79f8697\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/expansionStore.js\":\"27dab1219bdc68d6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/index.js\":\"f35fb5ba2c62a1fc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"4bda3dfccdaa5ee8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/presentationInvalidation.js\":\"767bcf3c836e2a14\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/propertyEditorOverride.js\":\"58c6a0e9ac11ceda\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/propertyFilter.js\":\"959b4dce6b760cb9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/query.js\":\"af0383d675091574\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/resolveFilter.js\":\"0bcff309f16d5464\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/sourceBatch.js\":\"3bdf109d6c6fa899\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/sources.js\":\"19196008cfb78c0b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/useBacklinks.js\":\"97c0fad7433109c1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"04ef52a5acb9a4d2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/birthday/BirthdayCelebration.js\":\"f7537f16e56659c0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/birthday/BirthdayOverlay.js\":\"4afde76ba3fc4ae4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/birthday/gate.js\":\"e982e7ddb871d461\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/birthday/index.js\":\"be404d49ac108b7e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/birthday/wolfTheme.js\":\"889a198c818a98ee\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-drag/BlockDragLayer.js\":\"d2c760c2ca69923d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-drag/dragController.js\":\"98b4bfc4ba7a54c8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-drag/dropTarget.js\":\"fd2c689a80cac542\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-drag/index.js\":\"f3b99cc99eed6589\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-drag/projection.js\":\"b15c7ea8242cb1e4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-info/BlockMetaCard.js\":\"9d6fce6bc935d77e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-info/index.js\":\"c0d74ce297b0f376\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/AddTagDialog.js\":\"27c59ceff3d3d2bc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"fe2fc3826edc1b79\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/TagNameIssueHint.js\":\"3a5d7ef3334abb72\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/addTagAction.js\":\"9f751ad2cab6136a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/appendTag.js\":\"476472b6bbaf3b5f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/config.js\":\"423b6b749b864a64\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/dataExtension.js\":\"6870d40597000e68\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/index.js\":\"d335c79e56bef664\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/propertyEditorOverride.js\":\"0e38d41c25b12eb0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/BreadcrumbList.js\":\"91b68306d94e41a9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"a68890746276244e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/Breadcrumbs.js\":\"6cd8b1d74fc85ee8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"764806f49aba4d32\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"40f5f887851d6568\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/index.js\":\"eaea93c85f459738\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"2c8f11101075cb11\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/CharacterCountItem.js\":\"1d7e1be718f89b0f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/ProfilePropertyEditor.js\":\"f677b7d9b8e416ba\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/actions.js\":\"d183b7224e18f246\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/blockType.js\":\"aca65e37128ff4a1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/charCount.js\":\"06cd8c0833c3d587\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/dataExtension.js\":\"e5730edef2e63dfa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/index.js\":\"120a9da02912b2c9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/profiles.js\":\"aee537be994952f5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/properties.js\":\"5b5a5611bd10155f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/subtree.js\":\"948ba17939401247\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/textCounts.js\":\"f5df0d608b4d4b5b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/colemak-keybindings/index.js\":\"f5a2d89ea1709f0a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/CommandPalette.js\":\"85bed17d09f72df5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/HeaderItem.js\":\"a62cd1edb5d45890\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/context.js\":\"fe2b0c32b1d53d3a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/index.js\":\"63362e73bb6cafc3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/selection.js\":\"33d769d3a104f130\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/toggleStore.js\":\"2a0e1873fdaf3621\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/useCommandPaletteActions.js\":\"163ec7bbaefd9805\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/ContributorBadges.js\":\"1c143fe8dcb31deb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/ProfilePicture.js\":\"de9e53785a73506e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/author.js\":\"b5cad213662e0995\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/codeMirrorExtensions.js\":\"8e93d0cf4fad9d78\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/dataExtension.js\":\"fd258248f3178a69\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/index.js\":\"a208b16f34c845c9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/mentionAutocomplete.js\":\"db2216857246040e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/processor.js\":\"079746fbbbff72dc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/profiles.js\":\"fa4571b828aed46f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/queries.js\":\"4b25debf0de4fbf3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/schema.js\":\"2cf81737ac9b0c89\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/useCommentAuthor.js\":\"3b57278fce075fa5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"7a92f30cda5ec5fb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/cursor-follows-scroll/followOrigin.js\":\"f5b3bc90f8c7d4bd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/cursor-follows-scroll/index.js\":\"565e66f5ec1baca9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"450c03cb40810bae\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"3834a119a0cb4718\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/CalendarGrid.js\":\"3df5a6205f10866f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DailyNotePicker.js\":\"edf34a99d268e147\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"c3f9e1da7feeb673\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DateNavDecorator.js\":\"69a9d084a653d19f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DateScrubOverlay.js\":\"185cf8155965b533\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DayPropertyControl.js\":\"0861309e9deb00da\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DayValueReferenceControl.js\":\"a66690b3c3e1a090\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/HeaderItem.js\":\"91bb220cdc39d367\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/ReschedulePicker.js\":\"4f985266151617d1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/SpreadDatesDialog.js\":\"883e7a04a7477570\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/actions.js\":\"f7bfe90547719f53\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/blockDateAdapter.js\":\"cd1d5de07d2c444e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/calendar.js\":\"e7e6aa3f82e2a9b4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dailyNotes.js\":\"20b17a5ce9ceff1a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dataExtension.js\":\"de5b710acf814484\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dateScrubActions.js\":\"1f8329201cf703ae\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dateScrubGesture.js\":\"05e7d894b4da5d11\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dateScrubGestureActions.js\":\"6798755fb6a87da4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dateScrubRecognizer.js\":\"bb8629a7d8867517\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dayProperty.js\":\"8c443b94529f4a4b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"c997fed6c7f2f944\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/deletionGuard.js\":\"72a231fbaac35569\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dueQuery.js\":\"adf7c14fcacb629e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/index.js\":\"f01a9061c1d9da8b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/landing.js\":\"558eaac72752feaa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/localSchema.js\":\"0d10c34a997aa386\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/referenceDateAdapter.js\":\"0a36aff12254590f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/rescheduleAction.js\":\"cf6f928673c7e48d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/schema.js\":\"1ba722898be9ab1c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/spreadBlockDates.js\":\"e5603996d01f1440\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/spreadDatesAction.js\":\"7ed36b4c7df15856\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/today.js\":\"23137c2122f1f4b0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"831452b02806713a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"dd66afda655a5d6c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/audit.js\":\"1570ae9686ff8e22\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/auditAction.js\":\"059bbbcdb68135ca\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/auditRanges.js\":\"5e9f8303fa295a0c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/diagnosticsSource.js\":\"0d6e89e265eeb237\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/divergenceScan.js\":\"24f0c80a6a652b78\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/index.js\":\"6ff18ef048d5a797\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/propertyChildrenChecks.js\":\"debc4dda27e77e83\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/referencesMirror.js\":\"f745926541b1df08\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/rowJson.js\":\"5675dffbf01f2c74\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/schedule.js\":\"d3adeea3d84003e5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/store.js\":\"da4edb4a27ae99bc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-maintenance/action.js\":\"fef19b6fc89b3870\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-maintenance/index.js\":\"18a263c260efac39\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-maintenance/plugin.js\":\"4510a19a09060388\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"71dae1954671a529\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/actions.js\":\"87cefe37660fc24b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/changeMarker.js\":\"0e75a9b6bc325d31\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/diagnostics.js\":\"8aaaaeacfe557c57\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/fileSystemAccess.js\":\"0a4d0ccd81993945\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/filenames.js\":\"1155090fd0511fe2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/index.js\":\"5bbe58aafec5c413\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/mirror.js\":\"eeb9c9e35f007f6f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/runLock.js\":\"46c3d7e65e23afd5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/runtimeHealth.js\":\"56e897269084832e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/schedule.js\":\"96ec9df0795711b9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/store.js\":\"9485a617a8a4dee8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/default-themes/index.js\":\"eb93ee84e5d12eaf\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/default-themes/themes.js\":\"8731388b1e3e3d78\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/diagnostics/facet.js\":\"7ff9ed2031ceaed4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/diagnostics/useDiagnostics.js\":\"cbba43cafd1d6513\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extension-prompts/dismissals.js\":\"338f585a53f4d272\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extension-prompts/index.js\":\"61f86502afe72e15\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extension-prompts/status.js\":\"248f62bf67bf09d1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extension-prompts/store.js\":\"21e5d2b26ca7d33a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"52d274fb7aa2cc7b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/ExtensionsSettings.js\":\"6990856bf6077ce7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/actions.js\":\"33585d2983d64f8a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/config.js\":\"9794e3f25002fc7a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/dataExtension.js\":\"88989a2d385b2a6e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/effect.js\":\"7625a4ed9ac5dd14\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/index.js\":\"4bdee0f1ff110e83\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/propertyEditorOverride.js\":\"d25ad18f0fdc11c2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/useToggleTree.js\":\"307e62219ad11ab8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extract-type/ExtractTypeDialog.js\":\"ea879460d98f28ea\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"ebddb4e3f24d1c8e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extract-type/PropertyShapePicker.js\":\"24982667506b3cf3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extract-type/action.js\":\"37fd2c0970663d9b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extract-type/index.js\":\"d57ae512f6cd466d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/FindReplaceDialog.js\":\"f8522af6cab39628\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/HeaderItem.js\":\"dd3228a5e5514ee5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/dataExtension.js\":\"47ed4556e1f4f5ad\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/index.js\":\"f06663c59d772a95\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/search.js\":\"dbc9220d89200947\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/toggleStore.js\":\"126d5da1fc5c438e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/LocationPropertyEditor.js\":\"002d2a1e06e13591\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/MapView.js\":\"423d0bc994d79390\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/blockTypes.js\":\"fc518f725a85b719\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/codeMirrorExtensions.js\":\"71644e6b855561f7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/createOrFindPlace.js\":\"3813f8381529e2f8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/currentLocation.js\":\"fb750458e9bcc68f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/dataExtension.js\":\"c59d13b82cdf42d8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/geoContentDecorator.js\":\"e004c29d918315af\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/googlePlacesClient.js\":\"27d875ce29dd7607\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/index.js\":\"2dd9f900cbc611d8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/locationsPage.js\":\"4dddcf616f529685\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/mapViewport.js\":\"15c35d9e3a0ae57f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/pickCurrentLocation.js\":\"b9a124c276608602\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/placeAutocomplete.js\":\"88147aefe5a7fc44\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/placeNameCollision.js\":\"c3b9e65d8cfa8ae3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/properties.js\":\"b67ab76d11fac1e2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/propertyEditorOverrides.js\":\"39959d4a21bb54f9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/query.js\":\"24ab984d438a0d65\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/usePlaceSearch.js\":\"41d87bffb9703d43\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"2f76f832bd1b1e4f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"a4896857129a06e7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"ab156b0b31fd0bf7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/config.js\":\"2f84b019f8e2fc69\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/dataExtension.js\":\"b1ef870d651697dc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/facet.js\":\"987c1efda61bc265\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/grouping.js\":\"ddc9cf7fa2e10dac\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/index.js\":\"d57d4baf84a9ec28\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"05d158b915b559cb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/query.js\":\"2b2ebd4f264de7d3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/resolveConfig.js\":\"174994aa5dd1485a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"1d323d446e9346f3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"0de145f194544eef\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/HtmlDocumentContent.js\":\"76cf46ab99ce3eb3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/HtmlFrame.js\":\"b4bdf9ae7d2c88ee\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/actions.js\":\"c20c639c5d7a85a5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/blockType.js\":\"e998f2877553851d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/confirmRunScripts.js\":\"1fad5583c6bf7cc5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/dataExtension.js\":\"a214f7c20f0ab2f3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/frameAnnotations.js\":\"c9b3d870a0364a6c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/frameDocument.js\":\"fd6ae60fb4e8a3b3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/frameTheme.js\":\"c193d6d439125ac5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/index.js\":\"97725e8c74f102f6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/scriptConsent.js\":\"2715fa4e5ef35780\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/sourceMap.js\":\"03b65d4075888e12\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/useDocumentScripts.js\":\"ff1be24fb2350fce\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/index.js\":\"4c263531ad9b0aec\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/record.js\":\"712aacb1d8b704da\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/recordStore.js\":\"885c7f8dc4455d8e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/responsiveness.js\":\"d8bcfd54b1f21771\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/schedule.js\":\"efba6e6a26e6cec5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/sessionContext.js\":\"7d5910963de2921c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"8e06046dba8c585f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"170876f6084f25db\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/actions.js\":\"4990f2321b8dac7c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/config.js\":\"8d0026aee2eacf8c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/dataExtension.js\":\"4febda30618752c3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/effect.js\":\"90918f3f1c4634d2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/index.js\":\"67a4c36e6e1c51da\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/keyCapture.js\":\"9c131d1eaf1be61c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/overrideStore.js\":\"92bba0ce17186c68\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"c4aac65a863dc43a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/HeaderItem.js\":\"8c1be74fd53abf06\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/LeftSidebar.js\":\"c07a2f562f8e012f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/actions.js\":\"cfaef35cda800a31\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/facet.js\":\"2fa3cb4280301332\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/index.js\":\"fccbde8dac9ba710\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/shortcuts.js\":\"73ca76fabb1e8df3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/toggleStore.js\":\"78659cf8bc42926e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/merge-blocks/MergePicker.js\":\"33895f1ba5d4afd1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/merge-blocks/index.js\":\"4228b9c4f1a63e08\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/merge-blocks/mergeAction.js\":\"ce619a059a1b2c40\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/merge-blocks/strategy.js\":\"5752cb5a3cfd35a4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-bottom-nav/Button.js\":\"2b08a9d830c9ece4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"2aa2673f52ba849b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-bottom-nav/defaultItems.js\":\"4eb30c5509ba59c4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-bottom-nav/facet.js\":\"dbe317b50358e8a6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-bottom-nav/index.js\":\"dff6a78381b84139\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"e28bfb215eb702b2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-keyboard-toolbar/actions.js\":\"3b9462081ea4e3eb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"1f7bf1df0a339e29\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-keyboard-toolbar/facet.js\":\"d35cc5ef5b5f371b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-keyboard-toolbar/index.js\":\"ac6efbabf9beb49a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/MoveDestinationPicker.js\":\"83385bb72e800a16\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/blockSubtreeMembership.js\":\"00ed3ce563033fff\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/contextMenuItem.js\":\"e68241d80d1f9b23\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/index.js\":\"0b6bc649f69bb9f3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/moveAction.js\":\"1e8c4c84e6cf18c2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/moveBlocks.js\":\"f51116cbe41b2ef0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/selectionAfterMove.js\":\"b23cf99806ec4720\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/TutorialBanner.js\":\"4c7abd647cf75525\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/action.js\":\"8815a886a2381e01\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/bannerDismissal.js\":\"7094f18a2c027eab\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/documents/cheatSheet.js\":\"5c38053551f6ff79\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/index.js\":\"91cb4296bf697d84\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/keys.js\":\"688e209b7f3529a1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/landing.js\":\"13339d82f64f2dd8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/outline.js\":\"f1bfd278e4c96ef0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/seed.js\":\"de482d9df0cebb24\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/PerfTrendDialog.js\":\"ebbb27c8e7674acf\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/analyze.js\":\"e70e7578558188a1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/diagnosticsSource.js\":\"4e43b603d21ad9a1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/index.js\":\"92665c966d1e6494\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/load.js\":\"e9e42db9eb71455d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/monitorRun.js\":\"a890d636fdafa6d5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/schedule.js\":\"353392b33ebff057\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/series.js\":\"52c6b2e05dc8ef60\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/store.js\":\"17b2f7f24c920332\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/trendAction.js\":\"5fe939564b3461ba\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/verdict.js\":\"821ba945de3b73e0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/plain-outliner/clickToEditAction.js\":\"9aa106fc7cbc4b10\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/plain-outliner/index.js\":\"46ebb2156ba412e7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/plain-outliner/interactions.js\":\"060a200a23bf120d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"372ff4575703baa9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/MigrationGate.js\":\"db97a55e49679f5a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/MigrationGateDialog.js\":\"7805b7637e2417d8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/action.js\":\"557e8cf932131fe3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/index.js\":\"3dafe80f2ba5e45c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/localRunMessage.js\":\"f360648c777796ef\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/plugin.js\":\"5022c93863f58879\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/progressReport.js\":\"cb1c3137b87ff1fe\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/sweepProgress.js\":\"6fca3b4af401440c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/FieldRowRenderer.js\":\"4e111ca977a3432c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/ValueRowRenderer.js\":\"b119c004dd155b44\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/actions.js\":\"67f517c4907aa084\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/autocomplete.js\":\"07f734afd1a0424b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/fieldRow.js\":\"0b4594aff47082bd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/index.js\":\"1dcc91f68b9b4480\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/referenceWarning.js\":\"0c9f34c7c44a4bc6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/valueAutocomplete.js\":\"9a10dcfeac160843\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/valueSchema.js\":\"34b016d2bcc682cf\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/HeaderItem.js\":\"b4de3e1cb010fad0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/QuickFind.js\":\"bb7d2290ae30cc4b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/index.js\":\"d4aea2780eea482e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/recents.js\":\"2eedc9ab4a27926f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/resultItems.js\":\"a8a5be3a5af24d1f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/selection.js\":\"3566a223be57a725\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/toggleStore.js\":\"df69f2d1d45108a1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/recents/HeaderItem.js\":\"cea219c9f0d3c65a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/recents/RecentsPageBlockRenderer.js\":\"bfc1312316328a23\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/recents/grouping.js\":\"8b78dcea97046a5c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/recents/index.js\":\"b2e38145a36bd2cb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/recents/target.js\":\"74fc440fba5c0689\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/codeMirrorExtensions.js\":\"19559c29b2dd13a3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/contentPrefill.js\":\"d8c1864ede9f752b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/dataExtension.js\":\"a820c884b6e65827\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/index.js\":\"af5e68cc86f79a4c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"c67f5ab2f938f10c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/invalidation.js\":\"a4a6b31482782566\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/localSchema.js\":\"c7f3bbf02ae9ea3e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/blockrefs/index.js\":\"8bcbef56dece98a7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"d52ee8e3a5a59df6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/index.js\":\"6904a5a9bc1ad9b6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/referenceNode.js\":\"01f5c93ff53f94f2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/remark-reference-occurrences.js\":\"df79f07361e01a4f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"a0ca21e6c66101db\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/wikilinks/index.js\":\"db1f332973f16872\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"283a89184efbd6df\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"d548d5960821f4b6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/mergeRetargetProcessor.js\":\"8af383fbcdb4cb08\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/parseFence.js\":\"0d64400ba4c30da8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/referenceParser.js\":\"549bec8a3db4187c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/referenceProjection.js\":\"a4c217bd07cac695\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/referencesProcessor.js\":\"a4cc68707d8b8033\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/renameProcessor.js\":\"f96f339aca5f66bb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/spanReplacement.js\":\"72ebb51126d7bab5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/rich-paste/htmlToOutline.js\":\"f6f51b0bab8a2b72\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/rich-paste/index.js\":\"67420125829af66e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/rich-paste/normalizeClipboardDom.js\":\"221d81e7f3eec160\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/rich-paste/pasteDecision.js\":\"70d9ab699ea5256a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/action.js\":\"330701f78095eb97\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/blockIds.js\":\"47e9da5612cc3dbd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/content.js\":\"dbd8ff9176121956\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/effect.js\":\"55470c8e889cf53a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/ids.js\":\"1b40ecdfe6ca6b5c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/import.js\":\"ba40eea420fb44c2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/index.js\":\"92cbf69906c5f595\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/plan.js\":\"d55f452a5efae5f8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/plugin.js\":\"f52dc4abed797458\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/promotion.js\":\"6dbe3d6d95ade124\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/properties.js\":\"08ef3c380543a037\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/references.js\":\"540f1108cd9b9b50\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/report.js\":\"1ea1e23651d5e377\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/roamMemo.js\":\"00e4bfc16c09fe70\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/runtime.js\":\"decfa40f7b4833e7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/schemaReconciliation.js\":\"bd3ef257c71672d6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/srsMarkers.js\":\"56088a8d38e069fd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/todo.js\":\"fc7f2f5b84ce98ee\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/typeCandidates.js\":\"a9490e853674e8a1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/types.js\":\"6b114b41d92693c1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/search-health/index.js\":\"8dc9b839ed31c311\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/search-health/store.js\":\"dfd3c89cf7ebcd25\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/HeaderItem.js\":\"180a8e10953a890e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"28d85c45e5915279\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/index.js\":\"74f01b852890c737\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/model.js\":\"94be1cd212b04616\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/toggleStore.js\":\"db1b2bea1fcb6c68\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/useKeyInspector.js\":\"4aeeb49df734c511\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"ea19cbdc438f7c65\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/ShellDecorator.js\":\"9d2c4b26238e08b9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/actions.js\":\"4d7ef7d97c26b37f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/exclusionsFacet.js\":\"40df88a8b2718ef0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/index.js\":\"d68f9263d910bab0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/shell.js\":\"1d4a9d8823114c23\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/surface.js\":\"9fe5721990f05574\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/walker.js\":\"7ec5283a8ec99bb5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/RescheduleToast.js\":\"fd37c9095794c9dd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/dataExtension.js\":\"095dc38a3553cde9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/index.js\":\"53c20a0108325c5b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/indicator.js\":\"382f409b8d7c341a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/moveSrsState.js\":\"e1083c63ef7b05a4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"9bd6c24447d7943a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/scheduler.js\":\"b5753e9ccfbf0a43\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/schema.js\":\"73dc484a6b5574c4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"1467627575f6187e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/srsClipboard.js\":\"6c5c5be0e8da146d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"1b25a6a9c91267e2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/DailyNoteReviewHint.js\":\"ea8a6c427ccd1fde\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/DeckPicker.js\":\"d4b9f94e0396ef1c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/ReviewControls.js\":\"99db40a46133dc09\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/ReviewDeckRenderer.js\":\"3dbcbd951fe890e1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/ReviewSession.js\":\"1cfb65c68ca34aea\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/actions.js\":\"e8f17e868fb31a3d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/archive.js\":\"e3f688cd8229c5e2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/dataExtension.js\":\"46111f3d5e4e578d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/deck.js\":\"0680c79845aa2999\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/dueQuery.js\":\"491bdef545a58e7d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/gradeDecision.js\":\"2facedcee843f3c8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/index.js\":\"1b47c12e1af3438a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/keyHints.js\":\"4abff40bc3a3e827\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/reviewCardLayout.js\":\"20d0203f6261339d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/reviewProgress.js\":\"cc1a823d578eb749\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/schema.js\":\"c811242d57bb11f5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/useDueCards.js\":\"48c21847076969a7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/startup-metrics/index.js\":\"541ffdc3359f1baf\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/startup-metrics/record.js\":\"2c63f61c82246b6c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/storage-persistence/index.js\":\"4ff7b4fb729ffd36\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/storage-persistence/persistenceStatus.js\":\"4b977435a3e4c55d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/storage-persistence/requestAction.js\":\"5feb77a50f7e6632\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/supertags/TypeChipsDecorator.js\":\"e883a5bc0da82317\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/supertags/codeMirrorExtensions.js\":\"2ce1e5702d0467bc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/supertags/index.js\":\"5d4cbf8001e23af3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/supertags/typeAutocomplete.js\":\"387d7ccdcbfe0e94\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"ed2f98b231a21f92\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/actions.js\":\"4542dfd8cf6afca7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/anchor.js\":\"484564c3ad08c984\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/events.js\":\"8a30c4765b699f99\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/gestureActions.js\":\"903e010e6ce26011\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/index.js\":\"8eb1dc8c23624bd7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"49aaa6db8d7d8a86\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/sync-metrics/collect.js\":\"2862dd4c2226d207\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/sync-metrics/index.js\":\"2fd680b6bd2a0992\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/sync-metrics/record.js\":\"89e12d553b90b73d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/RejectionDialog.js\":\"ae8a2d0a82cf4130\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/SystemStatusHeaderItem.js\":\"df39ec54ddca9bd5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/index.js\":\"10a3c6997a6b6c63\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/model.js\":\"d58ae25828e3a8f3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/queueCounts.js\":\"4e85c378e83771a1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/rejectedHelpers.js\":\"9717f9eb37dac932\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/rematerializeAction.js\":\"f3f80f56ee0d9268\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/useHysteresis.js\":\"8683925fe81c88c2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/ColumnHeaders.js\":\"a807b7db98de70ca\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/QueryUi.js\":\"0d83b83b6c721c23\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/TableLayout.js\":\"912abe92d0da9e96\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/actions.js\":\"28a11baba4aaa845\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/cellEdits.js\":\"1c30d1c28e736333\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/childrenViews.js\":\"889689b600e414fc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/columns.js\":\"3a48696fc6d860b8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/controller.js\":\"8966a9999ba91f3c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/convert.js\":\"374c927808cde5e9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/dataExtension.js\":\"d298040797d06ab5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/index.js\":\"7dadc7b5e75c06da\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/keys.js\":\"04d445248ef56978\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/model.js\":\"d6fcec6e5443c31d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/QueryText.js\":\"8ddd9cf26c791987\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/backfill.js\":\"88ff46b31f438873\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/completion.js\":\"41e5c5350bc9cd3a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/format.js\":\"3acd8adb8ec88386\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/parse.js\":\"fdb52367ba1480eb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/queryValue.js\":\"7f4540759f5ac755\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/registrations.js\":\"f374c35cd7181a8c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/source.js\":\"9db75bf37a331986\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/registry.js\":\"989d32674ea15ba0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/rowGutter.js\":\"db1fd0d1354fa836\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/rowVerbs.js\":\"7e2bfc8297d5c1d5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/schema.js\":\"ce6ff5d0639460b7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/sort.js\":\"73aab751c5646aa3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/theme-toggle/effect.js\":\"04c58e1e6b3712d8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/theme-toggle/index.js\":\"55be31722a78b27f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/theme-toggle/theme.js\":\"aa6e85bcde3f1171\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/todo/actions.js\":\"4fa2d852557c3624\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/todo/dataExtension.js\":\"7a9d545000ea882c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/todo/index.js\":\"3ae1244529150207\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/todo/schema.js\":\"377393cff2457d26\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/TouchSelectionLayer.js\":\"154d2ed28c96744f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/actions.js\":\"623fbb41f0e9b0d6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/defaultItems.js\":\"37aa8d1acefe4049\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/facet.js\":\"37f7333f1d88e2a3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/holdRecognizer.js\":\"aa50a2160fabe5e2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/index.js\":\"d0916373fb49172d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/update-indicator/UpdateIndicator.js\":\"cbfefd01ad416647\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/update-indicator/index.js\":\"522b0d280469c595\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/update-indicator/loadTimes.js\":\"8d75cfaeac97e660\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/VideoNotesRenderer.js\":\"eef275f3de660db8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/VideoPlayerRenderer.js\":\"2b174d1dd262cff7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/VideoTimeStamp.js\":\"478ea6f0f731909a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/actions.js\":\"10c6c4dc3cd2de15\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/index.js\":\"5685e5f7511ef8d7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/markdown.js\":\"c0cd624ae7848514\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/notes.js\":\"eea2aea86e19cfca\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/registry.js\":\"33a937f77223ed33\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/remark-timestamps.js\":\"782a3ee98ebb72e3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/view.js\":\"996a6838f5aaa5d6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-link-hints/LinkHints.js\":\"86e56ea93f6dac63\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-link-hints/index.js\":\"002de7c090899a20\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-link-hints/model.js\":\"d838648702027b79\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-link-hints/settings.js\":\"40e4d15893c584ea\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-normal-mode/actions.js\":\"3c56bbe183ee3534\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-normal-mode/index.js\":\"6b7f21bd20447959\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-normal-mode/interactions.js\":\"480983e2ac236d0a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/workspace-header/index.js\":\"a701f05a57bcac3f\",\"/knowledge-medium/pr-preview/pr-1962/src/registerServiceWorker.js\":\"ac695e1d88ead3bf\",\"/knowledge-medium/pr-preview/pr-1962/src/requestPersistentStorage.js\":\"cc5e4188edf9770a\",\"/knowledge-medium/pr-preview/pr-1962/src/services/authRequestDeadline.js\":\"8c1bbb241a7a33c5\",\"/knowledge-medium/pr-preview/pr-1962/src/services/authStorage.js\":\"d32d1a9e156a9bac\",\"/knowledge-medium/pr-preview/pr-1962/src/services/powersync.js\":\"24c9dceee0c1f17d\",\"/knowledge-medium/pr-preview/pr-1962/src/services/supabase.js\":\"d9bf3db636fe223b\",\"/knowledge-medium/pr-preview/pr-1962/src/services/uploadErrorClassifier.js\":\"9a45138c40bfde0c\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/ActiveContexts.js\":\"19570b936db66e36\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/HotkeyReconciler.js\":\"3002a2874563fd04\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/WipeLocalDataDialog.js\":\"30f99f8b27bbd9bc\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/actionDispatch.js\":\"de5b72be2a410bcf\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/actionKeyHints.js\":\"c893b2608d99e854\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/actionRefItems.js\":\"769f595e77f7bc8e\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/applyKeybindingOverrides.js\":\"46662bb10adab7a0\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/blockActions.js\":\"dc13431542c1ba59\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/blockMergeGesture.js\":\"e9ae226842237e62\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/canonicalizeChord.js\":\"368d9d18fd5ce516\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/defaultContexts.js\":\"269f750020ba9edf\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/defaultShortcuts.js\":\"229b3dd109c94e8b\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/effectiveActions.js\":\"1a83c81975e8fa8c\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/formatChord.js\":\"94fabe2b540fef13\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/gestureAction.js\":\"baf7af1b462444b6\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/gestureBinding.js\":\"282aa6eccd7dbafc\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/holdRegistry.js\":\"80bc15d6533d108f\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/keybindingConflicts.js\":\"3c7662571e25cfa4\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/keybindingOverrides.js\":\"4b17580d83683873\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/pointerAction.js\":\"d2e4135b6eec65a1\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/resolve.js\":\"47f3355c51255f1b\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/runAction.js\":\"d796361795a6af47\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/sequenceMatcher.js\":\"084f2a1bde0028cf\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/types.js\":\"7c5149ff3ddcd2b8\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/useActionContext.js\":\"b9015d064783fb49\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/useActionDiscovery.js\":\"eb101440eaee59d4\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/utils.js\":\"d33d8cd6023d7bbd\",\"/knowledge-medium/pr-preview/pr-1962/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1962/src/sw/bootStore.js\":\"ec3cd560bee82afa\",\"/knowledge-medium/pr-preview/pr-1962/src/sw/previewDatabases.js\":\"7c969cfbaf87a54c\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/byteTransform.js\":\"12bd33dc7a022bc1\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/attachmentCleaner.js\":\"58a563d17e312a7f\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/attachmentParts.js\":\"a96b1c32e1fcede9\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/bundleParts.js\":\"a5a496f88fab1440\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/bundleRecord.js\":\"31d1e32ff11b2790\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/manifest.js\":\"1ef3a5ed6a475722\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/takeBundle.js\":\"27bebd65d77eca66\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/verifyBundle.js\":\"bbf1f6bb9ad9c574\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/cleaningStage.js\":\"209ba5fa83745f2b\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/conversionKey.js\":\"076df03b8dc238fb\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/conversionServer.js\":\"3caea6a46739c5c8\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/flip.js\":\"bbbd22c97ce0a574\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/flipAttempts.js\":\"fe13192b17cc6148\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/pages.js\":\"b578bb7a725b5182\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/preflight.js\":\"486e1214f577869a\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/reseal.js\":\"c7a4a980e19078a6\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/runConversion.js\":\"2c2c1c06a64e0510\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/runLock.js\":\"7cd3560fd7226d07\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/sealing.js\":\"58915e6fad409d88\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/sealingStage.js\":\"562f19b56d61471b\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/stage.js\":\"182d48c99110be3d\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/verifyReseal.js\":\"fe1f1b4090c29df5\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/aad.js\":\"7d4fa2006ade9e9f\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/aead.js\":\"59ce7524571eafee\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/base32.js\":\"0cdb6a73ff1d4bca\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/base64url.js\":\"a21231fd0e961b24\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/binaryEnvelope.js\":\"6d8a3c2fbb123143\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/byteAead.js\":\"8d909d16e3b088a3\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/canary.js\":\"c291022d52c1d793\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/contentHash.js\":\"8262aff97c0a178e\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/contentKey.js\":\"e379b61706689b3d\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/derivedIdNamespace.js\":\"771c5017b513d0fa\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/envelope.js\":\"99d3cefc4fa59db9\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/hex.js\":\"c6c0e4a83dafffa8\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/sha256Hex.js\":\"ba30586efd1a57de\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/workspaceKey.js\":\"9d520b0deccc762b\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/conversionState.js\":\"ad55609b5e55d867\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/flows/createEncryptedWorkspace.js\":\"32cf3b7fa9031720\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/flows/pastedKey.js\":\"2f8f397056abaf20\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"d1bf5615ba73b893\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/flows/upgradeWorkspacePin.js\":\"810195d375037521\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/keyStore.js\":\"26cc022116db1bfc\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/mintWorkspaceKey.js\":\"410e74ea4df09ac8\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/modePin.js\":\"d08777a12beda653\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/openWorkspaceKeys.js\":\"c9c1e71949046864\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/resolveWorkspaceEntry.js\":\"dd55f3104dd0cdcb\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/resolver.js\":\"68ff41197c36248e\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/workspaceAccess.js\":\"1b3e8e3b8eba6167\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/transform.js\":\"a5be17983e61bd1f\",\"/knowledge-medium/pr-preview/pr-1962/src/themeBootDefaults.js\":\"414ad186c3bda796\",\"/knowledge-medium/pr-preview/pr-1962/src/types.js\":\"51375b98c4c1409f\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/ClientLocalSettings.js\":\"947f8e356c913c4b\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/abortableSleep.js\":\"c01ad2e04d4f18cc\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/array.js\":\"1460a98a8a8d08a3\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/backlinkAutocomplete.js\":\"d1b57f1be5f16be6\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/blockCrumbs.js\":\"c118080ab2b76bb9\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/blockrefAutocomplete.js\":\"b5b9d37f77f9e3ed\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/cadencedIdleJob.js\":\"0f65bd158a7780e5\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/callbackSet.js\":\"55ff8ae2f985ac95\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/clientId.js\":\"687ce3467eb68e1e\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/codemirror.js\":\"fc51542e65fdef9f\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/codemirrorCompletion.js\":\"b641cd748ad461fc\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/copy.js\":\"8e86d55b9daf06ac\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/dailyPage.js\":\"d243126893b934fb\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/dbForensics.js\":\"6b8b7623c968d642\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/dbForensicsHooks.js\":\"707a624171d32168\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/deleteBlockThroughUi.js\":\"87098998a779c7c9\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/dialogs.js\":\"71aa8fc9ae62f5f3\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/dom.js\":\"1b354953bdea2780\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/downloadBlob.js\":\"65b08caf7f3af6c6\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/drawnWalk.js\":\"7b8dd22a2e289ac6\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/exportSqliteDb.js\":\"f7aa66aae3363f38\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/fileSystemAccess.js\":\"2dd44d9a59f58f46\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/flipSlide.js\":\"be3c375cf6663c36\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/fnv1a.js\":\"018defc65f0ee53b\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/formatBytes.js\":\"c79e276add55479a\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/fuzzyRank.js\":\"fff49b352165f46b\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/idbKeyedStore.js\":\"ad66df88767e117e\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/idleCallbackPolyfill.js\":\"fcc6b4b887a7eab2\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/keyboardAwareScroll.js\":\"1fa0bddc5bde8fb5\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/keyboardViewport.js\":\"7f591dfadfdcebcd\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/lastWorkspace.js\":\"1c88b09f55774b6a\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/layoutColumns.js\":\"44448c9dd108169f\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/layoutSessionDom.js\":\"9695599187aa0ea2\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/layoutSessionId.js\":\"7cd5b6fffa37b9dd\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/linkClickGestures.js\":\"b5c6857301cc7ad6\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/linkTargetAutocomplete.js\":\"87204c92366a3f0d\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/localDbCorruption.js\":\"a59cf8d2a4cc5f5d\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/localDbRecovery.js\":\"1e22d1416baf9c0d\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/markdownParser.js\":\"85f62de3589adc39\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/memoize.js\":\"50e797d3e41a8e00\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/nameFieldCommit.js\":\"0e456b41f32752cf\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/nameList.js\":\"a856007d81bfe860\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/navigation.js\":\"e1b58e015ab6b960\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/omnilinerNamespace.js\":\"3904e58d137afc9f\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/opfsPageScan.js\":\"8cba499c0b46d543\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelClearance.js\":\"fb9876612ecc20d5\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelHistory.js\":\"a20759b09c455229\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelLanes.js\":\"6eccb6bde25f1b6b\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelLayoutProjection.js\":\"21a7eafa5c16417d\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelScrollAnchor.js\":\"55f3b48d73b1e7a3\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelUrlFlags.js\":\"94391f4abe7acfee\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/platform.js\":\"bc6e08486539f43c\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/pluralize.js\":\"025ba69809b46217\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/propertyCreation.js\":\"ab2507198aa46dc5\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/propertyNavigation.js\":\"61791a8a5e4c2948\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/propertyValueContext.js\":\"f3894cdf93e8a2de\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/react.js\":\"09b3cbd3831d906e\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/relativeDate.js\":\"f11d0d803c42e72b\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/relativeTime.js\":\"3f08c353cb9d320e\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/renderScope.js\":\"24114026b584b5d8\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/resolvedThenable.js\":\"a1da89c43b145345\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/routing.js\":\"f7f7a41dc64d2e51\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/safeMode.js\":\"58e017480d16e2f2\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/scheduleIdle.js\":\"3ac77b384ef78ff5\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/screenWakeLock.js\":\"8fcc0915079a7340\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/selection.js\":\"06267eeb0ea72f96\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/softKeyboardGrab.js\":\"67e54c5df47e64bb\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/startupTimeline.js\":\"f228d520c323e2cc\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/state.js\":\"941367deae6d64b9\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/string.js\":\"95275338e67b7f89\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/surfaceZoom.js\":\"b5fe6026d433440a\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/time.js\":\"58f7c6d77ddf22d1\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/toast.js\":\"a7771ea8393330a8\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/toggleStore.js\":\"c23ef7e3a799df06\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/untilStopped.js\":\"d74320639ebdf126\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/userActivity.js\":\"d8004473c754efe8\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/viewTransition.js\":\"e5413c28f4311540\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/viewport.js\":\"a7a1d18fa6b2918b\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/webLock.js\":\"55e101b4762d3f45\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/workspaceRecovery.js\":\"499a9a0df2b5890b\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/workspaceSnapshotStore.js\":\"5797adba72f8cabc\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-compiler-runtime.js\":\"6c9b73f9551afc27\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-client.js\":\"9696ca825b5de4ca\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-server-edge.js\":\"6e8b2505675a511b\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-server.js\":\"d561b1f3b14418e7\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-static-edge.js\":\"befe3f34681dd904\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-static.js\":\"05107353a5854fb2\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-test-utils.js\":\"5f1c2774c90ed28b\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom.js\":\"ba62e0d92f4ca950\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-jsx-runtime.js\":\"df39f45a910fbe3c\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react.js\":\"72e400203705e014\",\"/knowledge-medium/pr-preview/pr-1962/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1962/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1962/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

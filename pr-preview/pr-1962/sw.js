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
		buildId: "ad71103e8ab3-14a8f04f",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1962/\":\"c81abaa11ab81af5\",\"/knowledge-medium/pr-preview/pr-1962/index.html\":\"c81abaa11ab81af5\",\"/knowledge-medium/pr-preview/pr-1962/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1962/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1962/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1962/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1962/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1962/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1962/app.css\":\"aecd838431901431\",\"/knowledge-medium/pr-preview/pr-1962/assets/FacadeVFS-DrYt6pm2.js\":\"00b6271c4c55c392\",\"/knowledge-medium/pr-preview/pr-1962/assets/OPFSCoopSyncVFS-DFNoQMGi.js\":\"8a29da5ed9a2dab1\",\"/knowledge-medium/pr-preview/pr-1962/assets/OPFSWriteAheadVFS-BxjnpJXW.js\":\"adde0e01c6c379cb\",\"/knowledge-medium/pr-preview/pr-1962/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1962/assets/wa-sqlite-CtubSDu_.js\":\"7cd9bfa06201a838\",\"/knowledge-medium/pr-preview/pr-1962/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1962/assets/wa-sqlite-async-Cn78QEC2.js\":\"1b97ffa9f51ac7eb\",\"/knowledge-medium/pr-preview/pr-1962/assets/worker-5j0783V9.js\":\"369a9c0a57d55213\",\"/knowledge-medium/pr-preview/pr-1962/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1962/chunks/app-CZ-amBsQ.js\":\"c5f0f33370caf275\",\"/knowledge-medium/pr-preview/pr-1962/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1962/index.js\":\"bc2edcfa60d33e4a\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1962/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1962/assets/AccessHandlePoolVFS-CT6gqv57.js\":\"dc6cf645180dfc10\",\"/knowledge-medium/pr-preview/pr-1962/assets/IDBBatchAtomicVFS-B_z_aMhv.js\":\"45b32b5b850fdfa1\",\"/knowledge-medium/pr-preview/pr-1962/assets/MemoryVFS-DLsq17vl.js\":\"69412afb820e6e44\",\"/knowledge-medium/pr-preview/pr-1962/assets/SimpleOpfsFileSystem-DKRXeJRq.js\":\"4b988666729ed556\",\"/knowledge-medium/pr-preview/pr-1962/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1962/assets/mc-wa-sqlite-DXtES0ND.js\":\"0d5429f1da55a1ce\",\"/knowledge-medium/pr-preview/pr-1962/assets/mc-wa-sqlite-async-BLtblj2w.js\":\"b5a46ca75241c1ec\",\"/knowledge-medium/pr-preview/pr-1962/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1962/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1962/chunks/AccessHandlePoolVFS-BK3quEy9.js\":\"16df0149007d7e2d\",\"/knowledge-medium/pr-preview/pr-1962/chunks/FacadeVFS-BfpQesCL.js\":\"80f47e0563b9943e\",\"/knowledge-medium/pr-preview/pr-1962/chunks/IDBBatchAtomicVFS-ChENVtcI.js\":\"8dd3f82c0e95d504\",\"/knowledge-medium/pr-preview/pr-1962/chunks/MemoryVFS-BE2nj-yx.js\":\"efa01edfd1e7478a\",\"/knowledge-medium/pr-preview/pr-1962/chunks/OPFSCoopSyncVFS-RKmIIevJ.js\":\"02616a009639ca76\",\"/knowledge-medium/pr-preview/pr-1962/chunks/OPFSWriteAheadVFS-D-sXRdEJ.js\":\"1b53e28c0971f3b6\",\"/knowledge-medium/pr-preview/pr-1962/chunks/Preview-BJD2HBLd.js\":\"5deaf2b7eaf08787\",\"/knowledge-medium/pr-preview/pr-1962/chunks/SimpleOpfsFileSystem-pA6xP4V7.js\":\"3c9c52f253bf9572\",\"/knowledge-medium/pr-preview/pr-1962/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1962/chunks/card-CsO2Hgyi.js\":\"22c69d1d85572229\",\"/knowledge-medium/pr-preview/pr-1962/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1962/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1962/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1962/chunks/dist-PSpa1ET3.js\":\"66a14a9d6d13a3ec\",\"/knowledge-medium/pr-preview/pr-1962/chunks/freezeExtensionImports-LlYuZQs2.js\":\"66bb904cdbe1b3da\",\"/knowledge-medium/pr-preview/pr-1962/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1962/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1962/chunks/mc-wa-sqlite-DdJ_-UZt.js\":\"81171d915b7e25ac\",\"/knowledge-medium/pr-preview/pr-1962/chunks/mc-wa-sqlite-async-CApJ9R4S.js\":\"bb7092234ba33971\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-B169aSsm.js\":\"89eec64b3b240b98\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-BEvARDPj.js\":\"a74b590fde5c4faa\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-BG-D8AfD.js\":\"f58fa393aba60b33\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-BUf0Ezjh.js\":\"6784efa32df543ee\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-CgePDMPj.js\":\"26f21aa408a0f32a\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-DoNg-kM1.js\":\"3c7f5e1ddad32515\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-Dq3lU8es.js\":\"53b23c6eae1ddf65\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-DzjD7igA.js\":\"e1ad2ecfe54bb646\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-dom-server-legacy.browser.production-D2u76gGw.js\":\"825783f62e7a2ef5\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-dom-server.browser.production-TtDGGhlt.js\":\"f23475c9ce5eeae5\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-dom-server.edge.production-C0LxQAPr.js\":\"fdc508158c57c19b\",\"/knowledge-medium/pr-preview/pr-1962/chunks/server.browser-DoYYydDO.js\":\"251d2b7d0a3c940a\",\"/knowledge-medium/pr-preview/pr-1962/chunks/textarea-K9-BdGyz.js\":\"322934e572c296c3\",\"/knowledge-medium/pr-preview/pr-1962/chunks/ui-kyQpinyJ.js\":\"da773b26c8771c65\",\"/knowledge-medium/pr-preview/pr-1962/chunks/wa-sqlite-C_JYz_28.js\":\"a71a3dbad67c2432\",\"/knowledge-medium/pr-preview/pr-1962/chunks/wa-sqlite-async-CxpnYJMT.js\":\"ddf4068a46442078\",\"/knowledge-medium/pr-preview/pr-1962/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1962/extension-utilities.css\":\"be3ad3b7890ad79c\",\"/knowledge-medium/pr-preview/pr-1962/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1962/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1962/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1962/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1962/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1962/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1962/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1962/src/App.js\":\"46a6e0a8c719401c\",\"/knowledge-medium/pr-preview/pr-1962/src/appUpdate.js\":\"7079b0632fd3db62\",\"/knowledge-medium/pr-preview/pr-1962/src/appVersion.js\":\"5dc3f5c4ff3e34fb\",\"/knowledge-medium/pr-preview/pr-1962/src/bootstrap/initialLayout.js\":\"bdfa733db3ce365c\",\"/knowledge-medium/pr-preview/pr-1962/src/bootstrap/openWorkspaceData.js\":\"9f98e3b8ee3ce696\",\"/knowledge-medium/pr-preview/pr-1962/src/bootstrap/resolveWorkspace.js\":\"b58e99a3923eb180\",\"/knowledge-medium/pr-preview/pr-1962/src/bootstrap/workspaceBootstrap.js\":\"4747b1ef74b04793\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockComponent.js\":\"c75edd16fcc56af4\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockCrumbs.js\":\"d2e0360448e16b79\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockEditor.js\":\"c262d17d2cafb3fe\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockLoadingPlaceholder.js\":\"5a804257ea81b206\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockProperties.js\":\"eae01de6297921a7\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockSearchPicker.js\":\"f7f5ccf95193c5fb\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ConfirmBulkDeleteDialog.js\":\"7e4eca3445c9c97a\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ConsentDialog.js\":\"eec1ce5bb065038f\",\"/knowledge-medium/pr-preview/pr-1962/src/components/DividerHandle.js\":\"692cc22a72b6d75b\",\"/knowledge-medium/pr-preview/pr-1962/src/components/DraftEditor.js\":\"df817fe97efd26d7\",\"/knowledge-medium/pr-preview/pr-1962/src/components/GutterPill.js\":\"f688db99e0c19435\",\"/knowledge-medium/pr-preview/pr-1962/src/components/Header.js\":\"b1be757a85aaa0af\",\"/knowledge-medium/pr-preview/pr-1962/src/components/LazyBlockComponent.js\":\"f8771218db6a17b1\",\"/knowledge-medium/pr-preview/pr-1962/src/components/Login.js\":\"73393a323ebe4935\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ZoomableSurface.js\":\"32aea31f88b65c2e\",\"/knowledge-medium/pr-preview/pr-1962/src/components/editModeKeepalive.js\":\"5ba7283692336e0e\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyDisplay/PropertyDisplayScope.js\":\"f912be604a675ce6\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"842eae4f5da98626\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/RefPropertyEditor.js\":\"3e2f19be401ca1fd\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/RefTargetTypePicker.js\":\"6e5e63ec5b004661\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/SelectPropertyEditor.js\":\"d445ebf9387bb58d\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/TypesPropertyEditor.js\":\"0300502215228f6c\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/defaults.js\":\"2e7d6e749ef5c541\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/kernelValuePresets.js\":\"00b93a6c176ec7de\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/selectablePresets.js\":\"4df5e97d011e6cd2\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/typesPropertyUi.js\":\"1ff75c9d80ebabc7\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/AddPropertyForm.js\":\"0c78cffe7e9ecd2a\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/PropertyPicker.js\":\"c109d841edf01ef6\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/PropertyRow.js\":\"cdde9b4be987792c\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/Rows.js\":\"4b37d24e189c1346\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/actions.js\":\"cffebedf5c878f2c\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/declarationOnly.js\":\"c8c3045a4f2efc88\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/layout.js\":\"9bed3783fe83a872\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/model.js\":\"596af0adcbf48667\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/shapeUi.js\":\"164c52dc95d6cced\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/shapes.js\":\"c9672dcdd8ca89a0\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/usePropertyEditingActivation.js\":\"a37f64a182bb2ac2\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/visibility.js\":\"2bc9c445296c037b\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanelSections.js\":\"7edab2d4133aee09\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/BlockEmbed.js\":\"faca26e59cbfa88a\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/BlockLink.js\":\"82e1980393c50cf1\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/BlockRef.js\":\"87a9696fd2fdce53\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/CompactReferenceLink.js\":\"1aa6bb97404e258c\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/ReferenceLink.js\":\"8a686e5ec817f9cb\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/cycleGuard.js\":\"d451e5fd3b65aa01\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/cycleGuardContext.js\":\"fd8d16532311af7e\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/linkInteraction.js\":\"b656f4545957abe4\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/referenceLayout.js\":\"2d9acfa8f7b8f323\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/useBlockRefAncestors.js\":\"6c3df82cbb08b97e\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/BlockGutter.js\":\"a5877a68d073a9c4\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/BlockInfoDialog.js\":\"3b8d61f57740361b\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/BlockReadText.js\":\"735d33ec42811532\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/BlockTypeBlockRenderer.js\":\"9271452308e092f4\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/BulletHoverCard.js\":\"4a559fee003f5cfd\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/CodeMirrorContentRenderer.js\":\"27c30e9a736c9fcb\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"e68cca0820b562d9\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/ColumnResizeHandles.js\":\"5a0286616bba59ec\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"6579aa53e9cc4ed5\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/DefaultBlockRenderer.js\":\"79d9ab087955507c\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/LayoutRenderer.js\":\"477443a26193dc75\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/MarkdownContentRenderer.js\":\"5491364694f8da47\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/MissingDataRenderer.js\":\"55c88f59aeecb1ce\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/PanelRenderer.js\":\"6ae3a87cab747e68\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/PropertySchemaBlockRenderer.js\":\"f25dfec6bd22477b\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/TopLevelRenderer.js\":\"f4ef1b1428180917\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/blockGutterMode.js\":\"5aee84286d77db61\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/blockTitleText.js\":\"e8c5bfd4f365661c\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/layoutRootContext.js\":\"c5346b6dbff08b02\",\"/knowledge-medium/pr-preview/pr-1962/src/components/typeChip/TypeChip.js\":\"ad37ab3d7a74cd35\",\"/knowledge-medium/pr-preview/pr-1962/src/components/typeChip/chipStyle.js\":\"3ad4e07254ef2e50\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/anchored-floating.js\":\"a8476656c8df41e1\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/button.js\":\"4c13dab68100d15d\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/card.js\":\"ff0f6c9db4a9e1b0\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/checkbox.js\":\"2938dddaefecaf9a\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/collapsible.js\":\"80cf97e969b2d942\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/command.js\":\"7be7773f2cabbfd7\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/context-menu.js\":\"5a7fb9aaa6a1c34b\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/dialog.js\":\"9cb4316eed0a2403\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/dropdown-menu.js\":\"bb3a12ba101217e6\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/floating-listbox.js\":\"dc1176055217a4e6\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/index.js\":\"e7c1b621721c8ac5\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/input.js\":\"e879bef167ac1fe7\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/kbd.js\":\"d8a73a52a841e510\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/label.js\":\"840a67fa80f40261\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/textarea.js\":\"af64d8e79ac6af8d\",\"/knowledge-medium/pr-preview/pr-1962/src/components/useEditModeYieldKeepalive.js\":\"360b0742deca95ab\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/BootFallback.js\":\"39ab0fc7e064903f\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/FocusedRowLazyMount.js\":\"a1d1f6be950d429f\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/LazyViewportMount.js\":\"bf9862aa70b9c48e\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/LocalDbCorruptionFallback.js\":\"d77f27f1b7c043ed\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/error.js\":\"9cc05bbbc6acf91c\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/lazyMountRegistry.js\":\"b497738c10947bdb\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/suspense.js\":\"f63ef50ebd0e0c0a\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/CreateWorkspaceDialog.js\":\"6570464b77e2e2f9\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/PendingInvitations.js\":\"e1feccd9e5290972\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/SyncProgress.js\":\"93b20a323ec3cb69\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/UnlockProgress.js\":\"b5b8445eee3fedbe\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/WorkspaceKeyGate.js\":\"91dfb4b9205fba39\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/WorkspaceSettingsDialog.js\":\"0bc93dedab258bc1\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/WorkspaceSwitcher.js\":\"e486b752eb33e9d1\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/WorkspaceSyncGate.js\":\"a17961e7a8282b61\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/ConversionFlow.js\":\"ca2459ed12132542\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/ConversionFlowHost.js\":\"00e4a782808a5a30\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/EncryptionSection.js\":\"e4696001406d51be\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/attachmentPrompts.js\":\"03abf3923a1158f2\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/bundleFolderPrompts.js\":\"a7eb1139af80014b\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/conversionFlowDeps.js\":\"2e6141a4292745b7\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/conversionFlowStore.js\":\"85b1afa391c3e619\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/flowUi.js\":\"f615e96c66839320\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/useConversionRun.js\":\"b9feb8d63f878fd4\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/keyUi.js\":\"18e2fa0a7943ae4f\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/useCloseOnKeyLoss.js\":\"31ba918fcb2c5ed2\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/useCloseOnServerE2ee.js\":\"1b5e0f419e409668\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/workspaceUnlocked.js\":\"69b780f077b18d92\",\"/knowledge-medium/pr-preview/pr-1962/src/context/backgroundSubtree.js\":\"5769f33327b8321c\",\"/knowledge-medium/pr-preview/pr-1962/src/context/block.js\":\"fe2809f9c0e3d440\",\"/knowledge-medium/pr-preview/pr-1962/src/context/layoutWsContext.js\":\"84068eccd68b9f65\",\"/knowledge-medium/pr-preview/pr-1962/src/context/propertyDisplay.js\":\"7ede3caefa403f99\",\"/knowledge-medium/pr-preview/pr-1962/src/context/repo.js\":\"bee0e435925dbc2d\",\"/knowledge-medium/pr-preview/pr-1962/src/data/aliasClaim.js\":\"5479bf90bf42a244\",\"/knowledge-medium/pr-preview/pr-1962/src/data/aliasSeatNamespace.js\":\"27c04dbf1772c110\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/blockData.js\":\"a139f9a73019f6d9\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/blockType.js\":\"670a8361f90564b7\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/changeScope.js\":\"e05399bc3c503097\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/codecs.js\":\"74e0cb15687d727b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/derivedData.js\":\"ef9455aa16d7b01d\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/errors.js\":\"e3f0c4690e3d3425\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/events.js\":\"8dd86063b8bf6269\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/handle.js\":\"56251767020f2641\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/index.js\":\"a8aa0e8a2981f661\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/mutator.js\":\"a9966d3f31d422d1\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/processor.js\":\"011ff209400cda20\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/propertySchema.js\":\"603b2a02de5ca92e\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/query.js\":\"fc991c3aba7152cd\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/sameTxProcessor.js\":\"d60105b027c7af74\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/schema.js\":\"56251767020f2641\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/tx.js\":\"56251767020f2641\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/typedBlockQuery.js\":\"53779efeca775671\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/user.js\":\"5d243c98275a2940\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/valuePresetCore.js\":\"9f77cc9fdc79b21f\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/valuePresets.js\":\"c30c8c949778245b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/attachmentCleanerIOVerb.js\":\"cd72bd9e10331793\",\"/knowledge-medium/pr-preview/pr-1962/src/data/block.js\":\"1ad60ae69496eb50\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockCache.js\":\"efc3d80c3d672140\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockId.js\":\"5ef9bab9bc21bd61\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockLiveness.js\":\"e4fcc2336a44c629\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockMerge.js\":\"8994c047a06e09b1\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockSchema.js\":\"5edd67e3fe778b15\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockTypeLookup.js\":\"5a9e3f42af104d19\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockTypes.js\":\"fb2159307f8430a9\",\"/knowledge-medium/pr-preview/pr-1962/src/data/childrenView.js\":\"cc4bdf5240eebe60\",\"/knowledge-medium/pr-preview/pr-1962/src/data/clientContext.js\":\"2124aa00196b665e\",\"/knowledge-medium/pr-preview/pr-1962/src/data/dbFileSiblings.js\":\"e31f4469e57f9cab\",\"/knowledge-medium/pr-preview/pr-1962/src/data/definitionSeeds.js\":\"1f4d96254576973f\",\"/knowledge-medium/pr-preview/pr-1962/src/data/derivedIds.js\":\"dd6055f46c08812c\",\"/knowledge-medium/pr-preview/pr-1962/src/data/drawnSubtree.js\":\"667177c3d05ced52\",\"/knowledge-medium/pr-preview/pr-1962/src/data/facetBridge.js\":\"79597fe372c864b9\",\"/knowledge-medium/pr-preview/pr-1962/src/data/facets.js\":\"de010361b26b01f1\",\"/knowledge-medium/pr-preview/pr-1962/src/data/globalState.js\":\"f0305d4d93f54146\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/aliasClaimRederiveProcessor.js\":\"77e44447cb4d2c11\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/ancestorBatch.js\":\"bcd252c192775a31\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/blockTypeTypeifyProcessor.js\":\"2875e106547f7ea1\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/clientSchema.js\":\"5be6086469fdf616\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/commitPipeline.js\":\"1d6b86ade604b1ef\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/devAssertions.js\":\"293a8fccee8caa14\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/firstSync.js\":\"b2a4468629615442\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/freshInitialLoad.js\":\"a8abbe215d6e5c20\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/graphBackfillClaim.js\":\"922c4263639b9a83\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/handleStore.js\":\"8daf0850f71e079b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/idleMarkerJobs.js\":\"58c11130d34ac8e8\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/initialDownload.js\":\"02888d873a39210e\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/initializeClientDatabase.js\":\"b81e6174f33ecc8e\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/jsonCanonical.js\":\"1fd9655644d83158\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/kernelInvalidation.js\":\"f393ec7e9fc14753\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/kernelProcessors.js\":\"78a4a92db096dca0\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/kernelQueries.js\":\"309b25f32537a065\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/mergeTypeMembershipProcessor.js\":\"c12046c960d34185\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/normalizeReferencesProcessor.js\":\"80a1b1db751ebac5\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/poolInstrumentation.js\":\"99079e07cf31518f\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/processorRunner.js\":\"dc609e5aaf1cbfef\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyCellBackfill.js\":\"f5bd481c4b1cda74\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyChildMint.js\":\"a41b0725180cfaca\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyChildrenProcessor.js\":\"3f123bc3f6384475\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyDefinitionChangeProcessor.js\":\"0b43d3ed3c692fd9\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyDefinitionSynthesis.js\":\"49398787fddeb9a8\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyKeyScan.js\":\"58a864e7ff32b2c6\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertySchemaResolution.js\":\"4055239bb1309e11\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyValueEdits.js\":\"0a6ffb02d68f6237\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/raiseProtocol.js\":\"f707bee8bebc1915\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/readBatch.js\":\"4fa54bb26b7ecf8b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/readerCatchUp.js\":\"799654785d845534\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/refProjection.js\":\"55d0c75cdb1e3bc1\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/referenceTargetLookups.js\":\"c9d92b5392b3a43c\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/referenceTargetProcessor.js\":\"98bd0da964d5f382\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/replayMerge.js\":\"29a6520af7cf8d32\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/sqlBinds.js\":\"a6b602ca726dfab6\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"5c13c5a6a82c88eb\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/arrivalProcessors.js\":\"de848b39b5f1db7a\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/invalidate.js\":\"6600839810c10001\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/materialize.js\":\"6a22b09ffad9bf44\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/observer.js\":\"3e8781315557f2a8\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/reconcile.js\":\"a7221422af3e1cc9\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/timingMetrics.js\":\"0051b7a9ef5fd081\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/treeQueries.js\":\"3022842f2e34fddc\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/txEngine.js\":\"243c04111295e187\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/txSnapshots.js\":\"3f59d09f4f898788\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/typedBlockQuery.js\":\"e973110100927e6f\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/undoManager.js\":\"f203f09e02ef3489\",\"/knowledge-medium/pr-preview/pr-1962/src/data/invalidation.js\":\"6ea38aa12f5a12da\",\"/knowledge-medium/pr-preview/pr-1962/src/data/kernelDataExtension.js\":\"0ba93cfe7e148bb8\",\"/knowledge-medium/pr-preview/pr-1962/src/data/kernelPage.js\":\"6b7733bfe29bda81\",\"/knowledge-medium/pr-preview/pr-1962/src/data/kernelValuePresetCores.js\":\"4b1a4668eb0bbd7f\",\"/knowledge-medium/pr-preview/pr-1962/src/data/localDbCorruptionSignal.js\":\"234c467395c5be28\",\"/knowledge-medium/pr-preview/pr-1962/src/data/localDbStorage.js\":\"9477d29cb27a0ad8\",\"/knowledge-medium/pr-preview/pr-1962/src/data/localDbVfs.js\":\"ef07e89e838d6239\",\"/knowledge-medium/pr-preview/pr-1962/src/data/localSchema.js\":\"8b8211bbfa046542\",\"/knowledge-medium/pr-preview/pr-1962/src/data/maintenance.js\":\"5385d104ed562392\",\"/knowledge-medium/pr-preview/pr-1962/src/data/mergeProperties.js\":\"60a28227e6e6dfe4\",\"/knowledge-medium/pr-preview/pr-1962/src/data/metricsConsoleHook.js\":\"cffa6b8a75ca8caa\",\"/knowledge-medium/pr-preview/pr-1962/src/data/migrationsPage.js\":\"6443a6653de628f3\",\"/knowledge-medium/pr-preview/pr-1962/src/data/mutators.js\":\"b4832ea8a2d7cb33\",\"/knowledge-medium/pr-preview/pr-1962/src/data/orderKey.js\":\"08ec2438fc9710a9\",\"/knowledge-medium/pr-preview/pr-1962/src/data/orderKeyPlacement.js\":\"9422bd576a8400f0\",\"/knowledge-medium/pr-preview/pr-1962/src/data/outlineSurface.js\":\"2f5bf653b0ecc76b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/pendingEditorContent.js\":\"ddbd2574bc03d3c4\",\"/knowledge-medium/pr-preview/pr-1962/src/data/pendingUploadsSql.js\":\"c920a3b0e803257b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/pluginStateExtensions.js\":\"5ae6ece0df7bdef3\",\"/knowledge-medium/pr-preview/pr-1962/src/data/powerSyncLogger.js\":\"880d27a231934bdd\",\"/knowledge-medium/pr-preview/pr-1962/src/data/projectorRuntime.js\":\"170656dc8cbd93b0\",\"/knowledge-medium/pr-preview/pr-1962/src/data/properties.js\":\"418d855349ee9b64\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertiesPage.js\":\"626f6f7e5372c6af\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyChildren.js\":\"97077192db7e00dd\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyDefinitionFanout.js\":\"4261f70d9d75fdf1\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyDefinitionMetadata.js\":\"aaf1b88f07a0ad47\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyDefinitionRegistry.js\":\"1078cc91fb5c68b1\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyDisplayMode.js\":\"63f5d8aedf7f708d\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyRowCreation.js\":\"671a7c8b53f7f8e8\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertySchemaCreation.js\":\"304ee9c1097f4de4\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertySeeds.js\":\"af59f5764f1374c9\",\"/knowledge-medium/pr-preview/pr-1962/src/data/recentsPage.js\":\"685484629acd10b4\",\"/knowledge-medium/pr-preview/pr-1962/src/data/refTargetComparableProperty.js\":\"074b800b56861c63\",\"/knowledge-medium/pr-preview/pr-1962/src/data/referenceBlock.js\":\"4c7f09328bafd390\",\"/knowledge-medium/pr-preview/pr-1962/src/data/rejectedUploads.js\":\"339df66e2124c9cb\",\"/knowledge-medium/pr-preview/pr-1962/src/data/releasePowerSyncConnection.js\":\"b91884291dad18fb\",\"/knowledge-medium/pr-preview/pr-1962/src/data/repo.js\":\"3ee4cadd77c3a018\",\"/knowledge-medium/pr-preview/pr-1962/src/data/repoProvider.js\":\"6dab4a01d53670bc\",\"/knowledge-medium/pr-preview/pr-1962/src/data/rowProperty.js\":\"e274b9e6b5504577\",\"/knowledge-medium/pr-preview/pr-1962/src/data/searchFilter.js\":\"5417532dce6c5b41\",\"/knowledge-medium/pr-preview/pr-1962/src/data/seedIdentityLedger.js\":\"37b01890ba18f9b3\",\"/knowledge-medium/pr-preview/pr-1962/src/data/stateBlocks.js\":\"4c05658adca9b5b5\",\"/knowledge-medium/pr-preview/pr-1962/src/data/structuralEditPolicy.js\":\"e84d21911334f70e\",\"/knowledge-medium/pr-preview/pr-1962/src/data/structuralInsert.js\":\"6017523bfa2988a3\",\"/knowledge-medium/pr-preview/pr-1962/src/data/subtreeDelete.js\":\"ecad01f8a76c19ce\",\"/knowledge-medium/pr-preview/pr-1962/src/data/syncStreamLock.js\":\"89861b955e8ab8b7\",\"/knowledge-medium/pr-preview/pr-1962/src/data/syncedTableSqlRecognizer.js\":\"f7fbdb08446dbde6\",\"/knowledge-medium/pr-preview/pr-1962/src/data/syncedTableWriteGuard.js\":\"2852972934f62518\",\"/knowledge-medium/pr-preview/pr-1962/src/data/targets.js\":\"93821abb53e86cc8\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeColors.js\":\"ecccb104ae03208f\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeDefinitionMetadata.js\":\"2823f43cc66c7342\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeDefinitionRegistry.js\":\"c7b6d445c21947a9\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeExtraction.js\":\"dbd02973c663f382\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeInitialValues.js\":\"f103262ff1a3fd24\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typePropertyGroups.js\":\"c0dd454352742bb6\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeSeeds.js\":\"74cac4c3577aeed6\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeTagger.js\":\"7fd4c1d27c3ea1dd\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typedRecords.js\":\"e387965a580b2a45\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typesPage.js\":\"4253de9a463be69c\",\"/knowledge-medium/pr-preview/pr-1962/src/data/userPrefs.js\":\"681b139e76f8e92a\",\"/knowledge-medium/pr-preview/pr-1962/src/data/userSchemasService.js\":\"65ca93c1589c6dfa\",\"/knowledge-medium/pr-preview/pr-1962/src/data/userTypesService.js\":\"66b788c603a84e65\",\"/knowledge-medium/pr-preview/pr-1962/src/data/valuePresetRegistry.js\":\"6e2dd57f6ddeb40e\",\"/knowledge-medium/pr-preview/pr-1962/src/data/visibleChildren.js\":\"8aea921754ddc4ed\",\"/knowledge-medium/pr-preview/pr-1962/src/data/workspaceConversion.js\":\"dd92f9137aaded1e\",\"/knowledge-medium/pr-preview/pr-1962/src/data/workspaceFirstSync.js\":\"4d56cafe00332ae0\",\"/knowledge-medium/pr-preview/pr-1962/src/data/workspaceIdNamespace.js\":\"b8daa2bb5ea1edd3\",\"/knowledge-medium/pr-preview/pr-1962/src/data/workspaceSchema.js\":\"3b3cebca6fc24223\",\"/knowledge-medium/pr-preview/pr-1962/src/data/workspaces.js\":\"4dc643cce22eb60f\",\"/knowledge-medium/pr-preview/pr-1962/src/data/writeAheadLog.js\":\"8b19900834f6b2c5\",\"/knowledge-medium/pr-preview/pr-1962/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/BlockPasteShellDecorator.js\":\"0211a38defedb450\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/atTrigger.js\":\"509bbd86bc51f01b\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/autocomplete.js\":\"9cc13fabc7dab007\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/codeMirrorExtensions.js\":\"c41af1b01c93d904\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/contentFlush.js\":\"205d40b89b0b6700\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/defaultInteractions.js\":\"2e71b1bb8ad7160f\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/editSettleSignal.js\":\"a798c4469ddc55db\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/insertImage.js\":\"e07a80065ccfda25\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/referenceCompletionRange.js\":\"e9767147af782d88\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/referenceTargetTypes.js\":\"693a3222e3d5ac86\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/syntaxContext.js\":\"accd796a4a9853c2\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/triggerMatch.js\":\"9ef44f7026c04769\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/AppRuntimeProvider.js\":\"de8d5b318f960819\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/BlockFocusShellDecorator.js\":\"520b3eb2f480458b\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/ExtensionRenderBoundary.js\":\"8ee10d970dab93cd\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/PanelContentRecovery.js\":\"17b84dfe2efdd3c0\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/apiCatalog.js\":\"30a39c5886a1cd8c\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/appRuntimeController.js\":\"3eb2aea08e5c4131\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/approveExtensionHere.js\":\"8f4920112cdb774f\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/armedCutAppMount.js\":\"cad96c869d416ec1\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/batchableKeyedStore.js\":\"963129fe99f2a724\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/blockInteraction.js\":\"c23690368f0bc064\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/blockSelectionAction.js\":\"23b56a2a81fc7298\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/buildApprovalRecord.js\":\"b66090d79eb9880a\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/compileExtensionModule.js\":\"ebacd392c12d7323\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/compiledModuleCache.js\":\"516390d5148c04bb\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/confirmExtensionApproval.js\":\"81d7fe88117bea8b\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/continuousGestures.js\":\"6eecc06b017706fe\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/core.js\":\"fbf9e07e9221509b\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/defaultRenderers.js\":\"18b7540cc2d56ca7\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/definitionFanoutAppMount.js\":\"f318182b6914002e\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/dialogAppMount.js\":\"6cd5d60b25037e85\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/dynamicExtensionSeeds.js\":\"8d5746fa94760d1b\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/dynamicExtensions.js\":\"1b80654fc3048f00\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/exampleExtensions.js\":\"a81339bb3edf3b04\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionApprovalStatus.js\":\"e7b0af002d6f7fe7\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionImportPolicy.js\":\"cdcacf5b35aff83a\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionLoadErrorToast.js\":\"3db9a4b4867c6081\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionLoadErrors.js\":\"fd9d1cff8a698e90\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionLookup.js\":\"4477f0c67642d2f7\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionToggles.js\":\"9059ce8eb2dadca4\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionUtilitiesCss.js\":\"7f3e8a5fa92a7382\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/kernelPageDeletionGuard.js\":\"4c74469266a2f873\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/liveRuntime.js\":\"2ba614497cd7b9db\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/normalizeExtensionSource.js\":\"821053cdcef8b224\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/openExtensionsSettings.js\":\"ed0a73fc3cbbc7a3\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/overridesCache.js\":\"9d440b9c69b74be7\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/pluginIds.js\":\"47ec5996d205aa88\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/processorRejectionToast.js\":\"b384630cfb7327f8\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/runtimeActions.js\":\"afdc538a0c3f0e77\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/runtimeContext.js\":\"b747d5bd69641abc\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/staticAppExtensions.js\":\"38ff7442e26a294b\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/staticDataExtensions.js\":\"a0eeb8c365e5cf43\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/toastAppMount.js\":\"199a46f821c6a49f\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/transpileExtension.js\":\"70e424df6fbc9766\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/useOverrides.js\":\"1e5e43ca26194d4e\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/useShortcutSurfaceActivations.js\":\"6deaa6c3034b8485\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/discoverToggleTree.js\":\"69eb0f0e8b1b6cbf\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/facet.js\":\"3be565c00bf5657c\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/resolveAppRuntime.js\":\"b3243ac0efea98ec\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/runtimeEvents.js\":\"45cf9310b9cb5462\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/togglable.js\":\"1c97bb176e4c5895\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/variantFacet.js\":\"78222182c4a50bbf\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/verbFacet.js\":\"6afa07473c10ce17\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/block.js\":\"5df42c33ab8ff1ad\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/focusedChild.js\":\"1817fd51b50c27f2\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/propertySchemas.js\":\"d2752852e776b093\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/typeRegistry.js\":\"dbfd63f6e72963a3\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useAncestorCrumbs.js\":\"d6e7cd5bdd6cf33d\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useAutocompleteListbox.js\":\"ec90742c29c6d65d\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useDebouncedSearch.js\":\"26f0aedfa9efd8d0\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useDebouncedValue.js\":\"3638964d5eea6bd7\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useFacetValue.js\":\"557bb6fb7049c0c4\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useIsFocalRender.js\":\"c5c6ff81ad1f8dcf\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useIsReadOnly.js\":\"3ce6da59d68fcc4d\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useMaterializeBacklog.js\":\"820980ed0d53d0ad\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useMinuteClock.js\":\"4c55071fd15b903b\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/usePanelLayoutProjection.js\":\"34a5fd4509d741be\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/usePendingInvitations.js\":\"49b3a4ef6769250d\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useRendererRegistry.js\":\"e9b70c0dcc1025d7\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useRetainedFieldRows.js\":\"34e6ca1be807358a\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useWorkspaces.js\":\"19c599d689df548e\",\"/knowledge-medium/pr-preview/pr-1962/src/lib/utils.js\":\"25d736902c271b57\",\"/knowledge-medium/pr-preview/pr-1962/src/main.js\":\"3b6cb9066879a0a3\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/MarkdownImage.js\":\"59d73eee610805c7\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/blockSeparators.js\":\"2bf470cd49c846a1\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/context.js\":\"8b0733ec20d7f3c0\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/defaultMarkdownExtension.js\":\"1f6a8c6bc77262b0\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/extensions.js\":\"27acb9b05a2d1ab4\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/renderMarkdownHtml.js\":\"eb8cbd1c6825d878\",\"/knowledge-medium/pr-preview/pr-1962/src/minimal-editor.js\":\"0a94b153a02adae8\",\"/knowledge-medium/pr-preview/pr-1962/src/paste/armedCut.js\":\"77bdfa2922981db0\",\"/knowledge-medium/pr-preview/pr-1962/src/paste/captureMediaVerb.js\":\"1eca5a47e61b61b5\",\"/knowledge-medium/pr-preview/pr-1962/src/paste/clipboard.js\":\"0ab7d4e65185461c\",\"/knowledge-medium/pr-preview/pr-1962/src/paste/decision.js\":\"4c30bddd28cb4c26\",\"/knowledge-medium/pr-preview/pr-1962/src/paste/operations.js\":\"12e59bf220777094\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/account-header/AccountHeaderItem.js\":\"03f899c3e71fceb1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/account-header/index.js\":\"b69167e6834afa8c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"88bcb6efc5983a59\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/askAgent.js\":\"89f08fb6d7d635b8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/askedStore.js\":\"c47da6676b575a6a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"28c3c17df2404364\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/chipState.js\":\"b4858afe6c7197dc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/dataExtension.js\":\"af3548c8783f5ed6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/index.js\":\"0d34d9b622b63aa2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"435a220d28552a53\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/retryAgent.js\":\"daac323da06c82c6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/schema.js\":\"b1a32172f8cceeab\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/AgentTokensDialog.js\":\"470d4b98fc469eb9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/BridgePairingDialog.js\":\"7f99fdec96ab3f10\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/addMedia.js\":\"cf681595d44cb831\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/backlinks.js\":\"55874dbf454cfcaf\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/block.js\":\"8ffeaf43d1628719\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/context.js\":\"c97101d184bcd71c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/displayIds.js\":\"aa8beb8b3945a960\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/index.js\":\"939cdacad69d1bc6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/outline.js\":\"812d9d2b06f5500c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/properties.js\":\"10120d5264265536\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/refs.js\":\"336c1c65d35a4cc7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"fd0e0694c2586124\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/search.js\":\"47c466e6dd4eaa29\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/shared.js\":\"3daa3df97ff68c75\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"233284eb3ad71736\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/text.js\":\"dfb29da78b3abd2d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentWrites.js\":\"dd0f68a237154ae2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/authoringCatalog.js\":\"171da9431eb1ec0a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/blockRefTargets.js\":\"c4214a82df9e4f24\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/bridge.js\":\"68810ada9da660f9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/bridgeLoop.js\":\"9d738e801a681ef5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/changeHistory.js\":\"521519381ecf21d2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/commands.js\":\"db79547275e50156\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/commentsCommands.js\":\"d3981adf2c8f117a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/dataExtension.js\":\"d520ed9075a14990\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/dataModelGuide.js\":\"0dc8c8c4b7219b26\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/dayPropertyInputs.js\":\"8e6844d52317c495\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/describeRuntime.js\":\"12a67c87eb847991\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/extensionLint.js\":\"80b7deb6196f93ae\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/grainAudit.js\":\"0af5f3ba322fd9cb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/healthCommand.js\":\"71de2d1130e989f7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/index.js\":\"a8dd4c2e6d2a8ade\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/presetIdentity.js\":\"b5b9a416ff271bd1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"ca6593add313ab12\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/readMedia.js\":\"68e7585286f64c5b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/schema.js\":\"bd6d046b1a5799c1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/serialization.js\":\"9664103de2bdce92\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/targets.js\":\"85757b3308be9460\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/tokens.js\":\"b22faf850a7d7aeb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/watchEvents.js\":\"1c1712f43e1e5981\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/workspaceGuard.js\":\"35e6d4b9e50a73a0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/writeCommands.js\":\"b1f1f33623b1bccb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/AliasCollisionToast.js\":\"5a65ce34e20e7c5b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/DuplicateNameBanner.js\":\"4cc3bc49f1d3feba\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/collisionMerge.js\":\"87003c1a8e648ee9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/dataExtension.js\":\"bf7a1ab0cf3463f4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/index.js\":\"514303199430e757\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/mergeCollisionAction.js\":\"1339d998f28521d0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/pageStyling.js\":\"d0903b7394401dfe\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/rejectionToast.js\":\"ef30a6c4be56f04b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/syncProcessor.js\":\"3b5848f004c82bf7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/actions.js\":\"47fc0ec3e595bfa4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/addComment.js\":\"d5677169b94a2454\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/anchor.js\":\"89cb49c92fdf9e09\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/anchorState.js\":\"f2c9c182874494fd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/commentCard.js\":\"c10c0372c967fafe\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/commentLinks.js\":\"5705774d60d732f8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/commentMoveActions.js\":\"8f8d8d74702fba0a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/commentTargetPicker.js\":\"6c974fa53132e67f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/confirmThreadDeletion.js\":\"a1a25d6a87016ed6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/container.js\":\"c03652c79a1f5a11\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/dataExtension.js\":\"11cb92d7c8504e54\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/deleteComment.js\":\"2c9998b7bda2a633\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/highlights.js\":\"f81937d2bce3840e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/index.js\":\"791be7bc53c3ca68\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/linkedCommentsPill.js\":\"5ad6daf5e2fe057b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/margin.js\":\"8d20e6fbd803bf03\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/marginAnchorLinks.js\":\"804bf0cb9f1cb7d2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/marginSchema.js\":\"605a5eec9c01aa3d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/newComment.js\":\"ea63ea629fcf87b8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/placement.js\":\"931d434cbefbedfc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/queries.js\":\"09638f7108f09ac7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/quotePosition.js\":\"a511550d0fd7b1c5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/quotedIn.js\":\"8ae990e37b47f87c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/quotedRange.js\":\"1ac166bf5e6edda8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/rangeRefs.js\":\"b35e6e6189514937\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/readHighlights.js\":\"d10ee66bc5fbfb9a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/readSelection.js\":\"ef3c367525bfbb46\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/readSelectionUi.js\":\"62347bda7c07267b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/reanchor.js\":\"7650ffd98a80b7ab\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/schema.js\":\"87c14dd1c7f6c693\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/scope.js\":\"6f1961f6067b33c3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/scopeThreads.js\":\"a0b0c5322591ce1c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/splitRetarget.js\":\"70a967e34e103ec1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/suggestionCard.js\":\"2a33284321b1bc50\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/suggestions.js\":\"bb23ce52ba8675f5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/summaries.js\":\"b05ccd6b3cc947a7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/summaryBatch.js\":\"9581357c50c090f8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/surface.js\":\"e69f1b20ad85f220\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/threadNavigation.js\":\"38b4001f400f70b9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/threads.js\":\"7414f61f52ffbaae\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/ui.js\":\"b65ab4e1f69f71ff\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/uiStore.js\":\"59f1cc6c406475c1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/app-intents/appIntents.js\":\"c1c207c017c4a84c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/app-intents/confirmSharedContent.js\":\"3298ff8e49ea868e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/app-intents/index.js\":\"97c4f25efd9a8217\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/app-update-prompt/index.js\":\"859dc8127f7aa278\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/app-update-prompt/status.js\":\"ebea2ad1f0f27178\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"7290e9bb59d43d41\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/MediaBlockRenderer.js\":\"a4ae4e171b637128\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/MediaDownLaneReplicator.js\":\"54e5b6dcb4430fa1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/MediaUploadReconciler.js\":\"6d4b9f0ba8326e90\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/assetDownLane.js\":\"9984f4ecfded5585\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/assetResolver.js\":\"d4bdd66322eb0a65\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/assetUpload.js\":\"81f2e0fde172440b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/attachmentCleanerIO.js\":\"ead65d804210e3f9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/supabaseAuditIO.js\":\"78bf5c519a900af2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/blobStore.js\":\"18db5dede5ea70ce\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/browserMedia.js\":\"4411e5cd35c3fea9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/byteStore.js\":\"d6944e9db60d79fa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/cleanerIO.js\":\"75efc9f5bfe47a34\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/cleanupAttachments.js\":\"aebef32182971eec\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/dataExtension.js\":\"28f07f67da5ad1f2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/downLane.js\":\"40abc06174150a29\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/index.js\":\"2413057042dd5841\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/insertImageContribution.js\":\"9513ebf77828e956\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/laneArming.js\":\"731c3b03b427551d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/laneLock.js\":\"5d2266551fc55da3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/mediaBlock.js\":\"e4aa5c752327aff2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/mediaCapture.js\":\"98a527c049bd1b44\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/mediaLanes.js\":\"db4054059817ba4b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/mediaViewers.js\":\"af15cfedafe9f8d4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/mediaViewersFacet.js\":\"f94b1fd1f3846777\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/pasteCapture.js\":\"1b3b3054884cf377\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/resolver.js\":\"b1930e4ae8121e69\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/retryUploadsAction.js\":\"793981ad682b3162\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/storagePaths.js\":\"b44ced08b659bce0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/uploadDrain.js\":\"a3ddbd501807d97e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/uploadLaneStatus.js\":\"fd3d709bb728e8f4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/uploadReconcile.js\":\"f9e2bf2ed3b2e5c3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/uploadRecovery.js\":\"b37ad491e1cbb32d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/uploadStore.js\":\"558ac10b607c8242\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/useAssetObjectUrl.js\":\"91aae5b9221633ea\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"c2317d9c8a69ba68\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks-view/BacklinksViewSection.js\":\"a617e4a5a80f7587\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks-view/facet.js\":\"eeaa8c35f8decc03\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks-view/index.js\":\"747bb560085db714\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks-view/prop.js\":\"0d5645a86302e8d6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/BacklinkFilters.js\":\"38be78a731e47b86\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"140d41b084a47d30\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/BlockEntry.js\":\"077d45eb19afa56a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/LinkedReferences.js\":\"bbb5a528bc6a9233\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"86d35f10730563f9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/dailyNoteDefaults.js\":\"e4440220b74904af\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/dataExtension.js\":\"568ccb3ec700093b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/edgeExclusions.js\":\"3c526a3f61993e53\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/filterProperty.js\":\"0f6be4f18f111183\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/index.js\":\"c503b1431a660210\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"d38863e08b68286b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/applies.js\":\"c3dd91c71ccae38c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/countQuery.js\":\"5e183e4843dc3358\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/expansionStore.js\":\"60742a6e34722083\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/index.js\":\"9d1477783f18c90b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"253d8c8d500b9111\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/presentationInvalidation.js\":\"70601d3d71c7648e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/propertyEditorOverride.js\":\"da7c08efb3709816\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/propertyFilter.js\":\"de9b5b8a59610137\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/query.js\":\"046a4567e8c64267\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/resolveFilter.js\":\"4d22d966ba2deaba\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/sourceBatch.js\":\"29dd0a9abccb1f6f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/sources.js\":\"852d745247a44b92\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/useBacklinks.js\":\"05598f04e9c28c14\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"353867909358ac84\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/birthday/BirthdayCelebration.js\":\"933f8f9368895a90\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/birthday/BirthdayOverlay.js\":\"c712640162c552d6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/birthday/gate.js\":\"a3cdb282c273cb75\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/birthday/index.js\":\"e03483c15f029709\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/birthday/wolfTheme.js\":\"2c9aad9d12c0ff50\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-drag/BlockDragLayer.js\":\"2e2e0bf310870c0e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-drag/dragController.js\":\"88eaf37af7e687e3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-drag/dropTarget.js\":\"e0d641a95e306908\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-drag/index.js\":\"c87a947103719ab3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-drag/projection.js\":\"9be9bd61cd59fc3f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-info/BlockMetaCard.js\":\"a9898203560c796d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-info/index.js\":\"f9f2e1f7e0275750\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/AddTagDialog.js\":\"655790ca5d1551f5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"b84a95eb74bfbaf1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/TagNameIssueHint.js\":\"127b00a6fcd3a30b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/addTagAction.js\":\"4293ef7118600ac9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/appendTag.js\":\"378355f74b18b673\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/config.js\":\"6d16ae56bcabcf06\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/dataExtension.js\":\"84f127b3070542c0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/index.js\":\"e9645f3817268e47\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/propertyEditorOverride.js\":\"95f0685f14f0c1c8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/BreadcrumbList.js\":\"5e2b046b0ecbce68\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"08064319824ad369\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/Breadcrumbs.js\":\"11abcff993bdba74\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"2a74146c92496c65\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"10a7c43f297e210f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/index.js\":\"8d56403473a996ca\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"274aa1d08a04d2a5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/CharacterCountItem.js\":\"a5f3b7b8d4bed7fd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/ProfilePropertyEditor.js\":\"b8a54f4fa9867c78\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/actions.js\":\"6bb1a5e0e3dac5f6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/blockType.js\":\"b3f25e8b298909e7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/charCount.js\":\"1bd2a238aac5cfda\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/dataExtension.js\":\"10a548a37be29fe9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/index.js\":\"1b33938e1bf4d4fa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/profiles.js\":\"13349f649e39bfca\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/properties.js\":\"334a17efa5791579\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/subtree.js\":\"e7d1d1721ee6a60f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/textCounts.js\":\"6689d54865916eb6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/colemak-keybindings/index.js\":\"95d0652e9bcd85d8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/CommandPalette.js\":\"1b626fe522507d8a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/HeaderItem.js\":\"04ea41ea02acfb2a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/context.js\":\"33d7654ae24b10a9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/index.js\":\"6b71fd83073e8d03\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/selection.js\":\"27885bfd8e8d4964\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/toggleStore.js\":\"a9e3011c40f75fed\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/useCommandPaletteActions.js\":\"48dd58de05bdb3da\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/ContributorBadges.js\":\"0a0ba548f5945498\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/ProfilePicture.js\":\"befc43563f1cbadf\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/author.js\":\"d923c61b6507cfe7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/codeMirrorExtensions.js\":\"da904a563ff1c21b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/dataExtension.js\":\"35e778d8a48b71f6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/index.js\":\"7c10e40e4dd4ff10\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/mentionAutocomplete.js\":\"5ce8a3fb08c3693a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/processor.js\":\"d18c49fb3a44bbf0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/profiles.js\":\"7cbac620d968818a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/queries.js\":\"e4cdf5308b10411a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/schema.js\":\"72481d6209dae06b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/useCommentAuthor.js\":\"c7fe4317661173d6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"0d5e7419999c0640\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/cursor-follows-scroll/followOrigin.js\":\"8bb36517d41f2a6a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/cursor-follows-scroll/index.js\":\"8f6473e3bfc28585\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"1454456f239db5cb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"5bc0947588389d68\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/CalendarGrid.js\":\"760f52d334135d32\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DailyNotePicker.js\":\"261dba64854fdc6c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"07e08bd4d926d921\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DateNavDecorator.js\":\"7eba7bf2ff4f72e6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DateScrubOverlay.js\":\"a535c0223861eb38\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DayPropertyControl.js\":\"72318bef74dc548b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DayValueReferenceControl.js\":\"50dc33eb3d1b558b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/HeaderItem.js\":\"69cd8fbcc3203c07\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/ReschedulePicker.js\":\"f98177d7bbe3f3b2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/SpreadDatesDialog.js\":\"62ef038513bfce83\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/actions.js\":\"f667699b948bac19\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/blockDateAdapter.js\":\"9b2bb492aa29584f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/calendar.js\":\"41903a1c6aa6ee49\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dailyNotes.js\":\"836771f85eb7a7be\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dataExtension.js\":\"962f7b23e0916726\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dateScrubActions.js\":\"ae87b3df216b32d6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dateScrubGesture.js\":\"25a8226a2599aefe\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dateScrubGestureActions.js\":\"59308801bf6ee43e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dateScrubRecognizer.js\":\"d8b8ca24e3523c33\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dayProperty.js\":\"46b5421a03ddffbb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"7435d6fd307db9c0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/deletionGuard.js\":\"03f70e14f3d5dea2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dueQuery.js\":\"6644fb33d62d57f0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/index.js\":\"f4b095ae338b6662\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/landing.js\":\"bf3fc8cf7486101f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/localSchema.js\":\"71eb07657fd2429a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/referenceDateAdapter.js\":\"a646316013c35c26\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/rescheduleAction.js\":\"33a3b8f8bc8df5c8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/schema.js\":\"27db8a9743909bce\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/spreadBlockDates.js\":\"4454fb1720d5d3f3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/spreadDatesAction.js\":\"009f5a1dcfabf992\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/today.js\":\"45f07c7388948d46\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"b0af4c0fb56542e4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"df5cd0d1cb55fcd1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/audit.js\":\"c95bf940797a612e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/auditAction.js\":\"0834a27b6f170a50\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/auditRanges.js\":\"b3e7b067a9531749\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/diagnosticsSource.js\":\"fc18cf881120003b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/divergenceScan.js\":\"846c214dba48f307\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/index.js\":\"1fb0ea2ede6f96cc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/propertyChildrenChecks.js\":\"b1afcb7a43bba835\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/referencesMirror.js\":\"f0b6306c36d1a38c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/rowJson.js\":\"a0df1258b0549fd1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/schedule.js\":\"4e92f6ba5e208158\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/store.js\":\"c8d42f515c4ff2f8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-maintenance/action.js\":\"e83f42defb55fb66\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-maintenance/index.js\":\"8c14999cf4c68e47\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-maintenance/plugin.js\":\"072d19cc00f439ea\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"6451c293166f4ec0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/actions.js\":\"703700a9fc3a0698\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/changeMarker.js\":\"a95fdcb56b81e932\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/diagnostics.js\":\"5c22986cc2af85ba\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/fileSystemAccess.js\":\"edb8fdfd6ec3e6f0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/filenames.js\":\"d476fb90ad7690d8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/index.js\":\"92d5f0a84df4f391\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/mirror.js\":\"5442c0c16fe4549d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/runLock.js\":\"25b4fdb1297ba248\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/runtimeHealth.js\":\"b1129020c3062a4b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/schedule.js\":\"2cf442502f186d4c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/store.js\":\"8537aa685169fbce\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/default-themes/index.js\":\"c089b031205c5feb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/default-themes/themes.js\":\"d890ef48973f81cc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/diagnostics/facet.js\":\"8c677900ac24dd72\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/diagnostics/useDiagnostics.js\":\"7a0fa552ac7f36ac\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extension-prompts/dismissals.js\":\"97bd9c04057fb258\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extension-prompts/index.js\":\"e5578562140d5769\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extension-prompts/status.js\":\"54d9707dae2f09dd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extension-prompts/store.js\":\"f64675de8d364712\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"1084434112636ee7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/ExtensionsSettings.js\":\"7d78abff3181e575\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/actions.js\":\"902b2b64bb41a45f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/config.js\":\"3b6157463f3d198e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/dataExtension.js\":\"afa104fb2337d6ea\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/effect.js\":\"afc5231e48e8e0b6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/index.js\":\"441476769274a242\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/propertyEditorOverride.js\":\"5a728f304524761e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/useToggleTree.js\":\"32cf179ecd319c68\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extract-type/ExtractTypeDialog.js\":\"50831f4f38ab4f07\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"ec31b3d4ae116404\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extract-type/PropertyShapePicker.js\":\"b2cf5f09ad221496\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extract-type/action.js\":\"e8a16e7011bc800d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extract-type/index.js\":\"ae85de3f9a383969\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/FindReplaceDialog.js\":\"8d09d6fa7cc7b2eb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/HeaderItem.js\":\"d57315ca0ae343da\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/dataExtension.js\":\"63aefd0b518e5920\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/index.js\":\"80d4dcdcc77765d9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/search.js\":\"1781bf9dcc022b15\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/toggleStore.js\":\"ebf14bfc4721844e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/LocationPropertyEditor.js\":\"b739d684803392fc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/MapView.js\":\"7b88f739d97a31cc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/blockTypes.js\":\"7259131ab18ca9ea\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/codeMirrorExtensions.js\":\"3746bb161124f48d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/createOrFindPlace.js\":\"2a369e53900eede5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/currentLocation.js\":\"ac55ac21eaaf4bae\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/dataExtension.js\":\"dc395b44f240a5ce\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/geoContentDecorator.js\":\"d534e8a9d9f4c968\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/googlePlacesClient.js\":\"3e810c6055aaff56\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/index.js\":\"ed506f166762af3d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/locationsPage.js\":\"ad60394139be1b14\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/mapViewport.js\":\"a693cd48ec19cf29\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/pickCurrentLocation.js\":\"21b724918df69f0c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/placeAutocomplete.js\":\"b950740f6b9b28be\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/placeNameCollision.js\":\"a8283adbd86d04ee\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/properties.js\":\"6a29d7008bd7de2b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/propertyEditorOverrides.js\":\"64343a72b42531c1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/query.js\":\"4f12be936780eb28\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/usePlaceSearch.js\":\"4837f1f156d60d87\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"ec8b998df73356e1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"ebcc4f349e95b005\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"12854f22a00f1a68\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/config.js\":\"6ae9152f064cc1d8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/dataExtension.js\":\"52fb09f2dd746843\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/facet.js\":\"21420272d976a4b9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/grouping.js\":\"4c7c85a029cbf796\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/index.js\":\"a8f64141ef85bac6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"543c42cf07c8478d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/query.js\":\"d96c3fc649f5fcc2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/resolveConfig.js\":\"8b98aff8f1787b47\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"17c305987172b485\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"c40f7a691456cc4d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/HtmlDocumentContent.js\":\"17e58f472f791b91\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/HtmlFrame.js\":\"c7e7760de14a5912\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/actions.js\":\"778a3bc2cb4658e4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/blockType.js\":\"15be9dcacddcf176\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/confirmRunScripts.js\":\"62377870e8d5bff3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/dataExtension.js\":\"01598def3a7bceb7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/frameAnnotations.js\":\"bf1f93c83a8ace0b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/frameDocument.js\":\"d42015d01c6aecdc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/frameTheme.js\":\"d68d328564087df0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/index.js\":\"7e1152887ac32d60\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/scriptConsent.js\":\"3a56ff002d825017\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/sourceMap.js\":\"2b9c1c202744beb7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/useDocumentScripts.js\":\"d39a03f5e4c29081\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/index.js\":\"36ad32cb2c3ea4ce\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/record.js\":\"e73b99f2e54f6470\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/recordStore.js\":\"b60e0d5ec452df91\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/responsiveness.js\":\"9e9127d9c6b4acfd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/schedule.js\":\"00887c403f80f09c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/sessionContext.js\":\"07c479cab2c5977c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"e7b5eda8e913e75d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"0f18166b1fe96a20\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/actions.js\":\"3c06d1fc0aca53d6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/config.js\":\"40bc1c38a60b0062\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/dataExtension.js\":\"8ac92ade35eb80f5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/effect.js\":\"db13b35449e47cb3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/index.js\":\"0a1a027c24665c4f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/keyCapture.js\":\"b1a45b472d42c75b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/overrideStore.js\":\"6be2d2e3f0fd3594\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"4990c00d5528e3f6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/HeaderItem.js\":\"2dc3f079f3860f5f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/LeftSidebar.js\":\"153235460862c0d0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/actions.js\":\"7a6462abba030211\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/facet.js\":\"b94cb73f29286dfd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/index.js\":\"3f2b7e0b9212dab8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/shortcuts.js\":\"55a767c26a31b44e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/toggleStore.js\":\"a79c032cde9273e8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/merge-blocks/MergePicker.js\":\"eef29fd21e938e3c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/merge-blocks/index.js\":\"ae458add9ba3215c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/merge-blocks/mergeAction.js\":\"1d9655d6f8132726\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/merge-blocks/strategy.js\":\"6018650f4197bd5a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-bottom-nav/Button.js\":\"4e23a98f3fc6c43a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"7fa40589583badf0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-bottom-nav/defaultItems.js\":\"3e89f9ceb2d156db\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-bottom-nav/facet.js\":\"4bd8c7a052ec20c9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-bottom-nav/index.js\":\"6a2efbecfc8029dd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"625f79c9210af03a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-keyboard-toolbar/actions.js\":\"933ec08b0d110da0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"de8aa8ca5346aa17\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-keyboard-toolbar/facet.js\":\"350d7a8d43d1919f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-keyboard-toolbar/index.js\":\"c5530201f42f6cac\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/MoveDestinationPicker.js\":\"f167534f56d9e983\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/blockSubtreeMembership.js\":\"c3f2c19ba6b75458\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/contextMenuItem.js\":\"dc4f5545bb20f7f6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/index.js\":\"715ac3839827686a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/moveAction.js\":\"af70375a0ae46b84\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/moveBlocks.js\":\"c86569b371dbdf49\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/selectionAfterMove.js\":\"83821c69f61683eb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/TutorialBanner.js\":\"98b263dde2666285\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/action.js\":\"f934f59080e5520e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/bannerDismissal.js\":\"9fa244bd5127e0c2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/documents/cheatSheet.js\":\"235d294293fd76bd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/index.js\":\"19af5cc553644d28\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/keys.js\":\"86d5e8c71d269e53\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/landing.js\":\"e3a5c50a30823b45\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/outline.js\":\"8960bd840246c6a4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/seed.js\":\"c97dbeb4e2b60bb3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/PerfTrendDialog.js\":\"85e20c2ccc19c3aa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/analyze.js\":\"d41a7921ea3ca854\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/diagnosticsSource.js\":\"2be6eb1bd1a4df09\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/index.js\":\"05e24f30a65b8507\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/load.js\":\"c21255c95d35f5bf\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/monitorRun.js\":\"9717cec2fae46eb4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/schedule.js\":\"63256ff43e6142ee\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/series.js\":\"59faade5c4532333\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/store.js\":\"04a6cb91d7180f5c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/trendAction.js\":\"2549bd0d6d32fb9f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/verdict.js\":\"b012f9bd514623c2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/plain-outliner/clickToEditAction.js\":\"b119638b11cb0110\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/plain-outliner/index.js\":\"dd435859dd4a3ae7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/plain-outliner/interactions.js\":\"52cf2f666babd3c1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"cbd98ba5785134c4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/MigrationGate.js\":\"8eefc09837f231bb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/MigrationGateDialog.js\":\"e7091d989ba109dc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/action.js\":\"9f62da7ae61a88c3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/index.js\":\"bc700dd3e5c700fe\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/localRunMessage.js\":\"08a1d79e767f132f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/plugin.js\":\"bb62687adcf1f117\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/progressReport.js\":\"6c466aec65d90b39\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/sweepProgress.js\":\"df585221ba93046e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/FieldRowRenderer.js\":\"3d2acd65587c099b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/ValueRowRenderer.js\":\"e5dea9d24a92b4dc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/actions.js\":\"7bf29f73f67bacb7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/autocomplete.js\":\"85a3f76bf63e9d6b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/fieldRow.js\":\"ccd4f308ef2905bc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/index.js\":\"1982ae3280c56860\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/referenceWarning.js\":\"78fd16a71c761f8d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/valueAutocomplete.js\":\"ffe0b957814b6521\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/valueSchema.js\":\"522e0fc7d64f2c2c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/HeaderItem.js\":\"008f14e65fc0b92d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/QuickFind.js\":\"d5216a0d3a398a19\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/index.js\":\"aa6ff8dba38c0227\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/recents.js\":\"9cc722a719121f67\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/resultItems.js\":\"d6a7cb7f2b165123\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/selection.js\":\"3f59ae18731028d2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/toggleStore.js\":\"ff8238168eb9fbf0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/recents/HeaderItem.js\":\"7d44dfb8582d71e2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/recents/RecentsPageBlockRenderer.js\":\"d2ea7b13e987dae2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/recents/grouping.js\":\"13e8ec35f663a2f0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/recents/index.js\":\"e4b7b5c7edb8f6ae\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/recents/target.js\":\"30baa7f800453d25\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/codeMirrorExtensions.js\":\"fcd2342d6c6392b1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/contentPrefill.js\":\"a9a3643d0d7d9158\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/dataExtension.js\":\"8e27c4a7141506fa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/index.js\":\"093333816eef8dbd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"b0092fd03077fdfe\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/invalidation.js\":\"cc636cbea0601e75\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/localSchema.js\":\"ecef7044e815e050\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/blockrefs/index.js\":\"4242f4c6f9ada4b3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"9f9575bc7c6f8ac3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/index.js\":\"8be26c2548366a18\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/referenceNode.js\":\"016f03a40fc21a22\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/remark-reference-occurrences.js\":\"a3be3caf5ad044ed\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"0d117fdef0993e65\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/wikilinks/index.js\":\"06eda0f6bd0821ff\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"b58e96b60d2c7727\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"707c424d6da902d7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/mergeRetargetProcessor.js\":\"c1a2f5252dfb1745\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/parseFence.js\":\"dcd8a0ff0fc66a71\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/referenceParser.js\":\"639f427b646cd76b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/referenceProjection.js\":\"a3378ee1c8fe97c1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/referencesProcessor.js\":\"19e24687e0bd9e73\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/renameProcessor.js\":\"211898f03c856bf5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/spanReplacement.js\":\"7917965709c0ab11\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/rich-paste/htmlToOutline.js\":\"bce968371cc56634\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/rich-paste/index.js\":\"789dccc2fe0abc9f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/rich-paste/normalizeClipboardDom.js\":\"1564a8ffeb2de7f9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/rich-paste/pasteDecision.js\":\"157c3cc2408d0a70\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/action.js\":\"e5deddfbd306783d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/blockIds.js\":\"e479005005b59079\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/content.js\":\"c67979b81210bf27\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/effect.js\":\"994ea19a2d77af93\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/ids.js\":\"ceb132fc519d2c6c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/import.js\":\"a946c8b1364ba07a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/index.js\":\"fa587698ba1aa093\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/plan.js\":\"f0a797a4adebaa53\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/plugin.js\":\"3793df5562c44550\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/promotion.js\":\"3bb903c35b11ed23\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/properties.js\":\"b372708e188a65cf\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/references.js\":\"f1369aaaf71947bf\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/report.js\":\"c2987f0b6648a418\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/roamMemo.js\":\"ed9c1ab43b714cf8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/runtime.js\":\"e5d22bf7618b1dd3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/schemaReconciliation.js\":\"5f1fcf1f3ca96e06\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/srsMarkers.js\":\"34cfe4053a7a2ce6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/todo.js\":\"5f6f8f8f2f4a4225\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/typeCandidates.js\":\"4bb5bc92deb009ae\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/types.js\":\"de1e940416bcb740\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/search-health/index.js\":\"ee3fc9f71fb050d4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/search-health/store.js\":\"3436b1909d0c152f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/HeaderItem.js\":\"beca7ff904c62d3c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"f8fd73fc19689a5c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/index.js\":\"e39b604ff8ccf43d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/model.js\":\"5438ed305f0b7c2d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/toggleStore.js\":\"9b9b40a3c68a4b0e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/useKeyInspector.js\":\"f0f9cc7cd5d3052f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"d3ee0d83421e7035\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/ShellDecorator.js\":\"d3294c1a3563794a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/actions.js\":\"4a34843277fbaf79\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/exclusionsFacet.js\":\"ee46a199957d44c4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/index.js\":\"7cff40801fa4d458\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/shell.js\":\"370fdba59b5c0429\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/surface.js\":\"9caaecff3d220304\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/walker.js\":\"b0707ff23864a0bf\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/RescheduleToast.js\":\"22943b1cf90c7dce\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/dataExtension.js\":\"81d71b2d9be78c61\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/index.js\":\"338d21dd80c5cf8a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/indicator.js\":\"4be4f947bc0b1656\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/moveSrsState.js\":\"f56cff2386ab95e3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"8cac7a24cfe97f11\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/scheduler.js\":\"2200180e25defca6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/schema.js\":\"b1c604c609e60dad\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"27b4a3f1b5dfe349\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/srsClipboard.js\":\"61e8e73630c7d1fa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"9d0516ad81b9b2db\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/DailyNoteReviewHint.js\":\"b0a8d3df29f7a5cc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/DeckPicker.js\":\"eed8410c2bc7c36d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/ReviewControls.js\":\"96f36ed0dec8f302\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/ReviewDeckRenderer.js\":\"abc070d83ecd7645\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/ReviewSession.js\":\"551e273a122b83d8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/actions.js\":\"497d116fb0e74a18\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/archive.js\":\"8124027816da68ab\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/dataExtension.js\":\"a50d019e2efa9e20\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/deck.js\":\"9ddd00df476334ec\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/dueQuery.js\":\"15f02ed14ba573d8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/gradeDecision.js\":\"067d1d770166823b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/index.js\":\"611cd4d80d4adb6a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/keyHints.js\":\"d858e0c8621c9a7d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/reviewCardLayout.js\":\"2bd41184b5e17a83\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/reviewProgress.js\":\"4c7be3036d1f3e87\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/schema.js\":\"9728095fa1991295\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/useDueCards.js\":\"d9f10264f7fc04e6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/startup-metrics/index.js\":\"507de2f7771c8d77\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/startup-metrics/record.js\":\"035fdedea8a29530\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/storage-persistence/index.js\":\"ed2c2edd83b1d3cd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/storage-persistence/persistenceStatus.js\":\"64ef9d2afcccda25\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/storage-persistence/requestAction.js\":\"813ff7946d267eab\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/supertags/TypeChipsDecorator.js\":\"6c686c825cbc988f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/supertags/codeMirrorExtensions.js\":\"2cbc15d9a4c687ac\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/supertags/index.js\":\"de56f5d22b1ae1d9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/supertags/typeAutocomplete.js\":\"70bc8cb68ddf31b6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"8cd443ab7bcc17fd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/actions.js\":\"5cb22df4886bd4d9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/anchor.js\":\"3a82d698ec73e7b5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/events.js\":\"b0683a1bb65c5a12\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/gestureActions.js\":\"41d8da895ee0d83d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/index.js\":\"459f9278b5a527b8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"319cf3660c8007ac\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/sync-metrics/collect.js\":\"183763dab337075c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/sync-metrics/index.js\":\"6d62ab160781c583\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/sync-metrics/record.js\":\"d941034d8440fc12\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/RejectionDialog.js\":\"c557c6b057764dd2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/SystemStatusHeaderItem.js\":\"be14e6c99f9aaf0c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/index.js\":\"f72f406580935a15\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/model.js\":\"89cf85d11543dc9e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/queueCounts.js\":\"079b1f3cbaab3df3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/rejectedHelpers.js\":\"5ac9d03f14125f94\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/rematerializeAction.js\":\"1891ed1109bca638\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/useHysteresis.js\":\"a90d9ad1fec46850\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/ColumnHeaders.js\":\"33b570fbd0050a7c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/QueryUi.js\":\"d67cc89133459673\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/TableLayout.js\":\"b3b6cbe15b592028\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/actions.js\":\"bdfbf3100cdf8c2c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/cellEdits.js\":\"005fddf1261046e1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/childrenViews.js\":\"54e4a7f234a478fe\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/columns.js\":\"f539770d51743eef\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/controller.js\":\"f91ae2864419df95\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/convert.js\":\"80d052ed27386166\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/dataExtension.js\":\"56621c5fe955dc06\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/index.js\":\"11b91b37bc41afce\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/keys.js\":\"30157a603095cbd7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/model.js\":\"9be0722ee3f0a8ce\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/QueryText.js\":\"380f72704f425b77\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/backfill.js\":\"188a441b68c7b2f9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/completion.js\":\"54eec7022ab74a81\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/format.js\":\"9a9cc455129f0e7b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/parse.js\":\"3a4dfbf687b7400d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/queryValue.js\":\"f6e5d71fa3c6da47\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/registrations.js\":\"92605aa6352976a8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/source.js\":\"49766a0c1017b7f9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/registry.js\":\"577881a77365e8ad\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/rowGutter.js\":\"66670774a1adc668\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/rowVerbs.js\":\"e0918fad8955ced2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/schema.js\":\"be95d12da632da94\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/sort.js\":\"a5ccc35b9bec04e3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/theme-toggle/effect.js\":\"21af490398739790\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/theme-toggle/index.js\":\"03568b1472d813eb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/theme-toggle/theme.js\":\"fb4002877c5b3b96\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/todo/actions.js\":\"07848b602215e7de\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/todo/dataExtension.js\":\"df439963d4c14afa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/todo/index.js\":\"4d932ebea05c8d81\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/todo/schema.js\":\"07759ee85f3c8e41\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/TouchSelectionLayer.js\":\"9facd326e6c44b79\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/actions.js\":\"c3f0ef80e705e0d2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/defaultItems.js\":\"81cd02cc25832ec0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/facet.js\":\"3aa011ebdcf58b8d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/holdRecognizer.js\":\"bd5fe530390bf0b5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/index.js\":\"0a22ca56bb216ae2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/update-indicator/UpdateIndicator.js\":\"9ed731199c15fc22\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/update-indicator/index.js\":\"8aec65747f45c6bf\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/update-indicator/loadTimes.js\":\"df4d3f681e348edf\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/VideoNotesRenderer.js\":\"9f995b4dd600a6d5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/VideoPlayerRenderer.js\":\"56916cd973d82baa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/VideoTimeStamp.js\":\"691b6849def15fe6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/actions.js\":\"da8785390212056c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/index.js\":\"39ca11d88936a990\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/markdown.js\":\"bb3d790c203c7fc3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/notes.js\":\"13f1584c516c4652\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/registry.js\":\"fd84dfc4f7700ea1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/remark-timestamps.js\":\"32cf7ec599b2ec56\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/view.js\":\"c29da41dd33a2d88\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-link-hints/LinkHints.js\":\"4ae785fd3efae620\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-link-hints/index.js\":\"faa1d06585d19dd9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-link-hints/model.js\":\"7f6d3fe278dd1d15\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-link-hints/settings.js\":\"5db72b476c030bfe\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-normal-mode/actions.js\":\"bf60cd1eceb14894\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-normal-mode/index.js\":\"882ad799ea2b0f50\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-normal-mode/interactions.js\":\"d9af967d8b070999\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/workspace-header/index.js\":\"358580fbddb4b181\",\"/knowledge-medium/pr-preview/pr-1962/src/registerServiceWorker.js\":\"238a2065f04e7f72\",\"/knowledge-medium/pr-preview/pr-1962/src/requestPersistentStorage.js\":\"6ec2f8774935dac4\",\"/knowledge-medium/pr-preview/pr-1962/src/services/authRequestDeadline.js\":\"a88ee68de7011b6f\",\"/knowledge-medium/pr-preview/pr-1962/src/services/authStorage.js\":\"043f366ccd8402a2\",\"/knowledge-medium/pr-preview/pr-1962/src/services/powersync.js\":\"ea58ca4e66a0e12a\",\"/knowledge-medium/pr-preview/pr-1962/src/services/supabase.js\":\"981d1e48caa88479\",\"/knowledge-medium/pr-preview/pr-1962/src/services/uploadErrorClassifier.js\":\"863c8d251639bc44\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/ActiveContexts.js\":\"db0545a329b36b1e\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/HotkeyReconciler.js\":\"13c54980c546ef31\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/WipeLocalDataDialog.js\":\"b0825782c7e82560\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/actionDispatch.js\":\"dc867aa814370e6d\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/actionKeyHints.js\":\"aebffad2e01b94e4\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/actionRefItems.js\":\"c707fb13d0121dda\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/applyKeybindingOverrides.js\":\"5530e06d456f5c4b\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/blockActions.js\":\"6b281c0346d814cf\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/blockMergeGesture.js\":\"876974aaee39d09c\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/canonicalizeChord.js\":\"7a2535e972fca44f\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/defaultContexts.js\":\"0957e9ec6fd4f266\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/defaultShortcuts.js\":\"61730a11c6457506\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/effectiveActions.js\":\"1f442c856373a071\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/formatChord.js\":\"7c8e9b9217f26ac3\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/gestureAction.js\":\"68fb233695c0488c\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/gestureBinding.js\":\"c8268a374fcb536a\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/holdRegistry.js\":\"6d06e0603b41797f\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/keybindingConflicts.js\":\"6c104654572e25e5\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/keybindingOverrides.js\":\"a3ebcf41d008c989\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/pointerAction.js\":\"2eb8a092c708a4e7\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/resolve.js\":\"8e0e89a174a90d23\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/runAction.js\":\"350d017ae2d9e5c0\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/sequenceMatcher.js\":\"0f7ebbd3260a25d7\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/types.js\":\"2e34bfa4943fc57d\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/useActionContext.js\":\"156ffe971b6b487b\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/useActionDiscovery.js\":\"a215a4a3db89796b\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/utils.js\":\"18805e64d4515105\",\"/knowledge-medium/pr-preview/pr-1962/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1962/src/sw/bootStore.js\":\"3a29e4b5e0689762\",\"/knowledge-medium/pr-preview/pr-1962/src/sw/previewDatabases.js\":\"9984099529ddee6a\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/byteTransform.js\":\"74def817dbd7f52f\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/attachmentCleaner.js\":\"38eea3ad7fd063ac\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/attachmentParts.js\":\"f1826701f4821c7a\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/bundleParts.js\":\"f972b2ea56a60c45\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/bundleRecord.js\":\"6fd0172dcc01f414\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/manifest.js\":\"2b3c010947627002\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/takeBundle.js\":\"0a50cc74b1d9ea09\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/verifyBundle.js\":\"9134b1a803be09e9\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/cleaningStage.js\":\"92b4540a985c9358\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/conversionKey.js\":\"8abbfd60f885ba5b\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/conversionServer.js\":\"0c7f0994b2c714f1\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/flip.js\":\"8afa67bc2b6c2470\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/flipAttempts.js\":\"82a3cfef6e411440\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/pages.js\":\"5de403e4a940405c\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/preflight.js\":\"03ef2c204dec82b5\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/reseal.js\":\"cb614d7542472146\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/runConversion.js\":\"b21371b51a968e64\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/runLock.js\":\"bbda922f7e4a1311\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/sealing.js\":\"579d38685fbd54c9\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/sealingStage.js\":\"6406667e74bef01c\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/stage.js\":\"f194f6cede32cf11\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/verifyReseal.js\":\"eab0529cc5d19d8e\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/aad.js\":\"c1acdfcd4feb4e7f\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/aead.js\":\"6e56ecdb8cae55b1\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/base32.js\":\"00357e29bc10f5b6\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/base64url.js\":\"6572e4bbf3f94f86\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/binaryEnvelope.js\":\"e77b1327163f3ecb\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/byteAead.js\":\"b1bf0c6ad5349b3c\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/canary.js\":\"c0ee07006f22f3ac\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/contentHash.js\":\"cbf4ffc903193a48\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/contentKey.js\":\"51edf30a29a766a4\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/derivedIdNamespace.js\":\"d890dcc19b6e88fb\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/envelope.js\":\"92aa300ecbf6d6bc\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/hex.js\":\"63c26aeee649c743\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/sha256Hex.js\":\"af8bc739bef7610c\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/workspaceKey.js\":\"310e496e18e7ba40\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/conversionState.js\":\"0d321cdf14e20202\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/flows/createEncryptedWorkspace.js\":\"295ec7561f323412\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/flows/pastedKey.js\":\"0e0a6a3f0d416e15\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"9a40779e490f947d\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/flows/upgradeWorkspacePin.js\":\"47dcb1d3481e6627\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/keyStore.js\":\"6a43a99459b1f867\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/mintWorkspaceKey.js\":\"247aeabbcf323851\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/modePin.js\":\"8d7d195c10831e29\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/openWorkspaceKeys.js\":\"22394437e78ea2b3\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/resolveWorkspaceEntry.js\":\"b526a2403bd42b35\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/resolver.js\":\"bba8f24bf3188492\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/workspaceAccess.js\":\"01c340c8563bc838\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/transform.js\":\"262c18802a330b68\",\"/knowledge-medium/pr-preview/pr-1962/src/themeBootDefaults.js\":\"01b1e1d750da54e4\",\"/knowledge-medium/pr-preview/pr-1962/src/types.js\":\"99cda9ad10bbf6ac\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/ClientLocalSettings.js\":\"040dca4d06fbc2f9\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/abortableSleep.js\":\"9c66aa5661418330\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/array.js\":\"58d2a434a703b3f7\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/backlinkAutocomplete.js\":\"5b66a6f9bf18d5c1\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/blockCrumbs.js\":\"777bfa7d8a96a383\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/blockrefAutocomplete.js\":\"4c411087e7ac27a2\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/cadencedIdleJob.js\":\"7389c93060cca661\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/callbackSet.js\":\"3e930de306fa1965\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/clientId.js\":\"6f9f778c8f22ea0b\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/codemirror.js\":\"bf542c2c2c9108b3\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/codemirrorCompletion.js\":\"9445dccd2010810f\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/copy.js\":\"2a56df67dea28a2f\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/dailyPage.js\":\"d32b10f5f67ea63d\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/dbForensics.js\":\"bfed4011b3eee11d\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/dbForensicsHooks.js\":\"203db0213b1c24a0\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/deleteBlockThroughUi.js\":\"6a9a4d265c54538e\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/dialogs.js\":\"73c28b2151e30ca7\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/dom.js\":\"a58cc1ce56437b34\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/downloadBlob.js\":\"e6a6f32a6bcac31e\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/drawnWalk.js\":\"7b4421d1005f423e\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/exportSqliteDb.js\":\"e82015c27b726c38\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/fileSystemAccess.js\":\"3571a9250367f963\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/flipSlide.js\":\"c9452d305afd0c57\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/fnv1a.js\":\"c8164f86d9b421c2\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/formatBytes.js\":\"d77a0b8d281db31f\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/fuzzyRank.js\":\"8b5bd4732a9636d4\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/idbKeyedStore.js\":\"49f56ab1fd64153b\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/idleCallbackPolyfill.js\":\"0fa5ef56ebecf868\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/keyboardAwareScroll.js\":\"41ae3bfb2b4e3116\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/keyboardViewport.js\":\"f6eb9a742df27bd4\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/lastWorkspace.js\":\"f4c83621bd10ac50\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/layoutColumns.js\":\"ba4c0a12ff3369bc\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/layoutSessionDom.js\":\"87902fdadafc6b81\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/layoutSessionId.js\":\"e8fc2067cf5b2ae1\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/linkClickGestures.js\":\"d1931b0a61f107c6\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/linkTargetAutocomplete.js\":\"1d80d817ff1900c5\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/localDbCorruption.js\":\"8ca9f8aec245c91e\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/localDbRecovery.js\":\"a33051bf21595cc8\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/markdownParser.js\":\"9995f491a1f86b12\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/memoize.js\":\"5bd0d6b7aa094744\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/nameFieldCommit.js\":\"d5d05906dce7317a\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/nameList.js\":\"27b9c37b1075e625\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/navigation.js\":\"eb19a82e696dee4f\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/omnilinerNamespace.js\":\"480083be754f89b2\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/opfsPageScan.js\":\"8a5e3e7c6cd2b1cf\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelClearance.js\":\"2f31159b5683f833\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelHistory.js\":\"1855e1b17f90283e\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelLanes.js\":\"85c5708effbd90e8\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelLayoutProjection.js\":\"b489ae88af6c59e4\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelScrollAnchor.js\":\"f955147639a470ad\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelUrlFlags.js\":\"64a562efc6853a96\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/platform.js\":\"439c5b57464951d8\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/pluralize.js\":\"4fea8fbbeefc7ed2\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/propertyCreation.js\":\"e09f9c43873a355a\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/propertyNavigation.js\":\"9703f686e7de6ccd\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/propertyValueContext.js\":\"d789340ecd9ad501\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/react.js\":\"4856feb0f259ad7d\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/relativeDate.js\":\"43a2f8ce5c519182\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/relativeTime.js\":\"0880d2ab1d62c035\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/renderScope.js\":\"994bf76263693f73\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/resolvedThenable.js\":\"02ef62b65c384320\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/routing.js\":\"7263a9022c6f3cc4\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/safeMode.js\":\"e8f1a54c830fda6f\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/scheduleIdle.js\":\"6a66784ff126d399\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/screenWakeLock.js\":\"e31d1e21838da861\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/selection.js\":\"c5402fb0399bf0c8\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/softKeyboardGrab.js\":\"3a6494515b68b6c3\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/startupTimeline.js\":\"ba47cf418cc1ddcb\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/state.js\":\"45dbae1d55f22ee0\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/string.js\":\"95b78696fff02d37\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/surfaceZoom.js\":\"8f9570224abf5c02\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/time.js\":\"0e31f99049ff0558\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/toast.js\":\"e2e172038fb4ab18\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/toggleStore.js\":\"941a9e7c992eec79\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/untilStopped.js\":\"59544ee7175de84f\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/userActivity.js\":\"2e7e25529846e27e\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/viewTransition.js\":\"b3e188fb75a4a7a1\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/viewport.js\":\"3f18a6b579a5a781\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/webLock.js\":\"9d8bf150c8b92d03\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/workspaceRecovery.js\":\"0a441345d3c9677a\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/workspaceSnapshotStore.js\":\"504a1611ae68308e\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-compiler-runtime.js\":\"b83d6a2e39f4cccb\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-client.js\":\"ec39d0352196d916\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-server-edge.js\":\"213d41c345d84537\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-server.js\":\"6a07c866ce4a0d47\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-static-edge.js\":\"9851989495318691\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-static.js\":\"091e96e4bd19d194\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-test-utils.js\":\"399a0156d1683806\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom.js\":\"ffaba7aa2b614ce9\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-jsx-runtime.js\":\"a6295d3a7b08453d\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react.js\":\"ad770776c4cc192b\",\"/knowledge-medium/pr-preview/pr-1962/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1962/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1962/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

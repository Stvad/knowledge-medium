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
		buildId: "870ab94c813d-76543b0f",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1962/\":\"740a51ecc7230cf9\",\"/knowledge-medium/pr-preview/pr-1962/index.html\":\"740a51ecc7230cf9\",\"/knowledge-medium/pr-preview/pr-1962/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1962/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1962/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1962/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1962/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1962/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1962/app.css\":\"aecd838431901431\",\"/knowledge-medium/pr-preview/pr-1962/assets/FacadeVFS-DrYt6pm2.js\":\"00b6271c4c55c392\",\"/knowledge-medium/pr-preview/pr-1962/assets/OPFSCoopSyncVFS-DFNoQMGi.js\":\"8a29da5ed9a2dab1\",\"/knowledge-medium/pr-preview/pr-1962/assets/OPFSWriteAheadVFS-BxjnpJXW.js\":\"adde0e01c6c379cb\",\"/knowledge-medium/pr-preview/pr-1962/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1962/assets/wa-sqlite-CtubSDu_.js\":\"7cd9bfa06201a838\",\"/knowledge-medium/pr-preview/pr-1962/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1962/assets/wa-sqlite-async-Cn78QEC2.js\":\"1b97ffa9f51ac7eb\",\"/knowledge-medium/pr-preview/pr-1962/assets/worker-5j0783V9.js\":\"369a9c0a57d55213\",\"/knowledge-medium/pr-preview/pr-1962/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1962/chunks/app-ti48BwRm.js\":\"bd76b7f6789f96cf\",\"/knowledge-medium/pr-preview/pr-1962/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1962/index.js\":\"f75747be5c762030\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1962/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1962/assets/AccessHandlePoolVFS-CT6gqv57.js\":\"dc6cf645180dfc10\",\"/knowledge-medium/pr-preview/pr-1962/assets/IDBBatchAtomicVFS-B_z_aMhv.js\":\"45b32b5b850fdfa1\",\"/knowledge-medium/pr-preview/pr-1962/assets/MemoryVFS-DLsq17vl.js\":\"69412afb820e6e44\",\"/knowledge-medium/pr-preview/pr-1962/assets/SimpleOpfsFileSystem-DKRXeJRq.js\":\"4b988666729ed556\",\"/knowledge-medium/pr-preview/pr-1962/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1962/assets/mc-wa-sqlite-DXtES0ND.js\":\"0d5429f1da55a1ce\",\"/knowledge-medium/pr-preview/pr-1962/assets/mc-wa-sqlite-async-BLtblj2w.js\":\"b5a46ca75241c1ec\",\"/knowledge-medium/pr-preview/pr-1962/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1962/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1962/chunks/AccessHandlePoolVFS-BDjOtZwg.js\":\"158a134322835999\",\"/knowledge-medium/pr-preview/pr-1962/chunks/FacadeVFS-Ckfvyb3f.js\":\"d7e654a0097b168b\",\"/knowledge-medium/pr-preview/pr-1962/chunks/IDBBatchAtomicVFS-8NwBcXM8.js\":\"52000831c3571371\",\"/knowledge-medium/pr-preview/pr-1962/chunks/MemoryVFS-D4Ag647s.js\":\"8f0da26eb668333c\",\"/knowledge-medium/pr-preview/pr-1962/chunks/OPFSCoopSyncVFS-vmxJL3sa.js\":\"9e83d65098b91b5e\",\"/knowledge-medium/pr-preview/pr-1962/chunks/OPFSWriteAheadVFS-Bp3RnXiL.js\":\"52abc8fa7d916868\",\"/knowledge-medium/pr-preview/pr-1962/chunks/Preview-25VW_FJm.js\":\"db37943743ab562f\",\"/knowledge-medium/pr-preview/pr-1962/chunks/SimpleOpfsFileSystem-B6Gggcgx.js\":\"b0f4c7532863bab3\",\"/knowledge-medium/pr-preview/pr-1962/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1962/chunks/card-S7d687Jg.js\":\"65dcd546dfa973da\",\"/knowledge-medium/pr-preview/pr-1962/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1962/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1962/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1962/chunks/dist-Dxlx8sCe.js\":\"2855c51b9abce09b\",\"/knowledge-medium/pr-preview/pr-1962/chunks/freezeExtensionImports-DvcRs6qO.js\":\"e2d669a428baea2d\",\"/knowledge-medium/pr-preview/pr-1962/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1962/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1962/chunks/mc-wa-sqlite-DdJ_-UZt.js\":\"81171d915b7e25ac\",\"/knowledge-medium/pr-preview/pr-1962/chunks/mc-wa-sqlite-async-CApJ9R4S.js\":\"bb7092234ba33971\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-BVJ27VSt.js\":\"f7fbee3dc810297b\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-BpMNrOCk.js\":\"50778cedbf8bd76f\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-Co3unipP.js\":\"c494e3a8c325035f\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-CseQyDeA.js\":\"35e5cde0e5b89fef\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-DGQ9ZvSV.js\":\"d5b0b13afe67c2fb\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-DSt5XdCN.js\":\"51fade0e20426a55\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-dom-server-legacy.browser.production-B-qwlsKs.js\":\"6b7ce1571323d50e\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-dom-server.browser.production-C1eDOYat.js\":\"0e73edbc5c55e976\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-dom-server.edge.production-CY9PoEtR.js\":\"3e97c966d0b6c28a\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-o3g5UEsq.js\":\"617996699b3d270a\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-zOS-8ykC.js\":\"58cb99004117f054\",\"/knowledge-medium/pr-preview/pr-1962/chunks/server.browser-CSPGqIpw.js\":\"4baf736b0fb6fd2c\",\"/knowledge-medium/pr-preview/pr-1962/chunks/textarea-yUWgPMfA.js\":\"f458edfcac16be78\",\"/knowledge-medium/pr-preview/pr-1962/chunks/ui-pHb7THRg.js\":\"857312fe1ecf9b48\",\"/knowledge-medium/pr-preview/pr-1962/chunks/wa-sqlite-C_JYz_28.js\":\"a71a3dbad67c2432\",\"/knowledge-medium/pr-preview/pr-1962/chunks/wa-sqlite-async-CxpnYJMT.js\":\"ddf4068a46442078\",\"/knowledge-medium/pr-preview/pr-1962/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1962/extension-utilities.css\":\"be3ad3b7890ad79c\",\"/knowledge-medium/pr-preview/pr-1962/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1962/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1962/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1962/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1962/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1962/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1962/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1962/src/App.js\":\"4a64b996b87aeb0c\",\"/knowledge-medium/pr-preview/pr-1962/src/appUpdate.js\":\"b3413742e72281a2\",\"/knowledge-medium/pr-preview/pr-1962/src/appVersion.js\":\"6c82303b8afe8faf\",\"/knowledge-medium/pr-preview/pr-1962/src/bootstrap/initialLayout.js\":\"94671d55c1339278\",\"/knowledge-medium/pr-preview/pr-1962/src/bootstrap/openWorkspaceData.js\":\"f9e9705d804c6d05\",\"/knowledge-medium/pr-preview/pr-1962/src/bootstrap/resolveWorkspace.js\":\"edc34f0212a3207f\",\"/knowledge-medium/pr-preview/pr-1962/src/bootstrap/workspaceBootstrap.js\":\"120b0930bbaa873d\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockComponent.js\":\"7dda0c207b1e300f\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockCrumbs.js\":\"2df6ae98ac5af5dd\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockEditor.js\":\"156ef43e99e7ff5a\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockLoadingPlaceholder.js\":\"bd26ff8da560bc86\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockProperties.js\":\"4f25a381f211caa9\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockSearchPicker.js\":\"b822b0bb347789ae\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ConfirmBulkDeleteDialog.js\":\"4589abdc23b1b07c\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ConsentDialog.js\":\"374ace4aabc52efd\",\"/knowledge-medium/pr-preview/pr-1962/src/components/DividerHandle.js\":\"1114e0f08fcbfa68\",\"/knowledge-medium/pr-preview/pr-1962/src/components/DraftEditor.js\":\"dfe7dede3d388216\",\"/knowledge-medium/pr-preview/pr-1962/src/components/GutterPill.js\":\"ebcd6d384c4e899b\",\"/knowledge-medium/pr-preview/pr-1962/src/components/Header.js\":\"1095b72e280e3eac\",\"/knowledge-medium/pr-preview/pr-1962/src/components/LazyBlockComponent.js\":\"552993a5bc78763a\",\"/knowledge-medium/pr-preview/pr-1962/src/components/Login.js\":\"871b0dbb26e49401\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ZoomableSurface.js\":\"8d2b10631c096a89\",\"/knowledge-medium/pr-preview/pr-1962/src/components/editModeKeepalive.js\":\"18da473e8d23b088\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyDisplay/PropertyDisplayScope.js\":\"993d1aad30f6ed5a\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"b1df9ab41416c0ba\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/RefPropertyEditor.js\":\"e58d49bc192ed650\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/RefTargetTypePicker.js\":\"5a584a4050d24273\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/SelectPropertyEditor.js\":\"6b550bb6ed8b9c09\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/TypesPropertyEditor.js\":\"d59b7bfad0d6fc92\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/defaults.js\":\"9013f4add43e5615\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/kernelValuePresets.js\":\"44a7db74ad2dac91\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/selectablePresets.js\":\"8dd1d8ef1214d49a\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/typesPropertyUi.js\":\"4461fcd745bcfee7\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/AddPropertyForm.js\":\"5837ce231061cba3\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/PropertyPicker.js\":\"00c4c6fc4a39125c\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/PropertyRow.js\":\"89f494d470804eb3\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/Rows.js\":\"17c8ed27e58df8c5\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/actions.js\":\"4f6e1a09164b7a2d\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/declarationOnly.js\":\"223ec5aa7a4af457\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/layout.js\":\"20f252a36eeab404\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/model.js\":\"5c03e36f06e6cb7c\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/shapeUi.js\":\"9bb4a7d5fd4b01b5\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/shapes.js\":\"3844d7c909e2976a\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/usePropertyEditingActivation.js\":\"de7137c5d4c6b16a\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/visibility.js\":\"35cc8dd312f7f6ac\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanelSections.js\":\"ed562256cdd67269\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/BlockEmbed.js\":\"7f4a8bd3b06ebc43\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/BlockLink.js\":\"81ba80baf8c3d756\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/BlockRef.js\":\"8979e8b298f130f9\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/CompactReferenceLink.js\":\"cf8c4614bbe7f0b0\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/ReferenceLink.js\":\"0a09105bff61ecfd\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/cycleGuard.js\":\"80d6ff6cad5b59bf\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/cycleGuardContext.js\":\"a71c79b1e55a0013\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/linkInteraction.js\":\"dedf270c2dc30958\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/referenceLayout.js\":\"6e3e44d39410dccc\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/useBlockRefAncestors.js\":\"d7da2b357c62278e\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/BlockGutter.js\":\"12a2589d3952bf86\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/BlockInfoDialog.js\":\"7ccabd8c78865eb4\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/BlockReadText.js\":\"34ef35ee3c62ef5b\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/BlockTypeBlockRenderer.js\":\"b2195d7ec93fa5c4\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/BulletHoverCard.js\":\"026a1510d7151dce\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/CodeMirrorContentRenderer.js\":\"b2cc45ed4251a750\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"ed80975070cd4286\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/ColumnResizeHandles.js\":\"919370a2734e7870\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"323b578d0b4f384f\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/DefaultBlockRenderer.js\":\"c37db70f8af143ad\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/LayoutRenderer.js\":\"80149c5d31f77782\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/MarkdownContentRenderer.js\":\"5414b435a309cfc8\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/MissingDataRenderer.js\":\"1b1138be94934e88\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/PanelRenderer.js\":\"0991bef04bfc5483\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/PropertySchemaBlockRenderer.js\":\"27b135d0653b4965\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/TopLevelRenderer.js\":\"577d62d63c5be249\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/blockGutterMode.js\":\"fe2d3f502ecfa2e4\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/blockTitleText.js\":\"ba204d9085bf149b\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/layoutRootContext.js\":\"93b271b036285b3e\",\"/knowledge-medium/pr-preview/pr-1962/src/components/typeChip/TypeChip.js\":\"af2468d00aa1c2cf\",\"/knowledge-medium/pr-preview/pr-1962/src/components/typeChip/chipStyle.js\":\"483da40821408589\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/anchored-floating.js\":\"b7b9ce298976d22a\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/button.js\":\"8bcfe9a91d57cdd4\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/card.js\":\"49c69ad859117a5b\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/checkbox.js\":\"6630e05e38f73a2e\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/collapsible.js\":\"ff69c5db156e2618\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/command.js\":\"b5d5f0a9fab8e5eb\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/context-menu.js\":\"d245c74d8b4d8f0a\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/dialog.js\":\"17f393b0688763d9\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/dropdown-menu.js\":\"2ffed6a2b5e5726c\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/floating-listbox.js\":\"a24b82dce7dc4489\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/index.js\":\"68aabd841bbfb96c\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/input.js\":\"30b93e64fcb9ec62\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/kbd.js\":\"cfea4f983be55b14\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/label.js\":\"dd487be253c6512a\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/textarea.js\":\"f81513ebce2e4d15\",\"/knowledge-medium/pr-preview/pr-1962/src/components/useEditModeYieldKeepalive.js\":\"0577daade3021a04\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/BootFallback.js\":\"e61c42ab360e2df9\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/FocusedRowLazyMount.js\":\"3b8e72bae91e25d9\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/LazyViewportMount.js\":\"3cd0b2df899c993d\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/LocalDbCorruptionFallback.js\":\"677ca14eaf2c4b76\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/error.js\":\"0778b36432579301\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/lazyMountRegistry.js\":\"6a5d9a4c6d5be9a1\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/suspense.js\":\"5d483a8d466e90d9\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/CreateWorkspaceDialog.js\":\"63e288c1d73cb094\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/PendingInvitations.js\":\"86a8f70e6e38db6d\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/SyncProgress.js\":\"130de4f2cfdcacb0\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/UnlockProgress.js\":\"f848c5e00edc5b3a\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/WorkspaceKeyGate.js\":\"b9d8294ef6903ebe\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/WorkspaceSettingsDialog.js\":\"036b6a3362d746e2\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/WorkspaceSwitcher.js\":\"771e37cbdc2a3a8b\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/WorkspaceSyncGate.js\":\"12044bc44a6e6cdf\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/ConversionFlow.js\":\"5238fb637063552c\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/ConversionFlowHost.js\":\"37f0767ae8f0fe3a\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/EncryptionSection.js\":\"f7bdda1300210a90\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/attachmentPrompts.js\":\"5f6de3dad9729743\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/bundleFolderPrompts.js\":\"e4da80e9e67e97a8\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/conversionFlowDeps.js\":\"8a9d9244cc1b801e\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/conversionFlowStore.js\":\"6ee9c8de4a670477\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/flowUi.js\":\"a8d8ed5da3943a13\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/useConversionRun.js\":\"b05b6aace9306111\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/keyUi.js\":\"bc6f1da9d9991777\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/useCloseOnKeyLoss.js\":\"cef4e91e2245be72\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/useCloseOnServerE2ee.js\":\"dff4a1f03c8010f0\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/workspaceUnlocked.js\":\"ce9915788ff30135\",\"/knowledge-medium/pr-preview/pr-1962/src/context/backgroundSubtree.js\":\"bfc129ea3ee0d38c\",\"/knowledge-medium/pr-preview/pr-1962/src/context/block.js\":\"bddd5579b30e60d1\",\"/knowledge-medium/pr-preview/pr-1962/src/context/layoutWsContext.js\":\"55b50e17eb6da21a\",\"/knowledge-medium/pr-preview/pr-1962/src/context/propertyDisplay.js\":\"6bae6d2fde2ab8f0\",\"/knowledge-medium/pr-preview/pr-1962/src/context/repo.js\":\"c9a9366c1443e4a1\",\"/knowledge-medium/pr-preview/pr-1962/src/data/aliasClaim.js\":\"e3b8ba00e4f549d7\",\"/knowledge-medium/pr-preview/pr-1962/src/data/aliasSeatNamespace.js\":\"bc7f9602ec069aa0\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/blockData.js\":\"6d966c3bed235717\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/blockType.js\":\"0b68ddaa24c34017\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/changeScope.js\":\"919f0773d3c3e375\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/codecs.js\":\"34a3a81a6e592510\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/derivedData.js\":\"24afb1e0ce72fea1\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/errors.js\":\"f3e941d6caa8c5ea\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/events.js\":\"c4ae611513136627\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/handle.js\":\"a8745108ebedb433\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/index.js\":\"c291bb61d9d03b16\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/mutator.js\":\"69341875431b772c\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/processor.js\":\"d7cdb8c89a04943c\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/propertySchema.js\":\"33c93506dd4036f5\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/query.js\":\"0b7949b2a4256096\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/sameTxProcessor.js\":\"c2b76846a2da2d8b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/schema.js\":\"a8745108ebedb433\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/tx.js\":\"a8745108ebedb433\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/typedBlockQuery.js\":\"5aabead4fea13579\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/user.js\":\"aa80e2561ce9d2fc\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/valuePresetCore.js\":\"71495f624a2e2c60\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/valuePresets.js\":\"519393591abf7494\",\"/knowledge-medium/pr-preview/pr-1962/src/data/attachmentCleanerIOVerb.js\":\"2f0552064b80506a\",\"/knowledge-medium/pr-preview/pr-1962/src/data/block.js\":\"4575dfabd0ef45e4\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockCache.js\":\"3f1b5d8915e4151d\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockId.js\":\"10b5327d525b83e7\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockLiveness.js\":\"6d9ecdb9ec473f42\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockMerge.js\":\"048d51371ec24113\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockSchema.js\":\"fb5c7e8c2145e0c6\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockTypeLookup.js\":\"2eddfdfa840896d5\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockTypes.js\":\"018e70e57a642ff8\",\"/knowledge-medium/pr-preview/pr-1962/src/data/childrenView.js\":\"7a89de74a9602133\",\"/knowledge-medium/pr-preview/pr-1962/src/data/clientContext.js\":\"2d28628591514986\",\"/knowledge-medium/pr-preview/pr-1962/src/data/dbFileSiblings.js\":\"8b75f3b0628e7cd4\",\"/knowledge-medium/pr-preview/pr-1962/src/data/definitionSeeds.js\":\"148d5d4295042a59\",\"/knowledge-medium/pr-preview/pr-1962/src/data/derivedIds.js\":\"4cfbd3b3dc2b6992\",\"/knowledge-medium/pr-preview/pr-1962/src/data/drawnSubtree.js\":\"116a1771b1718b3b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/facetBridge.js\":\"c2c8f297b11142a6\",\"/knowledge-medium/pr-preview/pr-1962/src/data/facets.js\":\"a988c37bd9a97af7\",\"/knowledge-medium/pr-preview/pr-1962/src/data/globalState.js\":\"53e349be399883c4\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/aliasClaimRederiveProcessor.js\":\"3edfbebf1fbabdec\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/ancestorBatch.js\":\"d0587a4094c58433\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/blockTypeTypeifyProcessor.js\":\"600051e76853f255\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/clientSchema.js\":\"41331179e0edea60\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/commitPipeline.js\":\"d0b4a02c5e042123\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/devAssertions.js\":\"0b5bf1a6d442d434\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/firstSync.js\":\"0ed16e93a0441ce4\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/freshInitialLoad.js\":\"fda94cb5acbdc711\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/graphBackfillClaim.js\":\"df6a4cbbddb4f28b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/handleStore.js\":\"fdc241032e97982c\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/idleMarkerJobs.js\":\"caf4486eb790048f\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/initialDownload.js\":\"4ea2f6e54edfc29f\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/initializeClientDatabase.js\":\"ef976fbf7c720ea9\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/jsonCanonical.js\":\"aaa9739986ec6246\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/kernelInvalidation.js\":\"ddf6467624143ab6\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/kernelProcessors.js\":\"0afe6db8d01b1967\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/kernelQueries.js\":\"85e288d10337c980\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/mergeTypeMembershipProcessor.js\":\"83aa0b2717544441\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/normalizeReferencesProcessor.js\":\"c9db0ea9a1bd1321\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/poolInstrumentation.js\":\"0e8a472d68d4a8bd\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/processorRunner.js\":\"3b2a8f9c52cbf6d3\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyCellBackfill.js\":\"faee03f550246491\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyChildMint.js\":\"7731cfb6e158f919\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyChildrenProcessor.js\":\"504f5a80db2acc92\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyDefinitionChangeProcessor.js\":\"faf627b57ba902a2\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyDefinitionSynthesis.js\":\"7f39f3841375e615\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyKeyScan.js\":\"210b5f97029cb70b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertySchemaResolution.js\":\"99dc4f9696578bfc\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyValueEdits.js\":\"dcc8a88d0a3015d9\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/raiseProtocol.js\":\"8a153b434def4b83\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/readBatch.js\":\"f9b1bdebcb4c56d1\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/readerCatchUp.js\":\"2c1c1b41d1012711\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/refProjection.js\":\"14aaab419f111c14\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/referenceTargetLookups.js\":\"d9bf54a9683cf87b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/referenceTargetProcessor.js\":\"fe41972d18459621\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/replayMerge.js\":\"32a139a52613f3b5\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/sqlBinds.js\":\"5f6b064dfe516925\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"16f4480a288bb9a1\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/arrivalProcessors.js\":\"6242786002e2c22e\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/invalidate.js\":\"734067ade26bd319\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/materialize.js\":\"1df3d35b247da289\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/observer.js\":\"d378c77dfd727095\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/reconcile.js\":\"b8fb92b0387003d8\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/timingMetrics.js\":\"8f8c9e9706a31483\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/treeQueries.js\":\"13f75aa981606dcf\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/txEngine.js\":\"f77611c4831707e4\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/txSnapshots.js\":\"caba1a7c84672af9\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/typedBlockQuery.js\":\"aeb54b1403d98967\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/undoManager.js\":\"bf57c92e833ab9b6\",\"/knowledge-medium/pr-preview/pr-1962/src/data/invalidation.js\":\"38fc9400ada8c9f6\",\"/knowledge-medium/pr-preview/pr-1962/src/data/kernelDataExtension.js\":\"044972401af95a9d\",\"/knowledge-medium/pr-preview/pr-1962/src/data/kernelPage.js\":\"3a8f0cf94d97154f\",\"/knowledge-medium/pr-preview/pr-1962/src/data/kernelValuePresetCores.js\":\"e2e34d2b183e31f2\",\"/knowledge-medium/pr-preview/pr-1962/src/data/localDbCorruptionSignal.js\":\"31687c517790c0cd\",\"/knowledge-medium/pr-preview/pr-1962/src/data/localDbStorage.js\":\"f300a93aef10df70\",\"/knowledge-medium/pr-preview/pr-1962/src/data/localDbVfs.js\":\"51ec1480f42545f0\",\"/knowledge-medium/pr-preview/pr-1962/src/data/localSchema.js\":\"4c53ebc4d5caa0bf\",\"/knowledge-medium/pr-preview/pr-1962/src/data/maintenance.js\":\"2681df285a91b335\",\"/knowledge-medium/pr-preview/pr-1962/src/data/mergeProperties.js\":\"2fec82a5cbf66f9f\",\"/knowledge-medium/pr-preview/pr-1962/src/data/metricsConsoleHook.js\":\"2f4d831eb54b6987\",\"/knowledge-medium/pr-preview/pr-1962/src/data/migrationsPage.js\":\"ed67ab7730d35daa\",\"/knowledge-medium/pr-preview/pr-1962/src/data/mutators.js\":\"dc56323db5d03b99\",\"/knowledge-medium/pr-preview/pr-1962/src/data/orderKey.js\":\"1c3ab45db77b47fa\",\"/knowledge-medium/pr-preview/pr-1962/src/data/orderKeyPlacement.js\":\"c5b2a31e9a9941ad\",\"/knowledge-medium/pr-preview/pr-1962/src/data/outlineSurface.js\":\"a4a8884d04d52ab4\",\"/knowledge-medium/pr-preview/pr-1962/src/data/pendingEditorContent.js\":\"24b13b792ebefb5f\",\"/knowledge-medium/pr-preview/pr-1962/src/data/pendingUploadsSql.js\":\"e22bf0fdbd4126f3\",\"/knowledge-medium/pr-preview/pr-1962/src/data/pluginStateExtensions.js\":\"7cf57e905ff8e6d0\",\"/knowledge-medium/pr-preview/pr-1962/src/data/powerSyncLogger.js\":\"6f7749639c9239ac\",\"/knowledge-medium/pr-preview/pr-1962/src/data/projectorRuntime.js\":\"3ee432e89fc75a51\",\"/knowledge-medium/pr-preview/pr-1962/src/data/properties.js\":\"ab80e5eef0cc1bf5\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertiesPage.js\":\"4bdafeed5620f54e\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyChildren.js\":\"55741ca70861a537\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyDefinitionFanout.js\":\"cf0d475807ddbdb2\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyDefinitionMetadata.js\":\"9419951705b5ad7d\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyDefinitionRegistry.js\":\"d15729101d5ecba1\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyDisplayMode.js\":\"04f152fed8342e94\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyRowCreation.js\":\"2fef14e6ec439bd9\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertySchemaCreation.js\":\"26e047e9d6b9c0ab\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertySeeds.js\":\"ed0e10db3f3a80cc\",\"/knowledge-medium/pr-preview/pr-1962/src/data/recentsPage.js\":\"7319233bdb0ca059\",\"/knowledge-medium/pr-preview/pr-1962/src/data/refTargetComparableProperty.js\":\"5707c4db6b149662\",\"/knowledge-medium/pr-preview/pr-1962/src/data/referenceBlock.js\":\"b625de6ac2d36c76\",\"/knowledge-medium/pr-preview/pr-1962/src/data/rejectedUploads.js\":\"c6c0c041b6b24a05\",\"/knowledge-medium/pr-preview/pr-1962/src/data/releasePowerSyncConnection.js\":\"61c1aea263f82317\",\"/knowledge-medium/pr-preview/pr-1962/src/data/repo.js\":\"d9a2ed909b7ded37\",\"/knowledge-medium/pr-preview/pr-1962/src/data/repoProvider.js\":\"351551650b9e81d5\",\"/knowledge-medium/pr-preview/pr-1962/src/data/rowProperty.js\":\"aa4911fb7788d2f4\",\"/knowledge-medium/pr-preview/pr-1962/src/data/searchFilter.js\":\"70f88b61cf8379e3\",\"/knowledge-medium/pr-preview/pr-1962/src/data/seedIdentityLedger.js\":\"7539901da0bccd5d\",\"/knowledge-medium/pr-preview/pr-1962/src/data/stateBlocks.js\":\"c4b3213c9371983d\",\"/knowledge-medium/pr-preview/pr-1962/src/data/structuralEditPolicy.js\":\"bbcbf4751dd6d667\",\"/knowledge-medium/pr-preview/pr-1962/src/data/structuralInsert.js\":\"871410dab081999f\",\"/knowledge-medium/pr-preview/pr-1962/src/data/subtreeDelete.js\":\"292bff2ae119a469\",\"/knowledge-medium/pr-preview/pr-1962/src/data/syncStreamLock.js\":\"0bceca242a9e5d57\",\"/knowledge-medium/pr-preview/pr-1962/src/data/syncedTableSqlRecognizer.js\":\"d8e35b4947a3bdf4\",\"/knowledge-medium/pr-preview/pr-1962/src/data/syncedTableWriteGuard.js\":\"402a1a231fa2fec7\",\"/knowledge-medium/pr-preview/pr-1962/src/data/targets.js\":\"29405aeb97ce9cbc\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeColors.js\":\"3c8797432259ac55\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeDefinitionMetadata.js\":\"968a8e668629720a\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeDefinitionRegistry.js\":\"ef7205266d857656\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeExtraction.js\":\"5cf983d81f04769d\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeInitialValues.js\":\"b3a574cc7e337afb\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typePropertyGroups.js\":\"7cb513562f05e57b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeSeeds.js\":\"dfa769417c9a5924\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeTagger.js\":\"2a23546a068f608b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typedRecords.js\":\"ab331fa636517564\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typesPage.js\":\"3ed9380b5c8fcb37\",\"/knowledge-medium/pr-preview/pr-1962/src/data/userPrefs.js\":\"e6b27d591bbadfb1\",\"/knowledge-medium/pr-preview/pr-1962/src/data/userSchemasService.js\":\"a91ab04ca96ee418\",\"/knowledge-medium/pr-preview/pr-1962/src/data/userTypesService.js\":\"0e62fa70895d8bb0\",\"/knowledge-medium/pr-preview/pr-1962/src/data/valuePresetRegistry.js\":\"3403997fb5a7ae4d\",\"/knowledge-medium/pr-preview/pr-1962/src/data/visibleChildren.js\":\"728282b706da761b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/workspaceConversion.js\":\"446d4d91dff1cba7\",\"/knowledge-medium/pr-preview/pr-1962/src/data/workspaceFirstSync.js\":\"21ac614aac1c0899\",\"/knowledge-medium/pr-preview/pr-1962/src/data/workspaceIdNamespace.js\":\"b88ec010f00ae249\",\"/knowledge-medium/pr-preview/pr-1962/src/data/workspaceSchema.js\":\"1ad1fcaad81c9e9d\",\"/knowledge-medium/pr-preview/pr-1962/src/data/workspaces.js\":\"b79d7454fec0027b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/writeAheadLog.js\":\"7dc5c4a28495f7df\",\"/knowledge-medium/pr-preview/pr-1962/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/BlockPasteShellDecorator.js\":\"de2cd205eb5c09ae\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/atTrigger.js\":\"bf66fc55bc68e6a7\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/autocomplete.js\":\"db7c52b23ef07126\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/codeMirrorExtensions.js\":\"d14def931819e15e\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/contentFlush.js\":\"d8ad976544cd807d\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/defaultInteractions.js\":\"e3d42869127a6ee3\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/editSettleSignal.js\":\"c3d2a8a71959d2cc\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/insertImage.js\":\"c3bab2184d435376\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/referenceCompletionRange.js\":\"bc5ec72d3f84ad0f\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/referenceTargetTypes.js\":\"0468c59137f5e9eb\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/syntaxContext.js\":\"5ee3cfa4df97f929\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/triggerMatch.js\":\"9014762b8b933984\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/AppRuntimeProvider.js\":\"9a28cc11e473e443\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/BlockFocusShellDecorator.js\":\"555199b696c22b8a\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/ExtensionRenderBoundary.js\":\"53ce6e3d19ac0698\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/PanelContentRecovery.js\":\"3eacaf6166522913\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/apiCatalog.js\":\"4833c9c54a3ba55b\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/appRuntimeController.js\":\"5354f9ad119ed941\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/approveExtensionHere.js\":\"f435b4db1838240e\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/armedCutAppMount.js\":\"45edff5545dc544a\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/batchableKeyedStore.js\":\"59b234dc69ccaf39\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/blockInteraction.js\":\"a4802902cba05094\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/blockSelectionAction.js\":\"28ba155d0b98d11b\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/buildApprovalRecord.js\":\"d2de412e22bbcb9f\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/compileExtensionModule.js\":\"a7ff97e8962557c1\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/compiledModuleCache.js\":\"70d89ed8641d69a6\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/confirmExtensionApproval.js\":\"d7503aea18a3fa1a\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/continuousGestures.js\":\"a115202161ae8f80\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/core.js\":\"068f4211ed750ba2\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/defaultRenderers.js\":\"1ccb2592ddbeef70\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/definitionFanoutAppMount.js\":\"a8e26bd8b508ab22\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/dialogAppMount.js\":\"5a0172aa4a57609a\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/dynamicExtensionSeeds.js\":\"54dff7dd795a2270\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/dynamicExtensions.js\":\"fce5ed49b847e020\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/exampleExtensions.js\":\"2a3c64c3e2e539f5\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionApprovalStatus.js\":\"d47c6189c096a3fa\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionImportPolicy.js\":\"3cf2449a402cb28c\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionLoadErrorToast.js\":\"459027960e3be07c\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionLoadErrors.js\":\"10070bac42b68487\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionLookup.js\":\"fc98f322dfc08b8c\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionToggles.js\":\"a33c034dfbbe858c\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionUtilitiesCss.js\":\"d1dbbc8c8384926e\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/kernelPageDeletionGuard.js\":\"4dd233a63cd230fd\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/liveRuntime.js\":\"6cf4c05d1f87e047\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/normalizeExtensionSource.js\":\"15ae5bd5e05c5853\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/openExtensionsSettings.js\":\"c9c7b118bd46c538\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/overridesCache.js\":\"72ab8e093bf2ed11\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/pluginIds.js\":\"5b85159a7eec8d75\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/processorRejectionToast.js\":\"49a0f8b7207555f4\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/runtimeActions.js\":\"df73a02f572a3986\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/runtimeContext.js\":\"55f23b6c62f540bd\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/staticAppExtensions.js\":\"ce8c86c454ced6ae\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/staticDataExtensions.js\":\"1c96d39019c4d1e1\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/toastAppMount.js\":\"f200c773ab80581b\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/transpileExtension.js\":\"5df6cec983b272b1\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/useOverrides.js\":\"aec419b97835459a\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/useShortcutSurfaceActivations.js\":\"80a66961de68468c\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/discoverToggleTree.js\":\"6a029adbf1f98158\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/facet.js\":\"a96c30095a468552\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/resolveAppRuntime.js\":\"5cabf6ebf91591ed\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/runtimeEvents.js\":\"3e113a222a55fc74\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/togglable.js\":\"f69d8f0da705c200\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/variantFacet.js\":\"7ab5d4046ddbf803\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/verbFacet.js\":\"58ff59a1ffadd87e\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/block.js\":\"dc7cf63c734a6d14\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/focusedChild.js\":\"119f840033fa9bf7\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/propertySchemas.js\":\"8d06568837d12003\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/typeRegistry.js\":\"ae6cb36c560358cc\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useAncestorCrumbs.js\":\"27c745453dcaada4\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useAutocompleteListbox.js\":\"10c3c02b3549fe6f\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useDebouncedSearch.js\":\"61b64bab801bf9cf\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useDebouncedValue.js\":\"d27a9365c8157315\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useFacetValue.js\":\"9063222a8ab1ebaa\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useIsFocalRender.js\":\"7439ecd8eb19623f\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useIsReadOnly.js\":\"ba081cc1c1d13c30\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useMaterializeBacklog.js\":\"618b8889753e0979\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useMinuteClock.js\":\"8399228e45b05fc6\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/usePanelLayoutProjection.js\":\"1fe42c9b3b73ff9f\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/usePendingInvitations.js\":\"29642008a744f2a1\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useRendererRegistry.js\":\"d5ab37571ddb91dd\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useRetainedFieldRows.js\":\"43a7197263bb280c\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useWorkspaces.js\":\"63093f91b5653306\",\"/knowledge-medium/pr-preview/pr-1962/src/lib/utils.js\":\"180b41f0eda6195f\",\"/knowledge-medium/pr-preview/pr-1962/src/main.js\":\"84314362f2a3b56f\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/MarkdownImage.js\":\"0a48ba33dc1518f6\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/blockSeparators.js\":\"92282e5abae2c982\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/context.js\":\"be2c5cae058b2287\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/defaultMarkdownExtension.js\":\"b523af4239959b5b\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/extensions.js\":\"76dbb363e3c8c4b8\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/renderMarkdownHtml.js\":\"9e4701f744c60fb0\",\"/knowledge-medium/pr-preview/pr-1962/src/minimal-editor.js\":\"5985a9e396694cba\",\"/knowledge-medium/pr-preview/pr-1962/src/paste/armedCut.js\":\"bbd939b688481c15\",\"/knowledge-medium/pr-preview/pr-1962/src/paste/captureMediaVerb.js\":\"f24fa6cfb6889b8d\",\"/knowledge-medium/pr-preview/pr-1962/src/paste/clipboard.js\":\"da7490399a5bad81\",\"/knowledge-medium/pr-preview/pr-1962/src/paste/decision.js\":\"3e8a72b0fc72fa7e\",\"/knowledge-medium/pr-preview/pr-1962/src/paste/operations.js\":\"9f043164bcf8962b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/account-header/AccountHeaderItem.js\":\"c607a6f6b9f35a14\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/account-header/index.js\":\"a4ba0bdb737d02e2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"abbbffb0837c42f7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/askAgent.js\":\"d3cc146a320eb466\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/askedStore.js\":\"f4c33598ef05cf01\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"e02ec4f2f4e3e8ec\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/chipState.js\":\"594c3c50b014437a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/dataExtension.js\":\"c7027fe4c6493db4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/index.js\":\"74f470aa93672b1c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"f16ba9a21929150f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/retryAgent.js\":\"36c6436a5bc008fa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/schema.js\":\"2564c3b41ca68452\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/AgentTokensDialog.js\":\"38fe29d3790c5c9e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/BridgePairingDialog.js\":\"baa2faabae3937e8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/addMedia.js\":\"73ce35897b916a2c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/backlinks.js\":\"ca14044d0f7c82af\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/block.js\":\"1aa5aa43944b5b5e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/context.js\":\"dc90fda1507b8d5c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/displayIds.js\":\"e432beb625b552be\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/index.js\":\"b26a7f97653dab6f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/outline.js\":\"c03f2e8de0664dca\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/properties.js\":\"5e268b663e6b48e0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/refs.js\":\"13c2fdf09b7a659f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"a5410a2f1dade7e3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/search.js\":\"5380298d09fa3a72\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/shared.js\":\"772abf7defb68931\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"42725617fe7a9b51\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/text.js\":\"f34d9d0017dcdfc8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentWrites.js\":\"f92b5fe42cab31b1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/authoringCatalog.js\":\"b9586c982d4e0cf8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/blockRefTargets.js\":\"19faa12363d35b01\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/bridge.js\":\"3ad775ef95dfdb18\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/bridgeLoop.js\":\"f9f927f2268330d9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/changeHistory.js\":\"f380456dfad99879\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/commands.js\":\"1b7f53ab75fd753c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/commentsCommands.js\":\"4a1f16be278f8ebd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/dataExtension.js\":\"d99a9e2f7b900464\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/dataModelGuide.js\":\"3f212b615fb111ee\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/dayPropertyInputs.js\":\"858c89c7bdb83598\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/describeRuntime.js\":\"6ff0e12406e58354\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/extensionLint.js\":\"2bca70b0f2316d86\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/grainAudit.js\":\"1b2ec708cd1c410f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/healthCommand.js\":\"5710fde8064ffd0e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/index.js\":\"0171bb2faf0fd28f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/presetIdentity.js\":\"18b5f17dce38ad78\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"2dc2e9f64674ec45\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/readMedia.js\":\"91cac3c094f455f6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/schema.js\":\"d927aebdc3de6cce\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/serialization.js\":\"f90c916b379cb6ca\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/targets.js\":\"41e2bd8291bc82d6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/tokens.js\":\"f6fbfcc6444b12aa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/watchEvents.js\":\"d614e5464909bce7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/workspaceGuard.js\":\"504e79c58a5844f3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/writeCommands.js\":\"de7f0d9718d289e0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/AliasCollisionToast.js\":\"fd8b9a31f9491137\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/DuplicateNameBanner.js\":\"e2b05d529526ed70\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/collisionMerge.js\":\"698aeed163215c5d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/dataExtension.js\":\"ff0247959d9ad39a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/index.js\":\"7e85851b4291ad2f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/mergeCollisionAction.js\":\"2126fc255078f70e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/pageStyling.js\":\"72cf0335e934ef55\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/rejectionToast.js\":\"263a910b0cde868d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/syncProcessor.js\":\"50ec4dc4352b41d1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/actions.js\":\"e0c81a6cd1c8e9b6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/addComment.js\":\"5d7b518726c73ab4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/anchor.js\":\"3525d97a57c785fe\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/anchorState.js\":\"56cdb063e4c86679\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/commentCard.js\":\"d631f25d9ea52730\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/commentLinks.js\":\"166f113a491cd571\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/commentMoveActions.js\":\"921bc88d9a9e36c5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/commentTargetPicker.js\":\"b9d5bffd58e908a7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/confirmThreadDeletion.js\":\"c9806c840e8b319b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/container.js\":\"c186e1bfbf0f0d59\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/dataExtension.js\":\"3ec4a614d11ece65\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/deleteComment.js\":\"1de1266f0f405593\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/highlights.js\":\"47819d374ad393d1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/index.js\":\"b1e8238c717db8aa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/linkedCommentsPill.js\":\"28e8a4a909badde7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/margin.js\":\"fede696f37f5dce3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/marginAnchorLinks.js\":\"e60ef56bfb91a84a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/marginSchema.js\":\"be888ac3e748693a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/newComment.js\":\"bf32b27b7887a4c3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/placement.js\":\"113262b612b220ae\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/queries.js\":\"1c37de1200195ef2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/quotePosition.js\":\"5467358bfaa58083\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/quotedIn.js\":\"a617b4837ad782f6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/quotedRange.js\":\"dcea6ec3a6a81ee4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/rangeRefs.js\":\"bb376649723b1a1a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/readHighlights.js\":\"a33ce8ada25bf6aa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/readSelection.js\":\"7827e66eae2aa0c0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/readSelectionUi.js\":\"993208cb1e644bd1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/reanchor.js\":\"a4e566005923e490\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/schema.js\":\"885caea4f57a8ef5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/scope.js\":\"aff726e59e6dca3a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/scopeThreads.js\":\"24baba9da5f58ea2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/splitRetarget.js\":\"6109f77d491e79bd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/suggestionCard.js\":\"e4cd389703305b1c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/suggestions.js\":\"7997fe433463c94b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/summaries.js\":\"c86eed98cccfad2d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/summaryBatch.js\":\"4f7a90201b786505\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/surface.js\":\"de3a9c7aedae06e9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/threadNavigation.js\":\"0ede197d8ef07c93\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/threads.js\":\"1246db3d7d33a6af\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/ui.js\":\"2158bb2189b5d0a7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/uiStore.js\":\"5e6cb95a6dcf0c47\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/app-intents/appIntents.js\":\"6554b58b42ab0745\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/app-intents/confirmSharedContent.js\":\"43f9a10250cfc7bd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/app-intents/index.js\":\"97a27c0e1ba63bb6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/app-update-prompt/index.js\":\"071c92a0b378e281\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/app-update-prompt/status.js\":\"9b7f0988c0616ea1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"75bc337060db3262\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/MediaBlockRenderer.js\":\"867c957f44ec9db3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/MediaDownLaneReplicator.js\":\"ca3df51df9ac00e3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/MediaUploadReconciler.js\":\"28ac0162692e8099\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/assetDownLane.js\":\"3f1b6587bba2c4b4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/assetResolver.js\":\"3f186f7832abc81c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/assetUpload.js\":\"bd9a8bad59205a94\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/attachmentCleanerIO.js\":\"732a9000ae482eeb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/supabaseAuditIO.js\":\"a9c90883a3132911\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/blobStore.js\":\"9f0592825db9bf57\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/browserMedia.js\":\"c300c719db7a6ed1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/byteStore.js\":\"4e0ce2ff7ff2de55\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/cleanerIO.js\":\"d1e2b99f430d03a7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/cleanupAttachments.js\":\"9887e3c9fff416c3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/dataExtension.js\":\"387a247c3288f81f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/downLane.js\":\"ac350cf734c577bc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/index.js\":\"59daf4b3208dc915\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/insertImageContribution.js\":\"b0e5864b572d77ef\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/laneArming.js\":\"c00fad4f1bb3f1ec\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/laneLock.js\":\"350ca37f43a40a57\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/mediaBlock.js\":\"a794625311215232\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/mediaCapture.js\":\"fc27a0435b8d7684\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/mediaLanes.js\":\"7da2894d746f5c96\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/mediaViewers.js\":\"c3e18b3fdf2f106b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/mediaViewersFacet.js\":\"503f147d094af65c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/pasteCapture.js\":\"bd6b7861aceebe38\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/resolver.js\":\"7b18ba0363077d5b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/retryUploadsAction.js\":\"01c20f3c70fa6a64\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/storagePaths.js\":\"bc92b0892503b5e8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/uploadDrain.js\":\"1af2e0bd69778819\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/uploadLaneStatus.js\":\"7e4146b096998fe5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/uploadReconcile.js\":\"369d7582ef665d52\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/uploadRecovery.js\":\"328c1154fda5d5c6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/uploadStore.js\":\"d0128fbc63a74405\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/useAssetObjectUrl.js\":\"42d37b4fa764c759\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"d714a432a14092c9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks-view/BacklinksViewSection.js\":\"af66f9f8af6b0a8c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks-view/facet.js\":\"83f7b19d3f7bd871\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks-view/index.js\":\"81b64fecf7473b08\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks-view/prop.js\":\"35ed78c9dc8fe56d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/BacklinkFilters.js\":\"51ee3eede9ccd350\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"be0dfc7b831ef5a3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/BlockEntry.js\":\"33daeffc1a47e8de\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/LinkedReferences.js\":\"4df2c84cd2c52516\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"048df84ddb1bfa4d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/dailyNoteDefaults.js\":\"607d6a3ebba04e39\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/dataExtension.js\":\"fa5f9f671c45ac8d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/edgeExclusions.js\":\"7f0c85da6671b2c9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/filterProperty.js\":\"39b86085e12b1cf1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/index.js\":\"29847101cd392230\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"b0a051544e92de15\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/applies.js\":\"60f62f034feb479f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/countQuery.js\":\"f9b418033a30229e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/expansionStore.js\":\"efda7b3513165eb9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/index.js\":\"f5f956acd35adbaa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"5a87638190f0daf8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/presentationInvalidation.js\":\"de27815424b01fdc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/propertyEditorOverride.js\":\"ce585dcf3e2df1c6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/propertyFilter.js\":\"df001214372513de\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/query.js\":\"19f4b658c75d2041\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/resolveFilter.js\":\"1e7a7619d84589d5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/sourceBatch.js\":\"f6fd4a46b4b38927\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/sources.js\":\"a10a4595f8949837\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/useBacklinks.js\":\"97957470f320f5aa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"759be725e3850704\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/birthday/BirthdayCelebration.js\":\"e345e1798c4fe323\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/birthday/BirthdayOverlay.js\":\"fcc9c945b5bc4396\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/birthday/gate.js\":\"05de72c606702f09\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/birthday/index.js\":\"6dc8293b8daae23b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/birthday/wolfTheme.js\":\"569c48fa167bc7d6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-drag/BlockDragLayer.js\":\"9f481f0cbe5b8868\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-drag/dragController.js\":\"ae8132c6c6d4c192\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-drag/dropTarget.js\":\"3364db5bad0947ed\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-drag/index.js\":\"144e7fca481aedda\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-drag/projection.js\":\"b11bf337fc40d3e3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-info/BlockMetaCard.js\":\"a50e7e2fbd916846\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-info/index.js\":\"4553518d93d74d30\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/AddTagDialog.js\":\"0ba88a6bec408a06\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"3a8d46914ff435aa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/TagNameIssueHint.js\":\"fa4a42b42274adc2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/addTagAction.js\":\"0cb3c95592475ec8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/appendTag.js\":\"107ecfc3de5b5b51\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/config.js\":\"da0dd6aba19b8600\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/dataExtension.js\":\"cb68aed33cf7edb4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/index.js\":\"c9080c769d880c87\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/propertyEditorOverride.js\":\"e65908411672882e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/BreadcrumbList.js\":\"a34e083170067582\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"42650a0ef17344ad\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/Breadcrumbs.js\":\"77c08cb48d1e6ab0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"488d5000eb385418\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"6a09b8fa571f6653\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/index.js\":\"03d92776a77f4095\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"f0f5035ef881f0dc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/CharacterCountItem.js\":\"86cd2d6990142a6a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/ProfilePropertyEditor.js\":\"45a8983d04c8565f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/actions.js\":\"9ddf0e94c94ea350\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/blockType.js\":\"390e35873af011f8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/charCount.js\":\"49715167134e3c0a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/dataExtension.js\":\"4ca6e9f758770699\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/index.js\":\"1da26cd6f8ed972f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/profiles.js\":\"a635c12a8299d87a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/properties.js\":\"3abd89bef88eebff\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/subtree.js\":\"c2f84a565e73bee7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/textCounts.js\":\"eab0c0c69fe091c7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/colemak-keybindings/index.js\":\"e1cb6c2a85d7d118\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/CommandPalette.js\":\"55357c5c4211a27a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/HeaderItem.js\":\"efdd9323f6db75b3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/context.js\":\"413a6bb9d4f5527c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/index.js\":\"70154159268b787b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/selection.js\":\"ba08adf11a85242f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/toggleStore.js\":\"8b78791f3816d9a2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/useCommandPaletteActions.js\":\"4bd2a871b9e6737c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/ContributorBadges.js\":\"95ba9d4c8dfe1c6a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/ProfilePicture.js\":\"8d36f3e2acea2208\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/author.js\":\"230eae29a1cc6378\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/codeMirrorExtensions.js\":\"6eb8ba321fa41f43\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/dataExtension.js\":\"f46a0840c38c050f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/index.js\":\"88435f0c356d2e91\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/mentionAutocomplete.js\":\"27501a1198667b56\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/processor.js\":\"7c28d54aa2ca3761\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/profiles.js\":\"5c341871f36f4563\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/queries.js\":\"9f487a1f4fdc44ac\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/schema.js\":\"22b23fbc019bc93c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/useCommentAuthor.js\":\"fd2af886fbbd417c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"7e9012343b401d5a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/cursor-follows-scroll/followOrigin.js\":\"3148cab74fbb6c54\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/cursor-follows-scroll/index.js\":\"0ccc468c7a4c944c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"d335b3bac9c1342b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"98f5a0dddd767d45\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/CalendarGrid.js\":\"8355896f6029f1a7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DailyNotePicker.js\":\"d1d057e8a23e43cd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"8894399535d308f2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DateNavDecorator.js\":\"02c0c7e8a31956fa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DateScrubOverlay.js\":\"8d1bf46f797af185\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DayPropertyControl.js\":\"32b12d12adc9de15\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DayValueReferenceControl.js\":\"696a6d1d5f35c331\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/HeaderItem.js\":\"4a321a21adb95317\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/ReschedulePicker.js\":\"795d514eb062b52f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/SpreadDatesDialog.js\":\"24d5b6ea98c09f97\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/actions.js\":\"fa84e5daae081657\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/blockDateAdapter.js\":\"4017650aecaca5f6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/calendar.js\":\"0ce9f69e9d3d8e54\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dailyNotes.js\":\"c786008447b0eb03\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dataExtension.js\":\"9973abe50f05297e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dateScrubActions.js\":\"387a97f082e5fb67\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dateScrubGesture.js\":\"d76919f921066d6b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dateScrubGestureActions.js\":\"f52fbe253b6e2305\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dateScrubRecognizer.js\":\"a12defa6428d1e26\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dayProperty.js\":\"65ede731afce0030\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"9492d2b8b0b1b7a3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/deletionGuard.js\":\"80bd188286fdf5aa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dueQuery.js\":\"3939b50f03bd9c16\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/index.js\":\"ebda952f08665aba\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/landing.js\":\"8d2f116ab6f8d81c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/localSchema.js\":\"20b73bb81d2ff294\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/referenceDateAdapter.js\":\"595f4d9926204310\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/rescheduleAction.js\":\"43b8c49f9eeedc6f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/schema.js\":\"3ae211ffb03f3db3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/spreadBlockDates.js\":\"310deb8684a13649\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/spreadDatesAction.js\":\"5b4ddbda449eb861\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/today.js\":\"c746445ebb95a614\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"4c91803937df2954\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"cc6da4b3b6f256e1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/audit.js\":\"4e523af9f645ffd1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/auditAction.js\":\"db3c9a5c8e3314fc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/auditRanges.js\":\"210547ffdb7bc43d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/diagnosticsSource.js\":\"8208425098324868\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/divergenceScan.js\":\"79e2d8f3b2555cf4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/index.js\":\"972af30c77c2b857\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/propertyChildrenChecks.js\":\"b7dbd449676dd5f1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/referencesMirror.js\":\"2b55158fede83904\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/rowJson.js\":\"81bdf177e05a3b6a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/schedule.js\":\"b07bea7dea17d6a5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/store.js\":\"113563c0dc443397\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-maintenance/action.js\":\"29410eabb892cb72\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-maintenance/index.js\":\"071bcada90ba12e8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-maintenance/plugin.js\":\"77eadff0d28b9580\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"2645c84c43b39ec1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/actions.js\":\"e663176bb427de37\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/changeMarker.js\":\"3ea1b0ae45e5cdc3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/diagnostics.js\":\"744a0d566da8f21d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/fileSystemAccess.js\":\"d17c4f0cd01620f2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/filenames.js\":\"43088f5382e6e05d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/index.js\":\"cbd0c06987056ef6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/mirror.js\":\"e3583459fb4dbf2f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/runLock.js\":\"c85e1fd1dc33fcab\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/runtimeHealth.js\":\"7949a17d30158dfb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/schedule.js\":\"cdbef73d228df8d1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/store.js\":\"6f05885e08bf07f5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/default-themes/index.js\":\"9892d745715a02b3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/default-themes/themes.js\":\"1cffa71d01f0fbe3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/diagnostics/facet.js\":\"de967e2335c2f49f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/diagnostics/useDiagnostics.js\":\"e777b900a42ab54b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extension-prompts/dismissals.js\":\"4949c322eba7241f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extension-prompts/index.js\":\"d4c3561d55ad6ee8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extension-prompts/status.js\":\"179382fe21c83bac\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extension-prompts/store.js\":\"2665d3df03f5cf90\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"da631d8172716f66\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/ExtensionsSettings.js\":\"37e4bc5bffe00bc0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/actions.js\":\"1b7be879aeccf42a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/config.js\":\"2b4fa8ac77426d03\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/dataExtension.js\":\"fef8c960cb1b36aa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/effect.js\":\"65e0caf8c3def0ec\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/index.js\":\"994bdb92f626d9f1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/propertyEditorOverride.js\":\"1092d5d72c63f5f2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/useToggleTree.js\":\"b1b9a5d018ad8f31\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extract-type/ExtractTypeDialog.js\":\"f144eabc93e4c524\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"6de92bf8e57549b2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extract-type/PropertyShapePicker.js\":\"376404891044cf9b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extract-type/action.js\":\"98e89cb14cf1a154\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extract-type/index.js\":\"7db47fd57633c8b1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/FindReplaceDialog.js\":\"738aacbad1b31e64\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/HeaderItem.js\":\"dfbc96dafd5e1e32\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/dataExtension.js\":\"88aeee46e50b4025\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/index.js\":\"70a919416e739b60\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/search.js\":\"fb194c9515a50e90\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/toggleStore.js\":\"eea931500d927ab3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/LocationPropertyEditor.js\":\"b1e4b36e56c120b0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/MapView.js\":\"e3900ac9e10bb569\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/blockTypes.js\":\"92aaf8a78cca53cb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/codeMirrorExtensions.js\":\"3554aec6a496fec3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/createOrFindPlace.js\":\"a611c68a86b01e20\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/currentLocation.js\":\"d8333fd3c557f021\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/dataExtension.js\":\"6410b30c39fb7928\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/geoContentDecorator.js\":\"d18cefb8b4cd45e9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/googlePlacesClient.js\":\"5d6bfd46612798eb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/index.js\":\"65cc7f47165b8ff3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/locationsPage.js\":\"4c0fd1f761709806\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/mapViewport.js\":\"21c685222253c047\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/pickCurrentLocation.js\":\"ac2cfcae53c1fc0f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/placeAutocomplete.js\":\"2cef8683a8878685\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/placeNameCollision.js\":\"bc3a52696e5e4780\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/properties.js\":\"d44feffdd2fcd08b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/propertyEditorOverrides.js\":\"f97bafee878b09bd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/query.js\":\"418de7c2e759b8b7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/usePlaceSearch.js\":\"e41188f9849ab9a2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"a181dc414506022f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"e39db5ab64d5f970\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"fffa5557a8e7b3cb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/config.js\":\"4330d087509a4d36\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/dataExtension.js\":\"28ad12fbfc818068\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/facet.js\":\"08c413f00fccd17b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/grouping.js\":\"829c403c380f8274\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/index.js\":\"fc0435019fef409e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"a80f84c94208f39c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/query.js\":\"c5c168b717c9f56d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/resolveConfig.js\":\"d0b7b10a1f254b9d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"d69a20441db5c048\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"d995420070fb52e2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/HtmlDocumentContent.js\":\"13ad3d71d25ab4ee\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/HtmlFrame.js\":\"eb79c5a288d1d7d9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/actions.js\":\"87f891f7bcd1254b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/blockType.js\":\"080dc7304464c46f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/confirmRunScripts.js\":\"14c3f08e5d41e584\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/dataExtension.js\":\"c23405971b2aa068\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/frameAnnotations.js\":\"ad8968ff7fff8db6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/frameDocument.js\":\"6080f606173e3fbe\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/frameTheme.js\":\"e16f9bb3a7b613f1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/index.js\":\"3162a37dcd44ccd9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/scriptConsent.js\":\"3892a2d3ffbea400\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/sourceMap.js\":\"08b603bfa2788b7d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/useDocumentScripts.js\":\"dbf447f5e1ec7975\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/index.js\":\"4994c33865c794ee\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/record.js\":\"caaad0751b773043\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/recordStore.js\":\"74f779ed5724b241\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/responsiveness.js\":\"0ba82d70ecb6c390\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/schedule.js\":\"1c6df28162230ac6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/sessionContext.js\":\"119bd80886a2d0a6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"7838884510b822ee\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"31839c083cdfc720\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/actions.js\":\"11550b44c7a4e4bd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/config.js\":\"2c62d002eeac1d66\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/dataExtension.js\":\"f32f55afd99df8a5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/effect.js\":\"79f20f9887c9ca48\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/index.js\":\"536fe7a08f399bbd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/keyCapture.js\":\"6e0ef671417b9a5f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/overrideStore.js\":\"9cb96f2bc440e568\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"f1aa696a05d50dc6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/HeaderItem.js\":\"2be880d610b42eb4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/LeftSidebar.js\":\"3315c9f50b2a3737\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/actions.js\":\"fe03c34f53907410\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/facet.js\":\"36131c1667900fe7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/index.js\":\"be6eabb9c13a313c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/shortcuts.js\":\"108c91c560bb89b2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/toggleStore.js\":\"f6ea27a5631d1a41\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/merge-blocks/MergePicker.js\":\"2ab2aa87bca1ac10\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/merge-blocks/index.js\":\"bbf28e7d106cae20\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/merge-blocks/mergeAction.js\":\"b56873cb14cb97e3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/merge-blocks/strategy.js\":\"6a400b2255717b3e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-bottom-nav/Button.js\":\"46cac742c0fd8756\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"608c8944c369eeed\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-bottom-nav/defaultItems.js\":\"44ee4dd6f9a18e5b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-bottom-nav/facet.js\":\"bf4aea1e1739b00f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-bottom-nav/index.js\":\"726d5bca049f594d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"7cb43d998f009e84\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-keyboard-toolbar/actions.js\":\"48a7f4e20464a645\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"ed0ca115e114348e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-keyboard-toolbar/facet.js\":\"688962879bc49a79\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-keyboard-toolbar/index.js\":\"0fe44e245d96c9c1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/MoveDestinationPicker.js\":\"ac193a2ea1d05ef1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/blockSubtreeMembership.js\":\"ca6d2de8608509f7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/contextMenuItem.js\":\"d6a113d68b13874c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/index.js\":\"d554629995a54468\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/moveAction.js\":\"cb2be3f3bf73d535\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/moveBlocks.js\":\"8663b38d5f695e5a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/selectionAfterMove.js\":\"2e5ba44898a5c1e6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/TutorialBanner.js\":\"6bd63d179602a7cb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/action.js\":\"3d04a44f9299aebe\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/bannerDismissal.js\":\"5863a6ea878be09d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/documents/cheatSheet.js\":\"5b50c7e3f517f238\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/index.js\":\"39d81673d8746a1e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/keys.js\":\"e9ce428fafe3aec8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/landing.js\":\"6b604ede258cc740\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/outline.js\":\"49a5d4281dae818f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/seed.js\":\"70b306382459e5a8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/PerfTrendDialog.js\":\"db50f63905d66bec\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/analyze.js\":\"963f80442b7b9e05\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/diagnosticsSource.js\":\"a70731a6810183de\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/index.js\":\"690064ecb227b6a7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/load.js\":\"da4852865f16a114\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/monitorRun.js\":\"205918103d2a6be2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/schedule.js\":\"7b315de54d9e1869\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/series.js\":\"30f94c278a4bae34\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/store.js\":\"161f3a636d0dbc8d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/trendAction.js\":\"e5e312ce79b894e1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/verdict.js\":\"3427950e72d6b2cf\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/plain-outliner/clickToEditAction.js\":\"ea7386e35ae8249c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/plain-outliner/index.js\":\"8bfbb336938b443d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/plain-outliner/interactions.js\":\"1b24bb47e011e69f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"caa7b1d59ddaa498\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/MigrationGate.js\":\"ef015d06a0a1e2b8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/MigrationGateDialog.js\":\"66d50878ac90a2c2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/action.js\":\"25b995d56403f1bb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/index.js\":\"c20d3688dd8b3e58\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/localRunMessage.js\":\"daed129c5b8640ad\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/plugin.js\":\"dfbbf161ca375a28\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/progressReport.js\":\"5e023f0aa35082fb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/sweepProgress.js\":\"d86aacfa05af15fa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/FieldRowRenderer.js\":\"2f1cf95dc3f76680\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/ValueRowRenderer.js\":\"6479a676958c231e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/actions.js\":\"d72fcda936985742\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/autocomplete.js\":\"394c086db18eabc6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/fieldRow.js\":\"d9cb686d5f97c805\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/index.js\":\"b02a66bacc3066cd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/referenceWarning.js\":\"ee0714a35f07a457\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/valueAutocomplete.js\":\"5db84c5fce3518e1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/valueSchema.js\":\"c95a70939512d19e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/HeaderItem.js\":\"0f161c64e864bc4e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/QuickFind.js\":\"4b0b59b6b623eff2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/index.js\":\"719c4672cb7890d9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/recents.js\":\"c2428c4a28786c2f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/resultItems.js\":\"9cef97e2ac83dee0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/selection.js\":\"e1b88749aac3e98a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/toggleStore.js\":\"ab1f9b69dda7908f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/recents/HeaderItem.js\":\"5096f41d46d01a52\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/recents/RecentsPageBlockRenderer.js\":\"da17261c517aa676\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/recents/grouping.js\":\"0991402888559df1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/recents/index.js\":\"c8eec488c429e733\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/recents/target.js\":\"281632ec714f6cde\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/codeMirrorExtensions.js\":\"cfc542f809fc74d6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/contentPrefill.js\":\"00652a0731e5d248\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/dataExtension.js\":\"d6291a03f04fefe6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/index.js\":\"83f9bf9c0d7cc656\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"5a3a1b989eee5c2a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/invalidation.js\":\"e2197a8b208b5fb6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/localSchema.js\":\"58c026649f335b94\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/blockrefs/index.js\":\"a4609edd17d9bb31\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"eb517dff8c226c83\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/index.js\":\"e3f13217df2cc45d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/referenceNode.js\":\"5a26759f9552778c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/remark-reference-occurrences.js\":\"0f141ba4fa452b2f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"fa89f3bed0e376e2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/wikilinks/index.js\":\"2de9233cc239bde6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"a268aef50d6ff6a5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"87f9b1d5ca054682\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/mergeRetargetProcessor.js\":\"f7f1e299cb6ef1ae\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/parseFence.js\":\"8486eb8aff733c7e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/referenceParser.js\":\"800d0ba03ff4ed3b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/referenceProjection.js\":\"6b8ab326a7463399\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/referencesProcessor.js\":\"73c90fc34da10d82\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/renameProcessor.js\":\"0d97ad55c9976dcb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/spanReplacement.js\":\"1ddbea2603eb8d99\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/rich-paste/htmlToOutline.js\":\"b8810fccee557343\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/rich-paste/index.js\":\"1e242fbe9b6a4239\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/rich-paste/normalizeClipboardDom.js\":\"4b5852d86735ec22\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/rich-paste/pasteDecision.js\":\"eed6a333a63e40e6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/action.js\":\"68c1a3a6f641b796\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/blockIds.js\":\"25756b3b30a3308c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/content.js\":\"603cbd0bdeefa3b9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/effect.js\":\"f3764688a95ff730\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/ids.js\":\"3290191a5ca118e1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/import.js\":\"0cef9962f8c43799\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/index.js\":\"306e368b37ac4261\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/plan.js\":\"79abf1652267ff91\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/plugin.js\":\"4b8e7e72b5eaa245\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/promotion.js\":\"b36145fc3a3e663f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/properties.js\":\"8c4ffb9d78b91dc1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/references.js\":\"8dcf070d25ab7e7d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/report.js\":\"061b948d9e5fe6aa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/roamMemo.js\":\"fb5fed005c1ee588\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/runtime.js\":\"b220024633716219\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/schemaReconciliation.js\":\"d975a2b6bf0db48e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/srsMarkers.js\":\"576234daaca222e9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/todo.js\":\"49035966246b4ed6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/typeCandidates.js\":\"2ce2df6910156220\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/types.js\":\"6c1267ce6c4fb032\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/search-health/index.js\":\"bdc05dda62ead810\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/search-health/store.js\":\"72722c67fc11e549\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/HeaderItem.js\":\"c0942e1b4b4cb8dd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"1e358fbb47c268c1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/index.js\":\"661d395131316291\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/model.js\":\"f8e9a0cabe69c032\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/toggleStore.js\":\"d1b9c8327c15e039\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/useKeyInspector.js\":\"572e3668a24a0fa7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"fc976257ceed22c0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/ShellDecorator.js\":\"0cafa8c733188c3b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/actions.js\":\"fa8993871710ae42\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/exclusionsFacet.js\":\"9987f4800f890cef\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/index.js\":\"4b881acadb2a9ae8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/shell.js\":\"c2609cc65fdc2dff\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/surface.js\":\"ad7c9fbdebfa9ac7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/walker.js\":\"2cafbb07b30651bd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/RescheduleToast.js\":\"fccc899543bd33db\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/dataExtension.js\":\"eabca043b900065f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/index.js\":\"9a262ea3723f6825\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/indicator.js\":\"127e41176721a73d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/moveSrsState.js\":\"089b3b37b4c33670\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"caa5d77d83ba6c8a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/scheduler.js\":\"5b7b4f313d37f63f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/schema.js\":\"e7c7212b1d2d51b4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"a31f91b199a717d9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/srsClipboard.js\":\"2f9abb7c1b6a79f6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"a8705018993abc5a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/DailyNoteReviewHint.js\":\"fffa88ae2cd58bc4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/DeckPicker.js\":\"4b0b74c69ac354ae\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/ReviewControls.js\":\"1a4b1528c8cf44e6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/ReviewDeckRenderer.js\":\"bf9ffdd07a2e999a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/ReviewSession.js\":\"84ba79c1e30d93fe\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/actions.js\":\"d83fdcc7761997fa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/archive.js\":\"e0684b20554f2172\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/dataExtension.js\":\"81074654240ffde0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/deck.js\":\"954c3bf6cf7a9c9e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/dueQuery.js\":\"4bdb5bb0230a9e63\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/gradeDecision.js\":\"7be1ce28bbf527ac\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/index.js\":\"cedce4fcf5746542\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/keyHints.js\":\"1e4771ace8784408\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/reviewCardLayout.js\":\"d13791040107dfed\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/reviewProgress.js\":\"ca316d80cd40c1c2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/schema.js\":\"0fd84c435a3bc7df\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/useDueCards.js\":\"f8dd8d172bf0d915\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/startup-metrics/index.js\":\"a86d17a1ccca2074\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/startup-metrics/record.js\":\"8969aa1689e9887a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/storage-persistence/index.js\":\"3b0129d65f62df9b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/storage-persistence/persistenceStatus.js\":\"5e0434450da62906\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/storage-persistence/requestAction.js\":\"306bb07c3859c3cb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/supertags/TypeChipsDecorator.js\":\"69d17687c1f13622\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/supertags/codeMirrorExtensions.js\":\"82b8c657ba6468c2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/supertags/index.js\":\"10d0d78040156897\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/supertags/typeAutocomplete.js\":\"0e4c2b30d6f0a356\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"0345ccbcb309bb63\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/actions.js\":\"a094d2d3523b3f71\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/anchor.js\":\"348624b48ea5f3b9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/events.js\":\"f0c32df7c15bde87\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/gestureActions.js\":\"58a7e0f31fee213c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/index.js\":\"c245418e270f4880\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"1e1c008ad3533c47\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/sync-metrics/collect.js\":\"d88f6cd6ad5ef363\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/sync-metrics/index.js\":\"9893789e1392f7e4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/sync-metrics/record.js\":\"2e83e6bbe1583641\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/RejectionDialog.js\":\"5d2bc15675c2695f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/SystemStatusHeaderItem.js\":\"5c23785b1d91d1f7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/index.js\":\"816d3c36a6c01049\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/model.js\":\"71c001c7f7cc5878\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/queueCounts.js\":\"dafb8294f725abaa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/rejectedHelpers.js\":\"7da0aa2ed3cd21cb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/rematerializeAction.js\":\"f1e434156c2d935a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/useHysteresis.js\":\"6b455b6092374920\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/ColumnHeaders.js\":\"e009fee5a417fe61\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/QueryUi.js\":\"25ea3bb99fe11185\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/TableLayout.js\":\"c41facc89bd53f2d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/actions.js\":\"1b8cd8b70c6edc89\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/cellEdits.js\":\"192732e27e5bd725\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/childrenViews.js\":\"c9881a714cf422a0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/columns.js\":\"d91be31dec805ec1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/controller.js\":\"457d6fe1611fdcfa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/convert.js\":\"39dfd2a95ba50f89\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/dataExtension.js\":\"779831c15527c82f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/index.js\":\"132a4fe2c863a3d0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/keys.js\":\"18362b43b029fb03\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/model.js\":\"b40bfd52cd1e98c0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/QueryText.js\":\"cbdeb3293deeedca\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/backfill.js\":\"93c306867c97d65f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/completion.js\":\"9a47430829bd0954\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/format.js\":\"4a1bf5ae431d3567\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/parse.js\":\"70c1d494914a2c19\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/queryValue.js\":\"dd467b44781026e5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/registrations.js\":\"ab994ebc088796b3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/source.js\":\"f7a66c5bcb26dd63\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/registry.js\":\"26201d06bdf337d3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/rowGutter.js\":\"3931a55ede5ba9ef\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/rowVerbs.js\":\"e1100bf406761f1e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/schema.js\":\"b835af907e17dd56\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/sort.js\":\"1b2a0de4bcc2b83c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/theme-toggle/effect.js\":\"6824abaf40aa8e8a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/theme-toggle/index.js\":\"4327bf5cbde2f247\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/theme-toggle/theme.js\":\"7c4a07cf7a659a1f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/todo/actions.js\":\"82327d4215bb563b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/todo/dataExtension.js\":\"5e7ce34d719f5cc3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/todo/index.js\":\"53c2d74abca44136\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/todo/schema.js\":\"ffb6409b568c856c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/TouchSelectionLayer.js\":\"4f50cb5e95cfb431\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/actions.js\":\"7dd9f1f7dc71444d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/defaultItems.js\":\"e503b7678d0b6cbc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/facet.js\":\"002535dcb239fef9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/holdRecognizer.js\":\"cc4e24bf27a758e4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/index.js\":\"ed8fb93fe78fddfb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/update-indicator/UpdateIndicator.js\":\"67954141fb1a875b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/update-indicator/index.js\":\"a9b67562034e3a46\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/update-indicator/loadTimes.js\":\"f781a00790ef6716\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/VideoNotesRenderer.js\":\"5edbfa9db0354af3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/VideoPlayerRenderer.js\":\"916a110b6f6e81b5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/VideoTimeStamp.js\":\"8b2185a860499689\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/actions.js\":\"e5a9a6c4663e7ee0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/index.js\":\"067e8355a8ec04c6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/markdown.js\":\"c1abe4aafb5058a2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/notes.js\":\"61048df692434f91\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/registry.js\":\"5036de1441d16c47\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/remark-timestamps.js\":\"41f954e73aa37ce9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/view.js\":\"41c0e22f7cd45ede\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-link-hints/LinkHints.js\":\"52447b59761dceb3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-link-hints/index.js\":\"db77f2df2b1d8d6b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-link-hints/model.js\":\"381cbc8d33d987d9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-link-hints/settings.js\":\"d51e4e22f7889272\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-normal-mode/actions.js\":\"185023f7c7002ef0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-normal-mode/index.js\":\"0857577e31e2d22d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-normal-mode/interactions.js\":\"c2f215e2b8cd5f8a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/workspace-header/index.js\":\"0724ee3e0362661d\",\"/knowledge-medium/pr-preview/pr-1962/src/registerServiceWorker.js\":\"3377731db82686de\",\"/knowledge-medium/pr-preview/pr-1962/src/requestPersistentStorage.js\":\"58f761233755abe0\",\"/knowledge-medium/pr-preview/pr-1962/src/services/authRequestDeadline.js\":\"6d8890205c9eb9f5\",\"/knowledge-medium/pr-preview/pr-1962/src/services/authStorage.js\":\"b4e97d0d69da4408\",\"/knowledge-medium/pr-preview/pr-1962/src/services/powersync.js\":\"a681becb3097fbd2\",\"/knowledge-medium/pr-preview/pr-1962/src/services/supabase.js\":\"fbcd257881ebbec1\",\"/knowledge-medium/pr-preview/pr-1962/src/services/uploadErrorClassifier.js\":\"8644497b82e2862b\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/ActiveContexts.js\":\"6f388d54502c2e19\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/HotkeyReconciler.js\":\"fe75d1d11458752f\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/WipeLocalDataDialog.js\":\"d9d78866444469c4\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/actionDispatch.js\":\"0000c0ca908799cf\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/actionKeyHints.js\":\"365e19927a8ca095\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/actionRefItems.js\":\"ee01491c3602ef31\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/applyKeybindingOverrides.js\":\"ae5abf857acd6461\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/blockActions.js\":\"e2693c602823ce83\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/blockMergeGesture.js\":\"033be319a31154d2\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/canonicalizeChord.js\":\"4458927aff3c2c37\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/defaultContexts.js\":\"802a9a7b5631f7e7\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/defaultShortcuts.js\":\"9dcb830dba3d1b85\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/effectiveActions.js\":\"1d5df049fb42b550\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/formatChord.js\":\"adba4e8c69a9119d\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/gestureAction.js\":\"5f467ce55bd91902\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/gestureBinding.js\":\"75f52de26f0430f0\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/holdRegistry.js\":\"7b36a7e9c37e6403\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/keybindingConflicts.js\":\"409fec1bc1d03ef7\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/keybindingOverrides.js\":\"870d403f54c4ef5b\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/pointerAction.js\":\"0bf91049470d6e35\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/resolve.js\":\"d6e7219aa2031e93\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/runAction.js\":\"0cad450fc4e5082e\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/sequenceMatcher.js\":\"fad5b515c39c5838\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/types.js\":\"efcd511f8230c2b5\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/useActionContext.js\":\"826d91b2e4cd9bc0\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/useActionDiscovery.js\":\"fbb0932d7d1e5141\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/utils.js\":\"bd293739b65e23c0\",\"/knowledge-medium/pr-preview/pr-1962/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1962/src/sw/bootStore.js\":\"9b9c6bd910408899\",\"/knowledge-medium/pr-preview/pr-1962/src/sw/previewDatabases.js\":\"fc8dfcc48e75b5d9\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/byteTransform.js\":\"f5d69befc43cc852\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/attachmentCleaner.js\":\"bff9ea74a668a5ce\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/attachmentParts.js\":\"dc302aaa0d1f269c\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/bundleParts.js\":\"ff553f47ad873bab\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/bundleRecord.js\":\"f9ed2030ab30fbf4\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/manifest.js\":\"e1d36540510a388a\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/takeBundle.js\":\"45748a3a93a41776\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/verifyBundle.js\":\"e63630d8285ae979\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/cleaningStage.js\":\"7f4bdfa0dd772ead\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/conversionKey.js\":\"0cdea5e08744584b\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/conversionServer.js\":\"d71086a657cb98d2\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/flip.js\":\"5d0f2741e8f7d591\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/flipAttempts.js\":\"e40ccf86d2ccb52e\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/pages.js\":\"182ceffcca72a389\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/preflight.js\":\"067eead0748a6301\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/reseal.js\":\"854075993f19fda3\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/runConversion.js\":\"098c453ec6c53289\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/runLock.js\":\"00d62a788c1152bf\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/sealing.js\":\"0b7f9b997935b160\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/sealingStage.js\":\"6f48eb4f5e760c5f\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/stage.js\":\"a7521e1133f0f2e1\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/verifyReseal.js\":\"a1c64112f4ccda9f\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/aad.js\":\"590b404eb1a8716f\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/aead.js\":\"3e588a8e5d05841a\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/base32.js\":\"3768032648bbb2a5\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/base64url.js\":\"39b9a57f697fb556\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/binaryEnvelope.js\":\"f9e2ff9fb43d74ca\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/byteAead.js\":\"f6123f0b09db8792\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/canary.js\":\"2baf4521584b2235\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/contentHash.js\":\"16a30877dde6a314\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/contentKey.js\":\"a779cdb4edd47be1\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/derivedIdNamespace.js\":\"c6d05db1d90d7a36\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/envelope.js\":\"1ac2ae9bd8b03f7d\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/hex.js\":\"6983ac89f9beea49\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/sha256Hex.js\":\"4431ec68c64004d1\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/workspaceKey.js\":\"7705d1495705362a\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/conversionState.js\":\"fd8e9d7827bd669f\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/flows/createEncryptedWorkspace.js\":\"68c7723f55ecbb58\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/flows/pastedKey.js\":\"2ffdb83a4d88de5a\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"6ad087ddf866eb00\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/flows/upgradeWorkspacePin.js\":\"b5275cc996f1baa5\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/keyStore.js\":\"d153f8be30a01965\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/mintWorkspaceKey.js\":\"205e2f2996a18938\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/modePin.js\":\"1417bfdb87abe1bc\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/openWorkspaceKeys.js\":\"0e5ce5c33f645c7b\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/resolveWorkspaceEntry.js\":\"2db87a1910661a10\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/resolver.js\":\"b831c95b1cfd6026\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/workspaceAccess.js\":\"a69e84f999f912d3\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/transform.js\":\"bcb679e77727f432\",\"/knowledge-medium/pr-preview/pr-1962/src/themeBootDefaults.js\":\"06de7c68978944a9\",\"/knowledge-medium/pr-preview/pr-1962/src/types.js\":\"572a24072613f5d6\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/ClientLocalSettings.js\":\"53b3984e20c038fc\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/abortableSleep.js\":\"38a4b14fcb7375f2\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/array.js\":\"b88195d5c69904bf\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/backlinkAutocomplete.js\":\"64fb65e6a6351bc3\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/blockCrumbs.js\":\"138f82005e7f0299\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/blockrefAutocomplete.js\":\"73ea7085725c6441\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/cadencedIdleJob.js\":\"b84fd1d712be7d2c\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/callbackSet.js\":\"5548606277506768\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/clientId.js\":\"f0caace8e305f381\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/codemirror.js\":\"54f7cedf814a4b39\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/codemirrorCompletion.js\":\"e6f8c8ccc569921a\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/copy.js\":\"758e4695f8a6aa7e\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/dailyPage.js\":\"dc48f3de739a9586\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/dbForensics.js\":\"1c8f70ab07dd34a7\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/dbForensicsHooks.js\":\"be651b21adaae3e0\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/deleteBlockThroughUi.js\":\"bff218f121c0a43d\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/dialogs.js\":\"735a1c6499266948\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/dom.js\":\"4a5b2295ea3ece14\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/downloadBlob.js\":\"b138e7b30e5d397e\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/drawnWalk.js\":\"1035b1d221fb0476\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/exportSqliteDb.js\":\"b758fa3e3dbb3f41\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/fileSystemAccess.js\":\"483910f7ccfe44d9\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/flipSlide.js\":\"35358c4937f2b2d3\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/fnv1a.js\":\"46497804fe920c7c\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/formatBytes.js\":\"5c2b7927761b2667\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/fuzzyRank.js\":\"6bdbd0c432f7d9e3\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/idbKeyedStore.js\":\"07f1dc7845c40228\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/idleCallbackPolyfill.js\":\"136f22d3c6296e0c\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/keyboardAwareScroll.js\":\"aaf166068eb5380f\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/keyboardViewport.js\":\"c8b66446c17d1c8b\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/lastWorkspace.js\":\"2017fd630bf93bd2\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/layoutColumns.js\":\"d43c1cffedfdd1bd\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/layoutSessionDom.js\":\"286e5473a196d24f\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/layoutSessionId.js\":\"8ac28fd49f3e15ad\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/linkClickGestures.js\":\"025a775e8cb74037\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/linkTargetAutocomplete.js\":\"2c0935277f22e7fd\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/localDbCorruption.js\":\"0aacf8014fee0b2e\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/localDbRecovery.js\":\"783f07c4dd9d8fe2\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/markdownParser.js\":\"79439a989ac8e7c5\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/memoize.js\":\"2f513f16794bc5bc\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/nameFieldCommit.js\":\"31f3efe289ed4832\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/nameList.js\":\"ddf0ee2c6d237463\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/navigation.js\":\"c3fdc80619957673\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/omnilinerNamespace.js\":\"ac1cf97b00e8cc2a\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/opfsPageScan.js\":\"6724339fc50fb273\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelClearance.js\":\"f3225978b5ad7aa6\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelHistory.js\":\"c428d2fb6c113304\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelLanes.js\":\"2aaa07c51fcc60fe\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelLayoutProjection.js\":\"d1c215cabba1ce4d\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelScrollAnchor.js\":\"7d0ff10cfb9bcb88\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelUrlFlags.js\":\"74e50c1b7faeb284\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/platform.js\":\"ca04e84246eee16b\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/pluralize.js\":\"d57b02a7f1900537\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/propertyCreation.js\":\"353d961ffa1caa7b\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/propertyNavigation.js\":\"0467519d72017f3a\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/propertyValueContext.js\":\"50d79dc90fa82fbb\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/react.js\":\"900429b8ad33a9c8\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/relativeDate.js\":\"0d26ba8ff78c753d\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/relativeTime.js\":\"788f8de3f78ce00b\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/renderScope.js\":\"d419ee41975db1a1\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/resolvedThenable.js\":\"78e780f8150f5ff8\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/routing.js\":\"2aaea5b4d8729e46\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/safeMode.js\":\"6a989a04344edf21\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/scheduleIdle.js\":\"0f291c1b775e1b9a\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/screenWakeLock.js\":\"105b73eaf3541be7\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/selection.js\":\"11ea667386f050d2\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/softKeyboardGrab.js\":\"0fc2204a0e9206d0\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/startupTimeline.js\":\"64b3802a6df0ae73\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/state.js\":\"d6822120c681fd28\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/string.js\":\"535e32bfa194fab9\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/surfaceZoom.js\":\"95fc837c4595863a\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/time.js\":\"dc3f96702a58a00d\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/toast.js\":\"137c1c71236320f0\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/toggleStore.js\":\"77e8efef72ae1ed8\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/untilStopped.js\":\"69829e1ad5ffcac3\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/userActivity.js\":\"fd25f0d749b98c1b\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/viewTransition.js\":\"96b3dfd781903351\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/viewport.js\":\"5f1dc225cbc79ccf\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/webLock.js\":\"8e92c52a6f248527\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/workspaceRecovery.js\":\"3ae86060f3e622ed\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/workspaceSnapshotStore.js\":\"c6c322e7a11ab045\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-compiler-runtime.js\":\"76651ea151a11dd4\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-client.js\":\"0dc8650869a85301\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-server-edge.js\":\"88d44578f57b634f\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-server.js\":\"6e0699f2d23f189a\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-static-edge.js\":\"f0e6645f1368e45a\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-static.js\":\"023d22b54c74157e\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-test-utils.js\":\"85f02e9238ff38bd\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom.js\":\"cd947ac37740baf5\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-jsx-runtime.js\":\"abb6ac9d2d12d804\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react.js\":\"b05e789af7d219d3\",\"/knowledge-medium/pr-preview/pr-1962/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1962/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1962/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

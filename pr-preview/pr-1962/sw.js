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
		buildId: "7e0a08b7fb92-cfc674bd",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1962/\":\"3a9b29fc7eb7ea51\",\"/knowledge-medium/pr-preview/pr-1962/index.html\":\"3a9b29fc7eb7ea51\",\"/knowledge-medium/pr-preview/pr-1962/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1962/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1962/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1962/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1962/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1962/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1962/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1962/assets/FacadeVFS-DrYt6pm2.js\":\"00b6271c4c55c392\",\"/knowledge-medium/pr-preview/pr-1962/assets/OPFSCoopSyncVFS-DFNoQMGi.js\":\"8a29da5ed9a2dab1\",\"/knowledge-medium/pr-preview/pr-1962/assets/OPFSWriteAheadVFS-BxjnpJXW.js\":\"adde0e01c6c379cb\",\"/knowledge-medium/pr-preview/pr-1962/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1962/assets/wa-sqlite-CtubSDu_.js\":\"7cd9bfa06201a838\",\"/knowledge-medium/pr-preview/pr-1962/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1962/assets/wa-sqlite-async-Cn78QEC2.js\":\"1b97ffa9f51ac7eb\",\"/knowledge-medium/pr-preview/pr-1962/assets/worker-5j0783V9.js\":\"369a9c0a57d55213\",\"/knowledge-medium/pr-preview/pr-1962/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1962/chunks/app-DOpb44FL.js\":\"537d871ff93efc42\",\"/knowledge-medium/pr-preview/pr-1962/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1962/index.js\":\"e8bf8917e123a16d\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1962/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1962/assets/AccessHandlePoolVFS-CT6gqv57.js\":\"dc6cf645180dfc10\",\"/knowledge-medium/pr-preview/pr-1962/assets/IDBBatchAtomicVFS-B_z_aMhv.js\":\"45b32b5b850fdfa1\",\"/knowledge-medium/pr-preview/pr-1962/assets/MemoryVFS-DLsq17vl.js\":\"69412afb820e6e44\",\"/knowledge-medium/pr-preview/pr-1962/assets/SimpleOpfsFileSystem-DKRXeJRq.js\":\"4b988666729ed556\",\"/knowledge-medium/pr-preview/pr-1962/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1962/assets/mc-wa-sqlite-DXtES0ND.js\":\"0d5429f1da55a1ce\",\"/knowledge-medium/pr-preview/pr-1962/assets/mc-wa-sqlite-async-BLtblj2w.js\":\"b5a46ca75241c1ec\",\"/knowledge-medium/pr-preview/pr-1962/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1962/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1962/chunks/AccessHandlePoolVFS-BYMMBBe-.js\":\"7e1c40ede586e96c\",\"/knowledge-medium/pr-preview/pr-1962/chunks/FacadeVFS-CWpIAK5R.js\":\"40f7d29762907770\",\"/knowledge-medium/pr-preview/pr-1962/chunks/IDBBatchAtomicVFS-COYxUpmg.js\":\"11cf5c72f71603d1\",\"/knowledge-medium/pr-preview/pr-1962/chunks/MemoryVFS-4n10MWXZ.js\":\"fc5221a28c29b1dd\",\"/knowledge-medium/pr-preview/pr-1962/chunks/OPFSCoopSyncVFS-Cw7WDgtx.js\":\"798056e34861d4e8\",\"/knowledge-medium/pr-preview/pr-1962/chunks/OPFSWriteAheadVFS-JO_tBRvh.js\":\"0c9a44aa9ebb0809\",\"/knowledge-medium/pr-preview/pr-1962/chunks/Preview-D9tJo8fL.js\":\"18bea4b619ad3194\",\"/knowledge-medium/pr-preview/pr-1962/chunks/SimpleOpfsFileSystem-DcYsxvpq.js\":\"6f6a8d912898438b\",\"/knowledge-medium/pr-preview/pr-1962/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1962/chunks/card-DdRUSA7q.js\":\"5bffdad8d0a85675\",\"/knowledge-medium/pr-preview/pr-1962/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1962/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1962/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1962/chunks/dist-Cn3kntqq.js\":\"0d07ccd048530adf\",\"/knowledge-medium/pr-preview/pr-1962/chunks/freezeExtensionImports-BZYWEfTE.js\":\"5d13d4ee33e3faa7\",\"/knowledge-medium/pr-preview/pr-1962/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1962/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1962/chunks/mc-wa-sqlite-DdJ_-UZt.js\":\"81171d915b7e25ac\",\"/knowledge-medium/pr-preview/pr-1962/chunks/mc-wa-sqlite-async-CApJ9R4S.js\":\"bb7092234ba33971\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-BfF98alg.js\":\"8bcdd3a4f94e8e5b\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-Br6ZGy1w.js\":\"51316b3da3bf2edd\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-CAm825fr.js\":\"0516c49dd4bb67ba\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-CVkFLdgF.js\":\"b9ca10a18870535e\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-CrEr8Xcx.js\":\"39ee188517fa485b\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-D3i7ckS4.js\":\"442ede30b9928ef9\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-IvFxUxME.js\":\"dd278b505f39b4a3\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-XJhYlJLX.js\":\"d8fb43f990b4061c\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-dom-server-legacy.browser.production-DygZHoud.js\":\"1531a5079610fbbc\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-dom-server.browser.production-Bs9r01vh.js\":\"82f8cbaca3711b38\",\"/knowledge-medium/pr-preview/pr-1962/chunks/react-dom-server.edge.production-CdmMKt67.js\":\"d9a6cd05a122c21e\",\"/knowledge-medium/pr-preview/pr-1962/chunks/server.browser-D32bDJ8p.js\":\"4bf21907c528265e\",\"/knowledge-medium/pr-preview/pr-1962/chunks/textarea-bn_RjrMI.js\":\"dcc40116ebf9b91e\",\"/knowledge-medium/pr-preview/pr-1962/chunks/ui-BLgGVkpR.js\":\"95edb075632e1392\",\"/knowledge-medium/pr-preview/pr-1962/chunks/wa-sqlite-C_JYz_28.js\":\"a71a3dbad67c2432\",\"/knowledge-medium/pr-preview/pr-1962/chunks/wa-sqlite-async-CxpnYJMT.js\":\"ddf4068a46442078\",\"/knowledge-medium/pr-preview/pr-1962/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1962/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1962/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1962/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1962/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1962/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1962/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1962/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1962/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1962/src/App.js\":\"8ad44a7740841884\",\"/knowledge-medium/pr-preview/pr-1962/src/appUpdate.js\":\"484a3c1e6bcec4b6\",\"/knowledge-medium/pr-preview/pr-1962/src/appVersion.js\":\"603028144dc33877\",\"/knowledge-medium/pr-preview/pr-1962/src/bootstrap/initialLayout.js\":\"f3176db5cfe896d3\",\"/knowledge-medium/pr-preview/pr-1962/src/bootstrap/openWorkspaceData.js\":\"f3de22bdb484ec45\",\"/knowledge-medium/pr-preview/pr-1962/src/bootstrap/resolveWorkspace.js\":\"28d02cf907eb65d8\",\"/knowledge-medium/pr-preview/pr-1962/src/bootstrap/workspaceBootstrap.js\":\"5353b98c91d20c20\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockComponent.js\":\"ff88f85be59ee6bb\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockCrumbs.js\":\"8c40e38ae54980a6\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockEditor.js\":\"567f3ba7f533bc93\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockLoadingPlaceholder.js\":\"14b61d37b2e6c034\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockProperties.js\":\"7c3940582f00be5f\",\"/knowledge-medium/pr-preview/pr-1962/src/components/BlockSearchPicker.js\":\"2ad6100508e68f2e\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ConfirmBulkDeleteDialog.js\":\"6700fa4c1b28200b\",\"/knowledge-medium/pr-preview/pr-1962/src/components/DividerHandle.js\":\"2a09209b870c06a2\",\"/knowledge-medium/pr-preview/pr-1962/src/components/DraftEditor.js\":\"aeb6978928fab178\",\"/knowledge-medium/pr-preview/pr-1962/src/components/GutterPill.js\":\"2ce7cef852290313\",\"/knowledge-medium/pr-preview/pr-1962/src/components/Header.js\":\"e0735374fdd3a930\",\"/knowledge-medium/pr-preview/pr-1962/src/components/LazyBlockComponent.js\":\"72dbb94ea6e4c501\",\"/knowledge-medium/pr-preview/pr-1962/src/components/Login.js\":\"7ff1e8c4e5585418\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ZoomableSurface.js\":\"477465b8143b8005\",\"/knowledge-medium/pr-preview/pr-1962/src/components/editModeKeepalive.js\":\"ea23ee13f6b2693c\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyDisplay/PropertyDisplayScope.js\":\"0f70f0011050331b\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"dbd0d4248ecd3816\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/RefPropertyEditor.js\":\"e0dda7d27ec3649a\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/RefTargetTypePicker.js\":\"1d1d0c1714b21d6a\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/SelectPropertyEditor.js\":\"61173394beba2a72\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/TypesPropertyEditor.js\":\"639edd62dc6e2b21\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/defaults.js\":\"ed8c9ad38edc8ee0\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/kernelValuePresets.js\":\"c3be792b17f5d53b\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/selectablePresets.js\":\"f0a56cd11522fc56\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyEditors/typesPropertyUi.js\":\"f190d08fbc2293d1\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/AddPropertyForm.js\":\"b952fafd4a0ac42e\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/PropertyPicker.js\":\"36377143764982cc\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/PropertyRow.js\":\"39868908b500a697\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/Rows.js\":\"8fee083f3f493256\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/actions.js\":\"76e674ab231638e4\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/declarationOnly.js\":\"21868263750f309b\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/layout.js\":\"852a59c9f7ba4f0f\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/model.js\":\"893ae2c4e67e93c4\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/shapeUi.js\":\"b71aaac96ca6d0b9\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/shapes.js\":\"9f31e7d7a7a890f6\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/usePropertyEditingActivation.js\":\"3d4785e4acf83676\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanel/visibility.js\":\"30ad0dee2098b90c\",\"/knowledge-medium/pr-preview/pr-1962/src/components/propertyPanelSections.js\":\"1e941cad96a83609\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/BlockEmbed.js\":\"87f960e473209560\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/BlockLink.js\":\"b873c44be9b013c5\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/BlockRef.js\":\"b0799f7f265a8fc5\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/CompactReferenceLink.js\":\"9b078e8f1029d888\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/ReferenceLink.js\":\"99fdef6e7eb7aff4\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/cycleGuard.js\":\"122740d8a0046a13\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/cycleGuardContext.js\":\"2b5240a5ccd8a072\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/linkInteraction.js\":\"d2822252b1027517\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/referenceLayout.js\":\"7bd8c3bed99e76fc\",\"/knowledge-medium/pr-preview/pr-1962/src/components/references/useBlockRefAncestors.js\":\"c7b7763486a5222d\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/BlockGutter.js\":\"6dc85ae95971a05f\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/BlockInfoDialog.js\":\"b05c9f784200ce58\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/BlockReadText.js\":\"af2648f8ab78ef30\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/BlockTypeBlockRenderer.js\":\"6246466df3c865d0\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/BulletHoverCard.js\":\"cc7c0c7407f6a13b\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/CodeMirrorContentRenderer.js\":\"aeee733c98c9beab\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"a7b803b36ed62a7c\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/ColumnResizeHandles.js\":\"bb4449bf6a4573d3\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"0d5e8056ffc6eb15\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/DefaultBlockRenderer.js\":\"9f4a55ae30d608ca\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/LayoutRenderer.js\":\"d975911acc628fed\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/MarkdownContentRenderer.js\":\"061547057a310049\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/MissingDataRenderer.js\":\"f9cf137ab4f23bf5\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/PanelRenderer.js\":\"f59e74a075d031f4\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/PropertySchemaBlockRenderer.js\":\"719063194184f44d\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/TopLevelRenderer.js\":\"69d7e0c03f4f29f2\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/blockGutterMode.js\":\"caa4dae4e19ad3d3\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/blockTitleText.js\":\"8c6e3f4625a79f7d\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/fieldCreationKeydown.js\":\"0e3d7074c8ab2b53\",\"/knowledge-medium/pr-preview/pr-1962/src/components/renderer/layoutRootContext.js\":\"293b750949b967bd\",\"/knowledge-medium/pr-preview/pr-1962/src/components/typeChip/TypeChip.js\":\"f33f3221092f06c5\",\"/knowledge-medium/pr-preview/pr-1962/src/components/typeChip/chipStyle.js\":\"e43410176d706140\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/anchored-floating.js\":\"edab68c67a2b4b2d\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/button.js\":\"db4662227e73eb53\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/card.js\":\"0ce867a7a3c5abde\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/checkbox.js\":\"d72d3d0d8c4845e9\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/collapsible.js\":\"3b1b30a4b652eeb8\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/command.js\":\"71eb51ec4df39e5d\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/context-menu.js\":\"dc054007e473e252\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/dialog.js\":\"56461987b9a3f9f3\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/dropdown-menu.js\":\"0dba7074e98d5832\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/floating-listbox.js\":\"b59e6491e30a9018\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/index.js\":\"05732f38844fcd30\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/input.js\":\"eb9df64b504cffae\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/kbd.js\":\"445d3a8dbf69f609\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/label.js\":\"ea2eff2e49bae984\",\"/knowledge-medium/pr-preview/pr-1962/src/components/ui/textarea.js\":\"d311b68b636fdb22\",\"/knowledge-medium/pr-preview/pr-1962/src/components/useEditModeYieldKeepalive.js\":\"f6798561ee1f567e\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/BootFallback.js\":\"3911c03da988449a\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/FocusedRowLazyMount.js\":\"ab0b0ceadefbc477\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/LazyViewportMount.js\":\"ec90794ff9634e07\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/LocalDbCorruptionFallback.js\":\"c7cead5142fc364d\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/error.js\":\"72e7f12b2aadeb0e\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/lazyMountRegistry.js\":\"77075ebb40bb887e\",\"/knowledge-medium/pr-preview/pr-1962/src/components/util/suspense.js\":\"8ecdd3d171380571\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/CreateWorkspaceDialog.js\":\"c02f5f256999dcb5\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/PendingInvitations.js\":\"5fd3944fb9dd40c2\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/SyncProgress.js\":\"8ae720510edcf040\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/UnlockProgress.js\":\"fab354d74f949d52\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/WorkspaceKeyGate.js\":\"936aaf05e2605f61\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/WorkspaceSettingsDialog.js\":\"b42af3714fe8b1df\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/WorkspaceSwitcher.js\":\"b5ce950ce41903b3\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/WorkspaceSyncGate.js\":\"2a352a952cf2e51d\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/ConversionFlow.js\":\"659b85093ee6d0a0\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/ConversionFlowHost.js\":\"47331c9774e57eff\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/EncryptionSection.js\":\"7e57211c9c6bb70c\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/attachmentPrompts.js\":\"3f5b52ba5c447d38\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/bundleFolderPrompts.js\":\"4dc84ffe8f25c4f0\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/conversionFlowDeps.js\":\"8b6bd08118e5dcc4\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/conversionFlowStore.js\":\"ce8a961b0eae6e8e\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/flowUi.js\":\"54054e078745421b\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/conversion/useConversionRun.js\":\"b4e11226be2738de\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/keyUi.js\":\"6f07ce9a33bb6dcf\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/useCloseOnKeyLoss.js\":\"f2e254daf30539f4\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/useCloseOnServerE2ee.js\":\"d7ec46a164300257\",\"/knowledge-medium/pr-preview/pr-1962/src/components/workspace/workspaceUnlocked.js\":\"e3d680acd8281c37\",\"/knowledge-medium/pr-preview/pr-1962/src/context/backgroundSubtree.js\":\"230dd421035f5409\",\"/knowledge-medium/pr-preview/pr-1962/src/context/block.js\":\"8c03329fe2aa5411\",\"/knowledge-medium/pr-preview/pr-1962/src/context/layoutWsContext.js\":\"c1e833a8c000ea78\",\"/knowledge-medium/pr-preview/pr-1962/src/context/propertyDisplay.js\":\"e11fa3392365b6b0\",\"/knowledge-medium/pr-preview/pr-1962/src/context/repo.js\":\"d9cabee94db48192\",\"/knowledge-medium/pr-preview/pr-1962/src/data/aliasClaim.js\":\"3f50de4dd64d6c09\",\"/knowledge-medium/pr-preview/pr-1962/src/data/aliasSeatNamespace.js\":\"3e46dc42ffec83b4\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/blockData.js\":\"5932877b01f5aa4e\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/blockType.js\":\"c8af4bec878468e5\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/changeScope.js\":\"b918d29a435ef2c1\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/codecs.js\":\"4a5b539bc28a6416\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/derivedData.js\":\"1a646d851b9704ab\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/errors.js\":\"9e783d40b9ec947d\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/events.js\":\"09753abcbc252442\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/handle.js\":\"433a735a29ba5a44\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/index.js\":\"edfaf5b33b595d6c\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/mutator.js\":\"7ccac7a7f2820e76\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/processor.js\":\"ca9d70a65146e35a\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/propertySchema.js\":\"aa73e27fc8f9c80c\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/query.js\":\"6dce441ae9afaa83\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/sameTxProcessor.js\":\"d1e34d014f685a95\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/schema.js\":\"433a735a29ba5a44\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/tx.js\":\"433a735a29ba5a44\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/typedBlockQuery.js\":\"b826f1d0a92db7ce\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/user.js\":\"76866b26ba3a47fa\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/valuePresetCore.js\":\"7418571eab165f02\",\"/knowledge-medium/pr-preview/pr-1962/src/data/api/valuePresets.js\":\"3aaa37850d40d094\",\"/knowledge-medium/pr-preview/pr-1962/src/data/attachmentCleanerIOVerb.js\":\"7036d5051839ab6b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/block.js\":\"10cb740cf497ddc1\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockCache.js\":\"bbbe7a43955e8324\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockId.js\":\"e3d0fab8682307c7\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockLiveness.js\":\"276f16a3a48bdb60\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockMerge.js\":\"8c4e2a17905bf5e7\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockSchema.js\":\"6dd93f67be69acfa\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockTypeLookup.js\":\"bc1d8f42e7dc03fe\",\"/knowledge-medium/pr-preview/pr-1962/src/data/blockTypes.js\":\"76807143b799e409\",\"/knowledge-medium/pr-preview/pr-1962/src/data/childrenView.js\":\"4b7fe148fc13dff2\",\"/knowledge-medium/pr-preview/pr-1962/src/data/clientContext.js\":\"d5e37424ce3a3fad\",\"/knowledge-medium/pr-preview/pr-1962/src/data/dbFileSiblings.js\":\"7dcff39f47704b8c\",\"/knowledge-medium/pr-preview/pr-1962/src/data/definitionSeeds.js\":\"49818cefaca2bf0c\",\"/knowledge-medium/pr-preview/pr-1962/src/data/derivedIds.js\":\"deff7a89931a7af7\",\"/knowledge-medium/pr-preview/pr-1962/src/data/drawnSubtree.js\":\"206b3dd213b55275\",\"/knowledge-medium/pr-preview/pr-1962/src/data/facetBridge.js\":\"fc63dad38b3f69a7\",\"/knowledge-medium/pr-preview/pr-1962/src/data/facets.js\":\"4cf4359dab5e01e3\",\"/knowledge-medium/pr-preview/pr-1962/src/data/globalState.js\":\"8d4d66a24169cb9d\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/aliasClaimRederiveProcessor.js\":\"1f31aef075d92ea0\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/ancestorBatch.js\":\"b4f0c20a8a795bba\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/blockTypeTypeifyProcessor.js\":\"de7aa9687f6310bc\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/clientSchema.js\":\"51db517074617f51\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/commitPipeline.js\":\"979610b49b6b4df9\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/devAssertions.js\":\"67536c4b767b83ff\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/firstSync.js\":\"df2c44fe96d394c8\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/freshInitialLoad.js\":\"88d65347fceda737\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/graphBackfillClaim.js\":\"d78b7fa851014ef0\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/handleStore.js\":\"c2bd23159be79239\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/idleMarkerJobs.js\":\"1aeccc29d8e86c98\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/initialDownload.js\":\"71f888a398e0e048\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/initializeClientDatabase.js\":\"aef2d3cbe3be9f07\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/jsonCanonical.js\":\"378767bddaa4e7f2\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/kernelInvalidation.js\":\"945ebf0b5e983230\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/kernelProcessors.js\":\"6cea49a6baaf97e5\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/kernelQueries.js\":\"f1146b9488c0d5ae\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/mergeTypeMembershipProcessor.js\":\"6cf315c10722989b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/normalizeReferencesProcessor.js\":\"6e4a5b97290b7121\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/poolInstrumentation.js\":\"4340beee3cc26730\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/processorRunner.js\":\"353cfd32131e751b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyCellBackfill.js\":\"8ba2c847c525c1ea\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyChildMint.js\":\"d0609cf02c804c6c\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyChildrenProcessor.js\":\"eb5b9b94ddb682ce\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyDefinitionChangeProcessor.js\":\"1ef7d4fc75763896\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyDefinitionSynthesis.js\":\"2c1bb2356f5b3aa1\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyKeyScan.js\":\"ad2afafa372b2a2a\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertySchemaResolution.js\":\"0646c7115bc997ff\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/propertyValueEdits.js\":\"c08f4c11c56f8d23\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/raiseProtocol.js\":\"7da24b0baea14122\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/readBatch.js\":\"977f9f3a892adf0b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/readerCatchUp.js\":\"63c2622e353690f6\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/refProjection.js\":\"fe5f3d525f5e569b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/referenceTargetLookups.js\":\"b5ecc7d6ad2a2571\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/referenceTargetProcessor.js\":\"2b72303efc16b2f3\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/replayMerge.js\":\"84c4e28154ba35fc\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/sqlBinds.js\":\"62dcce9ecface6cb\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"1542495c7c0c3f6f\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/arrivalProcessors.js\":\"4655a1b077c4dfae\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/invalidate.js\":\"9cef8d7a984dedc3\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/materialize.js\":\"fa57e0119fe60e18\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/observer.js\":\"21c7ed229f18d8a1\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/syncObserver/reconcile.js\":\"5ca4e4d8268e55d8\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/timingMetrics.js\":\"888c3cac5fbf028f\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/treeQueries.js\":\"6380f962b7484a4b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/txEngine.js\":\"3a78c0e6f5c72526\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/txSnapshots.js\":\"ca52deea5ac1f9d5\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/typedBlockQuery.js\":\"84fa0343b738c126\",\"/knowledge-medium/pr-preview/pr-1962/src/data/internals/undoManager.js\":\"8359fbb5f78f7291\",\"/knowledge-medium/pr-preview/pr-1962/src/data/invalidation.js\":\"2798220acb828951\",\"/knowledge-medium/pr-preview/pr-1962/src/data/kernelDataExtension.js\":\"7e2880c871e01951\",\"/knowledge-medium/pr-preview/pr-1962/src/data/kernelPage.js\":\"1c31ebf1bb310649\",\"/knowledge-medium/pr-preview/pr-1962/src/data/kernelValuePresetCores.js\":\"ddc52f2abe804b4a\",\"/knowledge-medium/pr-preview/pr-1962/src/data/localDbCorruptionSignal.js\":\"3da743bed858284a\",\"/knowledge-medium/pr-preview/pr-1962/src/data/localDbStorage.js\":\"52c0d2584a0958c0\",\"/knowledge-medium/pr-preview/pr-1962/src/data/localDbVfs.js\":\"39891f4aad9ea329\",\"/knowledge-medium/pr-preview/pr-1962/src/data/localSchema.js\":\"aa6cac5021061503\",\"/knowledge-medium/pr-preview/pr-1962/src/data/maintenance.js\":\"c6598fc45cf35d7a\",\"/knowledge-medium/pr-preview/pr-1962/src/data/mergeProperties.js\":\"79ced0a483f64dae\",\"/knowledge-medium/pr-preview/pr-1962/src/data/metricsConsoleHook.js\":\"e4e4179837b14d82\",\"/knowledge-medium/pr-preview/pr-1962/src/data/migrationsPage.js\":\"d3a92d2804272f6b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/mutators.js\":\"6ba2fa5747bb16ac\",\"/knowledge-medium/pr-preview/pr-1962/src/data/orderKey.js\":\"62b6fa1e0181de28\",\"/knowledge-medium/pr-preview/pr-1962/src/data/orderKeyPlacement.js\":\"f9392a5840699b4a\",\"/knowledge-medium/pr-preview/pr-1962/src/data/outlineSurface.js\":\"c1530d976ef51265\",\"/knowledge-medium/pr-preview/pr-1962/src/data/pendingEditorContent.js\":\"129c526d6db3e54c\",\"/knowledge-medium/pr-preview/pr-1962/src/data/pendingUploadsSql.js\":\"0a9522ea879a1fab\",\"/knowledge-medium/pr-preview/pr-1962/src/data/pluginStateExtensions.js\":\"ce47f30e1fca4989\",\"/knowledge-medium/pr-preview/pr-1962/src/data/powerSyncLogger.js\":\"dc49c21492285e2b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/projectorRuntime.js\":\"d10437528f55b129\",\"/knowledge-medium/pr-preview/pr-1962/src/data/properties.js\":\"e141026dfbd62b65\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertiesPage.js\":\"f3033b4416306751\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyChildren.js\":\"a226a1354b3f6837\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyDefinitionFanout.js\":\"0ca66ef4410950b4\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyDefinitionMetadata.js\":\"b7154b10451b674a\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyDefinitionRegistry.js\":\"b72d042452d359e9\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyDisplayMode.js\":\"b83ae029365a070d\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertyRowCreation.js\":\"b2448f2600edc74f\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertySchemaCreation.js\":\"77665f8fe179a2fa\",\"/knowledge-medium/pr-preview/pr-1962/src/data/propertySeeds.js\":\"7b66e8b5d959ccef\",\"/knowledge-medium/pr-preview/pr-1962/src/data/recentsPage.js\":\"aab47afc4a476dca\",\"/knowledge-medium/pr-preview/pr-1962/src/data/refTargetComparableProperty.js\":\"9a0f13e8956a963e\",\"/knowledge-medium/pr-preview/pr-1962/src/data/referenceBlock.js\":\"297a84e3f0c534e3\",\"/knowledge-medium/pr-preview/pr-1962/src/data/rejectedUploads.js\":\"a1a6e4020f40a2ff\",\"/knowledge-medium/pr-preview/pr-1962/src/data/releasePowerSyncConnection.js\":\"442a0fc515737056\",\"/knowledge-medium/pr-preview/pr-1962/src/data/repo.js\":\"8fedf13794d31314\",\"/knowledge-medium/pr-preview/pr-1962/src/data/repoProvider.js\":\"decf1ca5d8348301\",\"/knowledge-medium/pr-preview/pr-1962/src/data/rowProperty.js\":\"d800785b8ef86565\",\"/knowledge-medium/pr-preview/pr-1962/src/data/searchFilter.js\":\"dc524baa7a752890\",\"/knowledge-medium/pr-preview/pr-1962/src/data/seedIdentityLedger.js\":\"5542b1ac85308036\",\"/knowledge-medium/pr-preview/pr-1962/src/data/stateBlocks.js\":\"673d63c6d604a8a9\",\"/knowledge-medium/pr-preview/pr-1962/src/data/structuralEditPolicy.js\":\"085026f61d1e5617\",\"/knowledge-medium/pr-preview/pr-1962/src/data/structuralInsert.js\":\"33c427aac1111e9e\",\"/knowledge-medium/pr-preview/pr-1962/src/data/subtreeDelete.js\":\"881edf44f03859c9\",\"/knowledge-medium/pr-preview/pr-1962/src/data/syncStreamLock.js\":\"6c829736e801a59d\",\"/knowledge-medium/pr-preview/pr-1962/src/data/syncedTableSqlRecognizer.js\":\"7de3a6e3781321d9\",\"/knowledge-medium/pr-preview/pr-1962/src/data/syncedTableWriteGuard.js\":\"c248d752d97636d2\",\"/knowledge-medium/pr-preview/pr-1962/src/data/targets.js\":\"e865235ba42b36ea\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeColors.js\":\"ac75dec48c944635\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeDefinitionMetadata.js\":\"d933f89602b5c260\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeDefinitionRegistry.js\":\"278601cfc1c24495\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeExtraction.js\":\"c5c575fda1ab4219\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeInitialValues.js\":\"aed9c31d2993f89b\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typePropertyGroups.js\":\"d171265377618370\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeSeeds.js\":\"bd8f7ff2dbb2079f\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typeTagger.js\":\"b9c327b82e202f74\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typedRecords.js\":\"51f9cae1d186b094\",\"/knowledge-medium/pr-preview/pr-1962/src/data/typesPage.js\":\"b819947ac906946e\",\"/knowledge-medium/pr-preview/pr-1962/src/data/userPrefs.js\":\"2407cc53ad7257b0\",\"/knowledge-medium/pr-preview/pr-1962/src/data/userSchemasService.js\":\"77fd5773bafc46c3\",\"/knowledge-medium/pr-preview/pr-1962/src/data/userTypesService.js\":\"8c52ee103c071f8a\",\"/knowledge-medium/pr-preview/pr-1962/src/data/valuePresetRegistry.js\":\"edbbf92bd6eb7c48\",\"/knowledge-medium/pr-preview/pr-1962/src/data/visibleChildren.js\":\"b4702349be1174ce\",\"/knowledge-medium/pr-preview/pr-1962/src/data/workspaceConversion.js\":\"5ca14fb50d1b1a24\",\"/knowledge-medium/pr-preview/pr-1962/src/data/workspaceFirstSync.js\":\"bd5df9a54245e0be\",\"/knowledge-medium/pr-preview/pr-1962/src/data/workspaceIdNamespace.js\":\"ce977ac6ce3a8e90\",\"/knowledge-medium/pr-preview/pr-1962/src/data/workspaceSchema.js\":\"8c50844b793a6cb6\",\"/knowledge-medium/pr-preview/pr-1962/src/data/workspaces.js\":\"4dafc254424eee46\",\"/knowledge-medium/pr-preview/pr-1962/src/data/writeAheadLog.js\":\"713e2f6f54ce5fdc\",\"/knowledge-medium/pr-preview/pr-1962/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/BlockPasteShellDecorator.js\":\"6379a95a8bebc92a\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/atTrigger.js\":\"56122ced541edc4f\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/autocomplete.js\":\"fed91f44f44368c1\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/codeMirrorExtensions.js\":\"40ef6326c358072c\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/contentFlush.js\":\"88c913d50e0b68f5\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/defaultInteractions.js\":\"619129fb88b68b1d\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/editSettleSignal.js\":\"33ad392c9e935754\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/insertImage.js\":\"6b70f65dac0370b2\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/referenceCompletionRange.js\":\"1c322cff0ced46b2\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/referenceTargetTypes.js\":\"2fd1f7448ff40ca0\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/syntaxContext.js\":\"6e3e434f51fb0abe\",\"/knowledge-medium/pr-preview/pr-1962/src/editor/triggerMatch.js\":\"c592b6729fb3ee41\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/AppRuntimeProvider.js\":\"9a77b2acba27d8f0\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/BlockFocusShellDecorator.js\":\"4ca38cd6c5c18af7\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/ExtensionRenderBoundary.js\":\"f6cd8bec333a8b09\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/PanelContentRecovery.js\":\"a6e9965a04623ead\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/apiCatalog.js\":\"b9498d3b2f764a0f\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/appRuntimeController.js\":\"856f79ca381ea31f\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/approveExtensionHere.js\":\"ee1e519688d863f6\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/armedCutAppMount.js\":\"ebb2feebf267c468\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/batchableKeyedStore.js\":\"13d11ed563f60a4d\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/blockInteraction.js\":\"698e0002eb457867\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/blockSelectionAction.js\":\"5787c568d784c56c\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/buildApprovalRecord.js\":\"f2a5e79db0966395\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/compileExtensionModule.js\":\"c47f491fcf568593\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/compiledModuleCache.js\":\"b1ebb5b9e25fd6a1\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/continuousGestures.js\":\"dbf0e1a4dd82eeb2\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/core.js\":\"58212c910a55641b\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/defaultRenderers.js\":\"21689c22bc6a7fe7\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/definitionFanoutAppMount.js\":\"da07469e998a461e\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/dialogAppMount.js\":\"11e73576aca4a800\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/dynamicExtensionSeeds.js\":\"15ee7630ed3b8bd0\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/dynamicExtensions.js\":\"21edb14647163219\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/exampleExtensions.js\":\"5e35092486d79160\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionApprovalStatus.js\":\"e49f97784c3c638a\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionImportPolicy.js\":\"b27b6b890a379f2c\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionLoadErrorToast.js\":\"6512921f1c7ad229\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionLoadErrors.js\":\"928e3c14e9cf1ac8\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionLookup.js\":\"f79492f2e79c3ad3\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionToggles.js\":\"1216f012f5e90941\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/extensionUtilitiesCss.js\":\"2d8e32698ebb8de5\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/kernelPageDeletionGuard.js\":\"58abe861d88e1acd\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/liveRuntime.js\":\"83f054c35dc74518\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/normalizeExtensionSource.js\":\"bc6270112858b9ab\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/openExtensionsSettings.js\":\"87a3c343594a9e4d\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/overridesCache.js\":\"6cdd9b1960111fef\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/pluginIds.js\":\"2acdf96863ab01f9\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/processorRejectionToast.js\":\"66ab63a9a919c774\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/runtimeActions.js\":\"fdee79cbdbc196bc\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/runtimeContext.js\":\"5b05da0d53e7a01d\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/staticAppExtensions.js\":\"6705821e0fd649db\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/staticDataExtensions.js\":\"61216541638dd018\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/toastAppMount.js\":\"935dc26458959342\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/transpileExtension.js\":\"2d9efaae7f457c47\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/useOverrides.js\":\"dcc32183d2fe7092\",\"/knowledge-medium/pr-preview/pr-1962/src/extensions/useShortcutSurfaceActivations.js\":\"d285b798142e3a44\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/discoverToggleTree.js\":\"0ecb62fac71ba2ac\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/facet.js\":\"15cee3bd828e17b5\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/resolveAppRuntime.js\":\"5f34fe78875a1f77\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/runtimeEvents.js\":\"5bbe1ef575634b59\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/togglable.js\":\"206ba22c1fb5fc81\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/variantFacet.js\":\"3007a9786dba6eca\",\"/knowledge-medium/pr-preview/pr-1962/src/facets/verbFacet.js\":\"8c43d5d51bbfbf28\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/block.js\":\"9e8dcc2c396dbe31\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/focusedChild.js\":\"4bcc779a3b5b20ef\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/propertySchemas.js\":\"6511cf827eb5ee75\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/typeRegistry.js\":\"5283fde94d50eecd\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useAncestorCrumbs.js\":\"104d120972a833fb\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useAutocompleteListbox.js\":\"91b686ec0dd4b3b6\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useDebouncedSearch.js\":\"de75a742119d5794\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useDebouncedValue.js\":\"55b5a312660ba31d\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useFacetValue.js\":\"9a74c65951be01a8\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useIsFocalRender.js\":\"9f915007e0566246\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useIsReadOnly.js\":\"d3213e58e997ae11\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useMaterializeBacklog.js\":\"0fea0dc12e9525ad\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useMinuteClock.js\":\"d0be199fdcaafe05\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/usePanelLayoutProjection.js\":\"1405d05707b60975\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/usePendingInvitations.js\":\"9d0c71bb917b774b\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useRendererRegistry.js\":\"f9e3b7b52ead6891\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useRetainedFieldRows.js\":\"9a4df932115218c5\",\"/knowledge-medium/pr-preview/pr-1962/src/hooks/useWorkspaces.js\":\"823e92623f96d333\",\"/knowledge-medium/pr-preview/pr-1962/src/lib/utils.js\":\"2ae4863e1c5f1181\",\"/knowledge-medium/pr-preview/pr-1962/src/main.js\":\"06411d83bc57504f\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/MarkdownImage.js\":\"093105cbc7dc9c19\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/blockSeparators.js\":\"f66c6e0c8a4b61aa\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/context.js\":\"cb203a1b9ca171a9\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/defaultMarkdownExtension.js\":\"f8923048282fad91\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/extensions.js\":\"dc9ac5d31398ea26\",\"/knowledge-medium/pr-preview/pr-1962/src/markdown/renderMarkdownHtml.js\":\"16a2e41adcf3ce82\",\"/knowledge-medium/pr-preview/pr-1962/src/minimal-editor.js\":\"44d5c3cbea65ee3c\",\"/knowledge-medium/pr-preview/pr-1962/src/paste/armedCut.js\":\"b1a12f5b5b62ea88\",\"/knowledge-medium/pr-preview/pr-1962/src/paste/captureMediaVerb.js\":\"357717e2942a0dac\",\"/knowledge-medium/pr-preview/pr-1962/src/paste/clipboard.js\":\"89ae9da2a866de77\",\"/knowledge-medium/pr-preview/pr-1962/src/paste/decision.js\":\"29320641fd567443\",\"/knowledge-medium/pr-preview/pr-1962/src/paste/operations.js\":\"0bbcafcfa18e2182\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/account-header/AccountHeaderItem.js\":\"cd87ef1701349b4e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/account-header/index.js\":\"96620fc7f0d86de5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"466df4b532f678a9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/askAgent.js\":\"9a3b7751389cba04\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/askedStore.js\":\"12777b5d541ad9ce\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"6a785c637b71f095\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/chipState.js\":\"800f09bef48ae46f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/dataExtension.js\":\"952b78c27126279d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/index.js\":\"0e3644ebd308a892\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"6fdf2b6dbdd052b5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/retryAgent.js\":\"0563cca62ecbe4e4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-dispatch-companion/schema.js\":\"61208f03ca5a1dcb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/AgentTokensDialog.js\":\"0f29662aa3f9cdd7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/BridgePairingDialog.js\":\"fdb7d0c5ffd08448\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/addMedia.js\":\"144ee97430640c15\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/backlinks.js\":\"a80559ab2c9bef9f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/block.js\":\"61a5c03ed350e7f9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/context.js\":\"02757cdb6660fb65\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/displayIds.js\":\"286f86ec3606d284\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/index.js\":\"b844e7b986ab7960\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/outline.js\":\"c2507250211e37a8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/properties.js\":\"a0b93b23fc76d572\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/refs.js\":\"4aac2358aa462d42\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"c1a3a38e10073fa7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/search.js\":\"d377df105c4e7bf1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/shared.js\":\"7d06cd71357f0542\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"1ee809319f2acee4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentViews/text.js\":\"63456d0adbf02868\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/agentWrites.js\":\"93efa44d08727057\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/authoringCatalog.js\":\"5b8e38efbd900105\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/blockRefTargets.js\":\"2b5cbafd28f6043b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/bridge.js\":\"825ac05345e9320a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/bridgeLoop.js\":\"9890d9214899e9cb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/changeHistory.js\":\"4561740d7f2260a7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/commands.js\":\"d5806bac586ebdee\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/commentsCommands.js\":\"c4da0c6a695ef6e5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/dataExtension.js\":\"33d3e7c9ab899e3c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/dataModelGuide.js\":\"bf42e5aa88049748\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/dayPropertyInputs.js\":\"00ba900d1944c5fc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/describeRuntime.js\":\"07014fd8ee90d48d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/extensionLint.js\":\"a9fa6bc4165a2ed6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/grainAudit.js\":\"819fe0a01058092a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/healthCommand.js\":\"d7393c5980641a26\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/index.js\":\"bfca0d9f0e9c036c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/presetIdentity.js\":\"c8b42553f964ada2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"085669d7c5784d55\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/readMedia.js\":\"e35d6ba8fe57ca70\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/schema.js\":\"1e76fabb3ad76bf8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/serialization.js\":\"6f3863611b56a7ae\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/targets.js\":\"79ea66187ac520ab\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/tokens.js\":\"cf0945cc2a61e1f8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/watchEvents.js\":\"6b737a43530adbad\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/workspaceGuard.js\":\"d67ea950d708d016\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/agent-runtime/writeCommands.js\":\"b1792239c16e4f39\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/AliasCollisionToast.js\":\"1c2fc06212bdea4a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/DuplicateNameBanner.js\":\"d97a52a222ffa38b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/collisionMerge.js\":\"dd2be924ee965563\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/dataExtension.js\":\"5d8a917460a89703\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/index.js\":\"02251aa66031dff5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/mergeCollisionAction.js\":\"a36eddbd36305320\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/pageStyling.js\":\"1671c2841d0e951d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/rejectionToast.js\":\"ea59e6a0ba25c058\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/alias/syncProcessor.js\":\"326956d4ebed354b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/actions.js\":\"26d9bf8a8b54a6c0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/addComment.js\":\"08b376587c12cd11\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/anchor.js\":\"ef2f53c8276d0e3a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/anchorState.js\":\"ef3c58767f1b9148\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/commentCard.js\":\"39041cbc281e2a40\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/commentLinks.js\":\"7166565b6ac7f95a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/commentMoveActions.js\":\"f5aaf2d5a9df18dd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/commentTargetPicker.js\":\"b35db219b0f8af07\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/confirmThreadDeletion.js\":\"724350a026803d2b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/container.js\":\"7101b7da563a2543\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/dataExtension.js\":\"b33eb25d3538a705\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/deleteComment.js\":\"a0d873d3227f1d3d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/highlights.js\":\"16af4756989acfb6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/index.js\":\"518018e7c84d8a49\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/linkedCommentsPill.js\":\"3324ef1f5b2e180a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/margin.js\":\"9c8c92083bb8d0ea\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/marginAnchorLinks.js\":\"5a9742738ce348bd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/marginSchema.js\":\"b66359b4524bb2f3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/newComment.js\":\"1128b2552a49bead\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/placement.js\":\"99497c68c0ee1833\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/queries.js\":\"356753f768efe6b5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/quotePosition.js\":\"94a827ddb4231ee1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/quotedIn.js\":\"86bd1883e0484be2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/quotedRange.js\":\"83a872cc0d7c3651\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/rangeRefs.js\":\"6aa285aa8b5c7e6c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/readHighlights.js\":\"816dd9bc860c69d3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/readSelection.js\":\"540319bc0c13907f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/readSelectionUi.js\":\"a5fec83de4b6d2ff\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/reanchor.js\":\"093e6e9203baa123\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/schema.js\":\"bbe9cdb54c9b88db\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/scope.js\":\"b7192fed9fd31dfa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/scopeThreads.js\":\"45f75920ad61b9b4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/splitRetarget.js\":\"129769a672bcd56f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/suggestionCard.js\":\"d7872132a1b8b9d3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/suggestions.js\":\"f3d7684970a9b77a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/summaries.js\":\"496b2308a8b08e07\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/summaryBatch.js\":\"2d31f611b98dc5c4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/surface.js\":\"692d42316317cc72\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/threadNavigation.js\":\"18e1d0df88af0a81\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/threads.js\":\"5bd100ee07dc0a90\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/ui.js\":\"0a8acfcb29e5f40e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/annotations/uiStore.js\":\"1f53b32cb2e57aec\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/app-intents/appIntents.js\":\"151a8fa7022d5a8a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/app-intents/index.js\":\"3244119aa704544e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/app-update-prompt/index.js\":\"7bf2d7cf44f2ed3d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/app-update-prompt/status.js\":\"eb889bf399efe7da\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"ab97070193f0b0eb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/MediaBlockRenderer.js\":\"30e5ab34a3b4308b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/MediaDownLaneReplicator.js\":\"23771849f5b6053e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/MediaUploadReconciler.js\":\"a0f3630b66020200\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/assetDownLane.js\":\"65bd19286adcd106\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/assetResolver.js\":\"b9e61966904f60ca\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/assetUpload.js\":\"01bdbd268a345c13\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/attachmentCleanerIO.js\":\"721e3d48ea5271d5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/supabaseAuditIO.js\":\"29e105dc2914a21d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/blobStore.js\":\"c6725baf5ca5df9f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/browserMedia.js\":\"6804e09443935c7a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/byteStore.js\":\"49df8f409b4b5be6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/cleanerIO.js\":\"aeaec50cd083faec\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/cleanupAttachments.js\":\"482bec0fc50cf145\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/dataExtension.js\":\"473448b7fb88eebe\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/downLane.js\":\"d739772a8741a6f3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/index.js\":\"99bc7e5758b88796\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/insertImageContribution.js\":\"6e3663a99bdf3b7c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/laneArming.js\":\"9564c038965e24e5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/laneLock.js\":\"b1db05b69e1bc9cb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/mediaBlock.js\":\"5deb73d5ea2622a6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/mediaCapture.js\":\"54b63529d85160d2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/mediaLanes.js\":\"3874d3f9fc8434a1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/mediaViewers.js\":\"ed8414d19b2d4674\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/mediaViewersFacet.js\":\"15b03c79cee58b2d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/pasteCapture.js\":\"16630c06194220d4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/resolver.js\":\"92d39302cf277cf1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/retryUploadsAction.js\":\"531e380ce0147edf\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/storagePaths.js\":\"1ada48afa0e2af7f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/uploadDrain.js\":\"8200fdac3c6aabf4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/uploadLaneStatus.js\":\"8b6a6fc4f5ec779f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/uploadReconcile.js\":\"7643e9be164382e8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/uploadRecovery.js\":\"3bb6fd45306ad2b0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/uploadStore.js\":\"afce9e79e6db357c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/attachments/useAssetObjectUrl.js\":\"3cc4ebfa4a518a00\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"eb6235e3bb3c700b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks-view/BacklinksViewSection.js\":\"103a238b027fb14e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks-view/facet.js\":\"5c0c14d780617790\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks-view/index.js\":\"9a2e424432963c10\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks-view/prop.js\":\"98c8dc35a7722590\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/BacklinkFilters.js\":\"7040a86bbfaba249\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"6fb33952f562fad0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/BlockEntry.js\":\"373489568f508796\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/LinkedReferences.js\":\"a618314a84fb9637\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"2b62e52885d2dc31\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/dailyNoteDefaults.js\":\"65cd8255cc2d1019\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/dataExtension.js\":\"f8634f8a38b90adf\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/edgeExclusions.js\":\"342e476d20f7e5ee\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/filterProperty.js\":\"91957fb82b8d5b1d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/index.js\":\"f4f01b7859d47623\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"8db5a59f0a44b630\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/applies.js\":\"5cb221185c790b0f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/countQuery.js\":\"fe3a1de116f343b9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/expansionStore.js\":\"e4eec9fae6c58101\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/index.js\":\"b55e70aba81afdd3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"9fcf386ec41e0114\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/presentationInvalidation.js\":\"62f98046b986af62\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/propertyEditorOverride.js\":\"198e917a2228db0c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/propertyFilter.js\":\"38ad888d5fae9be1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/query.js\":\"66f74dc3b01e1777\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/resolveFilter.js\":\"45174d3bb68030fd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/sourceBatch.js\":\"628ab7e1b09353ba\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/sources.js\":\"3f0564f11e7abada\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/useBacklinks.js\":\"f97b08d12dfc0ab4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"02c8f06436994303\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/birthday/BirthdayCelebration.js\":\"fcea44aaca8d9906\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/birthday/BirthdayOverlay.js\":\"43837baac09ad8ba\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/birthday/gate.js\":\"e331f4fbbf9faebf\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/birthday/index.js\":\"9b48fb130ef9a897\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/birthday/wolfTheme.js\":\"19601b62f9db0f86\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-drag/BlockDragLayer.js\":\"49667443cf231633\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-drag/dragController.js\":\"dc9071ee9d040305\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-drag/dropTarget.js\":\"6a7f77b90ad430db\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-drag/index.js\":\"ec6c7562bf70a070\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-drag/projection.js\":\"ad96f11538603f81\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-info/BlockMetaCard.js\":\"e2da373c209d8e95\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-info/index.js\":\"daa47dcc44d4b44d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/AddTagDialog.js\":\"ddb60ba9d2f38eb4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"e32e7e219f63fd36\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/TagNameIssueHint.js\":\"29ddc4314b18f3e2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/addTagAction.js\":\"604c8d23e2074f30\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/appendTag.js\":\"8789e01769a645ae\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/config.js\":\"66d160543a7b2fd3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/dataExtension.js\":\"de53ec8cbb8ab294\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/index.js\":\"9d54e9dd0c2625fa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/block-tagging/propertyEditorOverride.js\":\"4aeb9dcf89b29f31\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/BreadcrumbList.js\":\"18c888c61849d9cb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"8b1e2be93056d33d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/Breadcrumbs.js\":\"4cce6ab2875ba1a7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"e179027507db3003\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"0144e45261754a7f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/index.js\":\"dbbe10f3e423401b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"864d558ada12cfa2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/CharacterCountItem.js\":\"ab639fba9e5e179b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/ProfilePropertyEditor.js\":\"e08b6b58fe128119\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/actions.js\":\"cc263de29b30e721\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/blockType.js\":\"2c403b9008299d11\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/charCount.js\":\"728b57bf0fca0e01\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/dataExtension.js\":\"c3b48133e04699e3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/index.js\":\"166823ad9d19ea1f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/profiles.js\":\"fec32b7892dd8249\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/properties.js\":\"c0a3008e0c924747\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/subtree.js\":\"0a731254a8580581\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/character-counter/textCounts.js\":\"7b0c79c9c846fb85\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/colemak-keybindings/index.js\":\"d41f421fa410bf4a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/CommandPalette.js\":\"6e273e5567459b26\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/HeaderItem.js\":\"0377f40c4274efc0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/context.js\":\"395f4da831c9f4b4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/index.js\":\"699e55e17a54f3a0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/selection.js\":\"95bdb27be556f900\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/toggleStore.js\":\"b7207b37b4c2854e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/command-palette/useCommandPaletteActions.js\":\"90b799a3d7f7acf5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/ContributorBadges.js\":\"9587327718ce0ee5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/ProfilePicture.js\":\"3ebc00f6b17e2dc5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/author.js\":\"2db8613ed52ca2f5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/codeMirrorExtensions.js\":\"66358463cc618fb0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/dataExtension.js\":\"ef14a9e89a6d1b2c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/index.js\":\"69d77c0e5e96a420\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/mentionAutocomplete.js\":\"1ff03efd3162e6ba\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/processor.js\":\"d043c6c766290976\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/profiles.js\":\"733b2d8f043f402f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/queries.js\":\"bf190c095f7782ff\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/schema.js\":\"f86950fd112a8da6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/contributors/useCommentAuthor.js\":\"a4ad8dc6f52bd6d5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"cd52e9df65cd110d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/cursor-follows-scroll/followOrigin.js\":\"cc8a5455bdf95fa3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/cursor-follows-scroll/index.js\":\"593706cdb45da481\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"5b81756d235171af\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"9590a30b26335608\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/CalendarGrid.js\":\"61e748eafe8ee91e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DailyNotePicker.js\":\"ff60f9ffdafea74b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"59d5d297a9e9c783\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DateNavDecorator.js\":\"f547583994d7a3af\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DateScrubOverlay.js\":\"5c0b58c2ecbb4d33\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DayPropertyControl.js\":\"18bbd93eab60ee7b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/DayValueReferenceControl.js\":\"ca805fdd957f23bb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/HeaderItem.js\":\"e25bbf064b4804b5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/ReschedulePicker.js\":\"73a83c7817b6a946\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/SpreadDatesDialog.js\":\"184dbe3c13369eb9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/actions.js\":\"44d6c07f81e1225a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/blockDateAdapter.js\":\"c95a9d6158d10d6f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/calendar.js\":\"201dc87a70a144c1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dailyNotes.js\":\"30be3bae203e815b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dataExtension.js\":\"e416be38b9b3a6e0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dateScrubActions.js\":\"1dea284e31c1f335\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dateScrubGesture.js\":\"4d34f5c23d756c34\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dateScrubGestureActions.js\":\"0e8d9dc9a49c935e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dateScrubRecognizer.js\":\"6718f6d1d1753b64\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dayProperty.js\":\"45473d2ada4795ab\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"f90cb39cff4d27dc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/deletionGuard.js\":\"706b52c82ffab7d4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/dueQuery.js\":\"4744813e45eabae3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/index.js\":\"755da59aab70421b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/landing.js\":\"d6a2caa2bed071e7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/localSchema.js\":\"155599c54b0f9797\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/referenceDateAdapter.js\":\"5425260dec22f0be\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/rescheduleAction.js\":\"db208e264dcdb796\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/schema.js\":\"a49573a1b22f48ca\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/spreadBlockDates.js\":\"9ea496801f0bc549\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/spreadDatesAction.js\":\"999b92a74c782b81\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/today.js\":\"35195669d43c75e2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"77ee91e3a407c605\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"8f6cd5a4b238fae2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/audit.js\":\"f82ac7eef1e5b4ea\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/auditAction.js\":\"0b43040088d77921\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/auditRanges.js\":\"d80cc317a35dbaa8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/diagnosticsSource.js\":\"9892ea4e819aa32e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/divergenceScan.js\":\"0ddf626668f66627\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/index.js\":\"6e572bab4dddfa15\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/propertyChildrenChecks.js\":\"afd74698073cbe8b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/referencesMirror.js\":\"bd45a34f61df18f2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/rowJson.js\":\"8986a486aab422fb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/schedule.js\":\"c830a5dd28776c99\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/data-integrity/store.js\":\"e7ebeefd3bab7877\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-maintenance/action.js\":\"663d160f67b09c02\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-maintenance/index.js\":\"6e2960e02be2abf9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-maintenance/plugin.js\":\"bcedd2b50bd7a834\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"9d79afe881cc6e78\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/actions.js\":\"6a0ac1d7d8e2f096\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/changeMarker.js\":\"e53ebb834167314f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/diagnostics.js\":\"357fd692e83f276e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/fileSystemAccess.js\":\"3dee81ef7a17d292\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/filenames.js\":\"9f1722d7e84f169e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/index.js\":\"a93175dfa94cb717\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/mirror.js\":\"1cc339cbddba5b81\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/runLock.js\":\"006f5306dd87f67d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/runtimeHealth.js\":\"e30a9373ff845cd8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/schedule.js\":\"ffefd9a99228d93e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/db-mirror/store.js\":\"6feb391dfc7c4dfb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/default-themes/index.js\":\"895eb9c88a8bb614\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/default-themes/themes.js\":\"f985613ebe76e200\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/diagnostics/facet.js\":\"c91a0de6af44c23c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/diagnostics/useDiagnostics.js\":\"54aa1a1bee299feb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extension-prompts/dismissals.js\":\"603417a9d0c104ea\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extension-prompts/index.js\":\"a6e4512d423b7255\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extension-prompts/status.js\":\"f39f34c15eb849d0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extension-prompts/store.js\":\"ac111aceff6afa31\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"e017667135d91555\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/ExtensionsSettings.js\":\"331120d48c273d9b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/actions.js\":\"85bbc3ad1760df23\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/config.js\":\"cf0255514d820de9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/dataExtension.js\":\"17bd8436fe1ef372\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/effect.js\":\"450b299618fb2845\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/index.js\":\"e67d26b8307586f3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/propertyEditorOverride.js\":\"5e40edc71270e33f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extensions-settings/useToggleTree.js\":\"07796f87478247f1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extract-type/ExtractTypeDialog.js\":\"dad2a1332c276609\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"3d034912a98d1617\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extract-type/PropertyShapePicker.js\":\"aa23afe4d9200f1f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extract-type/action.js\":\"dbf9d907ebdc2c9f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/extract-type/index.js\":\"426d9c15c41b2d76\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/FindReplaceDialog.js\":\"ababaa3f92c9ea36\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/HeaderItem.js\":\"1611360b2c7682f9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/dataExtension.js\":\"2efdaffe90cb2ac1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/index.js\":\"a6f5cfad2d2f47ca\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/search.js\":\"a39ef8a77ca4ecf2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/toggleStore.js\":\"a5bf5a3cd39055e3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/LocationPropertyEditor.js\":\"435208bf80efcaf7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/MapView.js\":\"c178011ca797d2de\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/blockTypes.js\":\"497d9af3432d9096\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/codeMirrorExtensions.js\":\"b6d01bbd9c0de126\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/createOrFindPlace.js\":\"0f6a5c46a58724d0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/currentLocation.js\":\"a77e92a792f20a06\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/dataExtension.js\":\"e19ad2a17aa66ecb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/geoContentDecorator.js\":\"5e68b0752ff8fba9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/googlePlacesClient.js\":\"7f04edae18b2dc07\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/index.js\":\"3003c87d367f41c8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/locationsPage.js\":\"6cd189edb8b4f59c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/mapViewport.js\":\"0c5d45efa9feba1d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/pickCurrentLocation.js\":\"212eb7e5a266fb34\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/placeAutocomplete.js\":\"6608ddda33f0b7aa\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/placeNameCollision.js\":\"964eb26e54b1addd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/properties.js\":\"1108b3bd3f86901d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/propertyEditorOverrides.js\":\"84898f783530b201\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/query.js\":\"ee60e46f860ee474\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/geo/usePlaceSearch.js\":\"90d5af3e19cf8066\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"74574a951c77d705\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"3ecf346b0e49da33\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"d6f37d38b8f516f8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/config.js\":\"561fd4dccecca45c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/dataExtension.js\":\"294e45b6303dff29\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/facet.js\":\"7097c538002a9e0d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/grouping.js\":\"cc3fad8bfaefe000\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/index.js\":\"b62819465a66ca42\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"4ad0284db054c7ef\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/query.js\":\"a51ed935eb5f28be\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/resolveConfig.js\":\"5a8823ba90df813d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"0753d7abb1d4c152\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"31a8781f265cc2cb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/HtmlDocumentContent.js\":\"61c794db6b4ce589\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/HtmlFrame.js\":\"1acbd6e1ff2b8b23\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/actions.js\":\"da69050563bff3be\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/blockType.js\":\"b1d17a39011924ff\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/confirmRunScripts.js\":\"a58b58d956add863\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/dataExtension.js\":\"0ab9e9a88e5aa76a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/frameAnnotations.js\":\"83d0149a5e6357a3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/frameDocument.js\":\"9dcec6309c81e9e3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/frameTheme.js\":\"b26e7af5692beb93\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/index.js\":\"fb325d695a944ef4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/scriptConsent.js\":\"a2e2b47fc893a30e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/sourceMap.js\":\"423b80aedfea3b19\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/html-document/useDocumentScripts.js\":\"3469b106f90a2e00\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/index.js\":\"b361b4a4b2d0bc9a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/record.js\":\"5127978e188b6b3d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/recordStore.js\":\"87efb517a6d65230\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/responsiveness.js\":\"f23f522045e4c536\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/schedule.js\":\"897d664174ceeb3d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/interaction-metrics/sessionContext.js\":\"bffd3a14a60e5f47\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"5cde99d92428c7f0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"50ee5eedb7bd8750\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/actions.js\":\"b3c72c37bc525bd5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/config.js\":\"29f616501979e633\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/dataExtension.js\":\"2c783697ac933e54\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/effect.js\":\"59d1e94874bbfb94\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/index.js\":\"a31c1707fcdca886\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/keyCapture.js\":\"e3295a47679b0ff0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/overrideStore.js\":\"237f43b7cffd72d2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"356b1ecc08346890\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/HeaderItem.js\":\"fce2fc922b853bae\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/LeftSidebar.js\":\"00b0023dab6a8932\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/actions.js\":\"300e59284c9cb8de\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/facet.js\":\"b3c40d31875c9c5c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/index.js\":\"d56562d1d1dc5b12\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/shortcuts.js\":\"3901d26def7b75d3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/left-sidebar/toggleStore.js\":\"575e547628a1f144\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/merge-blocks/MergePicker.js\":\"9f22b6d2213676ff\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/merge-blocks/index.js\":\"949c451cd70e5280\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/merge-blocks/mergeAction.js\":\"a41341d4dc5eb051\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/merge-blocks/strategy.js\":\"0f67bc6a6faa3115\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-bottom-nav/Button.js\":\"ed437c1233a1b5d6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"34b29c28582dbda1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-bottom-nav/defaultItems.js\":\"0f26e28329dde396\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-bottom-nav/facet.js\":\"d7fc410cf09de8a8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-bottom-nav/index.js\":\"df061902fd382fbd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"7ab87ead7b41448c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-keyboard-toolbar/actions.js\":\"953a0eea8525888e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"7a9bf0dfb81c9802\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-keyboard-toolbar/facet.js\":\"fa13bc44425bd8b2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/mobile-keyboard-toolbar/index.js\":\"5c383f4a5564b932\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/MoveDestinationPicker.js\":\"b8eff1f949b9d6f8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/blockSubtreeMembership.js\":\"6097b076695fd0d6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/contextMenuItem.js\":\"397204295d2a09a3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/index.js\":\"a898ade5c785fd3e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/moveAction.js\":\"0221102f33a2987c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/moveBlocks.js\":\"9c5358f622907624\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/move-blocks/selectionAfterMove.js\":\"7514b53cfe8e96e3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/TutorialBanner.js\":\"af659a4e6f3eefe2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/action.js\":\"91b79124a303a6b5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/bannerDismissal.js\":\"22b72a07ab34d70d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/documents/cheatSheet.js\":\"70f77513c93b12f6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/index.js\":\"19ad83858a8bdf25\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/keys.js\":\"b76239d2f5043f24\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/landing.js\":\"c366b51c05323648\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/outline.js\":\"c45a524ec36f1d80\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/onboarding/seed.js\":\"0303f789929b29d2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/PerfTrendDialog.js\":\"9d1ef446555d4dc0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/analyze.js\":\"3a8252c144254c86\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/diagnosticsSource.js\":\"6ceac034c6dd2a46\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/index.js\":\"2d4d22de8dd40348\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/load.js\":\"63207873cf161245\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/monitorRun.js\":\"a2fe174b9854eb67\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/schedule.js\":\"14b28f3bc98a615b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/series.js\":\"04e0c4cade44373f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/store.js\":\"007e176ea861d75a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/trendAction.js\":\"98c4aa08cf4c91d8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/perf-monitor/verdict.js\":\"42c2d1a8081c9cce\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/plain-outliner/clickToEditAction.js\":\"f9827b1ccf7408ba\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/plain-outliner/index.js\":\"3fe8378e3796b1e8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/plain-outliner/interactions.js\":\"b3ae0db4f09c2a26\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"914ec8db142efa54\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/MigrationGate.js\":\"a7da9e4610900e00\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/MigrationGateDialog.js\":\"b1d505b923fdeda4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/action.js\":\"1523fc2c714f57f3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/index.js\":\"47e07f60ec8eb3d7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/localRunMessage.js\":\"34f838402be59bb1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/plugin.js\":\"256fc58ef3662254\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/progressReport.js\":\"04233d75ec332a75\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/properties-migration/sweepProgress.js\":\"0c60660159a0e752\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/FieldRowRenderer.js\":\"e97e75fe3d2bd966\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/ValueRowRenderer.js\":\"09ddc1d433ac9df0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/actions.js\":\"f9f4eed96821dc14\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/autocomplete.js\":\"5ab5f3b8f1368054\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/fieldRow.js\":\"a43f5a1b33f76f7d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/index.js\":\"820d8902fa66604d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/referenceWarning.js\":\"de741d8eb77b169e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/valueAutocomplete.js\":\"107b8afe86165b26\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/property-rows/valueSchema.js\":\"37807f9f42a8244c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/HeaderItem.js\":\"154a05c6260f8d06\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/QuickFind.js\":\"c08065b842a870e1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/index.js\":\"224f483866e1cedb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/recents.js\":\"626f10ec3ed80abb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/resultItems.js\":\"d879d88e435f1d1d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/selection.js\":\"e0fa722a40412ed3\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/quick-find/toggleStore.js\":\"5d9276dd1fe873f7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/recents/HeaderItem.js\":\"8b99099f1cfd18c7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/recents/RecentsPageBlockRenderer.js\":\"6079268a70d96f6f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/recents/grouping.js\":\"702b5286871b91a6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/recents/index.js\":\"d6448bc111218aeb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/recents/target.js\":\"1543081e7906d1d2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/codeMirrorExtensions.js\":\"b023a72da2956a71\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/contentPrefill.js\":\"d84d71e851ab7bc7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/dataExtension.js\":\"b78428ae39a098d0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/index.js\":\"a4d1482c07775b8c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"0a30f4b65b4425cf\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/invalidation.js\":\"43e30184c3a4bc85\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/localSchema.js\":\"0afbc9bcc64eee87\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/blockrefs/index.js\":\"0f34208d9ffe8132\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"e300b1136be72653\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/index.js\":\"e25f1f54b05f95ee\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/referenceNode.js\":\"a44c40183939aeab\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/remark-reference-occurrences.js\":\"cd5fbb8979699ddd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"299aaf8fa6da1815\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/wikilinks/index.js\":\"b2cb8c9f7108c28e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"700d71f53d71205f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"a1c49628071aade0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/mergeRetargetProcessor.js\":\"11f3d4df9ae5ed44\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/parseFence.js\":\"7f99fb0b67314f37\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/referenceParser.js\":\"f0e7278d136a837b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/referenceProjection.js\":\"5c8c37ab660a9308\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/referencesProcessor.js\":\"659d786b2ebd817d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/renameProcessor.js\":\"0556f534f0e293fc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/references/spanReplacement.js\":\"260f6335fd91573a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/rich-paste/htmlToOutline.js\":\"35078e42449b53d7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/rich-paste/index.js\":\"f242785cbe534d1d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/rich-paste/normalizeClipboardDom.js\":\"b62cebd7667d572c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/rich-paste/pasteDecision.js\":\"9a415231e129b2cc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/action.js\":\"a2fc5e2881625c2b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/blockIds.js\":\"3b03aceef5e7f85e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/content.js\":\"0416baca06f75b73\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/effect.js\":\"1156d567b71ab55e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/ids.js\":\"2c910f938b3cc954\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/import.js\":\"0950805e36697cf7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/index.js\":\"dc35255149e3d5bf\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/plan.js\":\"8a0c6980dfdd1dd4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/plugin.js\":\"9d43ae68e51867a7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/promotion.js\":\"2c90ebf006647137\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/properties.js\":\"e43f122cf8e9fcb7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/references.js\":\"cc43a965750c3682\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/report.js\":\"1183d86604cdb945\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/roamMemo.js\":\"aae077eab2257bc7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/runtime.js\":\"ba547d16a2b75e84\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/schemaReconciliation.js\":\"a1dafc624cf22a0b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/srsMarkers.js\":\"51ec96cb298bfc0b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/todo.js\":\"5b5767e26b5a400c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/typeCandidates.js\":\"9a779a1709e26a62\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/roam-import/types.js\":\"f078a2987ec27351\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/search-health/index.js\":\"c38bb1dfaeb999d5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/search-health/store.js\":\"35e73243d7c0105b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/HeaderItem.js\":\"1580647a6162938a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"b0cf239d0869e415\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/index.js\":\"c2498d5a88314b0c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/model.js\":\"5ee78cc7299ab13b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/toggleStore.js\":\"8bf238b933f80a83\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/shortcut-help/useKeyInspector.js\":\"a06a0307573b9fd7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"10311eae020405f4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/ShellDecorator.js\":\"710280a064ae71eb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/actions.js\":\"99e572454c056771\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/exclusionsFacet.js\":\"2b7ec01f505bd748\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/index.js\":\"827accdf482f641b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/shell.js\":\"30213987bb738d99\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/surface.js\":\"0fedca608d68b910\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/spatial-navigation/walker.js\":\"126d22174366f39d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/RescheduleToast.js\":\"19066d48ef34ec8e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/dataExtension.js\":\"bdf539f475befe65\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/index.js\":\"704f01e4165712a1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/indicator.js\":\"ff92f3a934d25e7f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/moveSrsState.js\":\"f747cd54b2c24e87\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"5819cb86e706ad7e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/scheduler.js\":\"2fac4e422bd60345\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/schema.js\":\"f7f8f856f8122b82\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"caf056dc92cc9605\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/srsClipboard.js\":\"aeb23cf01daf2f7d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"37b2974b97d0b4a2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/DailyNoteReviewHint.js\":\"2f099d9f61e99db5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/DeckPicker.js\":\"05d26a12225ccc0b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/ReviewControls.js\":\"41a359c2df60e204\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/ReviewDeckRenderer.js\":\"2ef964f7e19440de\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/ReviewSession.js\":\"ebacaed9a858408b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/actions.js\":\"300c40e2b0c1a287\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/archive.js\":\"f9187f580403917f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/dataExtension.js\":\"77e0177ef24eb648\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/deck.js\":\"0112e3ffb625e450\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/dueQuery.js\":\"5c8564addc4c8768\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/gradeDecision.js\":\"f77f9c4e9511a0d7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/index.js\":\"05ff95a55ac76b14\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/keyHints.js\":\"56d976407bb28fc4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/reviewCardLayout.js\":\"43e32318f9d35011\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/reviewProgress.js\":\"54c05a4e15c83077\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/schema.js\":\"5a2275d2c5a09b74\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/srs-review/useDueCards.js\":\"f5b17779bf555e90\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/startup-metrics/index.js\":\"29e312e649ab36b1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/startup-metrics/record.js\":\"20ae9b2ce73480da\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/storage-persistence/index.js\":\"3dbad8b05d484512\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/storage-persistence/persistenceStatus.js\":\"88c1669dee99d32a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/storage-persistence/requestAction.js\":\"5abea792187862d9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/supertags/TypeChipsDecorator.js\":\"5cf31212a9b1dcb5\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/supertags/codeMirrorExtensions.js\":\"cd6e9ce0dd2a9a30\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/supertags/index.js\":\"3cacccba15624a55\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/supertags/typeAutocomplete.js\":\"03f785a9d7b15203\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"8b25ea2b6186c47c\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/actions.js\":\"76b11e091b8656c4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/anchor.js\":\"e82d6af0827782ea\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/events.js\":\"8ac4a0bde13f911f\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/gestureActions.js\":\"8a40334833be072b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/index.js\":\"f39055f25178a06a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"a1b13af323eaaa2d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/sync-metrics/collect.js\":\"9fc1a543f8959a06\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/sync-metrics/index.js\":\"9efd7bfb052efdae\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/sync-metrics/record.js\":\"bd24c381fb00f49e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/RejectionDialog.js\":\"813480f23850eab7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/SystemStatusHeaderItem.js\":\"ce6d99900310ea98\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/index.js\":\"633b806d0656498e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/model.js\":\"9746cbd86851a9f1\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/queueCounts.js\":\"3eef962e01206282\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/rejectedHelpers.js\":\"77dd67d42fc2af5a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/rematerializeAction.js\":\"97bb2d7ed4cdac50\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/system-status/useHysteresis.js\":\"3185b8cf257e3392\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/ColumnHeaders.js\":\"2004fce88a1c1111\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/QueryUi.js\":\"9288c28fc2b0baa2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/TableLayout.js\":\"f817d59574c067ca\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/actions.js\":\"006c2d1451f0c9be\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/cellEdits.js\":\"f60cdf3a89ac64d7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/childrenViews.js\":\"5ac52e82178b3bbc\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/columns.js\":\"37e07cd85b311274\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/controller.js\":\"3d599a58c0507923\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/convert.js\":\"d7f414c284e3da80\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/dataExtension.js\":\"f1a88b102ffa8c7b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/index.js\":\"f6be48971bea6c39\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/keys.js\":\"8640116ac6795629\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/model.js\":\"512707bda1095f55\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/QueryText.js\":\"c7e052f2dfee9695\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/backfill.js\":\"9c33ad4630f2cbb8\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/completion.js\":\"43cf2b2238d8c2cd\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/format.js\":\"978eb41aad7e0609\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/parse.js\":\"256dd4110d5b4d0b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/queryValue.js\":\"7256d957c6084bad\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/registrations.js\":\"5daabf2efd0463d7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/query/source.js\":\"e088dda7a14bb857\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/registry.js\":\"ca12a050a0954643\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/rowGutter.js\":\"da671be5cf5509f6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/rowVerbs.js\":\"5351dc6a6510c3c7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/schema.js\":\"406a835f682fcbce\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/tables/sort.js\":\"cb8a67e7203e377e\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/theme-toggle/effect.js\":\"f45d0f306b122418\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/theme-toggle/index.js\":\"f37744080edc30ae\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/theme-toggle/theme.js\":\"f9843300ed578933\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/todo/actions.js\":\"6466f5dc8d0f2825\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/todo/dataExtension.js\":\"83d8c3831fc81424\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/todo/index.js\":\"b18e88d727a063b6\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/todo/schema.js\":\"c17e604957f5376d\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/TouchSelectionLayer.js\":\"a118f39e9e784060\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/actions.js\":\"0ae17ef9fa4fc478\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/defaultItems.js\":\"b9e00b02ebc54921\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/facet.js\":\"5ce037f77faa6ba9\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/holdRecognizer.js\":\"6e6868fb369c6cbb\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/touch-selection/index.js\":\"22923825db785d69\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/update-indicator/UpdateIndicator.js\":\"23c9ebe3a00d23db\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/update-indicator/index.js\":\"d54277b18002b613\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/update-indicator/loadTimes.js\":\"9929910d34da4849\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/VideoNotesRenderer.js\":\"9eb1cd01588e3173\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/VideoPlayerRenderer.js\":\"3809c1f70633d7ce\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/VideoTimeStamp.js\":\"9dd18b5705d3ff1b\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/actions.js\":\"43bf1c6b8de93ca0\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/index.js\":\"5d992f445f561f37\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/markdown.js\":\"a4cc7579f21c0f45\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/notes.js\":\"345e18cf06470794\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/registry.js\":\"43e2e317be839a89\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/remark-timestamps.js\":\"d5750e1c5f382a7a\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/video-player/view.js\":\"5f92fb8f00d06d62\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-link-hints/LinkHints.js\":\"f87c7d10d244c559\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-link-hints/index.js\":\"51da7065cb1984e7\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-link-hints/model.js\":\"47e465cd273109c2\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-link-hints/settings.js\":\"7a317754febb0773\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-normal-mode/actions.js\":\"d3fdf7dd3f7c2728\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-normal-mode/index.js\":\"c554c5dbe94bd2db\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/vim-normal-mode/interactions.js\":\"76d8b46fd254f6c4\",\"/knowledge-medium/pr-preview/pr-1962/src/plugins/workspace-header/index.js\":\"56ab8bf31f914ffd\",\"/knowledge-medium/pr-preview/pr-1962/src/registerServiceWorker.js\":\"311f5306a650b05c\",\"/knowledge-medium/pr-preview/pr-1962/src/requestPersistentStorage.js\":\"69e817f2e1708261\",\"/knowledge-medium/pr-preview/pr-1962/src/services/authRequestDeadline.js\":\"44759b9a43fdc0e8\",\"/knowledge-medium/pr-preview/pr-1962/src/services/authStorage.js\":\"bfaaa5d670438fd2\",\"/knowledge-medium/pr-preview/pr-1962/src/services/powersync.js\":\"e85566f61a7506b4\",\"/knowledge-medium/pr-preview/pr-1962/src/services/supabase.js\":\"9819dda595d496ca\",\"/knowledge-medium/pr-preview/pr-1962/src/services/uploadErrorClassifier.js\":\"7f3ad9cd481b652c\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/ActiveContexts.js\":\"f20d6e690c9d14e9\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/HotkeyReconciler.js\":\"884e71a563a0be77\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/WipeLocalDataDialog.js\":\"5543a1daa7baf995\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/actionDispatch.js\":\"591cf323330d9c8c\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/actionKeyHints.js\":\"c4b3e8d7fc07dc37\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/actionRefItems.js\":\"54a68dc3fc8bd23a\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/applyKeybindingOverrides.js\":\"37bfa55a82facd23\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/blockActions.js\":\"e8a989fdbc93d48c\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/blockMergeGesture.js\":\"92bdb47773c8fea5\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/canonicalizeChord.js\":\"4899514677285fec\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/defaultContexts.js\":\"12772488eebf9f98\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/defaultShortcuts.js\":\"4fd27600a3955fe7\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/effectiveActions.js\":\"53dfb9e0a0663878\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/formatChord.js\":\"4b23d16be547ed57\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/gestureAction.js\":\"debd4b49faf9274c\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/gestureBinding.js\":\"879e5e124a09455b\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/holdRegistry.js\":\"b654fb35bd276587\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/keybindingConflicts.js\":\"43c361bb878d2ceb\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/keybindingOverrides.js\":\"1f2b6f1fb4a175d9\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/pointerAction.js\":\"591d396a37a2d627\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/resolve.js\":\"98b689342dcc0d09\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/runAction.js\":\"02b77299e781ceb5\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/sequenceMatcher.js\":\"5cd798a06d81cda0\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/types.js\":\"fb94523e6e6ba4a3\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/useActionContext.js\":\"273afea99a31f1a3\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/useActionDiscovery.js\":\"8954a61606963fff\",\"/knowledge-medium/pr-preview/pr-1962/src/shortcuts/utils.js\":\"09eaa7a2976b5e42\",\"/knowledge-medium/pr-preview/pr-1962/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1962/src/sw/bootStore.js\":\"8ff810e718df5154\",\"/knowledge-medium/pr-preview/pr-1962/src/sw/previewDatabases.js\":\"dbd1c438f7da26d1\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/byteTransform.js\":\"8ad5b3da461805fd\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/attachmentCleaner.js\":\"dda2707faeb761b4\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/attachmentParts.js\":\"324baada932bf1bc\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/bundleParts.js\":\"80d995943a6e5244\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/bundleRecord.js\":\"c99c4c62f6345159\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/manifest.js\":\"6550620cb18b8c82\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/takeBundle.js\":\"94fe8a51807fd770\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/bundle/verifyBundle.js\":\"143b143643970138\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/cleaningStage.js\":\"cdffb791b956db4f\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/conversionKey.js\":\"fcfe4d66dac33afb\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/conversionServer.js\":\"a31fee9f64d9aaee\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/flip.js\":\"dec3e40c33d687b2\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/flipAttempts.js\":\"e531974b6fce8654\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/pages.js\":\"1817a648f7e99468\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/preflight.js\":\"f4cdb80cc692a27d\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/reseal.js\":\"fcdc880dc4ceb034\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/runConversion.js\":\"f17e4cbe870ca29a\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/runLock.js\":\"1c1ee61de2b1112b\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/sealing.js\":\"0da1ae1c7f74c6ab\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/sealingStage.js\":\"39d644871090f7a2\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/stage.js\":\"9c603891f47cb45c\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/conversion/verifyReseal.js\":\"e92c884317d97988\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/aad.js\":\"3fcf45ec3e4151a2\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/aead.js\":\"aaff6029472fbfae\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/base32.js\":\"7b68d09b807c05d3\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/base64url.js\":\"3e7748c2ac21f19b\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/binaryEnvelope.js\":\"339cf2c2588dcc2c\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/byteAead.js\":\"de11e7296906b583\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/canary.js\":\"ab893691e83bb2bf\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/contentHash.js\":\"d07981dc1b4f55af\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/contentKey.js\":\"899e3e20366d915a\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/derivedIdNamespace.js\":\"29ddc4ee4e67d42d\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/envelope.js\":\"e364aa2d68a283cc\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/hex.js\":\"6bea9bfbd891cb5d\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/sha256Hex.js\":\"62407e5a4e7c68a4\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/crypto/workspaceKey.js\":\"082c82f1d9847791\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/conversionState.js\":\"2a3531d4858f6353\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/flows/createEncryptedWorkspace.js\":\"a2f8317661e56400\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/flows/pastedKey.js\":\"2acd4d7f8540427a\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"3ff644b08dc04896\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/flows/upgradeWorkspacePin.js\":\"8c9a6df7c4292cae\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/keyStore.js\":\"e4cbbd923bd84ef1\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/mintWorkspaceKey.js\":\"52ea84eac9d8ff8c\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/modePin.js\":\"2c114a9ffb6a9d5a\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/openWorkspaceKeys.js\":\"a02b3cb6dbd6a705\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/resolveWorkspaceEntry.js\":\"4cf1563fd88ddad1\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/resolver.js\":\"a3d8247dc5619fae\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/keys/workspaceAccess.js\":\"9ca7f6822f90b51e\",\"/knowledge-medium/pr-preview/pr-1962/src/sync/transform.js\":\"9e9e631302a66a5a\",\"/knowledge-medium/pr-preview/pr-1962/src/themeBootDefaults.js\":\"7af2026adccd94cd\",\"/knowledge-medium/pr-preview/pr-1962/src/types.js\":\"b5d7a7d0de3f9d3d\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/ClientLocalSettings.js\":\"cf81c2dd31bacda8\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/abortableSleep.js\":\"fc4464df79d9ddd7\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/array.js\":\"3a9ac9c18603b745\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/backlinkAutocomplete.js\":\"5dd0ca4079f5e621\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/blockCrumbs.js\":\"abc7d793edd360f0\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/blockrefAutocomplete.js\":\"72c9a73488564a30\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/cadencedIdleJob.js\":\"8c1ee3637bae0a23\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/callbackSet.js\":\"e4ce43d4cacae16c\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/clientId.js\":\"3987104810868a8d\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/codemirror.js\":\"b4a690d615cc03ce\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/codemirrorCompletion.js\":\"65809126b656e15b\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/copy.js\":\"ae22322304921b0f\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/dailyPage.js\":\"bf13294ccd8bc2a7\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/dbForensics.js\":\"ee702b08bb6b5738\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/dbForensicsHooks.js\":\"44bf09e1be9f2a15\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/deleteBlockThroughUi.js\":\"4d9c5a7c04c6f879\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/dialogs.js\":\"11c33a61944955c5\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/dom.js\":\"5dd42913895b2efd\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/downloadBlob.js\":\"fff80af8c695a265\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/drawnWalk.js\":\"ffbbe2553fb7f9cd\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/exportSqliteDb.js\":\"0883362dbc07a371\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/fileSystemAccess.js\":\"96f0c4d020c02347\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/flipSlide.js\":\"c325b5f23fbf9c21\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/fnv1a.js\":\"37038b44e59c8dc1\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/formatBytes.js\":\"b47e9f3870cd6291\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/fuzzyRank.js\":\"d0a3aea44ac30e29\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/idbKeyedStore.js\":\"bc8534f2f88a8963\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/idleCallbackPolyfill.js\":\"35326e8510258324\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/keyboardAwareScroll.js\":\"5c9652ba6f6aaaf2\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/keyboardViewport.js\":\"9a0c5a044abe75d4\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/lastWorkspace.js\":\"63872328f96212bc\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/layoutColumns.js\":\"51de201442212e26\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/layoutSessionDom.js\":\"0a656ba1194252ff\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/layoutSessionId.js\":\"80b589ef3f742bc6\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/linkClickGestures.js\":\"23b467274663b172\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/linkTargetAutocomplete.js\":\"7462068361ec7cdb\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/localDbCorruption.js\":\"f7cfa3f914f23782\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/localDbRecovery.js\":\"2a8a4580ae93d7a7\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/markdownParser.js\":\"205f021afa008b76\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/memoize.js\":\"e1834fca79f30618\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/nameFieldCommit.js\":\"32f05e0204082ecb\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/nameList.js\":\"e12e1c2afd557a5a\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/navigation.js\":\"d2dfcdce16e289ac\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/omnilinerNamespace.js\":\"d82245aa433aac2f\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/opfsPageScan.js\":\"4e88e4ab491e491f\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelClearance.js\":\"76cc9afda203800b\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelHistory.js\":\"c2a141bb44a6dfa4\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelLanes.js\":\"c83f154f908a9724\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelLayoutProjection.js\":\"48619f2485e67c79\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelScrollAnchor.js\":\"8f173ee56ccef12d\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/panelUrlFlags.js\":\"38f989062e2924d5\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/platform.js\":\"f2cd96bb135dfede\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/pluralize.js\":\"30216949f21a1045\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/propertyCreation.js\":\"ec28762f344063a1\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/propertyNavigation.js\":\"c38a9b0aaabf8323\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/propertyValueContext.js\":\"aaae501f61b49b90\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/react.js\":\"4832fc2ad327676b\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/relativeDate.js\":\"d3e82082ecb3c9bd\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/relativeTime.js\":\"299ef454408258ec\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/renderScope.js\":\"806eb8f3c4e6668b\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/resolvedThenable.js\":\"36bf728db8f589b9\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/routing.js\":\"e838db0e7ba697da\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/safeMode.js\":\"0c269196b1e339a1\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/scheduleIdle.js\":\"9e4739368effcfd9\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/screenWakeLock.js\":\"f0616e40fb48bf04\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/selection.js\":\"56dd031e7ea56c14\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/softKeyboardGrab.js\":\"60aab7da10b954f7\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/startupTimeline.js\":\"f9c759ecde85611f\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/state.js\":\"43461c1da7b36b9b\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/string.js\":\"433644c54762b153\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/surfaceZoom.js\":\"a7c0b95b5c48bc92\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/time.js\":\"eaf922d6dcb849cf\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/toast.js\":\"829d5377d610cf0f\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/toggleStore.js\":\"6e6410c8f852ef67\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/untilStopped.js\":\"3520637e8fe13d71\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/userActivity.js\":\"e19da3965426644d\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/viewTransition.js\":\"f8f5c1656ac2edce\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/viewport.js\":\"fada566bfad64a0e\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/webLock.js\":\"e34d8891117c305b\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/workspaceRecovery.js\":\"aace5bcbac901140\",\"/knowledge-medium/pr-preview/pr-1962/src/utils/workspaceSnapshotStore.js\":\"b8086e47f93ae0e8\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-compiler-runtime.js\":\"ad0d01449b1dc496\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-client.js\":\"33752d6bf99f7751\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-server-edge.js\":\"975b33c4db17785e\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-server.js\":\"96ba357605a653af\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-static-edge.js\":\"43bb44bfaaa9ef0f\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-static.js\":\"ecd9de6c717dc88a\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom-test-utils.js\":\"7bac115c70c68bd9\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-dom.js\":\"d48516c91bc7b59f\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react-jsx-runtime.js\":\"975d3f705665ff5f\",\"/knowledge-medium/pr-preview/pr-1962/src/vendor/react.js\":\"9bc9d07d1122e0ba\",\"/knowledge-medium/pr-preview/pr-1962/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1962/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1962/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

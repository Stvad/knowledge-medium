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
		buildId: "c52be0304466-8a439fb4",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1963/\":\"ad1734d594cb6544\",\"/knowledge-medium/pr-preview/pr-1963/index.html\":\"ad1734d594cb6544\",\"/knowledge-medium/pr-preview/pr-1963/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1963/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1963/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1963/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1963/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1963/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1963/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1963/assets/FacadeVFS-BkNDGiNV.js\":\"540dc393b11f3418\",\"/knowledge-medium/pr-preview/pr-1963/assets/OPFSCoopSyncVFS-fJzA8WLg.js\":\"586236d8446ff8ab\",\"/knowledge-medium/pr-preview/pr-1963/assets/OPFSWriteAheadVFS-BH8mUeVg.js\":\"96422086e95a79b1\",\"/knowledge-medium/pr-preview/pr-1963/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1963/assets/wa-sqlite-DQb5lUho.js\":\"171aa5c526923597\",\"/knowledge-medium/pr-preview/pr-1963/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1963/assets/wa-sqlite-async-DtWi5YNR.js\":\"110d718e090eac10\",\"/knowledge-medium/pr-preview/pr-1963/assets/worker-BmfH93VE.js\":\"240115e89defa337\",\"/knowledge-medium/pr-preview/pr-1963/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1963/chunks/app-DCX70F1j.js\":\"53e9d62580bc08c1\",\"/knowledge-medium/pr-preview/pr-1963/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1963/index.js\":\"2f10f77af75b9021\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1963/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1963/assets/AccessHandlePoolVFS-Cl1fsz1i.js\":\"468e13655c277a9a\",\"/knowledge-medium/pr-preview/pr-1963/assets/IDBBatchAtomicVFS-BIaEYwmO.js\":\"8e35d2d9baa41665\",\"/knowledge-medium/pr-preview/pr-1963/assets/MemoryVFS-BrO4csgd.js\":\"b43d9d76f835a442\",\"/knowledge-medium/pr-preview/pr-1963/assets/SimpleOpfsFileSystem-bNhtS_h0.js\":\"9dfa5a51d84c1a6c\",\"/knowledge-medium/pr-preview/pr-1963/assets/mc-wa-sqlite-CmbdMme7.js\":\"83f9b6d476904915\",\"/knowledge-medium/pr-preview/pr-1963/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1963/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1963/assets/mc-wa-sqlite-async-l2ROlK-Z.js\":\"c3f3a015c2544b80\",\"/knowledge-medium/pr-preview/pr-1963/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1963/chunks/AccessHandlePoolVFS-CRrwnsrp.js\":\"6623ee3eb5562a1d\",\"/knowledge-medium/pr-preview/pr-1963/chunks/FacadeVFS-Cc_cRDeZ.js\":\"1e1d8ecb7238fb04\",\"/knowledge-medium/pr-preview/pr-1963/chunks/IDBBatchAtomicVFS-BaPA8OxQ.js\":\"a8d72fe911330510\",\"/knowledge-medium/pr-preview/pr-1963/chunks/MemoryVFS-D3M6JKdT.js\":\"492b7df733a21204\",\"/knowledge-medium/pr-preview/pr-1963/chunks/OPFSCoopSyncVFS-BHQ7SW_B.js\":\"695b6967a03f1be4\",\"/knowledge-medium/pr-preview/pr-1963/chunks/OPFSWriteAheadVFS-BYsk2Nb6.js\":\"1f77788e970c3ae8\",\"/knowledge-medium/pr-preview/pr-1963/chunks/Preview-BdmfzvFp.js\":\"555a45e3b43f9e1d\",\"/knowledge-medium/pr-preview/pr-1963/chunks/SimpleOpfsFileSystem-DpRrzhY1.js\":\"f53a6ebe7c0c496a\",\"/knowledge-medium/pr-preview/pr-1963/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1963/chunks/card-Cud2fsur.js\":\"ecbad1d2d782bccc\",\"/knowledge-medium/pr-preview/pr-1963/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1963/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1963/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1963/chunks/dist-Y5HehFCj.js\":\"c0aa5bed75310c5d\",\"/knowledge-medium/pr-preview/pr-1963/chunks/freezeExtensionImports-C2zncAM7.js\":\"e1aadfabd63373a9\",\"/knowledge-medium/pr-preview/pr-1963/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1963/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1963/chunks/mc-wa-sqlite-CwLp-0_I.js\":\"374fb532e6053e67\",\"/knowledge-medium/pr-preview/pr-1963/chunks/mc-wa-sqlite-async-C8Eg0A8n.js\":\"b6b1ea26d8fa10cf\",\"/knowledge-medium/pr-preview/pr-1963/chunks/react-BPlk-erC.js\":\"8049763c459f500d\",\"/knowledge-medium/pr-preview/pr-1963/chunks/react-Bg1XI7Dt.js\":\"29061dc7b9452b21\",\"/knowledge-medium/pr-preview/pr-1963/chunks/react-Br6xFoMO.js\":\"dc2c878abbeb326e\",\"/knowledge-medium/pr-preview/pr-1963/chunks/react-BuZN39oc.js\":\"e2f909e91bd9b461\",\"/knowledge-medium/pr-preview/pr-1963/chunks/react-CYvnoQzv.js\":\"4961094b74bd67df\",\"/knowledge-medium/pr-preview/pr-1963/chunks/react-CkOx3IBI.js\":\"5671791755e626e7\",\"/knowledge-medium/pr-preview/pr-1963/chunks/react-dom-server-legacy.browser.production-CrXxeDtQ.js\":\"bad40df68f6f75d6\",\"/knowledge-medium/pr-preview/pr-1963/chunks/react-dom-server.browser.production-zW1jFavq.js\":\"5814d103d38e9b2b\",\"/knowledge-medium/pr-preview/pr-1963/chunks/react-dom-server.edge.production-LGXDBjGJ.js\":\"e338afb6bbb29198\",\"/knowledge-medium/pr-preview/pr-1963/chunks/react-h_Dir7xs.js\":\"da26c50d060dc66e\",\"/knowledge-medium/pr-preview/pr-1963/chunks/react-nyC-n2IL.js\":\"68a0bc0d455c32b6\",\"/knowledge-medium/pr-preview/pr-1963/chunks/server.browser-DsZ8sCgN.js\":\"4a183d9a5be472ad\",\"/knowledge-medium/pr-preview/pr-1963/chunks/textarea-30KwP0NM.js\":\"5987a49c6eb60489\",\"/knowledge-medium/pr-preview/pr-1963/chunks/ui-Cchr8rP8.js\":\"d0ce1d943a43b58d\",\"/knowledge-medium/pr-preview/pr-1963/chunks/wa-sqlite-C-FQU1yu.js\":\"1449f5588a6d8e10\",\"/knowledge-medium/pr-preview/pr-1963/chunks/wa-sqlite-async-C9eaDpIM.js\":\"9dc8e62fa28a02c4\",\"/knowledge-medium/pr-preview/pr-1963/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1963/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1963/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1963/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1963/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1963/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1963/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1963/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1963/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1963/src/App.js\":\"c87858e693d9e844\",\"/knowledge-medium/pr-preview/pr-1963/src/appUpdate.js\":\"cdf471db9594a808\",\"/knowledge-medium/pr-preview/pr-1963/src/appVersion.js\":\"b6bb408dbfef7e56\",\"/knowledge-medium/pr-preview/pr-1963/src/bootstrap/initialLayout.js\":\"e116211d8ee51b46\",\"/knowledge-medium/pr-preview/pr-1963/src/bootstrap/openWorkspaceData.js\":\"8746b60a68b14e59\",\"/knowledge-medium/pr-preview/pr-1963/src/bootstrap/resolveWorkspace.js\":\"bc16b857bb0916c2\",\"/knowledge-medium/pr-preview/pr-1963/src/bootstrap/workspaceBootstrap.js\":\"384d69801020afdb\",\"/knowledge-medium/pr-preview/pr-1963/src/components/BlockComponent.js\":\"6ec6d6e649b0699f\",\"/knowledge-medium/pr-preview/pr-1963/src/components/BlockCrumbs.js\":\"f3bb67c31d30e296\",\"/knowledge-medium/pr-preview/pr-1963/src/components/BlockEditor.js\":\"f9708daaad74439e\",\"/knowledge-medium/pr-preview/pr-1963/src/components/BlockLoadingPlaceholder.js\":\"63b6943751507595\",\"/knowledge-medium/pr-preview/pr-1963/src/components/BlockProperties.js\":\"6485e893f632cc26\",\"/knowledge-medium/pr-preview/pr-1963/src/components/BlockSearchPicker.js\":\"eeed266db9445a21\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ConfirmBulkDeleteDialog.js\":\"a544b1b9507c4e01\",\"/knowledge-medium/pr-preview/pr-1963/src/components/DividerHandle.js\":\"e424b0f057e23fe8\",\"/knowledge-medium/pr-preview/pr-1963/src/components/DraftEditor.js\":\"648fd2ee48eb226c\",\"/knowledge-medium/pr-preview/pr-1963/src/components/GutterPill.js\":\"8d2a31458491ec5e\",\"/knowledge-medium/pr-preview/pr-1963/src/components/Header.js\":\"4cbd4a399b352b1f\",\"/knowledge-medium/pr-preview/pr-1963/src/components/LazyBlockComponent.js\":\"d4f641ac2bcf708c\",\"/knowledge-medium/pr-preview/pr-1963/src/components/Login.js\":\"32e4a6d9c6fd77c2\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ZoomableSurface.js\":\"5746be20e951e027\",\"/knowledge-medium/pr-preview/pr-1963/src/components/editModeKeepalive.js\":\"ac37f887ec656e66\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyDisplay/PropertyDisplayScope.js\":\"23eb25f33a73c5f9\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"7308e1e358e40eb6\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyEditors/RefPropertyEditor.js\":\"a06d8dbbe50b957a\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyEditors/RefTargetTypePicker.js\":\"ea4d5ebebba60121\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyEditors/SelectPropertyEditor.js\":\"a87134e9ae666dca\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyEditors/TypesPropertyEditor.js\":\"4d5079668071da0d\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyEditors/defaults.js\":\"f2fd121423edb155\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyEditors/kernelValuePresets.js\":\"e11c9256183cc637\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyEditors/selectablePresets.js\":\"8c2a62267247116d\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyEditors/typesPropertyUi.js\":\"e91eb3100cf1ca28\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyPanel/AddPropertyForm.js\":\"65d7243322a3b823\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyPanel/PropertyPicker.js\":\"29bf2471a945dbac\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyPanel/PropertyRow.js\":\"a237e8e6ee436ae0\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyPanel/Rows.js\":\"821c367400cd49aa\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyPanel/actions.js\":\"d039e3c056d9e5b4\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyPanel/declarationOnly.js\":\"2db6ab07cf8f14b7\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyPanel/layout.js\":\"d814dd24c5b70fbb\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyPanel/model.js\":\"a50b23d55077203f\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyPanel/shapeUi.js\":\"92aacbdb0582c189\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyPanel/shapes.js\":\"93bae5581088072d\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyPanel/usePropertyEditingActivation.js\":\"a9c3d319f9dd445e\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyPanel/visibility.js\":\"60d9a151434d7c7b\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyPanelSections.js\":\"270cded0b16d2cc9\",\"/knowledge-medium/pr-preview/pr-1963/src/components/references/BlockEmbed.js\":\"2bfa4809f944043e\",\"/knowledge-medium/pr-preview/pr-1963/src/components/references/BlockLink.js\":\"0da784fce64acfcc\",\"/knowledge-medium/pr-preview/pr-1963/src/components/references/BlockRef.js\":\"fe4f437213d81f8d\",\"/knowledge-medium/pr-preview/pr-1963/src/components/references/CompactReferenceLink.js\":\"fc384d9cc618ac7b\",\"/knowledge-medium/pr-preview/pr-1963/src/components/references/ReferenceLink.js\":\"e2090259b2174d8b\",\"/knowledge-medium/pr-preview/pr-1963/src/components/references/cycleGuard.js\":\"bc2cc2e9918270d6\",\"/knowledge-medium/pr-preview/pr-1963/src/components/references/cycleGuardContext.js\":\"cae76bcdfdb552b7\",\"/knowledge-medium/pr-preview/pr-1963/src/components/references/linkInteraction.js\":\"ed52cfedb4a25d9b\",\"/knowledge-medium/pr-preview/pr-1963/src/components/references/referenceLayout.js\":\"475d807a7e295d9b\",\"/knowledge-medium/pr-preview/pr-1963/src/components/references/useBlockRefAncestors.js\":\"d62b3f41100f2c56\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/BlockGutter.js\":\"ea0ac775c16dc4fa\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/BlockInfoDialog.js\":\"95e2a266557b0bfd\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/BlockReadText.js\":\"8a1b86de0443b010\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/BlockTypeBlockRenderer.js\":\"b3e0909b01967211\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/BulletHoverCard.js\":\"3148390f991ab83d\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/CodeMirrorContentRenderer.js\":\"460aaf8a84d50e80\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"59984b252209dade\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/ColumnResizeHandles.js\":\"e0696cd27f08bdd2\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"328ff499e65dcf3d\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/DefaultBlockRenderer.js\":\"b12baf774a2adbda\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/LayoutRenderer.js\":\"a24693fdd30733b9\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/MarkdownContentRenderer.js\":\"662d08a86fb0f3fa\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/MissingDataRenderer.js\":\"bbb3cefc4efd9f24\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/PanelRenderer.js\":\"1d85b163ab298d45\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/PropertySchemaBlockRenderer.js\":\"05e4d8ecd1f75465\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/TopLevelRenderer.js\":\"cbe638a2d05fb1b9\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/blockGutterMode.js\":\"9877146d0946dbc0\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/blockTitleText.js\":\"fa22b4048e90f82c\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/fieldCreationKeydown.js\":\"6a6f503e2dc05354\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/layoutRootContext.js\":\"2c6e2f88542c3ccc\",\"/knowledge-medium/pr-preview/pr-1963/src/components/typeChip/TypeChip.js\":\"7e7a02a9baa3a624\",\"/knowledge-medium/pr-preview/pr-1963/src/components/typeChip/chipStyle.js\":\"0da68fea87533d8a\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/anchored-floating.js\":\"a8b264fb2b82b0bf\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/button.js\":\"2a9ff29d3a35fa43\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/card.js\":\"8469f9e0d2857307\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/checkbox.js\":\"f74427cbee3cfcc6\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/collapsible.js\":\"02e5c46293c775d7\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/command.js\":\"9e572d97f8b4a659\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/context-menu.js\":\"0c0bc8f03a6b3a41\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/dialog.js\":\"d14827ce1760b1b9\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/dropdown-menu.js\":\"a8930f0f3cf0e05a\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/floating-listbox.js\":\"1f9dd9f64f9e29ef\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/index.js\":\"e2ea489d7aa0e465\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/input.js\":\"f16c3b326bf5cce8\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/kbd.js\":\"477ebd4657fcd571\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/label.js\":\"799c22e76159b43b\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/textarea.js\":\"75c53b43b3194448\",\"/knowledge-medium/pr-preview/pr-1963/src/components/useEditModeYieldKeepalive.js\":\"2369db935ab04391\",\"/knowledge-medium/pr-preview/pr-1963/src/components/util/BootFallback.js\":\"5c75707780418f5f\",\"/knowledge-medium/pr-preview/pr-1963/src/components/util/FocusedRowLazyMount.js\":\"4c70b6b6250c0b27\",\"/knowledge-medium/pr-preview/pr-1963/src/components/util/LazyViewportMount.js\":\"90918f2d30ef9e7b\",\"/knowledge-medium/pr-preview/pr-1963/src/components/util/LocalDbCorruptionFallback.js\":\"9c7407f873e72865\",\"/knowledge-medium/pr-preview/pr-1963/src/components/util/error.js\":\"1d79a719b3aeea96\",\"/knowledge-medium/pr-preview/pr-1963/src/components/util/lazyMountRegistry.js\":\"1804abc74faa7ec5\",\"/knowledge-medium/pr-preview/pr-1963/src/components/util/suspense.js\":\"11016603292019b2\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/CreateWorkspaceDialog.js\":\"59b3c91495eab712\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/PendingInvitations.js\":\"e4113a5f35ba430a\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/SyncProgress.js\":\"87e0fe521eef99c2\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/UnlockProgress.js\":\"1143462f82cb6069\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/WorkspaceKeyGate.js\":\"3be8a18c0ad97f96\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/WorkspaceSettingsDialog.js\":\"f1a09ab5fd26ce4c\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/WorkspaceSwitcher.js\":\"586e60c68bbe2d70\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/WorkspaceSyncGate.js\":\"4eef59790315c5ba\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/conversion/ConversionFlow.js\":\"912de8963bf8f9bd\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/conversion/ConversionFlowHost.js\":\"325145b28633bc25\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/conversion/EncryptionSection.js\":\"aa2f57d5a04e1dc9\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/conversion/attachmentPrompts.js\":\"ef775254edac8dd2\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/conversion/bundleFolderPrompts.js\":\"b4218995733891a4\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/conversion/conversionFlowDeps.js\":\"83a739222fc3c7db\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/conversion/conversionFlowStore.js\":\"b068294eeca2591d\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/conversion/flowUi.js\":\"aa63067d879be1fe\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/conversion/useConversionRun.js\":\"a546756db9af0824\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/keyUi.js\":\"3820ef4fa185dc1f\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/useCloseOnKeyLoss.js\":\"cd90d36565161c76\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/useCloseOnServerE2ee.js\":\"1074b1e8568e2480\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/workspaceUnlocked.js\":\"c036135973f60c50\",\"/knowledge-medium/pr-preview/pr-1963/src/context/backgroundSubtree.js\":\"9e9fab4d67170639\",\"/knowledge-medium/pr-preview/pr-1963/src/context/block.js\":\"7ba70587e3da8554\",\"/knowledge-medium/pr-preview/pr-1963/src/context/layoutWsContext.js\":\"a7e8344b616c6d14\",\"/knowledge-medium/pr-preview/pr-1963/src/context/propertyDisplay.js\":\"e9ae9f4b364f33e5\",\"/knowledge-medium/pr-preview/pr-1963/src/context/repo.js\":\"964da4c63f85a16b\",\"/knowledge-medium/pr-preview/pr-1963/src/data/aliasClaim.js\":\"e6f181ffcc27f159\",\"/knowledge-medium/pr-preview/pr-1963/src/data/aliasSeatNamespace.js\":\"7477877b42c4d6e7\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/blockData.js\":\"a7304ff70369afe1\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/blockType.js\":\"79ed9748ca86afd6\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/changeScope.js\":\"7a861f42681fb7eb\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/codecs.js\":\"584dc72569ebe46a\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/derivedData.js\":\"f74b6bd1e1517324\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/errors.js\":\"083346c79faf422c\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/events.js\":\"5ef9b1f3963b464c\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/handle.js\":\"fdcdca767aede639\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/index.js\":\"9750ec13edd302b8\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/mutator.js\":\"57ef954e4051b857\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/processor.js\":\"b870cdc868b086ec\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/propertySchema.js\":\"d598eb56ccc19da4\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/query.js\":\"d33ea17225734d97\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/sameTxProcessor.js\":\"da95ae713b8c7c41\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/schema.js\":\"fdcdca767aede639\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/tx.js\":\"fdcdca767aede639\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/typedBlockQuery.js\":\"7909592126c45844\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/user.js\":\"d3cb9e4a9f8dcd48\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/valuePresetCore.js\":\"1fd2cf1bcd12d0a0\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/valuePresets.js\":\"ffd6abf995c038ff\",\"/knowledge-medium/pr-preview/pr-1963/src/data/attachmentCleanerIOVerb.js\":\"0405a6ef9bd98e09\",\"/knowledge-medium/pr-preview/pr-1963/src/data/block.js\":\"9cb0974a348d12de\",\"/knowledge-medium/pr-preview/pr-1963/src/data/blockCache.js\":\"00e3f5f67dbd3ce4\",\"/knowledge-medium/pr-preview/pr-1963/src/data/blockId.js\":\"078ff72837cd4f00\",\"/knowledge-medium/pr-preview/pr-1963/src/data/blockLiveness.js\":\"a17484f77a1361f5\",\"/knowledge-medium/pr-preview/pr-1963/src/data/blockMerge.js\":\"2f084a0a7acc4e10\",\"/knowledge-medium/pr-preview/pr-1963/src/data/blockSchema.js\":\"51da4a693d9e746d\",\"/knowledge-medium/pr-preview/pr-1963/src/data/blockTypeLookup.js\":\"c24c54cf3a9c7c96\",\"/knowledge-medium/pr-preview/pr-1963/src/data/blockTypes.js\":\"6cf59accb0ecdb2b\",\"/knowledge-medium/pr-preview/pr-1963/src/data/childrenView.js\":\"9d07bffa78f8325b\",\"/knowledge-medium/pr-preview/pr-1963/src/data/clientContext.js\":\"f3bc090ac63bdfeb\",\"/knowledge-medium/pr-preview/pr-1963/src/data/dbFileSiblings.js\":\"b591c977a8123a95\",\"/knowledge-medium/pr-preview/pr-1963/src/data/definitionSeeds.js\":\"274fe130681cf4fd\",\"/knowledge-medium/pr-preview/pr-1963/src/data/derivedIds.js\":\"c3f20ac64b2aba25\",\"/knowledge-medium/pr-preview/pr-1963/src/data/drawnSubtree.js\":\"22b8efd0f84926de\",\"/knowledge-medium/pr-preview/pr-1963/src/data/facetBridge.js\":\"7a4e76b0afbcc876\",\"/knowledge-medium/pr-preview/pr-1963/src/data/facets.js\":\"00618b96da87c94c\",\"/knowledge-medium/pr-preview/pr-1963/src/data/globalState.js\":\"46660c702c89de87\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/aliasClaimRederiveProcessor.js\":\"4e90bc86731938c3\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/ancestorBatch.js\":\"00ac2a4f4eb455ea\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/blockTypeTypeifyProcessor.js\":\"644d5f59120bb606\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/clientSchema.js\":\"67058d93ea0060ea\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/commitPipeline.js\":\"c33e09f46d8aa47d\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/devAssertions.js\":\"724a16c1927b4436\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/firstSync.js\":\"ad0904d483bebfb0\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/freshInitialLoad.js\":\"b9119c56e3a2f7bc\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/graphBackfillClaim.js\":\"22e92d3fd6823db0\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/handleStore.js\":\"e8368ea4b76bf6e2\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/idleMarkerJobs.js\":\"5e2e3eaa50be9ff2\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/initialDownload.js\":\"76c3e26bc7b4e274\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/initializeClientDatabase.js\":\"5a525d138f87fb42\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/jsonCanonical.js\":\"ddbea75ff8243cba\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/kernelInvalidation.js\":\"5ad95953cc585e56\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/kernelProcessors.js\":\"34036e7e2899b872\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/kernelQueries.js\":\"3d27444b18f5ea45\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/mergeTypeMembershipProcessor.js\":\"b3c21947903a6058\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/normalizeReferencesProcessor.js\":\"55756212046cab2d\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/poolInstrumentation.js\":\"8eb7311432b71b46\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/processorRunner.js\":\"707011dfa7bf9b6c\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/propertyCellBackfill.js\":\"9f1070db48e94d7e\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/propertyChildMint.js\":\"c22b0a2040bde8b8\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/propertyChildrenProcessor.js\":\"1c2fb700114dc82f\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/propertyDefinitionChangeProcessor.js\":\"977a64f00f7c65f5\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/propertyDefinitionSynthesis.js\":\"efce2609f4f814e3\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/propertyKeyScan.js\":\"50c475e88c234643\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/propertySchemaResolution.js\":\"5a36f2fdf1fe35d5\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/propertyValueEdits.js\":\"cd17b8dee9b385dc\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/raiseProtocol.js\":\"864da3f70a2031ae\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/readBatch.js\":\"8eda774114179b6a\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/readerCatchUp.js\":\"e23a54d230375c1b\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/refProjection.js\":\"6f78b7741f5a43f1\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/referenceTargetLookups.js\":\"d764dc969f016a8c\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/referenceTargetProcessor.js\":\"77f81d18625b7573\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/replayMerge.js\":\"f57c7d046dd74ee7\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/sqlBinds.js\":\"385fdc214e22cfce\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"8499d6c0ff3a4f9b\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/syncObserver/arrivalProcessors.js\":\"91035c0b65e346c8\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/syncObserver/invalidate.js\":\"17ffc3238d5bc256\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/syncObserver/materialize.js\":\"f1bf042cf0ddc963\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/syncObserver/observer.js\":\"bc79dfca61ca9e39\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/syncObserver/reconcile.js\":\"6e8e8aa57ff67d29\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/timingMetrics.js\":\"1d8b577bb5b8312e\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/treeQueries.js\":\"22d3c79ade784791\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/txEngine.js\":\"f82192585d12bb23\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/txSnapshots.js\":\"ba6532cfc0a00baa\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/typedBlockQuery.js\":\"a995866045f62ae8\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/undoManager.js\":\"7d7d4561f0941827\",\"/knowledge-medium/pr-preview/pr-1963/src/data/invalidation.js\":\"27b7c93915ee283f\",\"/knowledge-medium/pr-preview/pr-1963/src/data/kernelDataExtension.js\":\"39e2327ad1ec8b78\",\"/knowledge-medium/pr-preview/pr-1963/src/data/kernelPage.js\":\"7cfdd57fe2ff3a0d\",\"/knowledge-medium/pr-preview/pr-1963/src/data/kernelValuePresetCores.js\":\"77167dd8f3f0e87b\",\"/knowledge-medium/pr-preview/pr-1963/src/data/localDbCorruptionSignal.js\":\"c621ade6daaf5c65\",\"/knowledge-medium/pr-preview/pr-1963/src/data/localDbStorage.js\":\"6bf8e45f437f2ff6\",\"/knowledge-medium/pr-preview/pr-1963/src/data/localDbVfs.js\":\"76c0017cdc447e21\",\"/knowledge-medium/pr-preview/pr-1963/src/data/localSchema.js\":\"87bff6fac3906ec0\",\"/knowledge-medium/pr-preview/pr-1963/src/data/maintenance.js\":\"dbc357e1c02858b9\",\"/knowledge-medium/pr-preview/pr-1963/src/data/mergeProperties.js\":\"f3cfa2c85768698a\",\"/knowledge-medium/pr-preview/pr-1963/src/data/metricsConsoleHook.js\":\"f9f537d0bc108105\",\"/knowledge-medium/pr-preview/pr-1963/src/data/migrationsPage.js\":\"3b8add7829149b53\",\"/knowledge-medium/pr-preview/pr-1963/src/data/mutators.js\":\"c74a56aba3071595\",\"/knowledge-medium/pr-preview/pr-1963/src/data/orderKey.js\":\"a0725705338e378f\",\"/knowledge-medium/pr-preview/pr-1963/src/data/orderKeyPlacement.js\":\"1624228322f45e7c\",\"/knowledge-medium/pr-preview/pr-1963/src/data/outlineSurface.js\":\"7236e9384e6c5b2c\",\"/knowledge-medium/pr-preview/pr-1963/src/data/pendingEditorContent.js\":\"f734e47029155fea\",\"/knowledge-medium/pr-preview/pr-1963/src/data/pendingUploadsSql.js\":\"4dc226df74e1a9e8\",\"/knowledge-medium/pr-preview/pr-1963/src/data/pluginStateExtensions.js\":\"c6c76c6a2d48f336\",\"/knowledge-medium/pr-preview/pr-1963/src/data/powerSyncLogger.js\":\"362a56a3f7a0f811\",\"/knowledge-medium/pr-preview/pr-1963/src/data/projectorRuntime.js\":\"48abf19bd6bc58bc\",\"/knowledge-medium/pr-preview/pr-1963/src/data/properties.js\":\"77aed23d91d0d698\",\"/knowledge-medium/pr-preview/pr-1963/src/data/propertiesPage.js\":\"a837774a2b7d6a70\",\"/knowledge-medium/pr-preview/pr-1963/src/data/propertyChildren.js\":\"0f5bb3d06e3f4385\",\"/knowledge-medium/pr-preview/pr-1963/src/data/propertyDefinitionFanout.js\":\"274867d4f13edf85\",\"/knowledge-medium/pr-preview/pr-1963/src/data/propertyDefinitionMetadata.js\":\"0a3758aa47e4e749\",\"/knowledge-medium/pr-preview/pr-1963/src/data/propertyDefinitionRegistry.js\":\"bd87c6db665f985f\",\"/knowledge-medium/pr-preview/pr-1963/src/data/propertyDisplayMode.js\":\"9bcf2ee4626433a5\",\"/knowledge-medium/pr-preview/pr-1963/src/data/propertyRowCreation.js\":\"e3c379451a8fdda2\",\"/knowledge-medium/pr-preview/pr-1963/src/data/propertySchemaCreation.js\":\"5e751fc9f6350d2d\",\"/knowledge-medium/pr-preview/pr-1963/src/data/propertySeeds.js\":\"3c1634e9bf356239\",\"/knowledge-medium/pr-preview/pr-1963/src/data/recentsPage.js\":\"e81f4982787970f5\",\"/knowledge-medium/pr-preview/pr-1963/src/data/refTargetComparableProperty.js\":\"f377688f2a7be228\",\"/knowledge-medium/pr-preview/pr-1963/src/data/referenceBlock.js\":\"2d00dcefd4b26685\",\"/knowledge-medium/pr-preview/pr-1963/src/data/rejectedUploads.js\":\"ec3461bd2706cd17\",\"/knowledge-medium/pr-preview/pr-1963/src/data/releasePowerSyncConnection.js\":\"c19f488282e80b8a\",\"/knowledge-medium/pr-preview/pr-1963/src/data/repo.js\":\"a6055073bfe4f9d0\",\"/knowledge-medium/pr-preview/pr-1963/src/data/repoProvider.js\":\"d46d870801531d96\",\"/knowledge-medium/pr-preview/pr-1963/src/data/rowProperty.js\":\"388453bed9f35f84\",\"/knowledge-medium/pr-preview/pr-1963/src/data/searchFilter.js\":\"9819b5e1fb0d79d3\",\"/knowledge-medium/pr-preview/pr-1963/src/data/seedIdentityLedger.js\":\"15db0bfb41030e93\",\"/knowledge-medium/pr-preview/pr-1963/src/data/stateBlocks.js\":\"60b2aff4c1d5c063\",\"/knowledge-medium/pr-preview/pr-1963/src/data/structuralEditPolicy.js\":\"007d7d5aae74263d\",\"/knowledge-medium/pr-preview/pr-1963/src/data/structuralInsert.js\":\"52e65deb96bcb95f\",\"/knowledge-medium/pr-preview/pr-1963/src/data/subtreeDelete.js\":\"a85aaa22d4c41077\",\"/knowledge-medium/pr-preview/pr-1963/src/data/syncStreamLock.js\":\"72b98397733c6a94\",\"/knowledge-medium/pr-preview/pr-1963/src/data/syncedTableSqlRecognizer.js\":\"98e53cbf27fa87b9\",\"/knowledge-medium/pr-preview/pr-1963/src/data/syncedTableWriteGuard.js\":\"265a058b73bae960\",\"/knowledge-medium/pr-preview/pr-1963/src/data/targets.js\":\"b2d51f52df613701\",\"/knowledge-medium/pr-preview/pr-1963/src/data/typeColors.js\":\"505ecd998be9ad8a\",\"/knowledge-medium/pr-preview/pr-1963/src/data/typeDefinitionMetadata.js\":\"d072f41fd682f6e5\",\"/knowledge-medium/pr-preview/pr-1963/src/data/typeDefinitionRegistry.js\":\"401e11403f27cb87\",\"/knowledge-medium/pr-preview/pr-1963/src/data/typeExtraction.js\":\"2169b18249696b9e\",\"/knowledge-medium/pr-preview/pr-1963/src/data/typeInitialValues.js\":\"f9e6c82745ba22b9\",\"/knowledge-medium/pr-preview/pr-1963/src/data/typePropertyGroups.js\":\"0a45d66cf7550fdd\",\"/knowledge-medium/pr-preview/pr-1963/src/data/typeSeeds.js\":\"1cda72a1026f806c\",\"/knowledge-medium/pr-preview/pr-1963/src/data/typeTagger.js\":\"f65391b185a803d1\",\"/knowledge-medium/pr-preview/pr-1963/src/data/typedRecords.js\":\"c99d3d91d3b956ab\",\"/knowledge-medium/pr-preview/pr-1963/src/data/typesPage.js\":\"5e527a343a646a46\",\"/knowledge-medium/pr-preview/pr-1963/src/data/userPrefs.js\":\"803ec62bbdddfc6f\",\"/knowledge-medium/pr-preview/pr-1963/src/data/userSchemasService.js\":\"94144678f0e02c0f\",\"/knowledge-medium/pr-preview/pr-1963/src/data/userTypesService.js\":\"427ff58dcc8edbe3\",\"/knowledge-medium/pr-preview/pr-1963/src/data/valuePresetRegistry.js\":\"1a8cd30363769c8f\",\"/knowledge-medium/pr-preview/pr-1963/src/data/visibleChildren.js\":\"7d49901826ff0b5f\",\"/knowledge-medium/pr-preview/pr-1963/src/data/workspaceConversion.js\":\"2a49a14034a686cc\",\"/knowledge-medium/pr-preview/pr-1963/src/data/workspaceFirstSync.js\":\"fc764d3c3e633681\",\"/knowledge-medium/pr-preview/pr-1963/src/data/workspaceIdNamespace.js\":\"681f2d0c8f0ecbc3\",\"/knowledge-medium/pr-preview/pr-1963/src/data/workspaceSchema.js\":\"8a6d4f9e26755dc3\",\"/knowledge-medium/pr-preview/pr-1963/src/data/workspaces.js\":\"af539ce070ad3b22\",\"/knowledge-medium/pr-preview/pr-1963/src/data/writeAheadLog.js\":\"e034ed15c62abd8e\",\"/knowledge-medium/pr-preview/pr-1963/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1963/src/editor/BlockPasteShellDecorator.js\":\"90728fb65c552d60\",\"/knowledge-medium/pr-preview/pr-1963/src/editor/atTrigger.js\":\"45e0c4ed42b809ca\",\"/knowledge-medium/pr-preview/pr-1963/src/editor/autocomplete.js\":\"ec04baff4b8e5fc9\",\"/knowledge-medium/pr-preview/pr-1963/src/editor/codeMirrorExtensions.js\":\"e155af90cf8831a7\",\"/knowledge-medium/pr-preview/pr-1963/src/editor/contentFlush.js\":\"fa9b6bdb4f3bb9c9\",\"/knowledge-medium/pr-preview/pr-1963/src/editor/defaultInteractions.js\":\"104006bf59d40f06\",\"/knowledge-medium/pr-preview/pr-1963/src/editor/editSettleSignal.js\":\"2832c8b2a0b5e4f4\",\"/knowledge-medium/pr-preview/pr-1963/src/editor/insertImage.js\":\"b54bc86bea8fa061\",\"/knowledge-medium/pr-preview/pr-1963/src/editor/referenceCompletionRange.js\":\"9cb6825e2ec53bc8\",\"/knowledge-medium/pr-preview/pr-1963/src/editor/referenceTargetTypes.js\":\"46af48da55f42f4b\",\"/knowledge-medium/pr-preview/pr-1963/src/editor/syntaxContext.js\":\"ecf1478e1550d232\",\"/knowledge-medium/pr-preview/pr-1963/src/editor/triggerMatch.js\":\"210906b30ca96870\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/AppRuntimeProvider.js\":\"1f2fd998d186c378\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/BlockFocusShellDecorator.js\":\"185ffb4e266f0d2f\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/ExtensionRenderBoundary.js\":\"a019f31ccc204821\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/PanelContentRecovery.js\":\"2a74f699aff79181\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/apiCatalog.js\":\"2f6f6623443f91d0\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/appRuntimeController.js\":\"461e8333a00cfa12\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/approveExtensionHere.js\":\"41fd3993badfd9fb\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/armedCutAppMount.js\":\"f56a660904380fff\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/batchableKeyedStore.js\":\"ecb6bfc041c195d2\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/blockInteraction.js\":\"434fc43281f82ef6\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/blockSelectionAction.js\":\"87d6dce7a3a9ccc3\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/buildApprovalRecord.js\":\"e19bcfe647ae85ab\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/compileExtensionModule.js\":\"1f5195912d564e2e\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/compiledModuleCache.js\":\"f431488364187731\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/continuousGestures.js\":\"4039e01334b561f3\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/core.js\":\"7026958e5334a412\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/defaultRenderers.js\":\"6f94bd8b6aaf6883\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/definitionFanoutAppMount.js\":\"ec5f110c0202cc03\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/dialogAppMount.js\":\"21b2b469f4a8b057\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/dynamicExtensionSeeds.js\":\"070e3c316cad0380\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/dynamicExtensions.js\":\"c31cfa6c06655fae\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/exampleExtensions.js\":\"7535194dc4fbd251\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/extensionApprovalStatus.js\":\"bb41a15eb5a9f449\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/extensionImportPolicy.js\":\"761a58e0bc431cbe\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/extensionLoadErrorToast.js\":\"253bbf7887818fa3\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/extensionLoadErrors.js\":\"889c1d771dd9c854\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/extensionLookup.js\":\"12eb2299c017358b\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/extensionToggles.js\":\"513cf24d9f04b3e2\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/extensionUtilitiesCss.js\":\"adfcbeddce85b720\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/kernelPageDeletionGuard.js\":\"0be826d26b057191\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/liveRuntime.js\":\"f3d04d5dc006e8bc\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/normalizeExtensionSource.js\":\"46e09bdd175f2612\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/openExtensionsSettings.js\":\"264ab76925bb93a9\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/overridesCache.js\":\"b3e75b6f4c9bc14b\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/pluginIds.js\":\"74fcd702c0212446\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/processorRejectionToast.js\":\"7917ba67e91c246a\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/runtimeActions.js\":\"39ff6498ebb37e4c\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/runtimeContext.js\":\"eac94817e9ed7de5\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/staticAppExtensions.js\":\"008301b7e68cf90b\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/staticDataExtensions.js\":\"21ac26e3a4fb9410\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/toastAppMount.js\":\"e746ec531fb234e3\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/transpileExtension.js\":\"2581e5ad8f8b24eb\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/useOverrides.js\":\"85b7e7a4f5b6692d\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/useShortcutSurfaceActivations.js\":\"57f0b55ab86ba479\",\"/knowledge-medium/pr-preview/pr-1963/src/facets/discoverToggleTree.js\":\"494216d1cd4f70b6\",\"/knowledge-medium/pr-preview/pr-1963/src/facets/facet.js\":\"e08fcf54e58f99d4\",\"/knowledge-medium/pr-preview/pr-1963/src/facets/resolveAppRuntime.js\":\"9346d91df3b8c72d\",\"/knowledge-medium/pr-preview/pr-1963/src/facets/runtimeEvents.js\":\"40ac7d476717ad59\",\"/knowledge-medium/pr-preview/pr-1963/src/facets/togglable.js\":\"f67c37620ab5e392\",\"/knowledge-medium/pr-preview/pr-1963/src/facets/variantFacet.js\":\"f69e62590bec6553\",\"/knowledge-medium/pr-preview/pr-1963/src/facets/verbFacet.js\":\"ada85babc16e2b2d\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/block.js\":\"200049736c01b3f3\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/focusedChild.js\":\"cb5481155d7acf6c\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/propertySchemas.js\":\"38dd0b24ae08e6fd\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/typeRegistry.js\":\"d6d15aa7c73c8eaf\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/useAncestorCrumbs.js\":\"ed57f6c4de116f5c\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/useAutocompleteListbox.js\":\"79ee63fb29c7bf3e\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/useDebouncedSearch.js\":\"977c8b97a6e269a6\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/useDebouncedValue.js\":\"ef7470b018347dc6\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/useFacetValue.js\":\"ad3426573d1f3ac3\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/useIsFocalRender.js\":\"59518ca600f75ffc\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/useIsReadOnly.js\":\"34704fe43eeea9dc\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/useMaterializeBacklog.js\":\"de37b564ddfa8063\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/useMinuteClock.js\":\"60e32df8c51aa91c\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/usePanelLayoutProjection.js\":\"e725472f625dcf7d\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/usePendingInvitations.js\":\"3f0706cf1602fcad\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/useRendererRegistry.js\":\"e3400ca55f0040b9\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/useRetainedFieldRows.js\":\"9d52e1c3be955ba0\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/useWorkspaces.js\":\"1625d54854f76294\",\"/knowledge-medium/pr-preview/pr-1963/src/lib/utils.js\":\"5dba154e413fc60e\",\"/knowledge-medium/pr-preview/pr-1963/src/main.js\":\"fc5fdde447d77306\",\"/knowledge-medium/pr-preview/pr-1963/src/markdown/MarkdownImage.js\":\"2f720d83f1cebc0a\",\"/knowledge-medium/pr-preview/pr-1963/src/markdown/blockSeparators.js\":\"389e1667cf3e68a4\",\"/knowledge-medium/pr-preview/pr-1963/src/markdown/context.js\":\"68519935ea17fd07\",\"/knowledge-medium/pr-preview/pr-1963/src/markdown/defaultMarkdownExtension.js\":\"62f7b4917d7cd829\",\"/knowledge-medium/pr-preview/pr-1963/src/markdown/extensions.js\":\"b262c33601ee0a9a\",\"/knowledge-medium/pr-preview/pr-1963/src/markdown/renderMarkdownHtml.js\":\"23561c7cc3cba7fa\",\"/knowledge-medium/pr-preview/pr-1963/src/minimal-editor.js\":\"818de0e7f197b27c\",\"/knowledge-medium/pr-preview/pr-1963/src/paste/armedCut.js\":\"2f5fabdb88c23c8b\",\"/knowledge-medium/pr-preview/pr-1963/src/paste/captureMediaVerb.js\":\"d3395c3c5da4f260\",\"/knowledge-medium/pr-preview/pr-1963/src/paste/clipboard.js\":\"cf4ae37c0128e23a\",\"/knowledge-medium/pr-preview/pr-1963/src/paste/decision.js\":\"199427e8dcbf8967\",\"/knowledge-medium/pr-preview/pr-1963/src/paste/operations.js\":\"02fb56e47fb98e9f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/account-header/AccountHeaderItem.js\":\"722040ea588de7cb\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/account-header/index.js\":\"116dcc6bd6390b14\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"d946b120b1c1d390\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-dispatch-companion/askAgent.js\":\"fca63e0e81a5c3d9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-dispatch-companion/askedStore.js\":\"e11a0385d903c2f6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"4502042da707659a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-dispatch-companion/chipState.js\":\"f34ad7e2b69e4311\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-dispatch-companion/dataExtension.js\":\"8594a913bbf7d61b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-dispatch-companion/index.js\":\"3ec7e1e2c120db4a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"6c4ee7ff5196c4cf\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-dispatch-companion/retryAgent.js\":\"94619b8bd7053d2e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-dispatch-companion/schema.js\":\"8137025886e92dd7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/AgentTokensDialog.js\":\"e4d4bcba06487187\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/BridgePairingDialog.js\":\"85c957533f3c5b64\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/addMedia.js\":\"2be567204f5c71f9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/agentViews/backlinks.js\":\"2928d965bd73595c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/agentViews/block.js\":\"37063445cf180d26\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/agentViews/context.js\":\"2f8516201e1105ca\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/agentViews/displayIds.js\":\"493232e32e61beb8\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/agentViews/index.js\":\"5c8a7e34b9f58351\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/agentViews/outline.js\":\"ed06b377c618c42a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/agentViews/properties.js\":\"6d4353aafbdd6380\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/agentViews/refs.js\":\"179eb4db053c4e50\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"c67b9857b015db14\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/agentViews/search.js\":\"ef7d5943d40c1cfd\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/agentViews/shared.js\":\"d4e62e7424134f37\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"c8ddd620d774f2fa\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/agentViews/text.js\":\"abcdd3d9d9efea21\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/agentWrites.js\":\"f5a37daa8fbd57d2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/authoringCatalog.js\":\"87a41b2b207a636c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/blockRefTargets.js\":\"e91ccd6f739f6d6e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/bridge.js\":\"c683c4443a52d132\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/bridgeLoop.js\":\"23d0f628e0e3d997\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/changeHistory.js\":\"f99b85a43b0fa704\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/commands.js\":\"dd0c238dad2476ee\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/commentsCommands.js\":\"714881127fd1ecbd\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/dataExtension.js\":\"5f57987229ad33c7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/dataModelGuide.js\":\"6e383a1cae42d352\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/dayPropertyInputs.js\":\"4435e5d9ece4bcc9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/describeRuntime.js\":\"3c7933c5d588b7a2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/extensionLint.js\":\"e31c567f5a0ff0b4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/grainAudit.js\":\"225ee5ad4d24d0c9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/healthCommand.js\":\"6b10dd43dc81bb48\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/index.js\":\"343bffe988035d34\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/presetIdentity.js\":\"fd2a22abfb5e9c8d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"1039ccf3de31cb83\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/readMedia.js\":\"83a191a28dab3a95\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/schema.js\":\"adace6737b226526\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/serialization.js\":\"73925a222a8a55f0\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/targets.js\":\"2c8b964031d025d4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/tokens.js\":\"1646e055a26960a0\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/watchEvents.js\":\"eeb7e4573e4e6432\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/workspaceGuard.js\":\"b06ea1a6fb18f91e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/writeCommands.js\":\"85a2586c458160ea\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/alias/AliasCollisionToast.js\":\"19cd84d6321c002d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/alias/DuplicateNameBanner.js\":\"1f360ed50e2e5359\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/alias/collisionMerge.js\":\"6c998dff154056bc\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/alias/dataExtension.js\":\"5d29e5c11e681244\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/alias/index.js\":\"d95ea7edce2b0c85\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/alias/mergeCollisionAction.js\":\"622fcd63151d88d4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/alias/pageStyling.js\":\"c47fb24b3bc3a7ed\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/alias/rejectionToast.js\":\"ad412fb4ee1d1c5e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/alias/syncProcessor.js\":\"0a77980ece3ef6ad\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/actions.js\":\"f8515067b2421a1d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/addComment.js\":\"875a160c98cfbcdd\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/anchor.js\":\"2c9cac5f1afbb8fa\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/anchorState.js\":\"cbd772fcfc16b3b6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/commentCard.js\":\"44a6ed650438101e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/commentLinks.js\":\"6dfa2a468950275e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/commentMoveActions.js\":\"f88e01d34ae2430d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/commentTargetPicker.js\":\"8f5cdd6aedf31e32\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/confirmThreadDeletion.js\":\"be2e7c1607db0c61\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/container.js\":\"16872be170fafb42\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/dataExtension.js\":\"066ea37dd6651ce8\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/deleteComment.js\":\"9c21fb93b5bbebed\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/highlights.js\":\"026580397cace633\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/index.js\":\"bef4fe4cacbb26ef\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/linkedCommentsPill.js\":\"e65f0657419d1686\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/margin.js\":\"023bdc8f87f3aac6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/marginAnchorLinks.js\":\"5d5e53668146d2e8\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/marginSchema.js\":\"1984e95e79e5bc89\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/newComment.js\":\"9c4e97f0123f273e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/placement.js\":\"f6fb9a7eae86534e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/queries.js\":\"ae57e28d018e9b2e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/quotePosition.js\":\"3962f46878a1def2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/quotedIn.js\":\"6f7d9c0a49e45060\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/quotedRange.js\":\"6c7db633dac4eb4e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/rangeRefs.js\":\"565e39256656efb0\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/readHighlights.js\":\"a03aef01ab8dbdcf\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/readSelection.js\":\"f0414a8ac3e52375\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/readSelectionUi.js\":\"d30efec8c234e69e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/reanchor.js\":\"7a7e72ea2ccac538\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/schema.js\":\"5d26aa91cfb7f44a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/scope.js\":\"2b79dcb3b6d5626d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/scopeThreads.js\":\"84e4141a73e4b4df\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/splitRetarget.js\":\"1484fb61618f73ea\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/suggestionCard.js\":\"ee46717057ba80d9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/suggestions.js\":\"efe630910286282e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/summaries.js\":\"8b37a629e95b9a7f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/summaryBatch.js\":\"b83140627672559c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/surface.js\":\"3475ee70081a3997\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/threadNavigation.js\":\"a353904835b5fb64\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/threads.js\":\"5bbf250ac04cd29e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/ui.js\":\"7de0b4023ca1256d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/uiStore.js\":\"fd88a65b40e9b2b2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/app-intents/appIntents.js\":\"47959e9edd69c26f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/app-intents/index.js\":\"8a76e9d3619c6e79\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/app-update-prompt/index.js\":\"9c07c914030d98e5\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/app-update-prompt/status.js\":\"9e1737d26ca4ec10\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"d2f690dbd234763c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/MediaBlockRenderer.js\":\"47c495fccf983c07\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/MediaDownLaneReplicator.js\":\"ae9f5a2b91672e82\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/MediaUploadReconciler.js\":\"f162897a30e9c1f5\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/assetDownLane.js\":\"efcd42606dec54c5\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/assetResolver.js\":\"946ec302a833fe9a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/assetUpload.js\":\"1c3255739eb9f23e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/attachmentCleanerIO.js\":\"7d35850fe6a9644e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/audit/supabaseAuditIO.js\":\"72530a306969e3ee\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/blobStore.js\":\"6ac94afe76cafb66\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/browserMedia.js\":\"577377c5f67719b6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/byteStore.js\":\"7403ceb71a5d7bb5\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/cleanerIO.js\":\"6f46b5016b6f7deb\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/cleanupAttachments.js\":\"1e0c346091f8daba\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/dataExtension.js\":\"2dd2e1cf1de652a0\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/downLane.js\":\"79de667cc65348e7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/index.js\":\"7595759def3f191a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/insertImageContribution.js\":\"1bba780ae717cab0\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/laneArming.js\":\"3d99889e0cf8ef64\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/laneLock.js\":\"39850397de650613\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/mediaBlock.js\":\"c1ce4b3c6695b58b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/mediaCapture.js\":\"3599e984f3e2d797\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/mediaLanes.js\":\"ff8152b5290e1898\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/mediaViewers.js\":\"71acee37f34b0629\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/mediaViewersFacet.js\":\"01c1f454cb01708d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/pasteCapture.js\":\"6f0bdc20a25a0bf0\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/resolver.js\":\"2e06bf14f680639a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/retryUploadsAction.js\":\"5a8cf8a449aaf435\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/storagePaths.js\":\"37610f5700da5c7d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/uploadDrain.js\":\"3ab171eab7875acc\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/uploadLaneStatus.js\":\"9e02b36de23f6c5a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/uploadReconcile.js\":\"5e4a486d59672baa\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/uploadRecovery.js\":\"b081d51a8559abec\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/uploadStore.js\":\"c1617d80e4dfd13e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/useAssetObjectUrl.js\":\"ac4a7238f029cf48\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"c01a67120ec6415f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks-view/BacklinksViewSection.js\":\"aad386ba10b5b3d1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks-view/facet.js\":\"aff8462d56f6e5af\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks-view/index.js\":\"7e81f4ac6d9719a3\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks-view/prop.js\":\"3374fd5348768e5c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/BacklinkFilters.js\":\"4d8685278a1a34e7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"9cfe9c976797067a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/BlockEntry.js\":\"31dd505bdcba9ed4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/LinkedReferences.js\":\"18db8f353d4f79a1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"8a12e383ecbe693b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/dailyNoteDefaults.js\":\"956208a76a24c1a1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/dataExtension.js\":\"670590637b0db53c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/edgeExclusions.js\":\"190120e88d0136d1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/filterProperty.js\":\"0a742f0f6aa9d89d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/index.js\":\"7e008d173e0986e7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"ffaa3004364d0e46\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/inline-counts/applies.js\":\"d218427d14890bcb\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/inline-counts/countQuery.js\":\"5e44b9f64fa630a9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/inline-counts/expansionStore.js\":\"a906400611d3394b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/inline-counts/index.js\":\"a5771a67b8d6f7e4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"c8ac1d514cc86779\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/presentationInvalidation.js\":\"b8aad11bf2b711bd\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/propertyEditorOverride.js\":\"fe9fe3035e97630f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/propertyFilter.js\":\"6fe03e735081fda5\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/query.js\":\"af442a8a89ad7c0d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/resolveFilter.js\":\"9f1aa82af5eb5a13\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/sourceBatch.js\":\"3979eabc2f5e59ee\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/sources.js\":\"e6ec95cc150e1e28\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/useBacklinks.js\":\"ef9c24389138e006\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"47dd8670dbcba36c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/birthday/BirthdayCelebration.js\":\"a4f5ac9833c5ed25\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/birthday/BirthdayOverlay.js\":\"3730c2ce90d53812\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/birthday/gate.js\":\"59426cff88eb9f65\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/birthday/index.js\":\"ddf4e2c422ddda24\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/birthday/wolfTheme.js\":\"0d8f290d0ef20729\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-drag/BlockDragLayer.js\":\"3a16e68d4962c99b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-drag/dragController.js\":\"8e25fa0bfddcc556\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-drag/dropTarget.js\":\"0150d57c53c73422\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-drag/index.js\":\"43efcfa9868b963e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-drag/projection.js\":\"f3457a0f7a93cfd1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-info/BlockMetaCard.js\":\"9d8e4c53ebbcc7a1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-info/index.js\":\"c9a56d40535c4c7f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-tagging/AddTagDialog.js\":\"312c3a97e1cf4e7d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"78c414dc0a7abc37\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-tagging/TagNameIssueHint.js\":\"08f98ba745378c4e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-tagging/addTagAction.js\":\"08331a9cb59b53ad\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-tagging/appendTag.js\":\"3c1436f88c6fa389\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-tagging/config.js\":\"d1a28d97da17f791\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-tagging/dataExtension.js\":\"5be7f16e51a1a787\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-tagging/index.js\":\"69d4b4a38eb93551\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-tagging/propertyEditorOverride.js\":\"f4006d082fd739e1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/breadcrumbs/BreadcrumbList.js\":\"e6b9b4fa96dd3eff\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"0a251027f00aac5b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/breadcrumbs/Breadcrumbs.js\":\"7ea7509351e40d51\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"f5f5f2f0c4840201\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"d94dcd004c845b5c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/breadcrumbs/index.js\":\"0cce772d93d24046\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"4415be82a0edbbbb\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/character-counter/CharacterCountItem.js\":\"f64909ac642dcc41\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/character-counter/ProfilePropertyEditor.js\":\"78f90f3ae5c810a7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/character-counter/actions.js\":\"b27407a15903186b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/character-counter/blockType.js\":\"b1701bf60fcf6206\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/character-counter/charCount.js\":\"b322f2ade2d98867\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/character-counter/dataExtension.js\":\"88b69de4636b7dd7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/character-counter/index.js\":\"e711f088795d15ce\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/character-counter/profiles.js\":\"5aef19b8641f52db\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/character-counter/properties.js\":\"b63673df042413bc\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/character-counter/subtree.js\":\"96b71570a324681c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/character-counter/textCounts.js\":\"8820fd4206e18e62\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/colemak-keybindings/index.js\":\"369aae1b071c38ce\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/command-palette/CommandPalette.js\":\"9397acf8688e7b27\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/command-palette/HeaderItem.js\":\"0c2d202e516bee8a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/command-palette/context.js\":\"c2fe7e90693161f2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/command-palette/index.js\":\"cef90656dd85fefb\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/command-palette/selection.js\":\"4f8aa00e18c0ae12\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/command-palette/toggleStore.js\":\"41c3072831168b19\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/command-palette/useCommandPaletteActions.js\":\"a14b6622829f64aa\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/contributors/ContributorBadges.js\":\"4d23f03ee7a149e4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/contributors/ProfilePicture.js\":\"f42d29051022229c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/contributors/author.js\":\"9e8359cba0e20934\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/contributors/codeMirrorExtensions.js\":\"22b4dc480479eeb5\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/contributors/dataExtension.js\":\"094e6391783ea2ff\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/contributors/index.js\":\"056379d1c130cecc\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/contributors/mentionAutocomplete.js\":\"0e4fbdf8c02871f1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/contributors/processor.js\":\"5deacf805c08a8f7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/contributors/profiles.js\":\"1d4e7673de8ca34d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/contributors/queries.js\":\"0b0057ed8e85c0ba\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/contributors/schema.js\":\"2e5de70dfb5d1e03\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/contributors/useCommentAuthor.js\":\"755085fbb04f559d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"59952ff7b72e4ac9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/cursor-follows-scroll/followOrigin.js\":\"d0107a412f103eeb\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/cursor-follows-scroll/index.js\":\"31f2a17729de0c2b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"4011262fbd05ea42\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"10c0cfae993344ff\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/CalendarGrid.js\":\"aea67b12bbc1b196\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/DailyNotePicker.js\":\"1abeb077b5c042a1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"0026104feeb87278\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/DateNavDecorator.js\":\"1de156ce5d6009b2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/DateScrubOverlay.js\":\"1cdcce0ba3c0015f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/DayPropertyControl.js\":\"0d97fc850bef4d4a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/DayValueReferenceControl.js\":\"4a7c584338e4d70a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/HeaderItem.js\":\"68925965f47ce877\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/ReschedulePicker.js\":\"7f89948a9721a8ed\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/SpreadDatesDialog.js\":\"208f022c97833868\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/actions.js\":\"9d11bae9797fb678\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/blockDateAdapter.js\":\"9c523abc14a786b4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/calendar.js\":\"60c5878ef40b113d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/dailyNotes.js\":\"1882d5e362a0c30c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/dataExtension.js\":\"f2c23f4765642872\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/dateScrubActions.js\":\"77a8c06bdd5161b0\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/dateScrubGesture.js\":\"a56aeec11a4dde77\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/dateScrubGestureActions.js\":\"7b148a70a5c9f1e1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/dateScrubRecognizer.js\":\"216a530381944b77\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/dayProperty.js\":\"fda9ad21acc8972e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"eb697191ee725edd\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/deletionGuard.js\":\"feaab91fd1b91523\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/dueQuery.js\":\"8038d37022450da1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/index.js\":\"b01150328e81b5de\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/landing.js\":\"71828939b6d36ef9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/localSchema.js\":\"211555309333c6ba\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/referenceDateAdapter.js\":\"bbe55ca374915b37\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/rescheduleAction.js\":\"e6a520cf537f5d5d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/schema.js\":\"f336ac66556eb889\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/spreadBlockDates.js\":\"0a6cb51e8a230d37\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/spreadDatesAction.js\":\"00da403549bb17d5\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/today.js\":\"d046128685f3745c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"b2bba34b2516a28c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"5a7e803052fb8387\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/data-integrity/audit.js\":\"db22b9d00657bcc4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/data-integrity/auditAction.js\":\"4e4592fd87735774\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/data-integrity/auditRanges.js\":\"d7ecaffb5c03ef18\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/data-integrity/diagnosticsSource.js\":\"3a5e77e8a1c06f7b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/data-integrity/divergenceScan.js\":\"fc6b0463180687d6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/data-integrity/index.js\":\"08826088664dc4e5\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/data-integrity/propertyChildrenChecks.js\":\"fc09d698c1b81e4e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/data-integrity/referencesMirror.js\":\"5ab6fde21b860d8e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/data-integrity/rowJson.js\":\"121241e2763a17e2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/data-integrity/schedule.js\":\"8cb1533c1c5040dd\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/data-integrity/store.js\":\"2ae5238848585469\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-maintenance/action.js\":\"155240bee1b4c127\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-maintenance/index.js\":\"ecc237d2ffe754a2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-maintenance/plugin.js\":\"e6120517f579d867\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"4ba790a002f77241\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-mirror/actions.js\":\"13d37f4c983cfa9a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-mirror/changeMarker.js\":\"5a06a4c8b29adee9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-mirror/diagnostics.js\":\"5c4e47453ea14def\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-mirror/fileSystemAccess.js\":\"3c0da7256cb59379\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-mirror/filenames.js\":\"f080ae79aa9a3cd2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-mirror/index.js\":\"8fabdf04e1d574da\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-mirror/mirror.js\":\"e27fef14b60bb599\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-mirror/runLock.js\":\"8424db715c1614a3\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-mirror/runtimeHealth.js\":\"51fba70e496503a5\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-mirror/schedule.js\":\"85c5a24ac86d42b2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-mirror/store.js\":\"08b6b398cfec8065\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/default-themes/index.js\":\"8a727175adb4796d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/default-themes/themes.js\":\"144a6c28160e51b5\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/diagnostics/facet.js\":\"34de1aae3487c39b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/diagnostics/useDiagnostics.js\":\"cf42ef1e81707881\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extension-prompts/dismissals.js\":\"bc3a1869b9bd468d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extension-prompts/index.js\":\"3f41d0efcd6aad1f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extension-prompts/status.js\":\"740a46a5caeefbd7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extension-prompts/store.js\":\"ed9bf2773d6cbd64\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"517bca900f985c8a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extensions-settings/ExtensionsSettings.js\":\"19466e7d75ef43c3\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extensions-settings/actions.js\":\"7a67edfb40c1c491\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extensions-settings/config.js\":\"9b4ba4e1d70c3efc\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extensions-settings/dataExtension.js\":\"89d6d841069cf410\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extensions-settings/effect.js\":\"041baf7a076564a4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extensions-settings/index.js\":\"09707a044665b790\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extensions-settings/propertyEditorOverride.js\":\"362962803c439099\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extensions-settings/useToggleTree.js\":\"ffc0e81a75e96b35\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extract-type/ExtractTypeDialog.js\":\"5d8e876060ce3062\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"6bfaeaff956d2c6a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extract-type/PropertyShapePicker.js\":\"3f1804667c02b4e0\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extract-type/action.js\":\"1af1428d287ef69c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extract-type/index.js\":\"e823ae51ae1ae328\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/find-replace/FindReplaceDialog.js\":\"5822e545042f0368\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/find-replace/HeaderItem.js\":\"e7cc62d372f62250\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/find-replace/dataExtension.js\":\"bbb4e64ecd369909\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/find-replace/index.js\":\"8426415f5cb086db\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/find-replace/search.js\":\"918fa5e1717c0066\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/find-replace/toggleStore.js\":\"1edc2ee2bd06492f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/LocationPropertyEditor.js\":\"f31efd73242bfe2d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/MapView.js\":\"f63a08b9720cdf6f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/blockTypes.js\":\"317bcddc2b1cb346\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/codeMirrorExtensions.js\":\"0b60530b3f827618\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/createOrFindPlace.js\":\"64856657accbb7be\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/currentLocation.js\":\"b410ffa6e0275b30\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/dataExtension.js\":\"f1e037570bbb67cb\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/geoContentDecorator.js\":\"a90471d91a942b4f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/googlePlacesClient.js\":\"b6b872cb2f31fea9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/index.js\":\"f9c5f97a5f0b6881\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/locationsPage.js\":\"50afe6fcb5c9c882\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/mapViewport.js\":\"eac6498d20098983\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/pickCurrentLocation.js\":\"55f887fc5b6f4fc9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/placeAutocomplete.js\":\"6bfdaab7a9f3a5cd\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/placeNameCollision.js\":\"902fc2a3da2f49f4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/properties.js\":\"7a8c3d6de6141f10\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/propertyEditorOverrides.js\":\"327bbb17725189d9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/query.js\":\"2a6fae7565ae9281\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/usePlaceSearch.js\":\"33f73d5eba3e15db\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"b1f4a2abec493dcc\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"c41f97f5c3efc183\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"35c4d0ace077b2dd\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/grouped-backlinks/config.js\":\"cc6386b831bc63ed\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/grouped-backlinks/dataExtension.js\":\"9e73688e7148d4ff\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/grouped-backlinks/facet.js\":\"dff84423c1990152\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/grouped-backlinks/grouping.js\":\"59078ee6b5915332\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/grouped-backlinks/index.js\":\"3459eb4dc667ab66\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"780913b5683228fd\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/grouped-backlinks/query.js\":\"8c1164e1fb6a4558\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/grouped-backlinks/resolveConfig.js\":\"465fb32010dc3fa7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"f7d95fb2dce3e0e8\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"98be267ee4ab63a2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/html-document/HtmlDocumentContent.js\":\"74d1f0927f0a7701\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/html-document/HtmlFrame.js\":\"6789ab9d40830804\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/html-document/actions.js\":\"771b1915effb8bcf\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/html-document/blockType.js\":\"7c44e36b3bad8e93\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/html-document/confirmRunScripts.js\":\"8f2ec3677ddee179\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/html-document/dataExtension.js\":\"6fcbe788eadead1f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/html-document/frameAnnotations.js\":\"1e28ecfd32a92b0a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/html-document/frameDocument.js\":\"dbdd6ad1000f4a31\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/html-document/frameTheme.js\":\"107aac7a2a93f8cc\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/html-document/index.js\":\"4e34927141c923c1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/html-document/scriptConsent.js\":\"37b7c5efbc42a8f1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/html-document/sourceMap.js\":\"50157121302e6f40\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/html-document/useDocumentScripts.js\":\"a00210ce9abd9236\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/interaction-metrics/index.js\":\"eed5d56f873073a7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/interaction-metrics/record.js\":\"da8d679524e1dd0d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/interaction-metrics/recordStore.js\":\"5ad6a4efc8d122e6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/interaction-metrics/responsiveness.js\":\"7b233768b38c64dd\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/interaction-metrics/schedule.js\":\"9e862814ff3bd81a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/interaction-metrics/sessionContext.js\":\"9aa25a36c48ee1a8\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"2891099c43e4f56d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"220b0fa9ad125bf1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/keybindings-settings/actions.js\":\"3cfc02b0be824b3e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/keybindings-settings/config.js\":\"0e2caec260de79f4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/keybindings-settings/dataExtension.js\":\"e45c1cdabe7b2ec5\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/keybindings-settings/effect.js\":\"521de89233809890\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/keybindings-settings/index.js\":\"6b04d2cf8dee98d4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/keybindings-settings/keyCapture.js\":\"927226a2e26cc177\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/keybindings-settings/overrideStore.js\":\"94ed9502ca45df7e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"4cdde0340b56aab5\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/left-sidebar/HeaderItem.js\":\"62184be199b6ccc5\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/left-sidebar/LeftSidebar.js\":\"10423721833c1696\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/left-sidebar/actions.js\":\"a4c632af6a9d0de7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/left-sidebar/facet.js\":\"c1cdb5804dea1c82\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/left-sidebar/index.js\":\"79f579563a111714\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/left-sidebar/shortcuts.js\":\"743bfdf0085cbdc3\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/left-sidebar/toggleStore.js\":\"1fb79e0e086eb339\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/merge-blocks/MergePicker.js\":\"5a27ea3dd1cf32c6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/merge-blocks/index.js\":\"a044210c56205700\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/merge-blocks/mergeAction.js\":\"fd007da59282c106\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/merge-blocks/strategy.js\":\"1d147814cc84a873\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/mobile-bottom-nav/Button.js\":\"2ebce157dd122b88\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"e7d39007b98d706d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/mobile-bottom-nav/defaultItems.js\":\"1a52608436979d2d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/mobile-bottom-nav/facet.js\":\"064028977b9783c4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/mobile-bottom-nav/index.js\":\"76426e128ae9e752\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"9e5772dd32311fba\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/mobile-keyboard-toolbar/actions.js\":\"7030cf302733e0d0\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"c916a73d1f845a74\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/mobile-keyboard-toolbar/facet.js\":\"f5374db801a95c5c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/mobile-keyboard-toolbar/index.js\":\"c8dc7d27d5c0bbea\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/move-blocks/MoveDestinationPicker.js\":\"2f9c9b5cb886ff52\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/move-blocks/blockSubtreeMembership.js\":\"6a88dc4b259b3bb0\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/move-blocks/contextMenuItem.js\":\"f93d0bf9e23fac0c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/move-blocks/index.js\":\"e997b54607f02226\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/move-blocks/moveAction.js\":\"601a4168179a419a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/move-blocks/moveBlocks.js\":\"68fff19f47306663\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/move-blocks/selectionAfterMove.js\":\"3587173b14423da7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/onboarding/TutorialBanner.js\":\"551ab16d83d67d63\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/onboarding/action.js\":\"ecce4618138ce332\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/onboarding/bannerDismissal.js\":\"c229bcbcd94ac854\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/onboarding/documents/cheatSheet.js\":\"9343657900686176\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/onboarding/index.js\":\"24d08d0cb20f1ea9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/onboarding/keys.js\":\"7ef3710087ce6a9f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/onboarding/landing.js\":\"d55feab54562a500\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/onboarding/outline.js\":\"b73a4095405d0333\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/onboarding/seed.js\":\"ad215c56cb7c92f7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/perf-monitor/PerfTrendDialog.js\":\"da61f5aa1fba159f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/perf-monitor/analyze.js\":\"f46d1d29967f6aaa\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/perf-monitor/diagnosticsSource.js\":\"06dcc175249d0b7d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/perf-monitor/index.js\":\"c272ff4a5f139574\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/perf-monitor/load.js\":\"4d7a06268a59f4d7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/perf-monitor/monitorRun.js\":\"5d7ee392af7b29a8\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/perf-monitor/schedule.js\":\"8d5be57f84d0ee98\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/perf-monitor/series.js\":\"ef674d6060480a3a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/perf-monitor/store.js\":\"94b6b9f23acd98ca\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/perf-monitor/trendAction.js\":\"f5ab577b61d2c175\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/perf-monitor/verdict.js\":\"f665322fe997de03\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/plain-outliner/clickToEditAction.js\":\"ac68b8926f816f2b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/plain-outliner/index.js\":\"4d740669a548a12e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/plain-outliner/interactions.js\":\"fc66476c513aaf12\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"f25dc704a9a1e8d9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/properties-migration/MigrationGate.js\":\"49426e68f9ada2d0\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/properties-migration/MigrationGateDialog.js\":\"015bd45786dcd8ef\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/properties-migration/action.js\":\"dbf6a35684896a8b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/properties-migration/index.js\":\"85f5d6adbbf94fba\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/properties-migration/localRunMessage.js\":\"c5455006fe9dc5b6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/properties-migration/plugin.js\":\"a010b184a8d6569c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/properties-migration/progressReport.js\":\"ee6dc077eda7f93a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/properties-migration/sweepProgress.js\":\"3004b2e884075ecb\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/property-rows/FieldRowRenderer.js\":\"d45185b175cbd268\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/property-rows/ValueRowRenderer.js\":\"6b3277d1795fd6c2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/property-rows/actions.js\":\"9a4a6f2f79feb472\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/property-rows/autocomplete.js\":\"19bf32b7efa72893\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/property-rows/fieldRow.js\":\"43e830f37e09bfc7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/property-rows/index.js\":\"21f0b09cdf756ab1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/property-rows/referenceWarning.js\":\"87d06e0282b951f5\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/property-rows/valueAutocomplete.js\":\"8401145e6aca0187\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/property-rows/valueSchema.js\":\"72c6e4b245e9f466\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/quick-find/HeaderItem.js\":\"14f943692a559292\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/quick-find/QuickFind.js\":\"96351210a8edb9aa\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/quick-find/index.js\":\"a3636ece58c28735\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/quick-find/recents.js\":\"7944cc0b5e01f13e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/quick-find/resultItems.js\":\"3766d449f0e82234\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/quick-find/selection.js\":\"f124b58169ecf14c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/quick-find/toggleStore.js\":\"3c37ad73771d3c7f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/recents/HeaderItem.js\":\"f32140a66660a1d0\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/recents/RecentsPageBlockRenderer.js\":\"400216881565857d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/recents/grouping.js\":\"818d89e2a2494fc4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/recents/index.js\":\"340047c9e1e7677c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/recents/target.js\":\"72796ac9585a9efa\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/codeMirrorExtensions.js\":\"0e3af0730541dfea\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/contentPrefill.js\":\"41ee17b6f48c51d8\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/dataExtension.js\":\"244b7936f4c17bcd\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/index.js\":\"213be9dc048f84a7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"03226c3956929e25\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/invalidation.js\":\"d5e03ad4b4611991\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/localSchema.js\":\"2b37799e7eef6eee\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/markdown/blockrefs/index.js\":\"f695066ab7b284b9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"68c2f74511f8f8b7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/markdown/index.js\":\"f42f7aeb5bc4df6f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/markdown/referenceNode.js\":\"84cc229b4f054bc5\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/markdown/remark-reference-occurrences.js\":\"de369c4a744a11e4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"f9be23cec5bd13ad\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/markdown/wikilinks/index.js\":\"e08f8e8f573f4b39\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"4311b41621433eb6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"8aecffdf2724601f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/mergeRetargetProcessor.js\":\"4a2ce01a2daeb13b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/parseFence.js\":\"a10a8d788ef14662\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/referenceParser.js\":\"d1ca6af63a569c82\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/referenceProjection.js\":\"743887b04e14db53\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/referencesProcessor.js\":\"382465ed4379e8b6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/renameProcessor.js\":\"e352f7cc7683fc97\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/spanReplacement.js\":\"92a37410259d6eae\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/rich-paste/htmlToOutline.js\":\"7e39cf6bb3de3523\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/rich-paste/index.js\":\"510a146f25411062\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/rich-paste/normalizeClipboardDom.js\":\"14fcf7603b5e4d62\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/rich-paste/pasteDecision.js\":\"c05745d27b4b406e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/action.js\":\"5330d3afe5a98ef5\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/blockIds.js\":\"3145df6b85d364d5\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/content.js\":\"a6725a79a895fa57\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/effect.js\":\"eb430607aabfb3f7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/ids.js\":\"ac4936cadb1181ab\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/import.js\":\"18a87e280404d031\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/index.js\":\"2de7a147eb3d54d0\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/plan.js\":\"ee23e3485cc018d1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/plugin.js\":\"d1dd74d87a6f9617\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/promotion.js\":\"7dd236993b957a41\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/properties.js\":\"1fcc6bd5e6d01a8b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/references.js\":\"e59dd05e6916abae\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/report.js\":\"03989666af191dbd\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/roamMemo.js\":\"b4ec61890189d97b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/runtime.js\":\"925eb12fcbc8f3ce\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/schemaReconciliation.js\":\"984b01bf46c9b81a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/srsMarkers.js\":\"cb7fc45d1dbac4d2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/todo.js\":\"4b6c00ec5c52300b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/typeCandidates.js\":\"ada3051a6e7b1bc3\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/types.js\":\"155403010d1ef738\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/search-health/index.js\":\"26f722f7fc3d5f47\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/search-health/store.js\":\"0e0b89ffb84733de\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/shortcut-help/HeaderItem.js\":\"f08b129f8c146642\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"dede98d2b13db5ec\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/shortcut-help/index.js\":\"3fd2571f6ac72fdc\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/shortcut-help/model.js\":\"c7c31bb55b23830d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/shortcut-help/toggleStore.js\":\"cd99fa26eda2ccab\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/shortcut-help/useKeyInspector.js\":\"a887c23c9918ca67\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"1ffb8f0962cd0650\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/spatial-navigation/ShellDecorator.js\":\"a4c70249b853eab4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/spatial-navigation/actions.js\":\"0be6296ac13e28e6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/spatial-navigation/exclusionsFacet.js\":\"beb7180f5703efb7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/spatial-navigation/index.js\":\"b692588c38116ca1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/spatial-navigation/shell.js\":\"a1fd562cbb0cfa84\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/spatial-navigation/surface.js\":\"d1c1a1c02a48a405\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/spatial-navigation/walker.js\":\"de2d5eb874348dde\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-rescheduling/RescheduleToast.js\":\"ba5d8a8381873865\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-rescheduling/dataExtension.js\":\"4ef2276e0203c330\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-rescheduling/index.js\":\"d1cd265ae3a2583c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-rescheduling/indicator.js\":\"0aa9a07e69ea6d5d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-rescheduling/moveSrsState.js\":\"7a59157f66308e5c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"b6081186f975e6ba\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-rescheduling/scheduler.js\":\"f04452a0eb8d0593\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-rescheduling/schema.js\":\"2bf842fefc1d996d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"2f06cc6808d684ab\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-rescheduling/srsClipboard.js\":\"e46de9d2f191ace1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"bff97f6c08e81f07\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/DailyNoteReviewHint.js\":\"7a9e4647d3e4b41b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/DeckPicker.js\":\"0c5e3b88e202c1c3\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/ReviewControls.js\":\"5039c80e86ff4270\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/ReviewDeckRenderer.js\":\"823cbfb9e3d5009c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/ReviewSession.js\":\"6f111c311ab89368\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/actions.js\":\"6e7a4992cbc0f842\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/archive.js\":\"e5a3327c556625ae\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/dataExtension.js\":\"25acf5cbc20d2eee\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/deck.js\":\"4dee10d9a267bfff\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/dueQuery.js\":\"4fc6b1c91344d22a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/gradeDecision.js\":\"e1e2b88836b6c1b7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/index.js\":\"a1026cc6d03c9012\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/keyHints.js\":\"acc814c6a34364c2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/reviewCardLayout.js\":\"2d926b3f6bfcd65f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/reviewProgress.js\":\"18ac26b635b10a06\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/schema.js\":\"67a9bb94be0efd17\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/useDueCards.js\":\"c7b25298394289a2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/startup-metrics/index.js\":\"4264cad0082f11a9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/startup-metrics/record.js\":\"50dea9bb046989a3\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/storage-persistence/index.js\":\"d407cea519887c82\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/storage-persistence/persistenceStatus.js\":\"3d80a2bd1165c80c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/storage-persistence/requestAction.js\":\"b25da84b8775ca78\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/supertags/TypeChipsDecorator.js\":\"29af287dff679a32\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/supertags/codeMirrorExtensions.js\":\"ea0855776185d07d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/supertags/index.js\":\"a0c4a7672aa769bc\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/supertags/typeAutocomplete.js\":\"dc51635e33d62f4a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"716c643b854193a6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/swipe-quick-actions/actions.js\":\"a43dbe00dbd8eda7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/swipe-quick-actions/anchor.js\":\"6f36300661b80a49\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/swipe-quick-actions/events.js\":\"09de87b804b7689c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/swipe-quick-actions/gestureActions.js\":\"54ce4947f5bacef4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/swipe-quick-actions/index.js\":\"c5b8abd27312dad3\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"213f8db06051a0e4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/sync-metrics/collect.js\":\"72f1a2190fedac12\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/sync-metrics/index.js\":\"5228de9349760657\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/sync-metrics/record.js\":\"0b5134e67725c96f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/system-status/RejectionDialog.js\":\"bfed2b7c46853a30\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/system-status/SystemStatusHeaderItem.js\":\"6d76f52cf6b1b3a4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/system-status/index.js\":\"f59a7128a8488861\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/system-status/model.js\":\"f7d16ad8951fef6b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/system-status/queueCounts.js\":\"40d67b01ed913dc3\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/system-status/rejectedHelpers.js\":\"3e976d5e3974f0be\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/system-status/rematerializeAction.js\":\"63af752f27216602\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/system-status/useHysteresis.js\":\"2cafff4fbbeb7b43\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/ColumnHeaders.js\":\"9b22db5ceb1dadcc\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/QueryUi.js\":\"9efa3d895a05f9a6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/TableLayout.js\":\"33e4922af9ddeba7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/actions.js\":\"33caad7901614aa5\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/cellEdits.js\":\"ed88412e670b6754\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/childrenViews.js\":\"dc4f1ba785a434cd\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/columns.js\":\"dfff44fca23fb8db\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/controller.js\":\"959a25144582328d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/convert.js\":\"fcbd8eeb21207db8\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/dataExtension.js\":\"b4e517037c14cd5b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/index.js\":\"7d0f90e51d8260b6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/keys.js\":\"1a3240639c4b33dd\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/model.js\":\"05e9ad41a0e0e099\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/query/QueryText.js\":\"bdae9f11ec5c59d6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/query/backfill.js\":\"e8b78d12a4ad33bc\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/query/completion.js\":\"a9102bfd52db6aba\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/query/format.js\":\"b84ea3410344b1c7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/query/parse.js\":\"9ddb7ac1b359fde2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/query/queryValue.js\":\"94183ac033f6a259\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/query/registrations.js\":\"59e58a4becbd77ba\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/query/source.js\":\"0ef9ee3deeb4ab33\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/registry.js\":\"b7dac038ce18e76e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/rowGutter.js\":\"f4b94a40da6278f0\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/rowVerbs.js\":\"3f27d256c9593b03\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/schema.js\":\"56325607a56b9d75\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/sort.js\":\"5e2d3554bd623d5e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/theme-toggle/effect.js\":\"ea84e0e889a7c9d5\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/theme-toggle/index.js\":\"a10e9d1de29c7b8f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/theme-toggle/theme.js\":\"1bde4d2f71f5bbc1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/todo/actions.js\":\"8f9c748de96211f5\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/todo/dataExtension.js\":\"b7f8597405015fc1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/todo/index.js\":\"feb6190536014ef8\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/todo/schema.js\":\"1331b4be1f74c1be\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/touch-selection/TouchSelectionLayer.js\":\"effaea7606fbb54a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/touch-selection/actions.js\":\"de7fb5f8da664838\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/touch-selection/defaultItems.js\":\"c104fd493aa9e0da\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/touch-selection/facet.js\":\"e5c7904ed822f0a7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/touch-selection/holdRecognizer.js\":\"030eb1d91f449a68\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/touch-selection/index.js\":\"40cd34a16864407f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/update-indicator/UpdateIndicator.js\":\"214761b9ff1482d1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/update-indicator/index.js\":\"89fd078d7667058e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/update-indicator/loadTimes.js\":\"1c8806ad7999db97\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/video-player/VideoNotesRenderer.js\":\"dc7efe0dbf64b742\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/video-player/VideoPlayerRenderer.js\":\"52b34d4ae6edcd81\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/video-player/VideoTimeStamp.js\":\"9b7e481cddb0cf56\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/video-player/actions.js\":\"435ad63eb245171f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/video-player/index.js\":\"fc939613979c6985\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/video-player/markdown.js\":\"375ca8f292bed8a2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/video-player/notes.js\":\"db29100e4c017270\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/video-player/registry.js\":\"ac5af2cd480c8340\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/video-player/remark-timestamps.js\":\"c0db4b1e43db1fe7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/video-player/view.js\":\"bd508a2ed0b7271e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/vim-link-hints/LinkHints.js\":\"d4d9a4373ce4de54\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/vim-link-hints/index.js\":\"907b759a3f122e4c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/vim-link-hints/model.js\":\"47c701694dfe8c98\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/vim-link-hints/settings.js\":\"83698c5677befeea\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/vim-normal-mode/actions.js\":\"1070127375893f82\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/vim-normal-mode/index.js\":\"58c191dadf7bd810\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/vim-normal-mode/interactions.js\":\"d6f68599772164ce\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/workspace-header/index.js\":\"bed28df3bef811b4\",\"/knowledge-medium/pr-preview/pr-1963/src/registerServiceWorker.js\":\"85724ff6cb3f224c\",\"/knowledge-medium/pr-preview/pr-1963/src/requestPersistentStorage.js\":\"180c6efe1fec4af0\",\"/knowledge-medium/pr-preview/pr-1963/src/services/authRequestDeadline.js\":\"ba8d20a3a15ff207\",\"/knowledge-medium/pr-preview/pr-1963/src/services/authStorage.js\":\"dbb362c7c02b65b9\",\"/knowledge-medium/pr-preview/pr-1963/src/services/powersync.js\":\"bfb0ed2770b13ba6\",\"/knowledge-medium/pr-preview/pr-1963/src/services/supabase.js\":\"6cdcce02c563b1ae\",\"/knowledge-medium/pr-preview/pr-1963/src/services/uploadErrorClassifier.js\":\"1df884972d0e12cb\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/ActiveContexts.js\":\"0cf3e0c8f40302fe\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/HotkeyReconciler.js\":\"545da81d88daa319\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/WipeLocalDataDialog.js\":\"1c2eca1c02fff382\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/actionDispatch.js\":\"9262d74660de055e\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/actionKeyHints.js\":\"9682484fb354ac98\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/actionRefItems.js\":\"fe6141694ae55eeb\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/applyKeybindingOverrides.js\":\"657026c5028c1f98\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/blockActions.js\":\"12732b71351629ad\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/blockMergeGesture.js\":\"8ed67cd1f9bf3296\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/canonicalizeChord.js\":\"1de8cee5cecdc598\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/defaultContexts.js\":\"f81fae047e40b374\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/defaultShortcuts.js\":\"56a06fc19308872f\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/effectiveActions.js\":\"033fc136b7ecc8f1\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/formatChord.js\":\"1c624d0fe1ddbb06\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/gestureAction.js\":\"f6bd48af48d1396c\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/gestureBinding.js\":\"35e3669990c9c090\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/holdRegistry.js\":\"1de5a852b1ee36c3\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/keybindingConflicts.js\":\"629827305b97573a\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/keybindingOverrides.js\":\"10129a7afdbf7ecc\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/pointerAction.js\":\"e693402cb4cc446b\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/resolve.js\":\"7b168516ee976e34\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/runAction.js\":\"5e8dac509519ba2b\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/sequenceMatcher.js\":\"7fef29a373de2f5a\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/types.js\":\"ee54a38f023db0ca\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/useActionContext.js\":\"e54e29a2f0fbce72\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/useActionDiscovery.js\":\"bd040f8c66bf3094\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/utils.js\":\"bb9c730da03ab45d\",\"/knowledge-medium/pr-preview/pr-1963/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1963/src/sw/bootStore.js\":\"715e25ffaafe4aad\",\"/knowledge-medium/pr-preview/pr-1963/src/sw/previewDatabases.js\":\"ba9cd2bc964946d6\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/byteTransform.js\":\"c1ed921a6adb4ae6\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/attachmentCleaner.js\":\"b617fbc6f5b106f6\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/bundle/attachmentParts.js\":\"7a28fe8201dc5b7b\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/bundle/bundleParts.js\":\"a8cfd4415f4fb765\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/bundle/bundleRecord.js\":\"d463a6fc4f13d74e\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/bundle/manifest.js\":\"1711f38573b4f741\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/bundle/takeBundle.js\":\"1ad6d7384988a3be\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/bundle/verifyBundle.js\":\"a777711b699c53f5\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/cleaningStage.js\":\"5451f5ef0121e97f\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/conversionKey.js\":\"d3488fc342538a07\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/conversionServer.js\":\"60784b32e646f6cc\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/flip.js\":\"041260b7cb1e0d3d\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/flipAttempts.js\":\"613680fb29d94197\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/pages.js\":\"4a0d02102d2e9134\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/preflight.js\":\"d2be2806c0e9452c\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/reseal.js\":\"6e95f3de525afe27\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/runConversion.js\":\"e47d3caf41fe289c\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/runLock.js\":\"55b7abb6ba88a3c6\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/sealing.js\":\"6834b06c62ab6f99\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/sealingStage.js\":\"a76a677f619ae9bb\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/stage.js\":\"41f34b4f1d8b1416\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/verifyReseal.js\":\"87775d8e9ebeee44\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/crypto/aad.js\":\"6b19b14e53c68770\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/crypto/aead.js\":\"da67306e2571b65a\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/crypto/base32.js\":\"7d5d6b6c7bf42054\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/crypto/base64url.js\":\"4408ce4a645c5861\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/crypto/binaryEnvelope.js\":\"32790af4695c2df1\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/crypto/byteAead.js\":\"06029e2888b11a3d\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/crypto/canary.js\":\"04bf3feb12e8a895\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/crypto/contentHash.js\":\"ed7c744e0925d6d3\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/crypto/contentKey.js\":\"9c6a06c3110ab2d2\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/crypto/derivedIdNamespace.js\":\"155aa722955f3ed4\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/crypto/envelope.js\":\"23ecb27c45dbe0f0\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/crypto/hex.js\":\"84484a8f7353e301\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/crypto/sha256Hex.js\":\"69d2933e90ebf318\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/crypto/workspaceKey.js\":\"0df7dfa129db8f25\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/keys/conversionState.js\":\"b0a10da0d5821eee\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/keys/flows/createEncryptedWorkspace.js\":\"a3dfa523b9d2331f\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/keys/flows/pastedKey.js\":\"168ea9eac56c5b73\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"1f7be17563725afb\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/keys/flows/upgradeWorkspacePin.js\":\"22bb98e9e8baa197\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/keys/keyStore.js\":\"b33332334da7278b\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/keys/mintWorkspaceKey.js\":\"0990891f811235cf\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/keys/modePin.js\":\"ab52888b961248aa\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/keys/openWorkspaceKeys.js\":\"efd6c8f4a84f338c\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/keys/resolveWorkspaceEntry.js\":\"094a01024ca254d9\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/keys/resolver.js\":\"62c927d9882dc4b6\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/keys/workspaceAccess.js\":\"bb924630346d318b\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/transform.js\":\"5fdfc060b02eca1f\",\"/knowledge-medium/pr-preview/pr-1963/src/themeBootDefaults.js\":\"089106c481592b2b\",\"/knowledge-medium/pr-preview/pr-1963/src/types.js\":\"a9351bad086c087f\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/ClientLocalSettings.js\":\"ebdb325d7fa052f9\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/abortableSleep.js\":\"502b4f6fadcd3bd7\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/array.js\":\"49ebec0f0465cd88\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/backlinkAutocomplete.js\":\"428e7e33a9ce0e48\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/blockCrumbs.js\":\"a1a938ef874cb01e\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/blockrefAutocomplete.js\":\"07411e3d08682fee\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/cadencedIdleJob.js\":\"0b82212443ba97fe\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/callbackSet.js\":\"479d55f354a90a7b\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/clientId.js\":\"b9055d95058debf5\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/codemirror.js\":\"44f5f739850bc1d7\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/codemirrorCompletion.js\":\"585afae1b04910df\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/copy.js\":\"42cf6320852527ef\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/dailyPage.js\":\"39477af2c45bca83\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/dbForensics.js\":\"f13557fcf63ea99e\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/dbForensicsHooks.js\":\"ee579d8b6909ebcb\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/deleteBlockThroughUi.js\":\"6ea079b406108598\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/dialogs.js\":\"fc3ba759ba95e1e7\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/dom.js\":\"61ebd3093730f51e\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/downloadBlob.js\":\"16ab7aa4d0cc8e08\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/drawnWalk.js\":\"6180a46b8656d327\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/exportSqliteDb.js\":\"f42c14cb6346aee1\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/fileSystemAccess.js\":\"10308cf3319c7807\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/flipSlide.js\":\"bc4d4d8c0d87c886\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/fnv1a.js\":\"12292e65f36dc823\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/formatBytes.js\":\"9a88084e9e0481ce\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/fuzzyRank.js\":\"17f8c52f77bec6da\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/idbKeyedStore.js\":\"1f76625b230ceea6\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/idleCallbackPolyfill.js\":\"6098a457e4daf2ae\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/keyboardAwareScroll.js\":\"b9844cb828fe4423\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/keyboardViewport.js\":\"8c154329ffcd66e4\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/lastWorkspace.js\":\"195bcdac5a7ade6a\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/layoutColumns.js\":\"b383f83450984ea5\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/layoutSessionDom.js\":\"c8b008749b55b47c\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/layoutSessionId.js\":\"475c95585f0f107a\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/linkClickGestures.js\":\"c02bb728c6bc5428\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/linkTargetAutocomplete.js\":\"c7a396b0c44439da\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/localDbCorruption.js\":\"dde579ff743c62fa\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/localDbRecovery.js\":\"ba9ba4d0044f75cb\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/markdownParser.js\":\"1f5edb7307ca9cdc\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/memoize.js\":\"f2b9f5ed5aa1af7a\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/nameFieldCommit.js\":\"c5cd2efd2e0037a8\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/nameList.js\":\"f06103ebd179c6da\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/navigation.js\":\"4c9c16394223b44c\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/omnilinerNamespace.js\":\"4d0b7a20f580ed80\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/opfsPageScan.js\":\"25f56c19f31e4647\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/panelClearance.js\":\"1542a565952ed82f\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/panelHistory.js\":\"54739e24138e91f9\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/panelLanes.js\":\"1a9ee1c6c0b0a978\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/panelLayoutProjection.js\":\"a9f801a54ad6cbe1\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/panelScrollAnchor.js\":\"ab7fe4648dcb29d3\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/panelUrlFlags.js\":\"e7e8ff2359fa797a\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/platform.js\":\"1e9bf494cc3041d3\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/pluralize.js\":\"d325c879357a468c\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/propertyCreation.js\":\"4ef9bb8b3c1a9324\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/propertyNavigation.js\":\"8132b930f753607e\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/propertyValueContext.js\":\"954c9768b476a223\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/react.js\":\"24dfb398842a6bbd\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/relativeDate.js\":\"d289e639073eedab\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/relativeTime.js\":\"d7fed20fc624db16\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/renderScope.js\":\"e5b86000317339e4\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/resolvedThenable.js\":\"4048c784761fdcd3\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/routing.js\":\"fad1114c0f65877d\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/safeMode.js\":\"d5a246ff0c540199\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/scheduleIdle.js\":\"f27d435063357cd5\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/screenWakeLock.js\":\"26c5cb8dfbf32458\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/selection.js\":\"1288f8e041c0ee1f\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/softKeyboardGrab.js\":\"413740f51b952484\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/startupTimeline.js\":\"eb2d14a6746a755a\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/state.js\":\"3377ca127faa303a\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/string.js\":\"b49e2151a81d90f0\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/surfaceZoom.js\":\"2d33504614b46cd1\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/time.js\":\"7c7cdf6194e6c815\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/toast.js\":\"f340e014052706ed\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/toggleStore.js\":\"311359ceac3ef219\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/untilStopped.js\":\"a90c7d2e6375ff59\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/userActivity.js\":\"279da5a1c53aeb25\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/viewTransition.js\":\"78ec12ee47ea91fa\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/viewport.js\":\"d271b08b02163803\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/webLock.js\":\"285dc924c6b162a2\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/workspaceRecovery.js\":\"84a1590b37730961\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/workspaceSnapshotStore.js\":\"b49fa4bc117cb777\",\"/knowledge-medium/pr-preview/pr-1963/src/vendor/react-compiler-runtime.js\":\"000a036a83e515a7\",\"/knowledge-medium/pr-preview/pr-1963/src/vendor/react-dom-client.js\":\"1f6e9d4bbf63af9b\",\"/knowledge-medium/pr-preview/pr-1963/src/vendor/react-dom-server-edge.js\":\"43d857823ebfac44\",\"/knowledge-medium/pr-preview/pr-1963/src/vendor/react-dom-server.js\":\"06310ab7c5897982\",\"/knowledge-medium/pr-preview/pr-1963/src/vendor/react-dom-static-edge.js\":\"25324c604475a9fb\",\"/knowledge-medium/pr-preview/pr-1963/src/vendor/react-dom-static.js\":\"2be83ffceeb3c3ed\",\"/knowledge-medium/pr-preview/pr-1963/src/vendor/react-dom-test-utils.js\":\"ac737418a8a81dcd\",\"/knowledge-medium/pr-preview/pr-1963/src/vendor/react-dom.js\":\"a54ceff120a1fe7b\",\"/knowledge-medium/pr-preview/pr-1963/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1963/src/vendor/react-jsx-runtime.js\":\"f0f9fd9164fe6040\",\"/knowledge-medium/pr-preview/pr-1963/src/vendor/react.js\":\"f3d49443acaaf01b\",\"/knowledge-medium/pr-preview/pr-1963/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1963/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1963/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

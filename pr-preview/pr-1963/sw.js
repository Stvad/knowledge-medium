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
		buildId: "1c99bad8da63-c7399ff5",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1963/\":\"42320677fd1798da\",\"/knowledge-medium/pr-preview/pr-1963/index.html\":\"42320677fd1798da\",\"/knowledge-medium/pr-preview/pr-1963/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1963/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1963/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1963/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1963/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1963/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1963/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1963/assets/FacadeVFS-BkNDGiNV.js\":\"540dc393b11f3418\",\"/knowledge-medium/pr-preview/pr-1963/assets/OPFSCoopSyncVFS-fJzA8WLg.js\":\"586236d8446ff8ab\",\"/knowledge-medium/pr-preview/pr-1963/assets/OPFSWriteAheadVFS-BH8mUeVg.js\":\"96422086e95a79b1\",\"/knowledge-medium/pr-preview/pr-1963/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1963/assets/wa-sqlite-DQb5lUho.js\":\"171aa5c526923597\",\"/knowledge-medium/pr-preview/pr-1963/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1963/assets/wa-sqlite-async-DtWi5YNR.js\":\"110d718e090eac10\",\"/knowledge-medium/pr-preview/pr-1963/assets/worker-BmfH93VE.js\":\"240115e89defa337\",\"/knowledge-medium/pr-preview/pr-1963/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1963/chunks/app-DzQB_FkK.js\":\"87f5722b1421eac3\",\"/knowledge-medium/pr-preview/pr-1963/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1963/index.js\":\"14bedc27b1a28e9b\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1963/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1963/assets/AccessHandlePoolVFS-Cl1fsz1i.js\":\"468e13655c277a9a\",\"/knowledge-medium/pr-preview/pr-1963/assets/IDBBatchAtomicVFS-BIaEYwmO.js\":\"8e35d2d9baa41665\",\"/knowledge-medium/pr-preview/pr-1963/assets/MemoryVFS-BrO4csgd.js\":\"b43d9d76f835a442\",\"/knowledge-medium/pr-preview/pr-1963/assets/SimpleOpfsFileSystem-bNhtS_h0.js\":\"9dfa5a51d84c1a6c\",\"/knowledge-medium/pr-preview/pr-1963/assets/mc-wa-sqlite-CmbdMme7.js\":\"83f9b6d476904915\",\"/knowledge-medium/pr-preview/pr-1963/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1963/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1963/assets/mc-wa-sqlite-async-l2ROlK-Z.js\":\"c3f3a015c2544b80\",\"/knowledge-medium/pr-preview/pr-1963/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1963/chunks/AccessHandlePoolVFS-DYS-Tqk0.js\":\"42dad4ca7691b1dd\",\"/knowledge-medium/pr-preview/pr-1963/chunks/FacadeVFS-CSzy1HLF.js\":\"03f724c731f0c5e4\",\"/knowledge-medium/pr-preview/pr-1963/chunks/IDBBatchAtomicVFS-CrvNLdlh.js\":\"d5d4d44d0fdb7435\",\"/knowledge-medium/pr-preview/pr-1963/chunks/MemoryVFS-CYcVqIcH.js\":\"2c5d021bd46cd37e\",\"/knowledge-medium/pr-preview/pr-1963/chunks/OPFSCoopSyncVFS-CxkTaeaN.js\":\"5b1de177e56a87c0\",\"/knowledge-medium/pr-preview/pr-1963/chunks/OPFSWriteAheadVFS-BRO092fr.js\":\"5d11fba050f14c4f\",\"/knowledge-medium/pr-preview/pr-1963/chunks/Preview-Crqu6zJJ.js\":\"5ced2d09450bb393\",\"/knowledge-medium/pr-preview/pr-1963/chunks/SimpleOpfsFileSystem-Rusf-kyZ.js\":\"abf7c957653e0dd9\",\"/knowledge-medium/pr-preview/pr-1963/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1963/chunks/card-HM1GYFYg.js\":\"6c8891299d379117\",\"/knowledge-medium/pr-preview/pr-1963/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1963/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1963/chunks/dist-Bh5XRrGV.js\":\"c2c344c1ad485358\",\"/knowledge-medium/pr-preview/pr-1963/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1963/chunks/freezeExtensionImports-XJnd9LTs.js\":\"aaaf1da423b8ba70\",\"/knowledge-medium/pr-preview/pr-1963/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1963/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1963/chunks/mc-wa-sqlite-CwLp-0_I.js\":\"374fb532e6053e67\",\"/knowledge-medium/pr-preview/pr-1963/chunks/mc-wa-sqlite-async-C8Eg0A8n.js\":\"b6b1ea26d8fa10cf\",\"/knowledge-medium/pr-preview/pr-1963/chunks/react-2PxiRQrV.js\":\"25850fa342eebc3d\",\"/knowledge-medium/pr-preview/pr-1963/chunks/react-BTCy1lfT.js\":\"fcf139e051d9b8b8\",\"/knowledge-medium/pr-preview/pr-1963/chunks/react-C3d54pW_.js\":\"17e8c0971f033102\",\"/knowledge-medium/pr-preview/pr-1963/chunks/react-Ck5MJttQ.js\":\"8149238e2dc044a3\",\"/knowledge-medium/pr-preview/pr-1963/chunks/react-DAI259lo.js\":\"c6ad27a21988152b\",\"/knowledge-medium/pr-preview/pr-1963/chunks/react-DBwzVjB9.js\":\"f92ec4c7e543556b\",\"/knowledge-medium/pr-preview/pr-1963/chunks/react-OEAD2rds.js\":\"d36f88f13e90c0d3\",\"/knowledge-medium/pr-preview/pr-1963/chunks/react-dC06EJsI.js\":\"c2593e6ff50d0f57\",\"/knowledge-medium/pr-preview/pr-1963/chunks/react-dom-server-legacy.browser.production-DAl8p0Gz.js\":\"89f474593cc322bb\",\"/knowledge-medium/pr-preview/pr-1963/chunks/react-dom-server.browser.production-Bqps8_wp.js\":\"853bb45feb4ff1ce\",\"/knowledge-medium/pr-preview/pr-1963/chunks/react-dom-server.edge.production-BzxXpiwW.js\":\"2ea0cf21c4207974\",\"/knowledge-medium/pr-preview/pr-1963/chunks/server.browser-CLx0XBYY.js\":\"243454bb3183c256\",\"/knowledge-medium/pr-preview/pr-1963/chunks/textarea-D1xzr-jX.js\":\"cc1a0fed0e622042\",\"/knowledge-medium/pr-preview/pr-1963/chunks/ui-DmlqoThK.js\":\"f43496c63e99bc2e\",\"/knowledge-medium/pr-preview/pr-1963/chunks/wa-sqlite-C-FQU1yu.js\":\"1449f5588a6d8e10\",\"/knowledge-medium/pr-preview/pr-1963/chunks/wa-sqlite-async-C9eaDpIM.js\":\"9dc8e62fa28a02c4\",\"/knowledge-medium/pr-preview/pr-1963/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1963/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1963/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1963/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1963/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1963/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1963/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1963/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1963/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1963/src/App.js\":\"dc774b9d893e4476\",\"/knowledge-medium/pr-preview/pr-1963/src/appUpdate.js\":\"df8e8f38fe1ad00b\",\"/knowledge-medium/pr-preview/pr-1963/src/appVersion.js\":\"0772cca9d0a40eb5\",\"/knowledge-medium/pr-preview/pr-1963/src/bootstrap/initialLayout.js\":\"62484800d7764b6e\",\"/knowledge-medium/pr-preview/pr-1963/src/bootstrap/openWorkspaceData.js\":\"109c1b5a0c4500cf\",\"/knowledge-medium/pr-preview/pr-1963/src/bootstrap/resolveWorkspace.js\":\"e99e3b38039140bc\",\"/knowledge-medium/pr-preview/pr-1963/src/bootstrap/workspaceBootstrap.js\":\"f70f1d029ba97c97\",\"/knowledge-medium/pr-preview/pr-1963/src/components/BlockComponent.js\":\"8b96ac4c84ba92e0\",\"/knowledge-medium/pr-preview/pr-1963/src/components/BlockCrumbs.js\":\"70aabd9b5dc5e86a\",\"/knowledge-medium/pr-preview/pr-1963/src/components/BlockEditor.js\":\"04ec6836adfc9956\",\"/knowledge-medium/pr-preview/pr-1963/src/components/BlockLoadingPlaceholder.js\":\"72067cbf6fa18448\",\"/knowledge-medium/pr-preview/pr-1963/src/components/BlockProperties.js\":\"d8c2a533074ba69a\",\"/knowledge-medium/pr-preview/pr-1963/src/components/BlockSearchPicker.js\":\"b913c46a5b35d40e\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ConfirmBulkDeleteDialog.js\":\"cb3eb67c7442a1c4\",\"/knowledge-medium/pr-preview/pr-1963/src/components/DividerHandle.js\":\"16189bbf8f8bfab2\",\"/knowledge-medium/pr-preview/pr-1963/src/components/DraftEditor.js\":\"ded8e99c5eaf813b\",\"/knowledge-medium/pr-preview/pr-1963/src/components/GutterPill.js\":\"5020bec5b3c81e43\",\"/knowledge-medium/pr-preview/pr-1963/src/components/Header.js\":\"9ca3e729131d0741\",\"/knowledge-medium/pr-preview/pr-1963/src/components/LazyBlockComponent.js\":\"0681c51855135f83\",\"/knowledge-medium/pr-preview/pr-1963/src/components/Login.js\":\"9437aaa6c4853f28\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ZoomableSurface.js\":\"2c2ba63c796a19f0\",\"/knowledge-medium/pr-preview/pr-1963/src/components/editModeKeepalive.js\":\"33bb84e59dcde9f7\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyDisplay/PropertyDisplayScope.js\":\"c99b1165da57f240\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"93c24e261d22252e\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyEditors/RefPropertyEditor.js\":\"07f674d95056782c\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyEditors/RefTargetTypePicker.js\":\"8acf978d752c6159\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyEditors/SelectPropertyEditor.js\":\"6152087b9551b12d\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyEditors/TypesPropertyEditor.js\":\"9f1da49f437221b0\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyEditors/defaults.js\":\"3809b275112e4360\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyEditors/kernelValuePresets.js\":\"d89d85f52ec7f808\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyEditors/selectablePresets.js\":\"fb77caa89af45576\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyEditors/typesPropertyUi.js\":\"568a45d6c05e01cc\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyPanel/AddPropertyForm.js\":\"454e56e7714e87f4\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyPanel/PropertyPicker.js\":\"9b026a89676b2232\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyPanel/PropertyRow.js\":\"24b8ad7612007d4a\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyPanel/Rows.js\":\"8fcc7bf9fbe80dbc\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyPanel/actions.js\":\"fb7f23aa6e4fe72c\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyPanel/declarationOnly.js\":\"6ad0858aa1c91d20\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyPanel/layout.js\":\"8438c14b362268bb\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyPanel/model.js\":\"a1aaa4c4bec4a391\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyPanel/shapeUi.js\":\"c729ec3aba5f7058\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyPanel/shapes.js\":\"59cd4b2d6824f384\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyPanel/usePropertyEditingActivation.js\":\"ec4147d310c0937b\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyPanel/visibility.js\":\"7cf7c7987b543143\",\"/knowledge-medium/pr-preview/pr-1963/src/components/propertyPanelSections.js\":\"a9d8e30fe8f2658a\",\"/knowledge-medium/pr-preview/pr-1963/src/components/references/BlockEmbed.js\":\"bb858296ed06c14b\",\"/knowledge-medium/pr-preview/pr-1963/src/components/references/BlockLink.js\":\"62e6bd3f997f0bfd\",\"/knowledge-medium/pr-preview/pr-1963/src/components/references/BlockRef.js\":\"5e348496f08fd363\",\"/knowledge-medium/pr-preview/pr-1963/src/components/references/CompactReferenceLink.js\":\"cc6cdedbd15a456c\",\"/knowledge-medium/pr-preview/pr-1963/src/components/references/ReferenceLink.js\":\"1f0ae2ad4c0f15e8\",\"/knowledge-medium/pr-preview/pr-1963/src/components/references/cycleGuard.js\":\"ea2eed3d79d2c778\",\"/knowledge-medium/pr-preview/pr-1963/src/components/references/cycleGuardContext.js\":\"36678f320443a9a2\",\"/knowledge-medium/pr-preview/pr-1963/src/components/references/linkInteraction.js\":\"9d4353079a8de3e0\",\"/knowledge-medium/pr-preview/pr-1963/src/components/references/referenceLayout.js\":\"04c4a0ca91a735ff\",\"/knowledge-medium/pr-preview/pr-1963/src/components/references/useBlockRefAncestors.js\":\"f330d7f5e2f7d99a\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/BlockGutter.js\":\"eaed0b8aebb70f48\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/BlockInfoDialog.js\":\"ae22f18e33a0dcc8\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/BlockReadText.js\":\"7ff0d716cf8dceed\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/BlockTypeBlockRenderer.js\":\"f8d492544006317e\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/BulletHoverCard.js\":\"5b2258343b20ea0f\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/CodeMirrorContentRenderer.js\":\"9f0a5f6ccef9dc5a\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"81a1e45c67e4313e\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/ColumnResizeHandles.js\":\"bc809b09eec089be\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"0c2e6804eefca36e\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/DefaultBlockRenderer.js\":\"f1f6735ab7c91bb4\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/LayoutRenderer.js\":\"000c8a2fcb88e916\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/MarkdownContentRenderer.js\":\"73d8f728f8156295\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/MissingDataRenderer.js\":\"963665ad8b72d0f0\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/PanelRenderer.js\":\"3fe79f4d90ddf694\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/PropertySchemaBlockRenderer.js\":\"15965484f09417bd\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/TopLevelRenderer.js\":\"9b1ca3eb3fdb90e8\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/blockGutterMode.js\":\"80be30b7e1e02980\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/blockTitleText.js\":\"6bf6776bde2077eb\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/fieldCreationKeydown.js\":\"6f5fa16e0e37cdd8\",\"/knowledge-medium/pr-preview/pr-1963/src/components/renderer/layoutRootContext.js\":\"619cec58fe17e0fa\",\"/knowledge-medium/pr-preview/pr-1963/src/components/typeChip/TypeChip.js\":\"3e33c6e7ead8b724\",\"/knowledge-medium/pr-preview/pr-1963/src/components/typeChip/chipStyle.js\":\"e32aaf8b1b95ed6f\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/anchored-floating.js\":\"484cd4985d8bdf88\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/button.js\":\"269c2c507f191e31\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/card.js\":\"2d8b7b8cd339bbbd\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/checkbox.js\":\"beed59cc4c700dd3\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/collapsible.js\":\"894dd4b37c59665b\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/command.js\":\"299d15282b06a70c\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/context-menu.js\":\"e73dff318db36075\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/dialog.js\":\"a57866217cc2f29c\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/dropdown-menu.js\":\"aaef7b9f272c2ec1\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/floating-listbox.js\":\"29ae084c670f2877\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/index.js\":\"4ad7ee94662f88fd\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/input.js\":\"30d92a1d654e3a83\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/kbd.js\":\"aac669a4164278de\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/label.js\":\"19931bc3d08fc067\",\"/knowledge-medium/pr-preview/pr-1963/src/components/ui/textarea.js\":\"d874e020d5567b82\",\"/knowledge-medium/pr-preview/pr-1963/src/components/useEditModeYieldKeepalive.js\":\"1214ae5d5f454ab2\",\"/knowledge-medium/pr-preview/pr-1963/src/components/util/BootFallback.js\":\"b681d61214308b94\",\"/knowledge-medium/pr-preview/pr-1963/src/components/util/FocusedRowLazyMount.js\":\"b6706de66a229c66\",\"/knowledge-medium/pr-preview/pr-1963/src/components/util/LazyViewportMount.js\":\"c57a1934c37c8267\",\"/knowledge-medium/pr-preview/pr-1963/src/components/util/LocalDbCorruptionFallback.js\":\"27efe9bb8b3881a9\",\"/knowledge-medium/pr-preview/pr-1963/src/components/util/error.js\":\"234a876e1c37e023\",\"/knowledge-medium/pr-preview/pr-1963/src/components/util/lazyMountRegistry.js\":\"1cb2d2f88f1e8197\",\"/knowledge-medium/pr-preview/pr-1963/src/components/util/suspense.js\":\"ee745f9aa5b845af\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/CreateWorkspaceDialog.js\":\"33cbddd8c67c464c\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/PendingInvitations.js\":\"729036310a7f85d6\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/SyncProgress.js\":\"3be12f99360f9f35\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/UnlockProgress.js\":\"dfb9917809123177\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/WorkspaceKeyGate.js\":\"f1ce579a6619d77a\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/WorkspaceSettingsDialog.js\":\"b7d68bfe988b76c0\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/WorkspaceSwitcher.js\":\"3200eeb042e6c7fa\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/WorkspaceSyncGate.js\":\"53afcbeef647c822\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/conversion/ConversionFlow.js\":\"b9d96d355bce5294\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/conversion/ConversionFlowHost.js\":\"d651b9577fa9c905\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/conversion/EncryptionSection.js\":\"7202ccd8671759eb\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/conversion/attachmentPrompts.js\":\"8ed8791203a96aeb\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/conversion/bundleFolderPrompts.js\":\"5dcd8085048672a2\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/conversion/conversionFlowDeps.js\":\"2c5b9e95388315ed\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/conversion/conversionFlowStore.js\":\"ecdd2ee48d3009e6\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/conversion/flowUi.js\":\"656f295a9c1472a1\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/conversion/useConversionRun.js\":\"ef51fef43a8dd9bd\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/keyUi.js\":\"f9d6f8382578ca75\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/useCloseOnKeyLoss.js\":\"3012906cd3011698\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/useCloseOnServerE2ee.js\":\"79dd71a60fc31e5f\",\"/knowledge-medium/pr-preview/pr-1963/src/components/workspace/workspaceUnlocked.js\":\"53059d176da4bed7\",\"/knowledge-medium/pr-preview/pr-1963/src/context/backgroundSubtree.js\":\"a9e38c224f9edb2b\",\"/knowledge-medium/pr-preview/pr-1963/src/context/block.js\":\"502c9a0fb65b69de\",\"/knowledge-medium/pr-preview/pr-1963/src/context/layoutWsContext.js\":\"097a5118c86ebc44\",\"/knowledge-medium/pr-preview/pr-1963/src/context/propertyDisplay.js\":\"9f1ef733e55db87b\",\"/knowledge-medium/pr-preview/pr-1963/src/context/repo.js\":\"cf4363094c2ce96f\",\"/knowledge-medium/pr-preview/pr-1963/src/data/aliasClaim.js\":\"757cd1aec2ca64b0\",\"/knowledge-medium/pr-preview/pr-1963/src/data/aliasSeatNamespace.js\":\"3dadfaa57eb9d9ca\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/blockData.js\":\"49561bc88a07014e\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/blockType.js\":\"7c07297faa4958d4\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/changeScope.js\":\"bac504bb28508a1f\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/codecs.js\":\"d0f5472fd38d1872\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/derivedData.js\":\"a0fff40ccfdba193\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/errors.js\":\"c5d9cd853f75220a\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/events.js\":\"771ca30093da6bd4\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/handle.js\":\"2680b4194096cff9\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/index.js\":\"7cf449b35b55a4c6\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/mutator.js\":\"705a39fb946a8ed9\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/processor.js\":\"bf36c6baff109b3a\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/propertySchema.js\":\"2d5b90aa00aa4b1a\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/query.js\":\"e92b466f8ec2baf5\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/sameTxProcessor.js\":\"bc4daefca7ce302d\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/schema.js\":\"2680b4194096cff9\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/tx.js\":\"2680b4194096cff9\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/typedBlockQuery.js\":\"e8112518deb8b449\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/user.js\":\"f946863adb7e44c5\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/valuePresetCore.js\":\"6884d91d1474a0d9\",\"/knowledge-medium/pr-preview/pr-1963/src/data/api/valuePresets.js\":\"334bb7c5e2501934\",\"/knowledge-medium/pr-preview/pr-1963/src/data/attachmentCleanerIOVerb.js\":\"aa88b1fb360ad281\",\"/knowledge-medium/pr-preview/pr-1963/src/data/block.js\":\"9b8db70f344feb18\",\"/knowledge-medium/pr-preview/pr-1963/src/data/blockCache.js\":\"f02a6241d9384133\",\"/knowledge-medium/pr-preview/pr-1963/src/data/blockId.js\":\"f3cc821de8d231e0\",\"/knowledge-medium/pr-preview/pr-1963/src/data/blockLiveness.js\":\"81bf807d7a723409\",\"/knowledge-medium/pr-preview/pr-1963/src/data/blockMerge.js\":\"12c2ced54d794398\",\"/knowledge-medium/pr-preview/pr-1963/src/data/blockSchema.js\":\"667575063498f268\",\"/knowledge-medium/pr-preview/pr-1963/src/data/blockTypeLookup.js\":\"48b4a9fa28294ef7\",\"/knowledge-medium/pr-preview/pr-1963/src/data/blockTypes.js\":\"9fbb6abe8c74a6b7\",\"/knowledge-medium/pr-preview/pr-1963/src/data/childrenView.js\":\"4c9c036cd94645a7\",\"/knowledge-medium/pr-preview/pr-1963/src/data/clientContext.js\":\"d2e9b35361041c44\",\"/knowledge-medium/pr-preview/pr-1963/src/data/dbFileSiblings.js\":\"100bf9dfbfb8eb2e\",\"/knowledge-medium/pr-preview/pr-1963/src/data/definitionSeeds.js\":\"b20274f97be9b725\",\"/knowledge-medium/pr-preview/pr-1963/src/data/derivedIds.js\":\"48d09bcf19151f0c\",\"/knowledge-medium/pr-preview/pr-1963/src/data/drawnSubtree.js\":\"520852f2d5d6e5b7\",\"/knowledge-medium/pr-preview/pr-1963/src/data/facetBridge.js\":\"8d30955b2a37b5d9\",\"/knowledge-medium/pr-preview/pr-1963/src/data/facets.js\":\"299f59e3324f2f0a\",\"/knowledge-medium/pr-preview/pr-1963/src/data/globalState.js\":\"78fd3add8803fa11\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/aliasClaimRederiveProcessor.js\":\"054182179eda1d54\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/ancestorBatch.js\":\"bb14588bdf1e1686\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/blockTypeTypeifyProcessor.js\":\"2c3f3f1bdc0d2a95\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/clientSchema.js\":\"d0e349f5a4cf323a\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/commitPipeline.js\":\"c61a8deabaa54bbc\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/devAssertions.js\":\"5828964d990cd7bd\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/firstSync.js\":\"f54a13b9534463de\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/freshInitialLoad.js\":\"8a05614cdb2d15ef\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/graphBackfillClaim.js\":\"3d2758b852dcd4a8\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/handleStore.js\":\"4aa189741781e803\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/idleMarkerJobs.js\":\"6fcf0e5f1536c8f3\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/initialDownload.js\":\"628a32a918d03fcf\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/initializeClientDatabase.js\":\"6dd5f7ac1f4b4010\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/jsonCanonical.js\":\"fe9bc00da9ac8529\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/kernelInvalidation.js\":\"2fa4df301d813cbc\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/kernelProcessors.js\":\"8b93e80021777490\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/kernelQueries.js\":\"1dcd6fae95e9605f\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/mergeTypeMembershipProcessor.js\":\"449ce0c7664a6652\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/normalizeReferencesProcessor.js\":\"2fbc12d0efc03eb9\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/poolInstrumentation.js\":\"50f628be68585aeb\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/processorRunner.js\":\"49f50ce5b0d07ceb\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/propertyCellBackfill.js\":\"6732c4456e3711cb\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/propertyChildMint.js\":\"055656451f33330f\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/propertyChildrenProcessor.js\":\"c63520a3842407cc\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/propertyDefinitionChangeProcessor.js\":\"cee1ee70b047710f\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/propertyDefinitionSynthesis.js\":\"fd15b7eb5b89e64b\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/propertyKeyScan.js\":\"718de8e87ed2240b\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/propertySchemaResolution.js\":\"ca5df8688815b70d\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/propertyValueEdits.js\":\"c8580266a7a1c0e8\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/raiseProtocol.js\":\"8d32255454041248\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/readBatch.js\":\"5c14113eb2b12e49\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/readerCatchUp.js\":\"dae88477c94ecbc2\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/refProjection.js\":\"6b5868207c34d2cb\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/referenceTargetLookups.js\":\"dce97c43f9a0a187\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/referenceTargetProcessor.js\":\"300e5edb99af99ce\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/replayMerge.js\":\"96c59896a0b6383f\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/sqlBinds.js\":\"c8d1bed431212738\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"42fd8bebbba9df6d\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/syncObserver/arrivalProcessors.js\":\"f905bfc200c19f12\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/syncObserver/invalidate.js\":\"8f30a3cdb13c5444\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/syncObserver/materialize.js\":\"152a61cf585fecc7\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/syncObserver/observer.js\":\"c89230492a1d1508\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/syncObserver/reconcile.js\":\"94c57ef297d92ac5\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/timingMetrics.js\":\"4d8f978f69007e3b\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/treeQueries.js\":\"0b0aa195b11665ba\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/txEngine.js\":\"26a391fb31d46550\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/txSnapshots.js\":\"1b0f3543503028a3\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/typedBlockQuery.js\":\"d8265320172180c4\",\"/knowledge-medium/pr-preview/pr-1963/src/data/internals/undoManager.js\":\"f829b400e813de5f\",\"/knowledge-medium/pr-preview/pr-1963/src/data/invalidation.js\":\"e2922f723a701325\",\"/knowledge-medium/pr-preview/pr-1963/src/data/kernelDataExtension.js\":\"29d76e4a3ef941fb\",\"/knowledge-medium/pr-preview/pr-1963/src/data/kernelPage.js\":\"b3604bd8d887a87e\",\"/knowledge-medium/pr-preview/pr-1963/src/data/kernelValuePresetCores.js\":\"bb0ff51d1e977db3\",\"/knowledge-medium/pr-preview/pr-1963/src/data/localDbCorruptionSignal.js\":\"b0d6c56685ad2380\",\"/knowledge-medium/pr-preview/pr-1963/src/data/localDbStorage.js\":\"5bae476ae89b6e2e\",\"/knowledge-medium/pr-preview/pr-1963/src/data/localDbVfs.js\":\"4838b09851eccab8\",\"/knowledge-medium/pr-preview/pr-1963/src/data/localSchema.js\":\"9a369e7fb2733b05\",\"/knowledge-medium/pr-preview/pr-1963/src/data/maintenance.js\":\"d565253e276d3f6f\",\"/knowledge-medium/pr-preview/pr-1963/src/data/mergeProperties.js\":\"30df206ad65ba279\",\"/knowledge-medium/pr-preview/pr-1963/src/data/metricsConsoleHook.js\":\"77e7a52dd6d11583\",\"/knowledge-medium/pr-preview/pr-1963/src/data/migrationsPage.js\":\"1e7ee963cbd5030f\",\"/knowledge-medium/pr-preview/pr-1963/src/data/mutators.js\":\"0bbe2f756802633c\",\"/knowledge-medium/pr-preview/pr-1963/src/data/orderKey.js\":\"53ed74e3ef1bb789\",\"/knowledge-medium/pr-preview/pr-1963/src/data/orderKeyPlacement.js\":\"37bbdc446cd4d4de\",\"/knowledge-medium/pr-preview/pr-1963/src/data/outlineSurface.js\":\"77f244e353ff09e9\",\"/knowledge-medium/pr-preview/pr-1963/src/data/pendingEditorContent.js\":\"f74853dedb9288c8\",\"/knowledge-medium/pr-preview/pr-1963/src/data/pendingUploadsSql.js\":\"d7bdca6377e70e75\",\"/knowledge-medium/pr-preview/pr-1963/src/data/pluginStateExtensions.js\":\"7f3dab94ee78cb9c\",\"/knowledge-medium/pr-preview/pr-1963/src/data/powerSyncLogger.js\":\"338f70cf68ac53af\",\"/knowledge-medium/pr-preview/pr-1963/src/data/projectorRuntime.js\":\"ee68764614fb6d2f\",\"/knowledge-medium/pr-preview/pr-1963/src/data/properties.js\":\"8e955403b216130b\",\"/knowledge-medium/pr-preview/pr-1963/src/data/propertiesPage.js\":\"7959995492dea380\",\"/knowledge-medium/pr-preview/pr-1963/src/data/propertyChildren.js\":\"4c77acc74e735d19\",\"/knowledge-medium/pr-preview/pr-1963/src/data/propertyDefinitionFanout.js\":\"bf8421f5c3b0dac7\",\"/knowledge-medium/pr-preview/pr-1963/src/data/propertyDefinitionMetadata.js\":\"7e85f4ba03561d31\",\"/knowledge-medium/pr-preview/pr-1963/src/data/propertyDefinitionRegistry.js\":\"fb7324a37ec7d693\",\"/knowledge-medium/pr-preview/pr-1963/src/data/propertyDisplayMode.js\":\"fe269ab730660c1e\",\"/knowledge-medium/pr-preview/pr-1963/src/data/propertyRowCreation.js\":\"4ecaaac16db054c6\",\"/knowledge-medium/pr-preview/pr-1963/src/data/propertySchemaCreation.js\":\"d9575027e20a227f\",\"/knowledge-medium/pr-preview/pr-1963/src/data/propertySeeds.js\":\"3f7e5fde4030f457\",\"/knowledge-medium/pr-preview/pr-1963/src/data/recentsPage.js\":\"df5aa4a144d37043\",\"/knowledge-medium/pr-preview/pr-1963/src/data/refTargetComparableProperty.js\":\"10fdeeb1d8dcd288\",\"/knowledge-medium/pr-preview/pr-1963/src/data/referenceBlock.js\":\"84e5e447e71ae4ce\",\"/knowledge-medium/pr-preview/pr-1963/src/data/rejectedUploads.js\":\"45bed515c1d6c52d\",\"/knowledge-medium/pr-preview/pr-1963/src/data/releasePowerSyncConnection.js\":\"80e0bf3916e22b0c\",\"/knowledge-medium/pr-preview/pr-1963/src/data/repo.js\":\"35815fae05224909\",\"/knowledge-medium/pr-preview/pr-1963/src/data/repoProvider.js\":\"af9b96857d26e6ff\",\"/knowledge-medium/pr-preview/pr-1963/src/data/rowProperty.js\":\"300a7db870cdcd2c\",\"/knowledge-medium/pr-preview/pr-1963/src/data/searchFilter.js\":\"440a7a5a62f37ca8\",\"/knowledge-medium/pr-preview/pr-1963/src/data/seedIdentityLedger.js\":\"d59210c0be500999\",\"/knowledge-medium/pr-preview/pr-1963/src/data/stateBlocks.js\":\"f5de4267aa31e02a\",\"/knowledge-medium/pr-preview/pr-1963/src/data/structuralEditPolicy.js\":\"ca960b5869749b8a\",\"/knowledge-medium/pr-preview/pr-1963/src/data/structuralInsert.js\":\"f2d34b9f49224b38\",\"/knowledge-medium/pr-preview/pr-1963/src/data/subtreeDelete.js\":\"87ecd5f82ea60c1c\",\"/knowledge-medium/pr-preview/pr-1963/src/data/syncStreamLock.js\":\"296e6753742e7326\",\"/knowledge-medium/pr-preview/pr-1963/src/data/syncedTableSqlRecognizer.js\":\"3c0cc8659df09258\",\"/knowledge-medium/pr-preview/pr-1963/src/data/syncedTableWriteGuard.js\":\"9a8a9ff223b63c50\",\"/knowledge-medium/pr-preview/pr-1963/src/data/targets.js\":\"d8b4b08bd4e701e1\",\"/knowledge-medium/pr-preview/pr-1963/src/data/typeColors.js\":\"1f2b315753432947\",\"/knowledge-medium/pr-preview/pr-1963/src/data/typeDefinitionMetadata.js\":\"30e0b65dbdf2226d\",\"/knowledge-medium/pr-preview/pr-1963/src/data/typeDefinitionRegistry.js\":\"af4332d999ddf5e1\",\"/knowledge-medium/pr-preview/pr-1963/src/data/typeExtraction.js\":\"71e56f29905030a5\",\"/knowledge-medium/pr-preview/pr-1963/src/data/typeInitialValues.js\":\"9cfd14860aa00309\",\"/knowledge-medium/pr-preview/pr-1963/src/data/typePropertyGroups.js\":\"2465045673d8c18e\",\"/knowledge-medium/pr-preview/pr-1963/src/data/typeSeeds.js\":\"d2105deee76c821b\",\"/knowledge-medium/pr-preview/pr-1963/src/data/typeTagger.js\":\"ae9826df3e04be7d\",\"/knowledge-medium/pr-preview/pr-1963/src/data/typedRecords.js\":\"e670dc6964a68493\",\"/knowledge-medium/pr-preview/pr-1963/src/data/typesPage.js\":\"a798d3faa6351d4e\",\"/knowledge-medium/pr-preview/pr-1963/src/data/userPrefs.js\":\"320f1a9353166116\",\"/knowledge-medium/pr-preview/pr-1963/src/data/userSchemasService.js\":\"e62226c44620d43f\",\"/knowledge-medium/pr-preview/pr-1963/src/data/userTypesService.js\":\"6b93a3c3a781ea5b\",\"/knowledge-medium/pr-preview/pr-1963/src/data/valuePresetRegistry.js\":\"c62addc8281d4f04\",\"/knowledge-medium/pr-preview/pr-1963/src/data/visibleChildren.js\":\"55f0dd7f43ba04ad\",\"/knowledge-medium/pr-preview/pr-1963/src/data/workspaceConversion.js\":\"e77ea25b24f26fb6\",\"/knowledge-medium/pr-preview/pr-1963/src/data/workspaceFirstSync.js\":\"6d2f99344f1be63b\",\"/knowledge-medium/pr-preview/pr-1963/src/data/workspaceIdNamespace.js\":\"f2ed26ef4458b4dc\",\"/knowledge-medium/pr-preview/pr-1963/src/data/workspaceSchema.js\":\"cfb0b13f8f34ad4f\",\"/knowledge-medium/pr-preview/pr-1963/src/data/workspaces.js\":\"9695887e64d2387b\",\"/knowledge-medium/pr-preview/pr-1963/src/data/writeAheadLog.js\":\"313d7995acd409a6\",\"/knowledge-medium/pr-preview/pr-1963/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1963/src/editor/BlockPasteShellDecorator.js\":\"1d8b6f92b4c86dc8\",\"/knowledge-medium/pr-preview/pr-1963/src/editor/atTrigger.js\":\"b8c1d0f7c236689e\",\"/knowledge-medium/pr-preview/pr-1963/src/editor/autocomplete.js\":\"ffe04a0cb52009b5\",\"/knowledge-medium/pr-preview/pr-1963/src/editor/codeMirrorExtensions.js\":\"19194bddbce1efce\",\"/knowledge-medium/pr-preview/pr-1963/src/editor/contentFlush.js\":\"14c6d4a1dccad73f\",\"/knowledge-medium/pr-preview/pr-1963/src/editor/defaultInteractions.js\":\"c70a25ac15f50fd0\",\"/knowledge-medium/pr-preview/pr-1963/src/editor/editSettleSignal.js\":\"39c7768a0667f8b7\",\"/knowledge-medium/pr-preview/pr-1963/src/editor/insertImage.js\":\"16636a24452ba0e9\",\"/knowledge-medium/pr-preview/pr-1963/src/editor/referenceCompletionRange.js\":\"4bcfd8a6c1b5d233\",\"/knowledge-medium/pr-preview/pr-1963/src/editor/referenceTargetTypes.js\":\"1df2542e7621adeb\",\"/knowledge-medium/pr-preview/pr-1963/src/editor/syntaxContext.js\":\"bca5bedb86aca002\",\"/knowledge-medium/pr-preview/pr-1963/src/editor/triggerMatch.js\":\"626f0bf7ccdf7129\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/AppRuntimeProvider.js\":\"84e7a7c98dde1f9d\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/BlockFocusShellDecorator.js\":\"0efaff934b3d8d59\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/ExtensionRenderBoundary.js\":\"78ea6d3f982a291d\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/PanelContentRecovery.js\":\"1a90b8ba30a940f2\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/apiCatalog.js\":\"8ed30f9778b0424e\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/appRuntimeController.js\":\"df65c0320a5265b1\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/approveExtensionHere.js\":\"b7d0378d6aaf024d\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/armedCutAppMount.js\":\"41bb9e417d53e3fd\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/batchableKeyedStore.js\":\"75f455bb1009543a\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/blockInteraction.js\":\"f6e57938d621df91\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/blockSelectionAction.js\":\"8b60b6d66ff73878\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/buildApprovalRecord.js\":\"3ca99f88e216037d\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/compileExtensionModule.js\":\"b9a753e37ce3c60c\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/compiledModuleCache.js\":\"f0970328c7888a14\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/continuousGestures.js\":\"567b82096ade401f\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/core.js\":\"2dda580a8a1816e1\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/defaultRenderers.js\":\"e672280fe2c9ab05\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/definitionFanoutAppMount.js\":\"da990258e0ccc94b\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/dialogAppMount.js\":\"8a40db8f140621f6\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/dynamicExtensionSeeds.js\":\"8013cd2e525a9345\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/dynamicExtensions.js\":\"3748104db41239b3\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/exampleExtensions.js\":\"2b6ab9ef8603878b\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/extensionApprovalStatus.js\":\"4825996d354d0a30\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/extensionImportPolicy.js\":\"6c113ec3dc86e244\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/extensionLoadErrorToast.js\":\"96be5659a6e473b2\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/extensionLoadErrors.js\":\"10cb57832b5de83b\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/extensionLookup.js\":\"45feec5f3bb9dfe1\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/extensionToggles.js\":\"7def6eb74893f0d0\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/extensionUtilitiesCss.js\":\"e001dd911e96b0f9\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/kernelPageDeletionGuard.js\":\"7f8e6acf9c610212\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/liveRuntime.js\":\"4a5b6b7a56b033d2\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/normalizeExtensionSource.js\":\"ba5d5509196fda7d\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/openExtensionsSettings.js\":\"bae19ec05867182c\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/overridesCache.js\":\"f063584f9d283f9b\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/pluginIds.js\":\"934a9e85d6ff2377\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/processorRejectionToast.js\":\"04589785a80c0c06\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/runtimeActions.js\":\"e8ac032ea5211869\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/runtimeContext.js\":\"fa57d40eeb889296\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/staticAppExtensions.js\":\"f4ed72de210c6c4a\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/staticDataExtensions.js\":\"1c65ed66f6f73685\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/toastAppMount.js\":\"b51a160a9e7a8738\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/transpileExtension.js\":\"d40c682981a947cb\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/useOverrides.js\":\"54fa5596c93b6ce9\",\"/knowledge-medium/pr-preview/pr-1963/src/extensions/useShortcutSurfaceActivations.js\":\"a90eeaa3d51e1978\",\"/knowledge-medium/pr-preview/pr-1963/src/facets/discoverToggleTree.js\":\"b2cd605d2d4310ea\",\"/knowledge-medium/pr-preview/pr-1963/src/facets/facet.js\":\"544cfe0c9c52d765\",\"/knowledge-medium/pr-preview/pr-1963/src/facets/resolveAppRuntime.js\":\"8989dc7335934f1d\",\"/knowledge-medium/pr-preview/pr-1963/src/facets/runtimeEvents.js\":\"9375b0837cddf1a2\",\"/knowledge-medium/pr-preview/pr-1963/src/facets/togglable.js\":\"89e6ca6a5c98d30d\",\"/knowledge-medium/pr-preview/pr-1963/src/facets/variantFacet.js\":\"4218b3429db8d132\",\"/knowledge-medium/pr-preview/pr-1963/src/facets/verbFacet.js\":\"2265d6d62c2afe22\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/block.js\":\"4ed9b3ada6a2ee54\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/focusedChild.js\":\"409cf6585c27cb0b\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/propertySchemas.js\":\"1d1667d762173d5f\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/typeRegistry.js\":\"ceb8647c40f5c84a\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/useAncestorCrumbs.js\":\"2d2505ad98417f0b\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/useAutocompleteListbox.js\":\"da023ffd991fbfdb\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/useDebouncedSearch.js\":\"ea1b13ea73fab173\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/useDebouncedValue.js\":\"ed1484245d35651d\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/useFacetValue.js\":\"1137fc7a84fa9244\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/useIsFocalRender.js\":\"845ef2c591729b39\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/useIsReadOnly.js\":\"267f5b0e4aff87ef\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/useMaterializeBacklog.js\":\"d5c1836e49adc06e\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/useMinuteClock.js\":\"37f3b27eaf28cdd1\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/usePanelLayoutProjection.js\":\"09c2942d789034a6\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/usePendingInvitations.js\":\"ffe8374d2f82bafc\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/useRendererRegistry.js\":\"08f6ddf1beed5381\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/useRetainedFieldRows.js\":\"7e24e2e7f889df07\",\"/knowledge-medium/pr-preview/pr-1963/src/hooks/useWorkspaces.js\":\"84ab853381b261d8\",\"/knowledge-medium/pr-preview/pr-1963/src/lib/utils.js\":\"5a91bf6e84f56d98\",\"/knowledge-medium/pr-preview/pr-1963/src/main.js\":\"638f1aa7848133c2\",\"/knowledge-medium/pr-preview/pr-1963/src/markdown/MarkdownImage.js\":\"fbb2a21ab3c30530\",\"/knowledge-medium/pr-preview/pr-1963/src/markdown/blockSeparators.js\":\"a026af0e5ebdf510\",\"/knowledge-medium/pr-preview/pr-1963/src/markdown/context.js\":\"6614d22d39884382\",\"/knowledge-medium/pr-preview/pr-1963/src/markdown/defaultMarkdownExtension.js\":\"543e7cec53cae13c\",\"/knowledge-medium/pr-preview/pr-1963/src/markdown/extensions.js\":\"8c1e303961b89e35\",\"/knowledge-medium/pr-preview/pr-1963/src/markdown/renderMarkdownHtml.js\":\"2a16b0e8f99a736e\",\"/knowledge-medium/pr-preview/pr-1963/src/minimal-editor.js\":\"06a1af45246d4de4\",\"/knowledge-medium/pr-preview/pr-1963/src/paste/armedCut.js\":\"17ab5a6af06bd6eb\",\"/knowledge-medium/pr-preview/pr-1963/src/paste/captureMediaVerb.js\":\"2acd3c1e8bedc022\",\"/knowledge-medium/pr-preview/pr-1963/src/paste/clipboard.js\":\"8b5fd940807febcf\",\"/knowledge-medium/pr-preview/pr-1963/src/paste/decision.js\":\"f932b170620f46a9\",\"/knowledge-medium/pr-preview/pr-1963/src/paste/operations.js\":\"151e39bf94c1057f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/account-header/AccountHeaderItem.js\":\"b24996694fc98679\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/account-header/index.js\":\"da43c5ddf9cf16ca\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"eeb4699690059508\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-dispatch-companion/askAgent.js\":\"aa4466c77b1dc01e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-dispatch-companion/askedStore.js\":\"4b685d10da4de149\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"7b2f5cd7fee52406\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-dispatch-companion/chipState.js\":\"2c7a14c3146ee8db\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-dispatch-companion/dataExtension.js\":\"dd51abe0c471777e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-dispatch-companion/index.js\":\"bd84c35e4107fd80\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"efc5c1827c5cb9d8\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-dispatch-companion/retryAgent.js\":\"c9039b6542bbd329\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-dispatch-companion/schema.js\":\"2f342eba91c8b040\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/AgentTokensDialog.js\":\"6a0964b77cf32993\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/BridgePairingDialog.js\":\"ce01feaa5cb62afc\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/addMedia.js\":\"f3c581299d0ff106\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/agentViews/backlinks.js\":\"6b622c019f832bb0\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/agentViews/block.js\":\"f481961c0650f3af\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/agentViews/context.js\":\"268bd551467cbc38\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/agentViews/displayIds.js\":\"61f06f5b27ea07b7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/agentViews/index.js\":\"501e63b6c11a2955\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/agentViews/outline.js\":\"7ef1e6b0d1139711\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/agentViews/properties.js\":\"3aaf87f109797167\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/agentViews/refs.js\":\"6730c9feb09b4260\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"617f0645d0a30ff7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/agentViews/search.js\":\"b5b8fea002960000\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/agentViews/shared.js\":\"36f62ea3c21ae706\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"fc27f5ab81e2b8fb\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/agentViews/text.js\":\"94c2225a26b3876e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/agentWrites.js\":\"aac38839ed09a0ad\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/authoringCatalog.js\":\"439c0a31f04ca69c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/blockRefTargets.js\":\"e2d926ad491509a9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/bridge.js\":\"da6df473174fa778\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/bridgeLoop.js\":\"74e493409f637d31\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/changeHistory.js\":\"01e0ca710d9377ed\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/commands.js\":\"a0c9057a68ded1c5\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/commentsCommands.js\":\"4bd9c732ef9ceb14\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/dataExtension.js\":\"e364540ea42cf437\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/dataModelGuide.js\":\"dc4030dfe813b56c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/dayPropertyInputs.js\":\"e12f54ff6adb16f0\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/describeRuntime.js\":\"eff2cadb59109cf5\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/extensionLint.js\":\"3d062273339995c0\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/grainAudit.js\":\"eac96f8c56d58911\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/healthCommand.js\":\"47892bc5c7e0b1ed\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/index.js\":\"b8469f3641cedfa2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/presetIdentity.js\":\"6a8bd832ced86864\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"ffdf5f0f7248c747\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/readMedia.js\":\"1ae2265c4b28c857\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/schema.js\":\"e580a481f3f62b3f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/serialization.js\":\"849df7bb6d348c0b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/targets.js\":\"6ea2983e9b565d80\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/tokens.js\":\"c69a2d4f385de003\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/watchEvents.js\":\"49c9e57739952aaa\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/workspaceGuard.js\":\"7cfd666446305953\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/agent-runtime/writeCommands.js\":\"f8900297c7768858\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/alias/AliasCollisionToast.js\":\"acbfb6adeb56b8f7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/alias/DuplicateNameBanner.js\":\"09a3977c8b28e974\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/alias/collisionMerge.js\":\"1210dec16f2b2f94\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/alias/dataExtension.js\":\"649f7ba437fc4267\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/alias/index.js\":\"e0b9248e50d69107\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/alias/mergeCollisionAction.js\":\"2bd82bbbc8407f92\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/alias/pageStyling.js\":\"3245f14a34ddc552\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/alias/rejectionToast.js\":\"26d31a85516bacdf\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/alias/syncProcessor.js\":\"f575f52f8efd83c3\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/actions.js\":\"fb55b31b032287d0\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/addComment.js\":\"a4f1e058267665c1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/anchor.js\":\"8849c61c212d99b3\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/anchorState.js\":\"409542259cefb428\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/commentCard.js\":\"f10c828ee78bdb92\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/commentLinks.js\":\"8cdd152d0e20ee38\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/commentMoveActions.js\":\"3f0fb6a812f6202a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/commentTargetPicker.js\":\"811c38b67e2802e0\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/confirmThreadDeletion.js\":\"4d5de1b38a82e420\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/container.js\":\"f43e43279b3d2b9e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/dataExtension.js\":\"1d33bd79c195cd8a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/deleteComment.js\":\"81639e3dbf923c68\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/highlights.js\":\"c3f92172f23cef4c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/index.js\":\"d83c317ab6bb4152\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/linkedCommentsPill.js\":\"dc61f7cbdff9dde3\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/margin.js\":\"ae48423971ea76ee\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/marginAnchorLinks.js\":\"9ba98e85a5960cf2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/marginSchema.js\":\"d33d04c71679d41b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/newComment.js\":\"f7e83f0ae9d24cdc\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/placement.js\":\"c127a99e145d5a83\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/queries.js\":\"36ac5f37334cbbeb\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/quotePosition.js\":\"1af52a8f2021429e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/quotedIn.js\":\"0ab1ef6dfcb2f4fc\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/quotedRange.js\":\"fd198b82f52c2f31\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/rangeRefs.js\":\"09384c0c793bc310\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/readHighlights.js\":\"38be2e840ecc1122\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/readSelection.js\":\"748a14a33feeb89f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/readSelectionUi.js\":\"53e649c7acf09382\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/reanchor.js\":\"7417778a1be49e03\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/schema.js\":\"ba9c4c6298280538\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/scope.js\":\"8f2231d52966609e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/scopeThreads.js\":\"35a87d781c464acd\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/splitRetarget.js\":\"fa1d101edf4320db\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/suggestionCard.js\":\"bf8a1b41aaa6a1f9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/suggestions.js\":\"d33ddd6bd3cbbd11\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/summaries.js\":\"9b8b5bbd43dd7c5b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/summaryBatch.js\":\"eba618b06646f56a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/surface.js\":\"6f21e14c5e11faa5\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/threadNavigation.js\":\"394fe8ae7f24d439\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/threads.js\":\"60c7db10e9b37d87\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/ui.js\":\"60051f5b0c74b2d4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/annotations/uiStore.js\":\"f77619d7408aad4e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/app-intents/appIntents.js\":\"40c49d797723c1a2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/app-intents/index.js\":\"cb9cea06f5f9251c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/app-update-prompt/index.js\":\"56e281e517798de9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/app-update-prompt/status.js\":\"c25d4a68298102a9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"b0e33578a30fa149\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/MediaBlockRenderer.js\":\"d32668959e3f898c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/MediaDownLaneReplicator.js\":\"f8b12741d99adaad\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/MediaUploadReconciler.js\":\"91b3ae307aacef9d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/assetDownLane.js\":\"5295501602ceba96\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/assetResolver.js\":\"bed2cadd692d290e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/assetUpload.js\":\"4c5f484ca84f5f48\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/attachmentCleanerIO.js\":\"4f8e3c6152a326b3\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/audit/supabaseAuditIO.js\":\"40ea81fc26dca401\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/blobStore.js\":\"1955670e71484709\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/browserMedia.js\":\"215206240a1152ea\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/byteStore.js\":\"77b18ac68e93088e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/cleanerIO.js\":\"6ef6fed007fefe1f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/cleanupAttachments.js\":\"7576a62b8e28ba53\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/dataExtension.js\":\"2986346cac6280be\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/downLane.js\":\"7627ff1b4d5edf88\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/index.js\":\"32e7933e6c2f65eb\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/insertImageContribution.js\":\"0c0c2bd658e61b16\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/laneArming.js\":\"1766a862d02462dd\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/laneLock.js\":\"c8736365e8ff51b3\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/mediaBlock.js\":\"94f19c64dd1be52d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/mediaCapture.js\":\"9d08f0652800d646\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/mediaLanes.js\":\"01276a41413a84a4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/mediaViewers.js\":\"a464764900f453e3\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/mediaViewersFacet.js\":\"3b5e1f2b73dff2ad\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/pasteCapture.js\":\"d9d9ecac0b88abad\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/resolver.js\":\"de6dca608f033e50\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/retryUploadsAction.js\":\"f37db2bbf6915134\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/storagePaths.js\":\"41ceb6bebf5f7f93\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/uploadDrain.js\":\"39cf924072c76068\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/uploadLaneStatus.js\":\"5bd70bd5698593c1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/uploadReconcile.js\":\"416e3ebcbfd52f71\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/uploadRecovery.js\":\"c32b458653243c57\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/uploadStore.js\":\"7b63f9e6647fe7b9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/attachments/useAssetObjectUrl.js\":\"d52eb40bcbe41590\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"7528fb0a57229af9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks-view/BacklinksViewSection.js\":\"3456e9f92234c08c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks-view/facet.js\":\"50fc0080ac4732d8\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks-view/index.js\":\"85d152a4ef53aecf\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks-view/prop.js\":\"06ba1e015da874b1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/BacklinkFilters.js\":\"a420855db0028bfe\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"5ac9586072d12219\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/BlockEntry.js\":\"5751875717d74360\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/LinkedReferences.js\":\"cae8386fa85a8bce\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"c16b2131f62830c4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/dailyNoteDefaults.js\":\"8858c85e41f1fa1d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/dataExtension.js\":\"a8872914423bedb4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/edgeExclusions.js\":\"92ff2c37c9172961\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/filterProperty.js\":\"1948515a4de5988e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/index.js\":\"5e402d4e07d359bc\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"55f5bff66a812f0b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/inline-counts/applies.js\":\"0bd36daacf38f111\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/inline-counts/countQuery.js\":\"bd903aa9461035e7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/inline-counts/expansionStore.js\":\"245c0fbe5b801bad\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/inline-counts/index.js\":\"831254dfc5d95dac\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"ec2d444702de89d3\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/presentationInvalidation.js\":\"fb598c75a138d48b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/propertyEditorOverride.js\":\"491cfbbd930be710\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/propertyFilter.js\":\"5342de626a943d5e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/query.js\":\"a854d4bc13ab975d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/resolveFilter.js\":\"780cc8683cdfe043\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/sourceBatch.js\":\"05c3ee4f95b3e2da\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/sources.js\":\"2fb116bc99393b84\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/useBacklinks.js\":\"b4e4113a49226064\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"89f6f6dd6d865858\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/birthday/BirthdayCelebration.js\":\"57326c8fa02af34b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/birthday/BirthdayOverlay.js\":\"28dc7557eda0ab0b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/birthday/gate.js\":\"c0c753e78c87e977\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/birthday/index.js\":\"50f8da7666e55ed0\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/birthday/wolfTheme.js\":\"012e056e3183d847\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-drag/BlockDragLayer.js\":\"950634967d3ec072\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-drag/dragController.js\":\"0656128e6fb2a03f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-drag/dropTarget.js\":\"08a613c4169741f9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-drag/index.js\":\"478c6820d4f7f335\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-drag/projection.js\":\"dbd76157fee6f9b1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-info/BlockMetaCard.js\":\"c546581030b0dce7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-info/index.js\":\"02235b05b7c53678\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-tagging/AddTagDialog.js\":\"0a7a4eb3cd9baddf\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"852c3a77432694f4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-tagging/TagNameIssueHint.js\":\"7bb4bc9ce89319c0\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-tagging/addTagAction.js\":\"b35e09f7b77bd71c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-tagging/appendTag.js\":\"665d5d2dfe5ec66b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-tagging/config.js\":\"de5909c3effce8e7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-tagging/dataExtension.js\":\"9a27faa2bc59d15f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-tagging/index.js\":\"f3a9c5275b71a620\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/block-tagging/propertyEditorOverride.js\":\"942e0b5d74aa0b9e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/breadcrumbs/BreadcrumbList.js\":\"e9a200ca6ae5926c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"f8ef21cfe029f5e6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/breadcrumbs/Breadcrumbs.js\":\"f0fe02a78b2fff8b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"7ae435451123743b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"55b5b0706a40cf48\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/breadcrumbs/index.js\":\"662c86a27ca7f12e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"2742aaebb805a5aa\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/character-counter/CharacterCountItem.js\":\"724bbd315195937f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/character-counter/ProfilePropertyEditor.js\":\"0b67be9595d5efdf\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/character-counter/actions.js\":\"e7d8b5104f4152b3\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/character-counter/blockType.js\":\"4d4444c5dd841126\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/character-counter/charCount.js\":\"787161c9090e0bd1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/character-counter/dataExtension.js\":\"5618abdf792b6f4e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/character-counter/index.js\":\"e0316da1edebd9bd\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/character-counter/profiles.js\":\"8b4e4f4408bb3874\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/character-counter/properties.js\":\"da9a0345cfc24fa3\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/character-counter/subtree.js\":\"2f7a73530de1d043\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/character-counter/textCounts.js\":\"95d85548f9158e2d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/colemak-keybindings/index.js\":\"76941b8647e8cfd6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/command-palette/CommandPalette.js\":\"f2ba3fcab63f63cd\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/command-palette/HeaderItem.js\":\"1f85566d7feca5a9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/command-palette/context.js\":\"96e68df15ce3ec75\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/command-palette/index.js\":\"f293aa28c802583b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/command-palette/selection.js\":\"4607c83831581fbd\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/command-palette/toggleStore.js\":\"48e4defc6ff91e1a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/command-palette/useCommandPaletteActions.js\":\"ee966ad18eea289d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/contributors/ContributorBadges.js\":\"03cb80c26714ab26\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/contributors/ProfilePicture.js\":\"6c26cf9d4bcd17b7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/contributors/author.js\":\"ea3c68676d329d69\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/contributors/codeMirrorExtensions.js\":\"65577c37652f1aea\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/contributors/dataExtension.js\":\"1db4dd626f402e91\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/contributors/index.js\":\"7df44388a25ffc20\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/contributors/mentionAutocomplete.js\":\"c0dff20772302153\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/contributors/processor.js\":\"d6726797338009fc\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/contributors/profiles.js\":\"f01200ede3ef40a9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/contributors/queries.js\":\"c4397b066ed86db8\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/contributors/schema.js\":\"a79f5d3e5186229a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/contributors/useCommentAuthor.js\":\"2029a7ff5ea7b17f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"dae579e59b485837\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/cursor-follows-scroll/followOrigin.js\":\"8aef84e32322323d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/cursor-follows-scroll/index.js\":\"2164eaaf157537f2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"8613e1dc9fa9daba\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"d9629309bf9d7c34\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/CalendarGrid.js\":\"69a3e27f4e18db96\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/DailyNotePicker.js\":\"0f810c258ca79604\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"9837008224354944\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/DateNavDecorator.js\":\"f7bdfdb50066e693\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/DateScrubOverlay.js\":\"909151d94c34a0e9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/DayPropertyControl.js\":\"4d8bf3a708452443\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/DayValueReferenceControl.js\":\"ad8b5d50691fd47f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/HeaderItem.js\":\"3bb5a9818259e5f9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/ReschedulePicker.js\":\"1547cafdf54325f1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/SpreadDatesDialog.js\":\"11a7867ea513272c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/actions.js\":\"b163086132999dc6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/blockDateAdapter.js\":\"de8269875b86ec5a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/calendar.js\":\"c4a1a8193f4a544b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/dailyNotes.js\":\"6a36e4e1b82876fd\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/dataExtension.js\":\"ec1b006d9e01e58e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/dateScrubActions.js\":\"61ae7fa9d20712ec\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/dateScrubGesture.js\":\"5d23e7ec64c29d5f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/dateScrubGestureActions.js\":\"b0b79687182f6afa\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/dateScrubRecognizer.js\":\"d452dc365fd40e8e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/dayProperty.js\":\"6dc92938000d25f6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"a263131b14fb4bdf\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/deletionGuard.js\":\"f26f71dba1be6235\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/dueQuery.js\":\"2573b3387b5eeef2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/index.js\":\"19d46dc4140d163d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/landing.js\":\"65b28b4ce2adf1e0\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/localSchema.js\":\"6aca9216d46e4b87\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/referenceDateAdapter.js\":\"acd565d466f76143\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/rescheduleAction.js\":\"2bf3f4fca09585b9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/schema.js\":\"c2ce8f54be7f782c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/spreadBlockDates.js\":\"c32f05c4d49b509f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/spreadDatesAction.js\":\"4c93f57f0ce26f45\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/today.js\":\"07a96e427b01e5af\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"25ebd21420907768\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"849cfdd77d011da0\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/data-integrity/audit.js\":\"86082c3d14788447\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/data-integrity/auditAction.js\":\"dfc27f06071f0dbf\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/data-integrity/auditRanges.js\":\"e6e123486ce17475\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/data-integrity/diagnosticsSource.js\":\"77831ba6e8928bc4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/data-integrity/divergenceScan.js\":\"b3e931907a68860a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/data-integrity/index.js\":\"4dc84dfe584e1756\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/data-integrity/propertyChildrenChecks.js\":\"92385b5c51bda9f8\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/data-integrity/referencesMirror.js\":\"cac83b592d69ac50\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/data-integrity/rowJson.js\":\"9952d02d72568480\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/data-integrity/schedule.js\":\"e7aa721545d7c936\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/data-integrity/store.js\":\"7e292759b8a8be38\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-maintenance/action.js\":\"86a8a34673dd224d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-maintenance/index.js\":\"20eb91c3ee6c4bd3\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-maintenance/plugin.js\":\"a97e166b31c2e82a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"2b7ff1df967d3c9b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-mirror/actions.js\":\"4a1ea0e0ab4a54ec\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-mirror/changeMarker.js\":\"1417c03cd0af39e1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-mirror/diagnostics.js\":\"c326f97b012a8b9a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-mirror/fileSystemAccess.js\":\"c5b175582d8aa340\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-mirror/filenames.js\":\"b743c087e0547776\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-mirror/index.js\":\"616b8e4e970b0634\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-mirror/mirror.js\":\"b0c9ff0c2b9dbd30\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-mirror/runLock.js\":\"d086885bb391e441\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-mirror/runtimeHealth.js\":\"7526990cdb4e6b55\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-mirror/schedule.js\":\"67db988727a5c90d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/db-mirror/store.js\":\"2c8f4d8bf3babe3b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/default-themes/index.js\":\"9d846fa0a18a7f97\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/default-themes/themes.js\":\"def7c9c00b17ac74\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/diagnostics/facet.js\":\"e087715539108938\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/diagnostics/useDiagnostics.js\":\"52bd7b20551bdb92\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extension-prompts/dismissals.js\":\"45668fdb181ce5b6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extension-prompts/index.js\":\"ec2a9ae7b8672e50\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extension-prompts/status.js\":\"2cfb011e7233903c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extension-prompts/store.js\":\"fe2b784f4fd4959a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"f7dd18c106a33957\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extensions-settings/ExtensionsSettings.js\":\"6a0ba0957e5af397\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extensions-settings/actions.js\":\"4e694e121196fa5c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extensions-settings/config.js\":\"059433e6b3e2875e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extensions-settings/dataExtension.js\":\"7b6c5002c3293d48\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extensions-settings/effect.js\":\"63e35353f20a3d2f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extensions-settings/index.js\":\"bc4f557e16ce6c4a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extensions-settings/propertyEditorOverride.js\":\"fd9030110cc45858\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extensions-settings/useToggleTree.js\":\"b0f7ba65bf75188d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extract-type/ExtractTypeDialog.js\":\"2ccd9dd695890f64\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"26266328d0cbd696\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extract-type/PropertyShapePicker.js\":\"70793a9d88f94dc7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extract-type/action.js\":\"e49857d41b42a313\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/extract-type/index.js\":\"c051b209020209b6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/find-replace/FindReplaceDialog.js\":\"c011ec76d3b555e9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/find-replace/HeaderItem.js\":\"bfcc854839aa453e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/find-replace/dataExtension.js\":\"f2af0b23a7ae21d1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/find-replace/index.js\":\"660536c6e8e100b4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/find-replace/search.js\":\"b75543b6a77d6028\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/find-replace/toggleStore.js\":\"108377ea80a50b57\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/LocationPropertyEditor.js\":\"3c5490addc3d520a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/MapView.js\":\"9a49c8d2b6611cac\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/blockTypes.js\":\"e2fdb619b2a33a15\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/codeMirrorExtensions.js\":\"13dd6fbded444198\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/createOrFindPlace.js\":\"787809de5c10e749\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/currentLocation.js\":\"97371d8f9f0f0c68\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/dataExtension.js\":\"3a5936523d283ed6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/geoContentDecorator.js\":\"bd3d8accd3af2c7f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/googlePlacesClient.js\":\"ce2980c913ad0cea\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/index.js\":\"f7179b6e9aab306b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/locationsPage.js\":\"d2955009a1852ac7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/mapViewport.js\":\"b71e8121d665a491\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/pickCurrentLocation.js\":\"a472eaac80d775de\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/placeAutocomplete.js\":\"1262c118b28fd2a8\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/placeNameCollision.js\":\"55bea7388a9ddc1c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/properties.js\":\"f8a740381f304078\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/propertyEditorOverrides.js\":\"68629ae5d52651a2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/query.js\":\"2d582c21ff155d0a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/geo/usePlaceSearch.js\":\"1a80deed6d949dd4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"8f780050545974d3\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"8bec3105a52a6223\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"48df69f571b199f1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/grouped-backlinks/config.js\":\"a0129e3738b82725\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/grouped-backlinks/dataExtension.js\":\"0a538a23d37f15a6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/grouped-backlinks/facet.js\":\"f4db86dba2a62480\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/grouped-backlinks/grouping.js\":\"4532dbb3fb65fcc3\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/grouped-backlinks/index.js\":\"7085865af1f7911a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"819c6305add2cb47\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/grouped-backlinks/query.js\":\"711508b74227ca93\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/grouped-backlinks/resolveConfig.js\":\"d0272fec90301386\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"755ff95caf1f82f7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"3b2da0785fea2efd\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/html-document/HtmlDocumentContent.js\":\"c40b7c5e2e95e40f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/html-document/HtmlFrame.js\":\"883c383ea1c4c5a9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/html-document/actions.js\":\"7af2654b67ba3542\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/html-document/blockType.js\":\"1a9d9220e020f220\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/html-document/confirmRunScripts.js\":\"f9ba59e5db6636ac\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/html-document/dataExtension.js\":\"a664a61aacabbd1f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/html-document/frameAnnotations.js\":\"d5741d84776d914e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/html-document/frameDocument.js\":\"173ab2b64ee109c0\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/html-document/frameTheme.js\":\"fb7f944f6b6993f6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/html-document/index.js\":\"8c07ac48e31cb285\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/html-document/scriptConsent.js\":\"cbf2c6d535b91cbf\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/html-document/sourceMap.js\":\"d8c96ced80cbb8c6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/html-document/useDocumentScripts.js\":\"4763972b56969ecc\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/interaction-metrics/index.js\":\"021cbc0f6a5520a6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/interaction-metrics/record.js\":\"4cea715abee3b1fb\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/interaction-metrics/recordStore.js\":\"d0dc83f56778370a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/interaction-metrics/responsiveness.js\":\"72c2be2aab838b8e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/interaction-metrics/schedule.js\":\"cdc5609092ff5c5c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/interaction-metrics/sessionContext.js\":\"c1df7a0b81d83d81\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"fda0201fdb76c243\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"9056931a347a3acc\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/keybindings-settings/actions.js\":\"402c617f074e4a3f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/keybindings-settings/config.js\":\"00b37aa8aa937a54\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/keybindings-settings/dataExtension.js\":\"488fe72f411f297b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/keybindings-settings/effect.js\":\"16551d355bd77938\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/keybindings-settings/index.js\":\"c0d1d10927291a05\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/keybindings-settings/keyCapture.js\":\"b859ad4e94486377\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/keybindings-settings/overrideStore.js\":\"c91c2202af324b08\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"afc10f8d9983b527\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/left-sidebar/HeaderItem.js\":\"639919da159e18fb\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/left-sidebar/LeftSidebar.js\":\"bea2d09ebf4c5d77\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/left-sidebar/actions.js\":\"6cd738bfdc800818\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/left-sidebar/facet.js\":\"0a7ba88b7e0aea05\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/left-sidebar/index.js\":\"70290a2c1d858946\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/left-sidebar/shortcuts.js\":\"54cc3772a7a47800\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/left-sidebar/toggleStore.js\":\"56b7b8eedb026184\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/merge-blocks/MergePicker.js\":\"db49c94257883484\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/merge-blocks/index.js\":\"61ef3b074209bc1a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/merge-blocks/mergeAction.js\":\"ec6828322aaaf0d1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/merge-blocks/strategy.js\":\"0851d487dee66e00\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/mobile-bottom-nav/Button.js\":\"b971368d00b98188\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"7777b5313a52dbe2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/mobile-bottom-nav/defaultItems.js\":\"c95deb82db7ca55a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/mobile-bottom-nav/facet.js\":\"79b7b7083a9e99b7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/mobile-bottom-nav/index.js\":\"bfaef93a93352cbd\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"9dd3338294cdcec7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/mobile-keyboard-toolbar/actions.js\":\"e9f9443a7a56ca72\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"43e95f5ab64afeda\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/mobile-keyboard-toolbar/facet.js\":\"e758f07e2e224ac8\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/mobile-keyboard-toolbar/index.js\":\"768c07521ec2c522\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/move-blocks/MoveDestinationPicker.js\":\"b5b7ca6f9fec8c22\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/move-blocks/blockSubtreeMembership.js\":\"6eb2695fc4eae3f2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/move-blocks/contextMenuItem.js\":\"befb534495991182\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/move-blocks/index.js\":\"5f27901b1e812dad\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/move-blocks/moveAction.js\":\"f86b522cf1670b9b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/move-blocks/moveBlocks.js\":\"c2f517741b3564b0\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/move-blocks/selectionAfterMove.js\":\"abcd190aafec3724\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/onboarding/TutorialBanner.js\":\"2013598f11200a08\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/onboarding/action.js\":\"b99a242267c04358\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/onboarding/bannerDismissal.js\":\"21094965f1ff0ce6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/onboarding/documents/cheatSheet.js\":\"12aed343dda79b66\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/onboarding/index.js\":\"8e370695ed906403\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/onboarding/keys.js\":\"9bfd4dcf41844751\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/onboarding/landing.js\":\"bd6636b0666318d1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/onboarding/outline.js\":\"cc7824498ebd79ea\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/onboarding/seed.js\":\"c4cf809280193eff\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/perf-monitor/PerfTrendDialog.js\":\"7f86ada9d653d25c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/perf-monitor/analyze.js\":\"9ec57530fc747969\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/perf-monitor/diagnosticsSource.js\":\"5f27eb80ce5aa6c6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/perf-monitor/index.js\":\"1d94c96915160b4f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/perf-monitor/load.js\":\"121b130e456f76da\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/perf-monitor/monitorRun.js\":\"dcd3ff62262ff69f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/perf-monitor/schedule.js\":\"e78266e06c2fd335\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/perf-monitor/series.js\":\"2114ab9dddf043c4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/perf-monitor/store.js\":\"4f861ea977c17108\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/perf-monitor/trendAction.js\":\"37cdfee18c55f1ef\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/perf-monitor/verdict.js\":\"60178fd0760f2d4f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/plain-outliner/clickToEditAction.js\":\"d7540993815595be\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/plain-outliner/index.js\":\"cea567b3ee54360a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/plain-outliner/interactions.js\":\"8840153f703bb077\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"b6f4d6f1dc482288\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/properties-migration/MigrationGate.js\":\"c37e4a7772690c8a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/properties-migration/MigrationGateDialog.js\":\"64d2998c14e491cf\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/properties-migration/action.js\":\"7c0c55d1c10912f8\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/properties-migration/index.js\":\"ca481d1d36c9954a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/properties-migration/localRunMessage.js\":\"a8908b12e41ef9a2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/properties-migration/plugin.js\":\"a8c67e7ae62b431c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/properties-migration/progressReport.js\":\"e2bf6875e3366602\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/properties-migration/sweepProgress.js\":\"8bf5b3e46d9ff0da\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/property-rows/FieldRowRenderer.js\":\"79f22914d31da149\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/property-rows/ValueRowRenderer.js\":\"9bc46ba13188ce46\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/property-rows/actions.js\":\"9af945b40e30fd86\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/property-rows/autocomplete.js\":\"f2680faa98bdd991\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/property-rows/fieldRow.js\":\"406cafc9cda53195\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/property-rows/index.js\":\"0b257759b3007039\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/property-rows/referenceWarning.js\":\"1a12694b8469ed36\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/property-rows/valueAutocomplete.js\":\"95f178c940c2159d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/property-rows/valueSchema.js\":\"9f3b7bf502928a79\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/quick-find/HeaderItem.js\":\"5469572fde9217d8\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/quick-find/QuickFind.js\":\"61824e55efa5a395\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/quick-find/index.js\":\"62b54fc8e25e4bcf\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/quick-find/recents.js\":\"2ba08531e3b2fa99\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/quick-find/resultItems.js\":\"efa73b44191f69cf\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/quick-find/selection.js\":\"03cba77e51e7efe2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/quick-find/toggleStore.js\":\"9f85f6657157de6e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/recents/HeaderItem.js\":\"33d83fda397d503a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/recents/RecentsPageBlockRenderer.js\":\"2ce51c2d13e9c94f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/recents/grouping.js\":\"d9c99a4a717b386f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/recents/index.js\":\"0ba4ec7e6367aba5\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/recents/target.js\":\"01b9b87d6e6c3305\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/codeMirrorExtensions.js\":\"d6e700838baf1377\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/contentPrefill.js\":\"99584bf360907aee\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/dataExtension.js\":\"05f352769149a0dd\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/index.js\":\"2215d7e63fe04410\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"bef5264dd80ba130\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/invalidation.js\":\"29bdc53599c49139\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/localSchema.js\":\"4b32a20648b3fa94\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/markdown/blockrefs/index.js\":\"a3c754ad31a6d97a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"f010bd9982de3afc\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/markdown/index.js\":\"0d64bbd6ad574588\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/markdown/referenceNode.js\":\"812ed999ae510cb3\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/markdown/remark-reference-occurrences.js\":\"dadd1ad9505e5f6d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"f2989f177c9d1a71\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/markdown/wikilinks/index.js\":\"d8ecf12d8282e099\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"bd0b4e32e4f77dba\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"2ed57a90c02482cd\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/mergeRetargetProcessor.js\":\"ba99e5966d04f2fc\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/parseFence.js\":\"50b5b58b0499fa45\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/referenceParser.js\":\"0f152db110f60ad2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/referenceProjection.js\":\"7a46c3fa36e3bf5b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/referencesProcessor.js\":\"010b4d25cf9339a4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/renameProcessor.js\":\"bbb5911b77b95483\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/references/spanReplacement.js\":\"e7104ae03e57ce77\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/rich-paste/htmlToOutline.js\":\"198e108ba072e8df\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/rich-paste/index.js\":\"b85a2c8629c5ebe7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/rich-paste/normalizeClipboardDom.js\":\"aeda10899ba5be2e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/rich-paste/pasteDecision.js\":\"d14f157405b00a43\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/action.js\":\"41cbe32fb045a41f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/blockIds.js\":\"dad8040901b0aeac\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/content.js\":\"fc04eeac389ad049\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/effect.js\":\"244a8a32c9af4b0e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/ids.js\":\"c05f962a09d8998d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/import.js\":\"572beaea1f950553\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/index.js\":\"ca38c4ddeb564c0f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/plan.js\":\"a7aaecce6d018190\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/plugin.js\":\"6480968714fad88c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/promotion.js\":\"0f6061fbfc0bc7c8\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/properties.js\":\"9431ae547580a6b4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/references.js\":\"ea3bcb6235f733b6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/report.js\":\"ed3ae23e74f255b9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/roamMemo.js\":\"b97adab4663374df\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/runtime.js\":\"357585baa9c42030\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/schemaReconciliation.js\":\"db61838ce0165ddb\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/srsMarkers.js\":\"a1a87490f5d7f78d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/todo.js\":\"a3949cd683ea8a1f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/typeCandidates.js\":\"b48ad06aaa47c5e9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/roam-import/types.js\":\"29ca40e63bac9292\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/search-health/index.js\":\"0c0f4bec0f97287d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/search-health/store.js\":\"c36fcfb5a4b6f7d3\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/shortcut-help/HeaderItem.js\":\"31e452115ff0bdf1\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"8a31af937a8ea7d4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/shortcut-help/index.js\":\"ae848b4dd665d88d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/shortcut-help/model.js\":\"d94d781df643a15a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/shortcut-help/toggleStore.js\":\"19ff4eba4c205d69\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/shortcut-help/useKeyInspector.js\":\"8bac39b310212359\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"9183c75229c1804e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/spatial-navigation/ShellDecorator.js\":\"1f7d5a21a9a40bd3\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/spatial-navigation/actions.js\":\"368aff7c6a112cb4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/spatial-navigation/exclusionsFacet.js\":\"82272ac66956cc14\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/spatial-navigation/index.js\":\"01cb8b56d997084e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/spatial-navigation/shell.js\":\"414d223d4b58037f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/spatial-navigation/surface.js\":\"3c7fff75b62b2fbc\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/spatial-navigation/walker.js\":\"cfad57ff25efd932\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-rescheduling/RescheduleToast.js\":\"d592d9fcf81d79d2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-rescheduling/dataExtension.js\":\"8b801932d476b871\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-rescheduling/index.js\":\"1b1c39296b0ca8e7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-rescheduling/indicator.js\":\"0e0c986e5f70cfb4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-rescheduling/moveSrsState.js\":\"1961edaff8565fc4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"084caa823ddfdf70\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-rescheduling/scheduler.js\":\"43bec2b75ade38dd\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-rescheduling/schema.js\":\"bf9538fe243fe472\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"e9c0fea157467ee3\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-rescheduling/srsClipboard.js\":\"8d77dc6ed7d4fdb5\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"d8bde2cd3459077c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/DailyNoteReviewHint.js\":\"3515b3c95afd5856\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/DeckPicker.js\":\"338ef24f57ad0fc2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/ReviewControls.js\":\"0b858edd0aa00b55\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/ReviewDeckRenderer.js\":\"484f7b52b913a279\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/ReviewSession.js\":\"959d26ae4513abc2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/actions.js\":\"d12d89bf4cd8ae6e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/archive.js\":\"062ab29056d68765\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/dataExtension.js\":\"55a399deb00be5d8\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/deck.js\":\"5df898477fa79d77\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/dueQuery.js\":\"b238a99306879352\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/gradeDecision.js\":\"400952f8b0820817\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/index.js\":\"99572bc1b3768944\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/keyHints.js\":\"335f3c79aa55341a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/reviewCardLayout.js\":\"e0bebd71fcc64334\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/reviewProgress.js\":\"0840c873f61d641c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/schema.js\":\"cbf33fcc650b6ca6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/srs-review/useDueCards.js\":\"342be1bc1f813204\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/startup-metrics/index.js\":\"729a42cc0f3e2b59\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/startup-metrics/record.js\":\"97de3af8067e3ed7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/storage-persistence/index.js\":\"b219d64524cbfa3a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/storage-persistence/persistenceStatus.js\":\"cde0862d24c31c85\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/storage-persistence/requestAction.js\":\"fee653d34f80cc9d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/supertags/TypeChipsDecorator.js\":\"9f8d8f6a313589c5\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/supertags/codeMirrorExtensions.js\":\"d3c6b618a48af7ee\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/supertags/index.js\":\"ce853f9fa29217e9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/supertags/typeAutocomplete.js\":\"51f9008a92cf576a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"7e9c86546a87d9cf\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/swipe-quick-actions/actions.js\":\"a297cb7953bf1be6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/swipe-quick-actions/anchor.js\":\"68516d63d2527350\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/swipe-quick-actions/events.js\":\"fc36774c12d33937\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/swipe-quick-actions/gestureActions.js\":\"dc623f98695ec2a0\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/swipe-quick-actions/index.js\":\"01e941f06cf51ad7\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"a5a4cff38567b32f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/sync-metrics/collect.js\":\"3d3149cb747300a0\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/sync-metrics/index.js\":\"892db0df55b48e70\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/sync-metrics/record.js\":\"c474be91975efd08\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/system-status/RejectionDialog.js\":\"15a61a8873046a9e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/system-status/SystemStatusHeaderItem.js\":\"8d38c5434aff40ff\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/system-status/index.js\":\"1b2e8cf2ff9d6a3b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/system-status/model.js\":\"525ee0592bc53082\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/system-status/queueCounts.js\":\"6d7ede1705441a32\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/system-status/rejectedHelpers.js\":\"74755a94d696b98d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/system-status/rematerializeAction.js\":\"24a50b26ccf40419\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/system-status/useHysteresis.js\":\"30a91b83fb94883c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/ColumnHeaders.js\":\"f52e848fe74b9328\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/QueryUi.js\":\"abf391c528f43ec4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/TableLayout.js\":\"a03db3de58a7d3e6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/actions.js\":\"4f1f84510c891511\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/cellEdits.js\":\"3e0ffbc3ec4de1e5\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/childrenViews.js\":\"dbf2f995d6f4a008\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/columns.js\":\"a9b57d7c7cf8b26c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/controller.js\":\"68d259f42c39bd44\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/convert.js\":\"6d9fe2a89b210100\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/dataExtension.js\":\"4e245c59bac869bb\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/index.js\":\"45cb0581e99d063e\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/keys.js\":\"3cdad73233c15715\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/model.js\":\"d594529acaa9caea\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/query/QueryText.js\":\"249aa8d96b0b58c3\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/query/backfill.js\":\"0324effb92108a29\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/query/completion.js\":\"a03deee1e368367b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/query/format.js\":\"77edeb96bb2347ef\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/query/parse.js\":\"63de90105d5e1cfb\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/query/queryValue.js\":\"46d64c3be19bab16\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/query/registrations.js\":\"b78dd881ff7fea5c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/query/source.js\":\"b7dd2de24d8ca0bd\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/registry.js\":\"8ac1746e348a51f6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/rowGutter.js\":\"d33eecbe652910d3\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/rowVerbs.js\":\"2d5230eba683850a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/schema.js\":\"d63eb0a780874e73\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/tables/sort.js\":\"30fc91c2b5093ecf\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/theme-toggle/effect.js\":\"5abc41fa9f296bff\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/theme-toggle/index.js\":\"9f9ac394dcdbeef9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/theme-toggle/theme.js\":\"08722b304c544365\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/todo/actions.js\":\"a48ce9eb7880e809\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/todo/dataExtension.js\":\"6f785973b9a8f782\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/todo/index.js\":\"2005e3377740f16a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/todo/schema.js\":\"d6174c5968682bba\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/touch-selection/TouchSelectionLayer.js\":\"ca6436528701d4e9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/touch-selection/actions.js\":\"9131a89d63bcdc4c\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/touch-selection/defaultItems.js\":\"e7f916b03df7e8af\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/touch-selection/facet.js\":\"5e94c89d54ddeb82\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/touch-selection/holdRecognizer.js\":\"5d385643e8e89dc9\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/touch-selection/index.js\":\"e92c71db294e3095\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/update-indicator/UpdateIndicator.js\":\"fc56d5333cba68d4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/update-indicator/index.js\":\"b2c962a7f2435a69\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/update-indicator/loadTimes.js\":\"cab9d529ac5bfff2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/video-player/VideoNotesRenderer.js\":\"a827582a6ef13ef3\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/video-player/VideoPlayerRenderer.js\":\"2b03e223ba2a3977\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/video-player/VideoTimeStamp.js\":\"3cd220a0c4f1c1c2\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/video-player/actions.js\":\"7f92a6772f615c3b\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/video-player/index.js\":\"d75cedc8937f7880\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/video-player/markdown.js\":\"7b379fd5094851ea\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/video-player/notes.js\":\"b43e5cc952bece1a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/video-player/registry.js\":\"5f1de1f8a81446d6\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/video-player/remark-timestamps.js\":\"9259b52aa1c3f312\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/video-player/view.js\":\"a72c1ac5958c211f\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/vim-link-hints/LinkHints.js\":\"cf10b34c3e8856fa\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/vim-link-hints/index.js\":\"66efa0495e833f76\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/vim-link-hints/model.js\":\"b34380b0dac5a7ad\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/vim-link-hints/settings.js\":\"827a07c9654003c4\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/vim-normal-mode/actions.js\":\"e0860b52bc9ec08a\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/vim-normal-mode/index.js\":\"6bddb6156729cac3\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/vim-normal-mode/interactions.js\":\"9d5b12625b740f1d\",\"/knowledge-medium/pr-preview/pr-1963/src/plugins/workspace-header/index.js\":\"ff2724bba48bfa4c\",\"/knowledge-medium/pr-preview/pr-1963/src/registerServiceWorker.js\":\"ea8c140b0d67b4f5\",\"/knowledge-medium/pr-preview/pr-1963/src/requestPersistentStorage.js\":\"92f73f542bd53c54\",\"/knowledge-medium/pr-preview/pr-1963/src/services/authRequestDeadline.js\":\"1679a43695bbd961\",\"/knowledge-medium/pr-preview/pr-1963/src/services/authStorage.js\":\"98b7bd9c3896dd87\",\"/knowledge-medium/pr-preview/pr-1963/src/services/powersync.js\":\"ddf3f0a4477639d7\",\"/knowledge-medium/pr-preview/pr-1963/src/services/supabase.js\":\"d7f2e69dd2f0c3f7\",\"/knowledge-medium/pr-preview/pr-1963/src/services/uploadErrorClassifier.js\":\"7aa273e2c7b5f836\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/ActiveContexts.js\":\"8a2458cc2aef7cf6\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/HotkeyReconciler.js\":\"94bef95266f320ea\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/WipeLocalDataDialog.js\":\"982137f30a989d4e\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/actionDispatch.js\":\"8dda6478f41e6959\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/actionKeyHints.js\":\"6dff5f9202db87b9\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/actionRefItems.js\":\"254a40e4f9e4690b\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/applyKeybindingOverrides.js\":\"873fda587961fc1e\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/blockActions.js\":\"6c6766b73ead8347\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/blockMergeGesture.js\":\"ff2a5ebf71304d96\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/canonicalizeChord.js\":\"8aa7df26bf384bee\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/defaultContexts.js\":\"9e90c3a4983bbd35\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/defaultShortcuts.js\":\"f1f322decea8e40e\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/effectiveActions.js\":\"af4886d0644fce22\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/formatChord.js\":\"5e8eb48565ee50fc\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/gestureAction.js\":\"e0f2623ff2358767\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/gestureBinding.js\":\"01f586226e7a3e28\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/holdRegistry.js\":\"5776e93d88b59c90\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/keybindingConflicts.js\":\"b1064f943ee1f061\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/keybindingOverrides.js\":\"ab6abd9790fc2511\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/pointerAction.js\":\"a21a245635ba17f3\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/resolve.js\":\"370a55f62441f04c\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/runAction.js\":\"964607ea83101026\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/sequenceMatcher.js\":\"28a2ceed177e3117\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/types.js\":\"9facd1f005a3e0ec\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/useActionContext.js\":\"691b0683fdaae381\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/useActionDiscovery.js\":\"b9e057df8efa68a0\",\"/knowledge-medium/pr-preview/pr-1963/src/shortcuts/utils.js\":\"99aa977ad58f00ec\",\"/knowledge-medium/pr-preview/pr-1963/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1963/src/sw/bootStore.js\":\"3b57f8e15588fcfa\",\"/knowledge-medium/pr-preview/pr-1963/src/sw/previewDatabases.js\":\"8e542e0308688f74\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/byteTransform.js\":\"c9dadd552dfe31fe\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/attachmentCleaner.js\":\"9377558b65300c93\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/bundle/attachmentParts.js\":\"43f39774a88d3a7f\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/bundle/bundleParts.js\":\"6138ef11131b9dc8\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/bundle/bundleRecord.js\":\"73c1d3c8ae808983\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/bundle/manifest.js\":\"30d98e440479b4d2\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/bundle/takeBundle.js\":\"35df49465bf1902b\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/bundle/verifyBundle.js\":\"8b2cce328cf1cd3c\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/cleaningStage.js\":\"4ba318e1d3d69add\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/conversionKey.js\":\"fcf97389419d2846\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/conversionServer.js\":\"883da4fb99746bb0\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/flip.js\":\"c80d8b42b2977ae7\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/flipAttempts.js\":\"4a05956dfbd91a34\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/pages.js\":\"64c88b7ab6e3abce\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/preflight.js\":\"e439e38df11acc17\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/reseal.js\":\"f27437955b824725\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/runConversion.js\":\"c22a7c9752796412\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/runLock.js\":\"5b3eea3e70a89c89\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/sealing.js\":\"3da0248bd19ce10e\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/sealingStage.js\":\"dda41244da368567\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/stage.js\":\"050780308b87e655\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/conversion/verifyReseal.js\":\"2be50d18c4e1dda9\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/crypto/aad.js\":\"64a2ccf9e6eb55bd\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/crypto/aead.js\":\"967b97dfe0a46457\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/crypto/base32.js\":\"b683d6ee14e54e7e\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/crypto/base64url.js\":\"244540af1fca5d2d\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/crypto/binaryEnvelope.js\":\"ec2849b059de280b\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/crypto/byteAead.js\":\"00b996701284ac53\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/crypto/canary.js\":\"279812de2b6f32a2\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/crypto/contentHash.js\":\"b9c7a2fb28b732ff\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/crypto/contentKey.js\":\"6a5b002b70763b1e\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/crypto/derivedIdNamespace.js\":\"7168cade90c2e3e4\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/crypto/envelope.js\":\"f415dec74fed6f2c\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/crypto/hex.js\":\"65aa30fbce1a01db\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/crypto/sha256Hex.js\":\"74ee8174f40642fb\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/crypto/workspaceKey.js\":\"fca64319db46ceb2\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/keys/conversionState.js\":\"f6cd0c5addcfc50b\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/keys/flows/createEncryptedWorkspace.js\":\"60679cdca1f361ce\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/keys/flows/pastedKey.js\":\"24f2d26237093726\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"3ff80085d55aa5af\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/keys/flows/upgradeWorkspacePin.js\":\"d3fbaf6a2ccc2b02\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/keys/keyStore.js\":\"a97261d59628dc2d\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/keys/mintWorkspaceKey.js\":\"93f9ac3e4e798928\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/keys/modePin.js\":\"be9b8d2e461f62fa\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/keys/openWorkspaceKeys.js\":\"ab53f6e2f3e128cf\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/keys/resolveWorkspaceEntry.js\":\"eeb25793fc180710\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/keys/resolver.js\":\"4b41f9f86640353b\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/keys/workspaceAccess.js\":\"0510afb337ea18ca\",\"/knowledge-medium/pr-preview/pr-1963/src/sync/transform.js\":\"d3aba8b2e594715a\",\"/knowledge-medium/pr-preview/pr-1963/src/themeBootDefaults.js\":\"602e9c4bedfe9060\",\"/knowledge-medium/pr-preview/pr-1963/src/types.js\":\"782ee409ab089671\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/ClientLocalSettings.js\":\"293badbcab44026f\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/abortableSleep.js\":\"f169e720019eb8a1\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/array.js\":\"4287b91b04c89481\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/backlinkAutocomplete.js\":\"935389c880008ef2\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/blockCrumbs.js\":\"b58728f139cc293e\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/blockrefAutocomplete.js\":\"d5e25a4f8ef8a83d\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/cadencedIdleJob.js\":\"be7e537761671d60\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/callbackSet.js\":\"ab205ac029a17cca\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/clientId.js\":\"10044955483a1bcf\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/codemirror.js\":\"bbd658c2ddb1a907\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/codemirrorCompletion.js\":\"a01dd009978df44b\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/copy.js\":\"9ce4342c4530e604\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/dailyPage.js\":\"d39bdfc8dbceb374\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/dbForensics.js\":\"a87ce995aa7eee60\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/dbForensicsHooks.js\":\"e68252d64612d612\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/deleteBlockThroughUi.js\":\"0ee75291b7235faf\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/dialogs.js\":\"607522e5a872e84a\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/dom.js\":\"e997edbc431ddd0a\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/downloadBlob.js\":\"539cf6a918abc4ff\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/drawnWalk.js\":\"44d4779842595a40\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/exportSqliteDb.js\":\"2c703142367b9d6e\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/fileSystemAccess.js\":\"bff9b5d4a037966e\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/flipSlide.js\":\"77e20db9b1e50ed1\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/fnv1a.js\":\"eaa74a6395fa332b\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/formatBytes.js\":\"cc44bd691d2c6778\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/fuzzyRank.js\":\"b1b0e9a9b541ea46\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/idbKeyedStore.js\":\"3d320759b1cc8bc0\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/idleCallbackPolyfill.js\":\"14ed66b1d03cf8d8\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/keyboardAwareScroll.js\":\"a1d4b45d7df2f32f\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/keyboardViewport.js\":\"10ab0ff8d8217c8c\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/lastWorkspace.js\":\"d9d47e39425a2c4a\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/layoutColumns.js\":\"513864deee479bd2\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/layoutSessionDom.js\":\"45a9570f89ac3b7e\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/layoutSessionId.js\":\"793ec8b991ec3958\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/linkClickGestures.js\":\"11153fa10f823ddf\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/linkTargetAutocomplete.js\":\"90d790c6392753b3\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/localDbCorruption.js\":\"3ddf2d9b601acb39\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/localDbRecovery.js\":\"05539df8e2950230\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/markdownParser.js\":\"72ea42d82bc20c51\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/memoize.js\":\"a5787db41f235c62\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/nameFieldCommit.js\":\"16c7cc84921a179a\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/nameList.js\":\"96e327b5ea8f1b28\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/navigation.js\":\"f242b2c49749ff62\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/omnilinerNamespace.js\":\"4700f83384884118\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/opfsPageScan.js\":\"68c14abedfe82183\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/panelClearance.js\":\"b7e5489ddabde9e3\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/panelHistory.js\":\"5af727fd49ed139f\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/panelLanes.js\":\"8d2020f95b58ddbb\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/panelLayoutProjection.js\":\"adb3f834b4809b32\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/panelScrollAnchor.js\":\"6fba18299470e8f3\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/panelUrlFlags.js\":\"2f35ab7e97fb6fa3\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/platform.js\":\"b131b19176586a5a\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/pluralize.js\":\"9521f7e16000c839\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/propertyCreation.js\":\"e8ac4a147d886449\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/propertyNavigation.js\":\"78bfd508d44e4286\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/propertyValueContext.js\":\"12b0239ff48f118c\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/react.js\":\"e169b0b1ea860ffb\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/relativeDate.js\":\"a2bf6ceabd8103b4\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/relativeTime.js\":\"72660c610998a85f\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/renderScope.js\":\"cb8f7e58aeb0ccf9\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/resolvedThenable.js\":\"79c33eda940fe68f\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/routing.js\":\"c6166ea6dc62ac57\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/safeMode.js\":\"315ef062af53dbcb\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/scheduleIdle.js\":\"fa46de3b53bdb185\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/screenWakeLock.js\":\"8d740b25cbed4328\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/selection.js\":\"bb995cc89b1b62fe\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/softKeyboardGrab.js\":\"485771fa9fb1d3de\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/startupTimeline.js\":\"931df989038caf5c\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/state.js\":\"2be4175e4a03ed1d\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/string.js\":\"f94c1afcdb56a116\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/surfaceZoom.js\":\"4974cbfc98fcc1df\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/time.js\":\"6c97ee8a17bdb0d6\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/toast.js\":\"b58fca5ac5c1cb90\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/toggleStore.js\":\"e9ea8b42e3f9fd68\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/untilStopped.js\":\"3c287a720c52c446\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/userActivity.js\":\"44e028b31daba599\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/viewTransition.js\":\"eed4de9e4ed33761\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/viewport.js\":\"e8e9e9856bd053c7\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/webLock.js\":\"4003bc38157343e0\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/workspaceRecovery.js\":\"c896b3e83283eae2\",\"/knowledge-medium/pr-preview/pr-1963/src/utils/workspaceSnapshotStore.js\":\"1c967a169976a327\",\"/knowledge-medium/pr-preview/pr-1963/src/vendor/react-compiler-runtime.js\":\"aaacd9e4d4b8e870\",\"/knowledge-medium/pr-preview/pr-1963/src/vendor/react-dom-client.js\":\"3b7fb037d24d9ae9\",\"/knowledge-medium/pr-preview/pr-1963/src/vendor/react-dom-server-edge.js\":\"3fea2175300a745b\",\"/knowledge-medium/pr-preview/pr-1963/src/vendor/react-dom-server.js\":\"d37a549b79fb9e00\",\"/knowledge-medium/pr-preview/pr-1963/src/vendor/react-dom-static-edge.js\":\"a0697fafc67edb8b\",\"/knowledge-medium/pr-preview/pr-1963/src/vendor/react-dom-static.js\":\"2bb737f3b814dadd\",\"/knowledge-medium/pr-preview/pr-1963/src/vendor/react-dom-test-utils.js\":\"7fd3cc1b42a75da3\",\"/knowledge-medium/pr-preview/pr-1963/src/vendor/react-dom.js\":\"b445394d8ccdb3fd\",\"/knowledge-medium/pr-preview/pr-1963/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1963/src/vendor/react-jsx-runtime.js\":\"be79bb9c968ba9be\",\"/knowledge-medium/pr-preview/pr-1963/src/vendor/react.js\":\"a1131e604beaf976\",\"/knowledge-medium/pr-preview/pr-1963/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1963/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1963/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

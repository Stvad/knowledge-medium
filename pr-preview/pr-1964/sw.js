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
		buildId: "f5fa635d1a5d-2468a252",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1964/\":\"149e5db3ae263c9e\",\"/knowledge-medium/pr-preview/pr-1964/index.html\":\"149e5db3ae263c9e\",\"/knowledge-medium/pr-preview/pr-1964/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1964/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1964/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1964/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1964/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1964/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1964/app.css\":\"aecd838431901431\",\"/knowledge-medium/pr-preview/pr-1964/assets/FacadeVFS-BT8xv8cp.js\":\"637ba4fa7aee8c27\",\"/knowledge-medium/pr-preview/pr-1964/assets/OPFSCoopSyncVFS-BcXaW5Ey.js\":\"17c77d3e97a8c014\",\"/knowledge-medium/pr-preview/pr-1964/assets/OPFSWriteAheadVFS-D99L8BUV.js\":\"155e53b90abb515b\",\"/knowledge-medium/pr-preview/pr-1964/assets/wa-sqlite-B8buZJOz.js\":\"7892af378488c56c\",\"/knowledge-medium/pr-preview/pr-1964/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1964/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1964/assets/wa-sqlite-async-BfhFMeM7.js\":\"d249ea86b1c319c3\",\"/knowledge-medium/pr-preview/pr-1964/assets/worker-DPfchMC5.js\":\"1892c19fdc5dc9cf\",\"/knowledge-medium/pr-preview/pr-1964/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1964/chunks/app-y0vt1MzK.js\":\"902e647f05d91cf5\",\"/knowledge-medium/pr-preview/pr-1964/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1964/index.js\":\"c99afe272d62f3df\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1964/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1964/assets/AccessHandlePoolVFS-DOFVGlMV.js\":\"4676bf20b264b028\",\"/knowledge-medium/pr-preview/pr-1964/assets/IDBBatchAtomicVFS-e0I8qV8-.js\":\"2498f2d2894c64b5\",\"/knowledge-medium/pr-preview/pr-1964/assets/MemoryVFS-BzxRBzYM.js\":\"8f794e2167fc3819\",\"/knowledge-medium/pr-preview/pr-1964/assets/SimpleOpfsFileSystem-BsmrbcNo.js\":\"e15e3deb6ff2ba8a\",\"/knowledge-medium/pr-preview/pr-1964/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1964/assets/mc-wa-sqlite-DAVDsdkg.js\":\"198ba7d6822bc9e6\",\"/knowledge-medium/pr-preview/pr-1964/assets/mc-wa-sqlite-async-31TqYeHG.js\":\"51186f0a2633c0e4\",\"/knowledge-medium/pr-preview/pr-1964/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1964/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1964/chunks/AccessHandlePoolVFS-DXz3880p.js\":\"ecc59815d7a26d64\",\"/knowledge-medium/pr-preview/pr-1964/chunks/FacadeVFS-kZSCYycc.js\":\"6354e06d723b63e2\",\"/knowledge-medium/pr-preview/pr-1964/chunks/IDBBatchAtomicVFS-Dbl0J0Rh.js\":\"cc62cbc2c18da686\",\"/knowledge-medium/pr-preview/pr-1964/chunks/MemoryVFS-B2WQTsJQ.js\":\"6b72c4c655d5e66f\",\"/knowledge-medium/pr-preview/pr-1964/chunks/OPFSCoopSyncVFS-ZaCnodWm.js\":\"8945a256bc1a5672\",\"/knowledge-medium/pr-preview/pr-1964/chunks/OPFSWriteAheadVFS-DNrvoU6O.js\":\"9bb2a0d6ba615ae4\",\"/knowledge-medium/pr-preview/pr-1964/chunks/Preview-O_woPEIn.js\":\"338619217073e9b1\",\"/knowledge-medium/pr-preview/pr-1964/chunks/SimpleOpfsFileSystem-C_ZjCEU8.js\":\"a0a1619f17c5f16c\",\"/knowledge-medium/pr-preview/pr-1964/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1964/chunks/card-DLm45Y4a.js\":\"fe12e9496f7cf521\",\"/knowledge-medium/pr-preview/pr-1964/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1964/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1964/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1964/chunks/dist-C07Dcmmd.js\":\"be32ec9dfb66be8f\",\"/knowledge-medium/pr-preview/pr-1964/chunks/freezeExtensionImports-BxciidNt.js\":\"7c13dcbcf0f0a824\",\"/knowledge-medium/pr-preview/pr-1964/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1964/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1964/chunks/mc-wa-sqlite-D_cx3W9r.js\":\"9d620236adb1dc58\",\"/knowledge-medium/pr-preview/pr-1964/chunks/mc-wa-sqlite-async-EkgiyA4V.js\":\"a21db89e498e42cf\",\"/knowledge-medium/pr-preview/pr-1964/chunks/react-BWv22HUh.js\":\"23db4192b0e29586\",\"/knowledge-medium/pr-preview/pr-1964/chunks/react-BnfhDb3J.js\":\"d8e8cea36d6a9031\",\"/knowledge-medium/pr-preview/pr-1964/chunks/react-BtUs_lpX.js\":\"89f083543091efa8\",\"/knowledge-medium/pr-preview/pr-1964/chunks/react-DVPC0DRr.js\":\"f88aa74716474b04\",\"/knowledge-medium/pr-preview/pr-1964/chunks/react-DVU9nLwL.js\":\"0d9baa7337d86173\",\"/knowledge-medium/pr-preview/pr-1964/chunks/react-dom-server-legacy.browser.production-CGboFxHG.js\":\"214590e1c0087473\",\"/knowledge-medium/pr-preview/pr-1964/chunks/react-dom-server.browser.production-IdzMoVhp.js\":\"e4c9a2da2a37cafa\",\"/knowledge-medium/pr-preview/pr-1964/chunks/react-dom-server.edge.production-Bcx84DIV.js\":\"90b0464a6c57f95e\",\"/knowledge-medium/pr-preview/pr-1964/chunks/react-lk7mIy7G.js\":\"f9e800ced7bc5b65\",\"/knowledge-medium/pr-preview/pr-1964/chunks/react-rH1wUSZx.js\":\"40cf9b4f8bf2b542\",\"/knowledge-medium/pr-preview/pr-1964/chunks/react-vB2HJC4i.js\":\"0abe8b44283eccec\",\"/knowledge-medium/pr-preview/pr-1964/chunks/server.browser-D5Zy7rcg.js\":\"e433000c69fde725\",\"/knowledge-medium/pr-preview/pr-1964/chunks/textarea-MxKeBQDG.js\":\"0e9adaf55fe4942d\",\"/knowledge-medium/pr-preview/pr-1964/chunks/ui-PRr2R7PD.js\":\"37ac0b8d4477bf5a\",\"/knowledge-medium/pr-preview/pr-1964/chunks/wa-sqlite-BwbEacOj.js\":\"ac802546b9b3ba8c\",\"/knowledge-medium/pr-preview/pr-1964/chunks/wa-sqlite-async-B7YgFJ_b.js\":\"19f4ec51ed356eae\",\"/knowledge-medium/pr-preview/pr-1964/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1964/extension-utilities.css\":\"be3ad3b7890ad79c\",\"/knowledge-medium/pr-preview/pr-1964/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1964/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1964/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1964/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1964/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1964/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1964/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1964/src/App.js\":\"755b1c17e9f9b1b7\",\"/knowledge-medium/pr-preview/pr-1964/src/appUpdate.js\":\"7a770e482b55346c\",\"/knowledge-medium/pr-preview/pr-1964/src/appVersion.js\":\"56137cb1d6eac88c\",\"/knowledge-medium/pr-preview/pr-1964/src/bootstrap/initialLayout.js\":\"aeb8ac2c81aa812b\",\"/knowledge-medium/pr-preview/pr-1964/src/bootstrap/openWorkspaceData.js\":\"8ed5b2518c0e4625\",\"/knowledge-medium/pr-preview/pr-1964/src/bootstrap/resolveWorkspace.js\":\"af97aa7b5298f417\",\"/knowledge-medium/pr-preview/pr-1964/src/bootstrap/workspaceBootstrap.js\":\"fb29a9fe4ef23b4c\",\"/knowledge-medium/pr-preview/pr-1964/src/components/BlockComponent.js\":\"9b6b579109739750\",\"/knowledge-medium/pr-preview/pr-1964/src/components/BlockCrumbs.js\":\"00d530e98f582a0f\",\"/knowledge-medium/pr-preview/pr-1964/src/components/BlockEditor.js\":\"543c477ebf516e7a\",\"/knowledge-medium/pr-preview/pr-1964/src/components/BlockLoadingPlaceholder.js\":\"8a5bba13de4a0a9e\",\"/knowledge-medium/pr-preview/pr-1964/src/components/BlockProperties.js\":\"61abec1557d0c3f2\",\"/knowledge-medium/pr-preview/pr-1964/src/components/BlockSearchPicker.js\":\"cfa07e8a0a20bd51\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ConfirmBulkDeleteDialog.js\":\"9118e626102110ea\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ConsentDialog.js\":\"a74b325657be8fa3\",\"/knowledge-medium/pr-preview/pr-1964/src/components/DividerHandle.js\":\"073b4de6c14e3aff\",\"/knowledge-medium/pr-preview/pr-1964/src/components/DraftEditor.js\":\"22268ea3fca9775e\",\"/knowledge-medium/pr-preview/pr-1964/src/components/GutterPill.js\":\"d537c5aefa69aa5a\",\"/knowledge-medium/pr-preview/pr-1964/src/components/Header.js\":\"4fef2d15a0fa3d6d\",\"/knowledge-medium/pr-preview/pr-1964/src/components/LazyBlockComponent.js\":\"2a22c24f7e7adbd1\",\"/knowledge-medium/pr-preview/pr-1964/src/components/Login.js\":\"4f3855c970a49254\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ZoomableSurface.js\":\"c73a37a94bf15337\",\"/knowledge-medium/pr-preview/pr-1964/src/components/editModeKeepalive.js\":\"9ed5d6f672844073\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyDisplay/PropertyDisplayScope.js\":\"c584e7675a78165a\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"2fdb88df91efff8f\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyEditors/RefPropertyEditor.js\":\"bc0ffc9fb8922dbd\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyEditors/RefTargetTypePicker.js\":\"6d35f1dadb778d3e\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyEditors/SelectPropertyEditor.js\":\"d5077e3e609ad255\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyEditors/TypesPropertyEditor.js\":\"d90a51061d99e5a9\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyEditors/defaults.js\":\"7941695bbfa4c6b3\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyEditors/kernelValuePresets.js\":\"a55e26840ad35bd8\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyEditors/selectablePresets.js\":\"87d6df6c24a4faba\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyEditors/typesPropertyUi.js\":\"6f8596e2d2166fce\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyPanel/AddPropertyForm.js\":\"5aea6c07687af710\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyPanel/PropertyPicker.js\":\"2b92241052701010\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyPanel/PropertyRow.js\":\"41c9b7db2ad56891\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyPanel/Rows.js\":\"e894297b27bee84f\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyPanel/actions.js\":\"61a43e6d577c49f1\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyPanel/declarationOnly.js\":\"a8683155da85a6e8\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyPanel/layout.js\":\"d16ea012f3398441\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyPanel/model.js\":\"c9494ae375818ce0\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyPanel/shapeUi.js\":\"07c5045152c0a90f\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyPanel/shapes.js\":\"1692f2ef84806d3b\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyPanel/usePropertyEditingActivation.js\":\"20eba88828b1703b\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyPanel/visibility.js\":\"d147624e7abf2b5a\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyPanelSections.js\":\"326681a88d4d5093\",\"/knowledge-medium/pr-preview/pr-1964/src/components/references/BlockEmbed.js\":\"0eea7558cb7c7c8d\",\"/knowledge-medium/pr-preview/pr-1964/src/components/references/BlockLink.js\":\"a2fe4be659c91d42\",\"/knowledge-medium/pr-preview/pr-1964/src/components/references/BlockRef.js\":\"03759d3bd6f10359\",\"/knowledge-medium/pr-preview/pr-1964/src/components/references/CompactReferenceLink.js\":\"868e864d288c704c\",\"/knowledge-medium/pr-preview/pr-1964/src/components/references/ReferenceLink.js\":\"62c8dad81b19891d\",\"/knowledge-medium/pr-preview/pr-1964/src/components/references/cycleGuard.js\":\"f679c7e4e78a434b\",\"/knowledge-medium/pr-preview/pr-1964/src/components/references/cycleGuardContext.js\":\"7dc366811aa4e535\",\"/knowledge-medium/pr-preview/pr-1964/src/components/references/linkInteraction.js\":\"2e40b0ef3263a5a6\",\"/knowledge-medium/pr-preview/pr-1964/src/components/references/referenceLayout.js\":\"17942a4c5dc8975f\",\"/knowledge-medium/pr-preview/pr-1964/src/components/references/useBlockRefAncestors.js\":\"ec9fa974145e19dd\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/BlockGutter.js\":\"417c403a014c2a4e\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/BlockInfoDialog.js\":\"9580b762d308e6f7\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/BlockReadText.js\":\"ad78fd3e3f3b44fc\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/BlockTypeBlockRenderer.js\":\"662ee8da386acc3e\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/BulletHoverCard.js\":\"784af6fd21adab98\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/CodeMirrorContentRenderer.js\":\"4bc85ad98f49ad2b\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"f6471216e6ee59b9\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/ColumnResizeHandles.js\":\"a82945207e18acc6\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"e0b6b4bd997b866d\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/DefaultBlockRenderer.js\":\"e6585858dc7a6d96\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/LayoutRenderer.js\":\"ee0bfccf6a877201\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/MarkdownContentRenderer.js\":\"e2673657a55ab897\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/MissingDataRenderer.js\":\"1ebd67fd8b222ecd\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/PanelRenderer.js\":\"94c19d67b16e4b51\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/PropertySchemaBlockRenderer.js\":\"eca2402ed52a9975\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/TopLevelRenderer.js\":\"3c9c01cfdebc6e56\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/blockGutterMode.js\":\"f786b208b6d09c46\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/blockTitleText.js\":\"3a39b92978614e85\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/layoutRootContext.js\":\"e1dc2dbe977892d7\",\"/knowledge-medium/pr-preview/pr-1964/src/components/typeChip/TypeChip.js\":\"0b7d0e9ae8410379\",\"/knowledge-medium/pr-preview/pr-1964/src/components/typeChip/chipStyle.js\":\"7ab32e2931e80a1b\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/anchored-floating.js\":\"2ba9b246d5d0d859\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/button.js\":\"0aee20f7eb6a6970\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/card.js\":\"40744ca98b9f2e72\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/checkbox.js\":\"f6d2ac03fc12437a\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/collapsible.js\":\"031b35a5f432ad55\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/command.js\":\"40f1b819bb448ec9\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/context-menu.js\":\"5a6a99d2609ca481\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/dialog.js\":\"d1b89a1546b27807\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/dropdown-menu.js\":\"c2893a9b5a68ff1a\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/floating-listbox.js\":\"c4195c9b8fdde152\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/index.js\":\"216b34419bc7040e\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/input.js\":\"9ef8caa4d60d90d3\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/kbd.js\":\"57b9f3ce10b3ad8e\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/label.js\":\"1d339d42e4589e5e\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/textarea.js\":\"3830e5c3ba8fb226\",\"/knowledge-medium/pr-preview/pr-1964/src/components/useEditModeYieldKeepalive.js\":\"84ac5246ee9f6d25\",\"/knowledge-medium/pr-preview/pr-1964/src/components/util/BootFallback.js\":\"0943fa00e7c5e724\",\"/knowledge-medium/pr-preview/pr-1964/src/components/util/FocusedRowLazyMount.js\":\"07ae67a784045d8b\",\"/knowledge-medium/pr-preview/pr-1964/src/components/util/LazyViewportMount.js\":\"c6b063dfdaa9f0e7\",\"/knowledge-medium/pr-preview/pr-1964/src/components/util/LocalDbCorruptionFallback.js\":\"ce2e500e2ea63b97\",\"/knowledge-medium/pr-preview/pr-1964/src/components/util/error.js\":\"3e6275b9992d3c10\",\"/knowledge-medium/pr-preview/pr-1964/src/components/util/lazyMountRegistry.js\":\"4490b5812fa3a897\",\"/knowledge-medium/pr-preview/pr-1964/src/components/util/suspense.js\":\"33a259455062c709\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/CreateWorkspaceDialog.js\":\"16387cf766d53182\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/PendingInvitations.js\":\"20478840c4861e3f\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/SyncProgress.js\":\"574dc99aba6e6685\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/UnlockProgress.js\":\"c8d2a2eff5902896\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/WorkspaceKeyGate.js\":\"fc75b68154e35147\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/WorkspaceSettingsDialog.js\":\"1f7ab6fde3521fb5\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/WorkspaceSwitcher.js\":\"e11db78ee97bb664\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/WorkspaceSyncGate.js\":\"1cb138ea7d3fe0ad\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/conversion/ConversionFlow.js\":\"2f487fe1f4a778bb\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/conversion/ConversionFlowHost.js\":\"2a951814afab3bea\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/conversion/EncryptionSection.js\":\"0d349d2b21af801c\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/conversion/attachmentPrompts.js\":\"220ecbaeb1e94b39\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/conversion/bundleFolderPrompts.js\":\"b7d8818055ac4e0d\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/conversion/conversionFlowDeps.js\":\"6d6ff39ca0c9cbf9\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/conversion/conversionFlowStore.js\":\"cb9b88afdf7c84a3\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/conversion/flowUi.js\":\"87bd758bfb79f302\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/conversion/useConversionRun.js\":\"a6b7059d23b06cc8\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/keyUi.js\":\"4317cbc538162516\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/useCloseOnKeyLoss.js\":\"949f51200689e180\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/useCloseOnServerE2ee.js\":\"4f87518bf6667d28\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/workspaceUnlocked.js\":\"99c7e130ac640359\",\"/knowledge-medium/pr-preview/pr-1964/src/context/backgroundSubtree.js\":\"f7b963cdfb844a07\",\"/knowledge-medium/pr-preview/pr-1964/src/context/block.js\":\"953c51f7ed584825\",\"/knowledge-medium/pr-preview/pr-1964/src/context/layoutWsContext.js\":\"035d26c9c9ab3d7a\",\"/knowledge-medium/pr-preview/pr-1964/src/context/propertyDisplay.js\":\"0121f18886275ce8\",\"/knowledge-medium/pr-preview/pr-1964/src/context/repo.js\":\"a5c6a35dd6054821\",\"/knowledge-medium/pr-preview/pr-1964/src/data/aliasClaim.js\":\"3270a869b8f285ab\",\"/knowledge-medium/pr-preview/pr-1964/src/data/aliasSeatNamespace.js\":\"e41888b7183dc12f\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/blockData.js\":\"4c689306ecb2c049\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/blockType.js\":\"d8e0eb46eb46d44a\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/changeScope.js\":\"f4a813f9244767fd\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/codecs.js\":\"df6366f5b31fcd41\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/derivedData.js\":\"221941c7377f94a4\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/errors.js\":\"cfbbe235b0574923\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/events.js\":\"0bb8d2f0d0f3c486\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/handle.js\":\"cb27cfadf7ff1d8f\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/index.js\":\"337f78ea82bb8f36\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/mutator.js\":\"ffe18ffe7d74bb22\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/processor.js\":\"2f7f9ca9505968bc\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/propertySchema.js\":\"174d9849186f5b45\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/query.js\":\"5ee337a33435146d\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/sameTxProcessor.js\":\"8d0d3922e8ae4f6e\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/schema.js\":\"cb27cfadf7ff1d8f\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/tx.js\":\"cb27cfadf7ff1d8f\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/typedBlockQuery.js\":\"4ddf821fac380d8f\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/user.js\":\"8c641e0a4a203fb1\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/valuePresetCore.js\":\"35fb3e585d4c4368\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/valuePresets.js\":\"cfa67e0f3b5c0881\",\"/knowledge-medium/pr-preview/pr-1964/src/data/attachmentCleanerIOVerb.js\":\"cdeb306e8e07dcd6\",\"/knowledge-medium/pr-preview/pr-1964/src/data/block.js\":\"7c00dd4ca6fe1fb0\",\"/knowledge-medium/pr-preview/pr-1964/src/data/blockCache.js\":\"62db68d683e9ee90\",\"/knowledge-medium/pr-preview/pr-1964/src/data/blockId.js\":\"945b0152b96ceb9c\",\"/knowledge-medium/pr-preview/pr-1964/src/data/blockLiveness.js\":\"55431163ece11973\",\"/knowledge-medium/pr-preview/pr-1964/src/data/blockMerge.js\":\"f7502ec8e2edeb64\",\"/knowledge-medium/pr-preview/pr-1964/src/data/blockSchema.js\":\"d2dfd648134eb2f2\",\"/knowledge-medium/pr-preview/pr-1964/src/data/blockTypeLookup.js\":\"d1c5ab71d19974d7\",\"/knowledge-medium/pr-preview/pr-1964/src/data/blockTypes.js\":\"d630ae4f13da33d8\",\"/knowledge-medium/pr-preview/pr-1964/src/data/childrenView.js\":\"2dbe71dd896bea7e\",\"/knowledge-medium/pr-preview/pr-1964/src/data/clientContext.js\":\"5031a659df0cedfa\",\"/knowledge-medium/pr-preview/pr-1964/src/data/dbFileSiblings.js\":\"7bae68fa2d58b0a8\",\"/knowledge-medium/pr-preview/pr-1964/src/data/definitionSeeds.js\":\"be0aa2af90b94c17\",\"/knowledge-medium/pr-preview/pr-1964/src/data/derivedIds.js\":\"02162ffcd1dad86d\",\"/knowledge-medium/pr-preview/pr-1964/src/data/drawnSubtree.js\":\"4c31dd32f0db55ae\",\"/knowledge-medium/pr-preview/pr-1964/src/data/facetBridge.js\":\"46f3b440ee045163\",\"/knowledge-medium/pr-preview/pr-1964/src/data/facets.js\":\"e4628184cb6ea64b\",\"/knowledge-medium/pr-preview/pr-1964/src/data/globalState.js\":\"349c51c767769791\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/aliasClaimRederiveProcessor.js\":\"226f1a25e21eeba3\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/ancestorBatch.js\":\"1ce3d0529d7cb024\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/blockTypeTypeifyProcessor.js\":\"70e6aa135ea368c7\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/clientSchema.js\":\"b6ce518fe77bd5aa\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/commitPipeline.js\":\"6c9b0d77471d7e1f\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/devAssertions.js\":\"2c92c782dd5a39fc\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/firstSync.js\":\"a39bdac1e7e2fc37\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/freshInitialLoad.js\":\"52b669b90c25f503\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/graphBackfillClaim.js\":\"0277bebb5973ee4b\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/handleStore.js\":\"5dd1994f8e5a009e\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/idleMarkerJobs.js\":\"c54d59a3ef1b0a10\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/initialDownload.js\":\"c7092b6979f42206\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/initializeClientDatabase.js\":\"04501e4f50143cd9\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/jsonCanonical.js\":\"f183cf5f44316849\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/kernelInvalidation.js\":\"5bdfd02ecc9f8196\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/kernelProcessors.js\":\"dcb7418ab407607a\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/kernelQueries.js\":\"07f625c8c76171d8\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/mergeTypeMembershipProcessor.js\":\"c151981e07f7aaa1\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/normalizeReferencesProcessor.js\":\"6b7b7f7eab75f30a\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/poolInstrumentation.js\":\"cc08f10769e582e5\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/processorRunner.js\":\"ade13e4d0a44c00f\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/propertyCellBackfill.js\":\"e9b04b5b4c446dfb\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/propertyChildMint.js\":\"64cd74f22a52a889\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/propertyChildrenProcessor.js\":\"97293892ed41dfe5\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/propertyDefinitionChangeProcessor.js\":\"73f23318c925ae44\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/propertyDefinitionSynthesis.js\":\"29251c70fd0c5884\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/propertyKeyScan.js\":\"1da54aa199688195\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/propertySchemaResolution.js\":\"4907d6c49149436a\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/propertyValueEdits.js\":\"c0cd8e50ec82db53\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/raiseProtocol.js\":\"1363362551fb21f6\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/readBatch.js\":\"500bf3e449e915f1\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/readerCatchUp.js\":\"0ab6bd0ffb5a77fb\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/refProjection.js\":\"8d22722c82034022\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/referenceTargetLookups.js\":\"8f7e45e3c5c70f5e\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/referenceTargetProcessor.js\":\"bda1fe79d0881d05\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/replayMerge.js\":\"7fb96050dd329cf2\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/sqlBinds.js\":\"75d02a23be85d501\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"777dbb97342c5601\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/syncObserver/arrivalProcessors.js\":\"c5d1e33137073a90\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/syncObserver/invalidate.js\":\"2d537a89a38e1978\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/syncObserver/materialize.js\":\"89cb324c47ecf199\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/syncObserver/observer.js\":\"655d289d60c1ee79\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/syncObserver/reconcile.js\":\"2b55b9e65bd92b61\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/timingMetrics.js\":\"38376f2108f2ca23\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/treeQueries.js\":\"f13e671949df6ef6\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/txEngine.js\":\"cf1c7ae7b323151e\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/txSnapshots.js\":\"198fe4c7fc06ed15\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/typedBlockQuery.js\":\"9ed8a2f9ed54d264\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/undoManager.js\":\"4c24150240329d82\",\"/knowledge-medium/pr-preview/pr-1964/src/data/invalidation.js\":\"2de85b67751b6ecb\",\"/knowledge-medium/pr-preview/pr-1964/src/data/kernelDataExtension.js\":\"daa6744181cc30c2\",\"/knowledge-medium/pr-preview/pr-1964/src/data/kernelPage.js\":\"25d07a217f7ced7d\",\"/knowledge-medium/pr-preview/pr-1964/src/data/kernelValuePresetCores.js\":\"1f22b955e31d92c4\",\"/knowledge-medium/pr-preview/pr-1964/src/data/localDbCorruptionSignal.js\":\"892d0269ccbeca6f\",\"/knowledge-medium/pr-preview/pr-1964/src/data/localDbStorage.js\":\"e81ea2a119304f4f\",\"/knowledge-medium/pr-preview/pr-1964/src/data/localDbVfs.js\":\"b8c560a3d77800ec\",\"/knowledge-medium/pr-preview/pr-1964/src/data/localSchema.js\":\"c6a045642c9cab95\",\"/knowledge-medium/pr-preview/pr-1964/src/data/maintenance.js\":\"76f23e657078512d\",\"/knowledge-medium/pr-preview/pr-1964/src/data/mergeProperties.js\":\"153487c8da70b33f\",\"/knowledge-medium/pr-preview/pr-1964/src/data/metricsConsoleHook.js\":\"e542f7d308a6febb\",\"/knowledge-medium/pr-preview/pr-1964/src/data/migrationsPage.js\":\"fda6c8757f756624\",\"/knowledge-medium/pr-preview/pr-1964/src/data/mutators.js\":\"80fefe07d147a0c2\",\"/knowledge-medium/pr-preview/pr-1964/src/data/orderKey.js\":\"96a10d77de774163\",\"/knowledge-medium/pr-preview/pr-1964/src/data/orderKeyPlacement.js\":\"082d808d5876f66f\",\"/knowledge-medium/pr-preview/pr-1964/src/data/outlineSurface.js\":\"47f7d095468360f2\",\"/knowledge-medium/pr-preview/pr-1964/src/data/pendingEditorContent.js\":\"eee6a71b1889e87c\",\"/knowledge-medium/pr-preview/pr-1964/src/data/pendingUploadsSql.js\":\"de61c88d46bcc3be\",\"/knowledge-medium/pr-preview/pr-1964/src/data/pluginStateExtensions.js\":\"8e5089b18878f60b\",\"/knowledge-medium/pr-preview/pr-1964/src/data/powerSyncLogger.js\":\"3c392b5b28b2f6eb\",\"/knowledge-medium/pr-preview/pr-1964/src/data/projectorRuntime.js\":\"db2b81081b2a65d9\",\"/knowledge-medium/pr-preview/pr-1964/src/data/properties.js\":\"8da7f9f0f875ec2c\",\"/knowledge-medium/pr-preview/pr-1964/src/data/propertiesPage.js\":\"68e7e46a3c588a41\",\"/knowledge-medium/pr-preview/pr-1964/src/data/propertyChildren.js\":\"92761eac588316aa\",\"/knowledge-medium/pr-preview/pr-1964/src/data/propertyDefinitionFanout.js\":\"6b1d745f2eca47ee\",\"/knowledge-medium/pr-preview/pr-1964/src/data/propertyDefinitionMetadata.js\":\"866e5bb8fd3a7e41\",\"/knowledge-medium/pr-preview/pr-1964/src/data/propertyDefinitionRegistry.js\":\"a6570e15676d1d32\",\"/knowledge-medium/pr-preview/pr-1964/src/data/propertyDisplayMode.js\":\"9a62b86457ef8735\",\"/knowledge-medium/pr-preview/pr-1964/src/data/propertyRowCreation.js\":\"a6cf358c00222616\",\"/knowledge-medium/pr-preview/pr-1964/src/data/propertySchemaCreation.js\":\"0d702414af4b019f\",\"/knowledge-medium/pr-preview/pr-1964/src/data/propertySeeds.js\":\"c5e1659658725329\",\"/knowledge-medium/pr-preview/pr-1964/src/data/recentsPage.js\":\"7642b49c4c5cf47c\",\"/knowledge-medium/pr-preview/pr-1964/src/data/refTargetComparableProperty.js\":\"25b6a54ee5b93317\",\"/knowledge-medium/pr-preview/pr-1964/src/data/referenceBlock.js\":\"0227dc188914ff3f\",\"/knowledge-medium/pr-preview/pr-1964/src/data/rejectedUploads.js\":\"1130b8fc405010d7\",\"/knowledge-medium/pr-preview/pr-1964/src/data/releasePowerSyncConnection.js\":\"88fb0c0123fc14e6\",\"/knowledge-medium/pr-preview/pr-1964/src/data/repo.js\":\"077474d457147e06\",\"/knowledge-medium/pr-preview/pr-1964/src/data/repoProvider.js\":\"7a24cb198a8ce498\",\"/knowledge-medium/pr-preview/pr-1964/src/data/rowProperty.js\":\"ba667dc88001dc4e\",\"/knowledge-medium/pr-preview/pr-1964/src/data/searchFilter.js\":\"832754f73db9126d\",\"/knowledge-medium/pr-preview/pr-1964/src/data/seedIdentityLedger.js\":\"7773b7d0dc88b3e5\",\"/knowledge-medium/pr-preview/pr-1964/src/data/stateBlocks.js\":\"737f5b821edc290e\",\"/knowledge-medium/pr-preview/pr-1964/src/data/structuralEditPolicy.js\":\"3afd0c45d3b900c4\",\"/knowledge-medium/pr-preview/pr-1964/src/data/structuralInsert.js\":\"7cc0ac2c885f558a\",\"/knowledge-medium/pr-preview/pr-1964/src/data/subtreeDelete.js\":\"86d9e26f40d01336\",\"/knowledge-medium/pr-preview/pr-1964/src/data/syncStreamLock.js\":\"cbd8b95d86505345\",\"/knowledge-medium/pr-preview/pr-1964/src/data/syncedTableSqlRecognizer.js\":\"e9d7ecae4eee75b6\",\"/knowledge-medium/pr-preview/pr-1964/src/data/syncedTableWriteGuard.js\":\"c040dfefc78417b3\",\"/knowledge-medium/pr-preview/pr-1964/src/data/targets.js\":\"b63dc6530d3650c7\",\"/knowledge-medium/pr-preview/pr-1964/src/data/typeColors.js\":\"26df7b555ad2a4cc\",\"/knowledge-medium/pr-preview/pr-1964/src/data/typeDefinitionMetadata.js\":\"287f5e092c542bf5\",\"/knowledge-medium/pr-preview/pr-1964/src/data/typeDefinitionRegistry.js\":\"2ef667befa38f936\",\"/knowledge-medium/pr-preview/pr-1964/src/data/typeExtraction.js\":\"9b28682446ab3eeb\",\"/knowledge-medium/pr-preview/pr-1964/src/data/typeInitialValues.js\":\"1740d39a938dd1c4\",\"/knowledge-medium/pr-preview/pr-1964/src/data/typePropertyGroups.js\":\"4f4b1ece7e0ab924\",\"/knowledge-medium/pr-preview/pr-1964/src/data/typeSeeds.js\":\"5d15ed14c7a0ba91\",\"/knowledge-medium/pr-preview/pr-1964/src/data/typeTagger.js\":\"435cdecb163b6bb4\",\"/knowledge-medium/pr-preview/pr-1964/src/data/typedRecords.js\":\"ca24b4f79a3de326\",\"/knowledge-medium/pr-preview/pr-1964/src/data/typesPage.js\":\"ad8d9d84bfae7bec\",\"/knowledge-medium/pr-preview/pr-1964/src/data/userPrefs.js\":\"4250d91c16a28e27\",\"/knowledge-medium/pr-preview/pr-1964/src/data/userSchemasService.js\":\"92f567ee13bcb8d2\",\"/knowledge-medium/pr-preview/pr-1964/src/data/userTypesService.js\":\"75387230963c6678\",\"/knowledge-medium/pr-preview/pr-1964/src/data/valuePresetRegistry.js\":\"bbd9914cda4ada17\",\"/knowledge-medium/pr-preview/pr-1964/src/data/visibleChildren.js\":\"3dbdf7ff71097642\",\"/knowledge-medium/pr-preview/pr-1964/src/data/workspaceConversion.js\":\"784ce6dbb37b6ca4\",\"/knowledge-medium/pr-preview/pr-1964/src/data/workspaceFirstSync.js\":\"a544ff6e010156a4\",\"/knowledge-medium/pr-preview/pr-1964/src/data/workspaceIdNamespace.js\":\"cd3662bae1f72fd0\",\"/knowledge-medium/pr-preview/pr-1964/src/data/workspaceSchema.js\":\"ebb6db03ba39518f\",\"/knowledge-medium/pr-preview/pr-1964/src/data/workspaces.js\":\"b4fe4525846d2470\",\"/knowledge-medium/pr-preview/pr-1964/src/data/writeAheadLog.js\":\"b98b70a47b4d367e\",\"/knowledge-medium/pr-preview/pr-1964/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1964/src/editor/BlockPasteShellDecorator.js\":\"4595fc67839cfb33\",\"/knowledge-medium/pr-preview/pr-1964/src/editor/atTrigger.js\":\"f82d666c44907cea\",\"/knowledge-medium/pr-preview/pr-1964/src/editor/autocomplete.js\":\"a937efc6bcec3619\",\"/knowledge-medium/pr-preview/pr-1964/src/editor/codeMirrorExtensions.js\":\"3968ba6d43f764ac\",\"/knowledge-medium/pr-preview/pr-1964/src/editor/contentFlush.js\":\"e12a1e4276bf895b\",\"/knowledge-medium/pr-preview/pr-1964/src/editor/defaultInteractions.js\":\"aa9d6a750e8ecd00\",\"/knowledge-medium/pr-preview/pr-1964/src/editor/editSettleSignal.js\":\"96359718de653921\",\"/knowledge-medium/pr-preview/pr-1964/src/editor/insertImage.js\":\"b813cf0e83b7d392\",\"/knowledge-medium/pr-preview/pr-1964/src/editor/referenceCompletionRange.js\":\"b83482d484aee733\",\"/knowledge-medium/pr-preview/pr-1964/src/editor/referenceTargetTypes.js\":\"f9b95ce84a49c22d\",\"/knowledge-medium/pr-preview/pr-1964/src/editor/syntaxContext.js\":\"4b4e94b1be65474b\",\"/knowledge-medium/pr-preview/pr-1964/src/editor/triggerMatch.js\":\"3cdc7289b00f2e49\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/AppRuntimeProvider.js\":\"edde5a77a6f51245\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/BlockFocusShellDecorator.js\":\"7019255daaf04212\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/ExtensionRenderBoundary.js\":\"7fa5d1e78100d000\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/PanelContentRecovery.js\":\"b20c5c668af86fee\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/apiCatalog.js\":\"55d75c633ca58ed2\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/appRuntimeController.js\":\"e8949393c09f2e1b\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/approveExtensionHere.js\":\"080685edbe28e309\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/armedCutAppMount.js\":\"2c88dc9328a990ca\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/batchableKeyedStore.js\":\"f40872245bf6413e\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/blockInteraction.js\":\"a572f3a8552e04b3\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/blockSelectionAction.js\":\"7ac973a1e34ad5aa\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/buildApprovalRecord.js\":\"c5a35abe9a1d916a\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/compileExtensionModule.js\":\"9693deddfa9cd124\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/compiledModuleCache.js\":\"ae6729afd4cb6d2d\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/confirmExtensionApproval.js\":\"9aab38ffb584b9f3\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/continuousGestures.js\":\"0bcaac235d7ba90d\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/core.js\":\"bff6dd3b00f628f4\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/defaultRenderers.js\":\"da5333e8e25f0535\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/definitionFanoutAppMount.js\":\"9ca759bbfcee6d3f\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/dialogAppMount.js\":\"38808c38d879f6e7\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/dynamicExtensionSeeds.js\":\"335ed1ae62759cfd\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/dynamicExtensions.js\":\"28c5f5ad8ea4f15e\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/exampleExtensions.js\":\"85c9947b492fcea4\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/extensionApprovalStatus.js\":\"2a187ccac6c99b0c\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/extensionImportPolicy.js\":\"2d9c9566e082a563\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/extensionLoadErrorToast.js\":\"898dc8a5c69173e8\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/extensionLoadErrors.js\":\"2ea92f0fd3f40d56\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/extensionLookup.js\":\"95e30ae047513c89\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/extensionToggles.js\":\"84d9c94cb89d562e\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/extensionUtilitiesCss.js\":\"7c2678622c9be564\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/kernelPageDeletionGuard.js\":\"a29573c1dadcfbd3\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/liveRuntime.js\":\"7a2bb49a01727419\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/normalizeExtensionSource.js\":\"5d2c27a735ca6064\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/openExtensionsSettings.js\":\"f496380772e11da0\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/overridesCache.js\":\"bd5ee9bf2a250c7c\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/pluginIds.js\":\"daa28c12644b9a1f\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/processorRejectionToast.js\":\"abd87c8ed70b3125\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/runtimeActions.js\":\"cc5d296ac19f3ae7\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/runtimeContext.js\":\"2b497470ac4a7f82\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/staticAppExtensions.js\":\"f7d580199d2d80ea\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/staticDataExtensions.js\":\"a5312abe62382e83\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/toastAppMount.js\":\"f622af617b990258\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/transpileExtension.js\":\"99b96c01539dc15d\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/useOverrides.js\":\"aa2e0389bacad0b7\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/useShortcutSurfaceActivations.js\":\"4f3e3799ae46ca23\",\"/knowledge-medium/pr-preview/pr-1964/src/facets/discoverToggleTree.js\":\"50c5d9ac3b0b2494\",\"/knowledge-medium/pr-preview/pr-1964/src/facets/facet.js\":\"5096f3dcf85c2076\",\"/knowledge-medium/pr-preview/pr-1964/src/facets/resolveAppRuntime.js\":\"7dad683299034117\",\"/knowledge-medium/pr-preview/pr-1964/src/facets/runtimeEvents.js\":\"261763465eecb953\",\"/knowledge-medium/pr-preview/pr-1964/src/facets/togglable.js\":\"7a06c4d6c3282c9b\",\"/knowledge-medium/pr-preview/pr-1964/src/facets/variantFacet.js\":\"d205017922348af8\",\"/knowledge-medium/pr-preview/pr-1964/src/facets/verbFacet.js\":\"7d3896e411ec309e\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/block.js\":\"3669ebaaf96cb2a9\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/focusedChild.js\":\"7f0205f72d4682f7\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/propertySchemas.js\":\"bcbd218c6164a3db\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/typeRegistry.js\":\"9962338e45d00521\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/useAncestorCrumbs.js\":\"308b10b22c0f348d\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/useAutocompleteListbox.js\":\"76df2544fd562a43\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/useDebouncedSearch.js\":\"47ac465e6e56e2b6\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/useDebouncedValue.js\":\"3e40378db7e61188\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/useFacetValue.js\":\"1efcab743233e46a\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/useIsFocalRender.js\":\"8876d5bd54de2488\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/useIsReadOnly.js\":\"1122ee9ee3878a95\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/useMaterializeBacklog.js\":\"f866ecb8eea5b877\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/useMinuteClock.js\":\"c9c92b38b4b73e25\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/usePanelLayoutProjection.js\":\"c04fc62a23380550\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/usePendingInvitations.js\":\"247e4076430bb23e\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/useRendererRegistry.js\":\"f66befb431d11c7a\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/useRetainedFieldRows.js\":\"376ead4d19d4bc5a\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/useWorkspaces.js\":\"fa495f60de779586\",\"/knowledge-medium/pr-preview/pr-1964/src/lib/utils.js\":\"2270a7e3393d3603\",\"/knowledge-medium/pr-preview/pr-1964/src/main.js\":\"1dfb0438b6495fa9\",\"/knowledge-medium/pr-preview/pr-1964/src/markdown/MarkdownImage.js\":\"d7fe59bff810f68b\",\"/knowledge-medium/pr-preview/pr-1964/src/markdown/blockSeparators.js\":\"8947d8f1410e30b1\",\"/knowledge-medium/pr-preview/pr-1964/src/markdown/context.js\":\"9ad4cea84bde9557\",\"/knowledge-medium/pr-preview/pr-1964/src/markdown/defaultMarkdownExtension.js\":\"044ea715257bcc7b\",\"/knowledge-medium/pr-preview/pr-1964/src/markdown/extensions.js\":\"f050b31027dae140\",\"/knowledge-medium/pr-preview/pr-1964/src/markdown/renderMarkdownHtml.js\":\"d4b429ecd9f4b12a\",\"/knowledge-medium/pr-preview/pr-1964/src/minimal-editor.js\":\"f4aaa4977dac9a71\",\"/knowledge-medium/pr-preview/pr-1964/src/paste/armedCut.js\":\"b3e55e41e93bcbfa\",\"/knowledge-medium/pr-preview/pr-1964/src/paste/captureMediaVerb.js\":\"1715af15e8d44717\",\"/knowledge-medium/pr-preview/pr-1964/src/paste/clipboard.js\":\"b617cc70091ef4a8\",\"/knowledge-medium/pr-preview/pr-1964/src/paste/decision.js\":\"63ffd4fe3a182f17\",\"/knowledge-medium/pr-preview/pr-1964/src/paste/operations.js\":\"d4aa9d201f9d84a9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/account-header/AccountHeaderItem.js\":\"60a3c393296e5c2a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/account-header/index.js\":\"13683de1dc2ce546\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"f8634d6d6bf65a4c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-dispatch-companion/askAgent.js\":\"8a94069a0448ad3c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-dispatch-companion/askedStore.js\":\"ecad24d7c84f2a45\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"84ea38d2f0153b6c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-dispatch-companion/chipState.js\":\"8e5fd7db882c07ac\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-dispatch-companion/dataExtension.js\":\"9f43659706548e14\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-dispatch-companion/index.js\":\"07dd577fdfbe2691\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"526d9ee628731f27\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-dispatch-companion/retryAgent.js\":\"969db2f8170bc145\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-dispatch-companion/schema.js\":\"64c61b07e33cfcfc\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/AgentTokensDialog.js\":\"d9c46b9a6b97e133\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/BridgePairingDialog.js\":\"51b60807138db716\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/addMedia.js\":\"b8210e07b51970f8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/agentViews/backlinks.js\":\"487d3473e146a38c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/agentViews/block.js\":\"330dc310660a7a55\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/agentViews/context.js\":\"3b92ba4090b63e48\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/agentViews/displayIds.js\":\"868458d96b541134\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/agentViews/index.js\":\"a7746e2797d7bf99\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/agentViews/outline.js\":\"ebb93f11ee2fd6a9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/agentViews/properties.js\":\"a37ac1fb568126a0\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/agentViews/refs.js\":\"e0fe0cdc2d9c809a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"276495c441d0a3f8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/agentViews/search.js\":\"a0003560f840abfd\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/agentViews/shared.js\":\"267b85e86259dd45\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"3eef1dd4e28f4f6b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/agentViews/text.js\":\"33fe1c2b8b9444d2\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/agentWrites.js\":\"fe986278fc5d2103\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/authoringCatalog.js\":\"94dbedd86bceb997\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/blockRefTargets.js\":\"82ca207254113b78\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/bridge.js\":\"8b21d0aea1b1f98a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/bridgeLoop.js\":\"dc998a3fd7c15420\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/changeHistory.js\":\"2f2034ca8862969e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/commands.js\":\"e141d85b528207c2\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/commentsCommands.js\":\"68cc77810ea4503a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/dataExtension.js\":\"cddd49ebe6037a70\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/dataModelGuide.js\":\"12cff20817203549\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/dayPropertyInputs.js\":\"bbbceb4bf6cfe6bc\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/describeRuntime.js\":\"336cace551f04d5a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/extensionLint.js\":\"53881836dc518f63\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/grainAudit.js\":\"277095cb78cfa572\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/healthCommand.js\":\"2b57a39f91e23d78\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/index.js\":\"b94332caef2cda6b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/presetIdentity.js\":\"98befbfdc3ade743\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"7f69759541c15ccb\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/readMedia.js\":\"7caf57f3490a6f09\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/schema.js\":\"c2c6cb55c40affe1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/serialization.js\":\"7554aaf65efd6d1c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/targets.js\":\"1ba117d447ed733a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/tokens.js\":\"5ccd1b20b371c79d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/watchEvents.js\":\"4ca116abbe0e9307\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/workspaceGuard.js\":\"bee0783740ad9f36\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/writeCommands.js\":\"805e41b72bfc4abc\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/alias/AliasCollisionToast.js\":\"2339b70bec7c769d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/alias/DuplicateNameBanner.js\":\"0a981670202e728b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/alias/collisionMerge.js\":\"e26fdc4860ee069b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/alias/dataExtension.js\":\"680a3781379daede\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/alias/index.js\":\"342d8468c553b951\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/alias/mergeCollisionAction.js\":\"81effa2125254fe6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/alias/pageStyling.js\":\"1c3668be364da790\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/alias/rejectionToast.js\":\"dbdded02c89f8ab2\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/alias/syncProcessor.js\":\"4c15c2d59470c2b3\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/actions.js\":\"44e702508650537e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/addComment.js\":\"25b71670dbf9bab3\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/anchor.js\":\"21db2fed3da9a87f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/anchorState.js\":\"619054e56cb3f28b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/commentCard.js\":\"f9f3058466a42b56\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/commentLinks.js\":\"b4bf103112f8c2ad\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/commentMoveActions.js\":\"512490006cc8c786\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/commentTargetPicker.js\":\"6998b22c19d824c5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/confirmThreadDeletion.js\":\"082545a38b29607c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/container.js\":\"438fa0b52969639b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/dataExtension.js\":\"cd421b7318e16b3e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/deleteComment.js\":\"e70765f880837578\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/highlights.js\":\"244e96d638a8c4b5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/index.js\":\"1502d1ca6708d721\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/linkedCommentsPill.js\":\"dca5563885822f6c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/margin.js\":\"67faedbe2d7f716e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/marginAnchorLinks.js\":\"2a54004418799d47\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/marginSchema.js\":\"a14cba282dff961e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/newComment.js\":\"a1beb6be11e961bf\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/placement.js\":\"dfdf605efa94db4b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/queries.js\":\"8e6d386e9c84f5e8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/quotePosition.js\":\"cb4e7eecd029dc18\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/quotedIn.js\":\"101ca259daeab77d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/quotedRange.js\":\"212208d12347cd89\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/rangeRefs.js\":\"fb553547fa83f5b6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/readHighlights.js\":\"3eaed52b53bc50ea\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/readSelection.js\":\"b3081ebc898eb462\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/readSelectionUi.js\":\"9f58b47cd1f774c8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/reanchor.js\":\"cb61cfd0a927ee4d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/schema.js\":\"7a6dd61080802316\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/scope.js\":\"aa36fbdc210c5270\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/scopeThreads.js\":\"4c485e2833adade6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/splitRetarget.js\":\"d13f270c58aa6057\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/suggestionCard.js\":\"0c2301e3c4f11fbd\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/suggestions.js\":\"f68518b77560ae11\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/summaries.js\":\"ea58497909269303\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/summaryBatch.js\":\"338898ffc481c190\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/surface.js\":\"10f94d0ab2b94a1d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/threadNavigation.js\":\"7649551f4cbb6b42\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/threads.js\":\"2fc47ea9c00cb28f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/ui.js\":\"bb7d0cf90cce8dd7\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/uiStore.js\":\"db7408bcb768cb36\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/app-intents/appIntents.js\":\"6ee098c51f3a4c82\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/app-intents/confirmSharedContent.js\":\"b1779b012a87fcf3\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/app-intents/index.js\":\"c631f0a6bcfa329b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/app-update-prompt/index.js\":\"44c27c9d9f7ab5ed\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/app-update-prompt/status.js\":\"b94bfad70e850a74\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"244a21899dd05145\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/MediaBlockRenderer.js\":\"0176ae7a717e2198\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/MediaDownLaneReplicator.js\":\"5f8baeeb0df64b81\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/MediaUploadReconciler.js\":\"9b0afdb4cf577a0f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/assetDownLane.js\":\"e532b1b7a313dc84\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/assetResolver.js\":\"5ca5ad94e93ea78f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/assetUpload.js\":\"8b42c256aa80f856\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/attachmentCleanerIO.js\":\"aec09e2f325091a5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/audit/supabaseAuditIO.js\":\"967d8739bd9177ac\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/blobStore.js\":\"c99613dbb3f93fca\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/browserMedia.js\":\"2faaf32d2bfaa47d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/byteStore.js\":\"03dd38fe939c780f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/cleanerIO.js\":\"06aea71eddb8321f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/cleanupAttachments.js\":\"4cbba91ffa65582a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/dataExtension.js\":\"2c1667ae8d13932e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/downLane.js\":\"4d4cdc4b76375a9e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/index.js\":\"7be6252ecd9fae72\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/insertImageContribution.js\":\"0ad7f8e2fef4ebfc\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/laneArming.js\":\"bb40bf304c8a2d56\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/laneLock.js\":\"9563d7076de67b79\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/mediaBlock.js\":\"e91b6ed21f47665d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/mediaCapture.js\":\"76a43d6b68ff5d8c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/mediaLanes.js\":\"dc4a28f9003f8ef8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/mediaViewers.js\":\"df0cd6f014a58068\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/mediaViewersFacet.js\":\"9a8ed2b5e7246f0e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/pasteCapture.js\":\"cb80397c6d4bcff0\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/resolver.js\":\"f327efa5d28a2703\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/retryUploadsAction.js\":\"f3e09edf9a0f4075\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/storagePaths.js\":\"f0433884a92e6952\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/uploadDrain.js\":\"de3f37f49d9b0c24\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/uploadLaneStatus.js\":\"e398bfc2c94af64e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/uploadReconcile.js\":\"18910dd2b6d21b58\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/uploadRecovery.js\":\"1ccdb6ba8c293323\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/uploadStore.js\":\"40e80fd47d52d3ea\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/useAssetObjectUrl.js\":\"080d75c12f79b3fd\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"91edfdf70b9027c9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks-view/BacklinksViewSection.js\":\"71e4d13f907b412b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks-view/facet.js\":\"a08430c35c6e2871\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks-view/index.js\":\"6c1d145c656f22d6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks-view/prop.js\":\"96c1f14bad356979\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/BacklinkFilters.js\":\"448ad034ba378de3\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"0789b8dafc5c0bc9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/BlockEntry.js\":\"50e6cb44996d4814\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/LinkedReferences.js\":\"2a7624c8f2fb279b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"095304c50af84ae9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/dailyNoteDefaults.js\":\"6144392f90a76174\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/dataExtension.js\":\"7c3e09f38bbb2a00\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/edgeExclusions.js\":\"6d7ff802c50cc41e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/filterProperty.js\":\"c77563126d5e40f0\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/index.js\":\"3cebcfeef29a1dd2\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"78d3ecc6505356d2\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/inline-counts/applies.js\":\"35e71a6ab26f028d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/inline-counts/countQuery.js\":\"6094148c0b34ffb5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/inline-counts/expansionStore.js\":\"562a59e5e734cf07\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/inline-counts/index.js\":\"dcc21231daacfce9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"3c2037344718549f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/presentationInvalidation.js\":\"8a2a70b08399d030\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/propertyEditorOverride.js\":\"ee58f5d349ca9da3\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/propertyFilter.js\":\"ef414fb22517dc06\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/query.js\":\"26ee1845129f7542\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/resolveFilter.js\":\"15d128d516d31fbb\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/sourceBatch.js\":\"2589135f46eb2ecc\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/sources.js\":\"9cee78fdb3fbd810\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/useBacklinks.js\":\"cd71e875961a1b88\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"73a07925c67ad395\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/birthday/BirthdayCelebration.js\":\"f67ef3fa02de4317\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/birthday/BirthdayOverlay.js\":\"21eeaeed01c240af\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/birthday/gate.js\":\"9d44439c0dfba139\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/birthday/index.js\":\"4eedab078a062815\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/birthday/wolfTheme.js\":\"c8e287005a0c3a03\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-drag/BlockDragLayer.js\":\"8ee29be9dbfc292f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-drag/dragController.js\":\"ad52bffd358d6725\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-drag/dropTarget.js\":\"cf809853a0bf575b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-drag/index.js\":\"c9ef61fb6e8185f3\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-drag/projection.js\":\"121d3cc1bfbc8ff8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-info/BlockMetaCard.js\":\"70c43df72ad68b98\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-info/index.js\":\"b483f6d944aa39d2\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-tagging/AddTagDialog.js\":\"d73a11836953c730\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"a956f82c5f771ea1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-tagging/TagNameIssueHint.js\":\"164aad3f4e5217c0\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-tagging/addTagAction.js\":\"0c49e348265ad8fe\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-tagging/appendTag.js\":\"eadd90db9cd4cb55\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-tagging/config.js\":\"0bde6f1bc8f076b3\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-tagging/dataExtension.js\":\"961a8d298df0027b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-tagging/index.js\":\"de9dc416305f0a13\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-tagging/propertyEditorOverride.js\":\"0912a970ead93c6e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/breadcrumbs/BreadcrumbList.js\":\"c04f27e9beb2f410\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"e2319564236d1cee\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/breadcrumbs/Breadcrumbs.js\":\"ac6f9c477d6e068d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"feabfb3964b052ad\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"8e62d426e9c1b1eb\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/breadcrumbs/index.js\":\"8f5e6a72b19ef778\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"3dbfdfc2c4d5526d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/character-counter/CharacterCountItem.js\":\"98124cfcf44830a2\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/character-counter/ProfilePropertyEditor.js\":\"24f40362e22a7a00\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/character-counter/actions.js\":\"c247afd0719b5849\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/character-counter/blockType.js\":\"6bbcbb6c2ecc87cd\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/character-counter/charCount.js\":\"55ba7fb1115bc2c7\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/character-counter/dataExtension.js\":\"a20125fdfa3fb369\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/character-counter/index.js\":\"afaa41dc1b674e24\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/character-counter/profiles.js\":\"1a551847eac7b340\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/character-counter/properties.js\":\"927ce788f40d24d0\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/character-counter/subtree.js\":\"44c19ba9ef1b7b2b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/character-counter/textCounts.js\":\"a73dc636712fffff\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/colemak-keybindings/index.js\":\"f7da9415a99bd439\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/command-palette/CommandPalette.js\":\"0f8eb08c3c8510bd\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/command-palette/HeaderItem.js\":\"eccbb7e096426b73\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/command-palette/context.js\":\"3145da1adbd09e44\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/command-palette/index.js\":\"e5550d9713ec0a49\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/command-palette/selection.js\":\"6ce6fee135189b47\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/command-palette/toggleStore.js\":\"9def1ac650b3e507\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/command-palette/useCommandPaletteActions.js\":\"65ac09eb9bcd6a2f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/contributors/ContributorBadges.js\":\"a8c654a6f3f76b41\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/contributors/ProfilePicture.js\":\"ba4ff89fe3fd4fa8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/contributors/author.js\":\"9fc8778ee26c5284\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/contributors/codeMirrorExtensions.js\":\"7aca8f3fec55a8dc\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/contributors/dataExtension.js\":\"e5e00eba983af34d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/contributors/index.js\":\"b7c617a6351f4a0f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/contributors/mentionAutocomplete.js\":\"3bdff17c7dac03bc\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/contributors/processor.js\":\"dd2b16ab0b6ba8ba\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/contributors/profiles.js\":\"0abac91c0e9ead66\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/contributors/queries.js\":\"06d7df097ac2db0c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/contributors/schema.js\":\"6645fbb441cdf3f4\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/contributors/useCommentAuthor.js\":\"760df46e05011ce8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"d7538f95788023c9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/cursor-follows-scroll/followOrigin.js\":\"6a053f30654ffbdd\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/cursor-follows-scroll/index.js\":\"c45c05838e6ea587\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"37d7f8883fd0ef24\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"91514057639ce224\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/CalendarGrid.js\":\"aae0dc30a6ede176\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/DailyNotePicker.js\":\"ec9cda937952878b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"28339dd819c23c4c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/DateNavDecorator.js\":\"48279c95105970bb\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/DateScrubOverlay.js\":\"b93ed05d0374417a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/DayPropertyControl.js\":\"7c26f7498798db44\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/DayValueReferenceControl.js\":\"9a2f415c744c0ff7\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/HeaderItem.js\":\"08f463b57f20e62e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/ReschedulePicker.js\":\"55f6fc6acba73f8e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/SpreadDatesDialog.js\":\"0d5213645ffe49f6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/actions.js\":\"447f442bdfccd362\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/blockDateAdapter.js\":\"01de909ce89bbe4f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/calendar.js\":\"6301c17c2c51c8b5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/dailyNotes.js\":\"8e08ebd60e2dac2e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/dataExtension.js\":\"ed35d47d02d283ca\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/dateScrubActions.js\":\"ece03782cdb2cd31\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/dateScrubGesture.js\":\"05169ef216bff1ee\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/dateScrubGestureActions.js\":\"1d9f93cf0763f364\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/dateScrubRecognizer.js\":\"f9efd21b451359b5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/dayProperty.js\":\"8ba15df035db14e1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"025202a95e073a22\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/deletionGuard.js\":\"90b68307473bc95d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/dueQuery.js\":\"2ec42bcaf9f3ca94\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/index.js\":\"270ebe0ea6b12a9f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/landing.js\":\"3bb45b4b40358b97\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/localSchema.js\":\"2608b701a664e023\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/referenceDateAdapter.js\":\"d76a936c9eb3ac1d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/rescheduleAction.js\":\"2fb7c38ad00c9383\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/schema.js\":\"de3b9b0828970708\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/spreadBlockDates.js\":\"c08e5e4c35c61357\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/spreadDatesAction.js\":\"6d985523b3f61e71\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/today.js\":\"a29638bcae08115e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"131209605899b3e4\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"17ed9b4b8f46a0d6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/data-integrity/audit.js\":\"9242289dc742b29b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/data-integrity/auditAction.js\":\"28b9962461cfff16\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/data-integrity/auditRanges.js\":\"66bcac4d05428734\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/data-integrity/diagnosticsSource.js\":\"ec54b91a54537aba\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/data-integrity/divergenceScan.js\":\"6712f5c747c0afb7\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/data-integrity/index.js\":\"fb50bb5eb2c13da1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/data-integrity/propertyChildrenChecks.js\":\"3a1d81524eab7c5d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/data-integrity/referencesMirror.js\":\"500d50f9f675b139\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/data-integrity/rowJson.js\":\"828325bcceb302ec\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/data-integrity/schedule.js\":\"5a0e6d78e8fb23ba\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/data-integrity/store.js\":\"b3f502ead0cfe4e6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-maintenance/action.js\":\"e9d783fd61b36959\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-maintenance/index.js\":\"80cc908b44f73c5b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-maintenance/plugin.js\":\"b6225bed53be3085\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"44af0d2cd365b791\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-mirror/actions.js\":\"06aae252b5595983\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-mirror/changeMarker.js\":\"cca0d0d675d0328e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-mirror/diagnostics.js\":\"2e6cbedcb3b87802\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-mirror/fileSystemAccess.js\":\"d3b529295c20cc6a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-mirror/filenames.js\":\"2083e69579248627\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-mirror/index.js\":\"8eac4529ee22bd7c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-mirror/mirror.js\":\"33c3e85376eee58a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-mirror/runLock.js\":\"f1595b5498050aa1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-mirror/runtimeHealth.js\":\"27e1d9c4a6cecfbb\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-mirror/schedule.js\":\"8c6badf25dfed714\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-mirror/store.js\":\"43f54e7585684aab\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/default-themes/index.js\":\"9764c94514fdcde3\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/default-themes/themes.js\":\"cd734023a4fe0105\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/diagnostics/facet.js\":\"9ec813aec481ecc2\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/diagnostics/useDiagnostics.js\":\"6d8b1ca2c78979be\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extension-prompts/dismissals.js\":\"11e3cc4e87c3c3b8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extension-prompts/index.js\":\"d274a091dfd1c99f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extension-prompts/status.js\":\"b4d29dc52279a6ae\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extension-prompts/store.js\":\"93bf65ac44e6e676\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"3174278da9f2e612\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extensions-settings/ExtensionsSettings.js\":\"54e0d3694addba01\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extensions-settings/actions.js\":\"a16a501508b80937\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extensions-settings/config.js\":\"16d1ca910c0e13dd\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extensions-settings/dataExtension.js\":\"1852fec88efa97a3\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extensions-settings/effect.js\":\"4f2e97bd50e3dee5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extensions-settings/index.js\":\"8f73b9ba48559276\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extensions-settings/propertyEditorOverride.js\":\"f66193a7b57253b5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extensions-settings/useToggleTree.js\":\"9e132b329c9eac25\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extract-type/ExtractTypeDialog.js\":\"229f7484de165d6d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"fdedb84aef36854a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extract-type/PropertyShapePicker.js\":\"7325d3693063534b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extract-type/action.js\":\"3d3fb0d65606da42\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extract-type/index.js\":\"00ae50d2da81a25c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/find-replace/FindReplaceDialog.js\":\"f4c7d4b3c9e6fdc1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/find-replace/HeaderItem.js\":\"2c498fedf557cec6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/find-replace/dataExtension.js\":\"97f3c67055ee7d38\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/find-replace/index.js\":\"67a1047fcd2fa5f6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/find-replace/search.js\":\"ad81f41e4b8021a4\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/find-replace/toggleStore.js\":\"511c0a908cfbd439\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/LocationPropertyEditor.js\":\"41f61d370736b251\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/MapView.js\":\"6ab115305ba38b4e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/blockTypes.js\":\"55e3e1fed0558203\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/codeMirrorExtensions.js\":\"eb9fed062c61ea8e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/createOrFindPlace.js\":\"4004088fb4c89ab6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/currentLocation.js\":\"764cb0076941d33d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/dataExtension.js\":\"51b352994e329917\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/geoContentDecorator.js\":\"822c8080b8292639\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/googlePlacesClient.js\":\"e8a3807bd64ff734\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/index.js\":\"850580b24a84b6f7\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/locationsPage.js\":\"2c4e1ed9ffc0c25a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/mapViewport.js\":\"601d1bc0a013348a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/pickCurrentLocation.js\":\"c5b622c468d4314d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/placeAutocomplete.js\":\"68cf26e21b3a2fde\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/placeNameCollision.js\":\"b2b78f68456dac84\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/properties.js\":\"98ddc5f84088ddd5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/propertyEditorOverrides.js\":\"5d4038005e80d349\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/query.js\":\"b7eb36c6ea92b010\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/usePlaceSearch.js\":\"91017001c0513524\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"46de4614a407715c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"eff8b9cd172328e4\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"5c5b43849437b354\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/grouped-backlinks/config.js\":\"91ce1be68aab6bd4\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/grouped-backlinks/dataExtension.js\":\"21d925b402ca974c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/grouped-backlinks/facet.js\":\"5f5ec94c83782a15\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/grouped-backlinks/grouping.js\":\"18c715c8a222b67d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/grouped-backlinks/index.js\":\"c97514ae4386a7ad\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"8422bf7b088caa41\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/grouped-backlinks/query.js\":\"cd929e47f78186d0\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/grouped-backlinks/resolveConfig.js\":\"1971cc08953b8bdb\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"a1b8846881852eee\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"0622cd216144facc\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/html-document/HtmlDocumentContent.js\":\"01ec290ac8b55213\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/html-document/HtmlFrame.js\":\"370e86fc7039428c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/html-document/actions.js\":\"8405a496e59951d9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/html-document/blockType.js\":\"1b6e4a1662d1fb84\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/html-document/confirmRunScripts.js\":\"f8035a56b5098443\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/html-document/dataExtension.js\":\"b874674b446a91a8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/html-document/frameAnnotations.js\":\"78c75500ca68f4e5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/html-document/frameDocument.js\":\"633213318153c360\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/html-document/frameTheme.js\":\"f8f745028d42ec6a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/html-document/index.js\":\"2acadda2065eb146\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/html-document/scriptConsent.js\":\"78fe839704ecd0b6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/html-document/sourceMap.js\":\"ef91e06a44217203\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/html-document/useDocumentScripts.js\":\"4aae5e945e151d96\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/interaction-metrics/index.js\":\"2354fef54c80cbc1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/interaction-metrics/record.js\":\"fecfc6dc846910fa\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/interaction-metrics/recordStore.js\":\"76684258fd0ef731\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/interaction-metrics/responsiveness.js\":\"a5d94eddf9069b14\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/interaction-metrics/schedule.js\":\"965e8707d03d14f6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/interaction-metrics/sessionContext.js\":\"3569f30f682fb74a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"393b2a9463b1efee\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"f8d652eca90a7cc7\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/keybindings-settings/actions.js\":\"4714841c8c4334e5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/keybindings-settings/config.js\":\"797a3cbb8881400b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/keybindings-settings/dataExtension.js\":\"62dc693e51881f45\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/keybindings-settings/effect.js\":\"f76df508fa2b416e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/keybindings-settings/index.js\":\"539df9c705546efe\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/keybindings-settings/keyCapture.js\":\"d22bef7914b597bf\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/keybindings-settings/overrideStore.js\":\"1222b85ee5cb52ec\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"72324d30ee594d3d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/left-sidebar/HeaderItem.js\":\"d94cef94e0cd82b5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/left-sidebar/LeftSidebar.js\":\"4ec8c7f809b96637\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/left-sidebar/actions.js\":\"82fdd46f5da63377\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/left-sidebar/facet.js\":\"ad758261f0077f82\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/left-sidebar/index.js\":\"f5e3cf694c5a6959\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/left-sidebar/shortcuts.js\":\"535a42b5d83a3244\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/left-sidebar/toggleStore.js\":\"4f451621efeb0ac1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/merge-blocks/MergePicker.js\":\"50b694d59a2875e8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/merge-blocks/index.js\":\"7b4e67fe09947457\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/merge-blocks/mergeAction.js\":\"cbd2639837ab1cfa\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/merge-blocks/strategy.js\":\"268203c7b9ccd63d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/mobile-bottom-nav/Button.js\":\"ccd5e9c58dd65a61\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"9c95334a492df63f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/mobile-bottom-nav/defaultItems.js\":\"676f3d34def8034a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/mobile-bottom-nav/facet.js\":\"6ac451a48121ccb3\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/mobile-bottom-nav/index.js\":\"452b7ab19bd13864\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"439f09c05e09bbdd\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/mobile-keyboard-toolbar/actions.js\":\"39ab67cd32c99797\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"505b55b20a54704a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/mobile-keyboard-toolbar/facet.js\":\"1df521762e30342c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/mobile-keyboard-toolbar/index.js\":\"568978da6ddbc02b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/move-blocks/MoveDestinationPicker.js\":\"a470a35f742b7666\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/move-blocks/blockSubtreeMembership.js\":\"521ddef09e0f7b6b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/move-blocks/contextMenuItem.js\":\"4b8c377d5ad0695c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/move-blocks/index.js\":\"0a4e2dc9f3630751\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/move-blocks/moveAction.js\":\"b171ebc5a116c79d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/move-blocks/moveBlocks.js\":\"96a22a3e2d13621d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/move-blocks/selectionAfterMove.js\":\"5b9037cf045c068e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/onboarding/TutorialBanner.js\":\"304adad1456a6419\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/onboarding/action.js\":\"a5638edd839ae6f2\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/onboarding/bannerDismissal.js\":\"db84b725dd034498\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/onboarding/documents/cheatSheet.js\":\"ead5f303b477844c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/onboarding/index.js\":\"42818ac046529fa6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/onboarding/keys.js\":\"c3603531ca91c87e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/onboarding/landing.js\":\"cd2066b0df802a43\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/onboarding/outline.js\":\"2ec185be8d13ad65\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/onboarding/seed.js\":\"42da1ec8ce0eaa6d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/perf-monitor/PerfTrendDialog.js\":\"6d8e75b2718251b8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/perf-monitor/analyze.js\":\"d3ad715ef07c7c75\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/perf-monitor/diagnosticsSource.js\":\"1930bdd4de407cba\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/perf-monitor/index.js\":\"1aa54a456d4d52ec\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/perf-monitor/load.js\":\"dd9866a94c7d7109\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/perf-monitor/monitorRun.js\":\"52bfa2d36d71084b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/perf-monitor/schedule.js\":\"e6ee6e083f3112ed\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/perf-monitor/series.js\":\"69270cdfb6ed9032\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/perf-monitor/store.js\":\"e3c904821642df5e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/perf-monitor/trendAction.js\":\"0fb559ae5221bb75\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/perf-monitor/verdict.js\":\"ef1757218cfc5a51\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/plain-outliner/clickToEditAction.js\":\"0c131d13f9efe058\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/plain-outliner/index.js\":\"15a70b23c586c9ac\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/plain-outliner/interactions.js\":\"cedef3cda43efc2b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"dde6213fd34bd22f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/properties-migration/MigrationGate.js\":\"037f452104b83c53\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/properties-migration/MigrationGateDialog.js\":\"971cf470f02260f5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/properties-migration/action.js\":\"3c85733438b1fc3c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/properties-migration/index.js\":\"c65963a784a369bf\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/properties-migration/localRunMessage.js\":\"a0ae9e5de15503eb\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/properties-migration/plugin.js\":\"f733650bbfe5cb75\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/properties-migration/progressReport.js\":\"e7807578b60c89ad\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/properties-migration/sweepProgress.js\":\"fcaddee593398252\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/property-rows/FieldRowRenderer.js\":\"cc5db2aa6ddeb0ec\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/property-rows/ValueRowRenderer.js\":\"45e37a139952ebb4\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/property-rows/actions.js\":\"ec3b2460e7d2f046\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/property-rows/autocomplete.js\":\"1f149e63d0a64ee5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/property-rows/fieldRow.js\":\"9666afa6e46fa787\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/property-rows/index.js\":\"4389572052a216e9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/property-rows/referenceWarning.js\":\"451ffcf1efad612e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/property-rows/valueAutocomplete.js\":\"9247986909180671\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/property-rows/valueSchema.js\":\"fadae3da4b4a0db0\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/quick-find/HeaderItem.js\":\"d4953e45dbf12fa6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/quick-find/QuickFind.js\":\"a9a7722e75649cae\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/quick-find/index.js\":\"49bbc3de3b0b7361\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/quick-find/recents.js\":\"4c5aa1ce99989bfc\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/quick-find/resultItems.js\":\"f928f74e6f35a51c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/quick-find/selection.js\":\"ffa0ca23d5b7cb52\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/quick-find/toggleStore.js\":\"0e1dd6d8a6b6da15\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/recents/HeaderItem.js\":\"809b42854239ec9b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/recents/RecentsPageBlockRenderer.js\":\"44d0df85c241cde7\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/recents/grouping.js\":\"51f81b803526588c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/recents/index.js\":\"20c18e2b1ec0e741\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/recents/target.js\":\"7bb027e83cbb96b3\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/codeMirrorExtensions.js\":\"0351d960712c7d1a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/contentPrefill.js\":\"aea734c6460d6e53\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/dataExtension.js\":\"cf0ecd364a95f512\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/index.js\":\"b56d9e9f54e946a9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"5f0b63e326e50fa1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/invalidation.js\":\"b59ed1df4995c90a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/localSchema.js\":\"798bb1e74feb3f1a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/markdown/blockrefs/index.js\":\"6433c98499108d48\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"d4adc8fe7d330df3\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/markdown/index.js\":\"088519bb66913a6c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/markdown/referenceNode.js\":\"11e05e7458e8ef63\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/markdown/remark-reference-occurrences.js\":\"a28ac679b0530ff0\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"b408416e34d957b9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/markdown/wikilinks/index.js\":\"eaf6f8b2d8ec93bf\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"07e09da0ce7e6b6c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"e86b6877e8c5e062\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/mergeRetargetProcessor.js\":\"472ca67d46ebcb1b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/parseFence.js\":\"f5b5ec8df68425a6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/referenceParser.js\":\"74f58b195312e30e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/referenceProjection.js\":\"04025859b19ac20c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/referencesProcessor.js\":\"b24b5ef5bdd2b752\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/renameProcessor.js\":\"aa2b11965bae363e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/spanReplacement.js\":\"d310ea85064d7b58\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/rich-paste/htmlToOutline.js\":\"39c8a059a4c47095\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/rich-paste/index.js\":\"c6d4491eee897c70\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/rich-paste/normalizeClipboardDom.js\":\"fce78e8c01dbce9e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/rich-paste/pasteDecision.js\":\"471326e3644b534e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/action.js\":\"29f26602b1eed49b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/blockIds.js\":\"2882f54359a0b5f6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/content.js\":\"bbd47fecdc92a56b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/effect.js\":\"620aff4262fdba11\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/ids.js\":\"80573271b49a7c4d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/import.js\":\"25eb8950189cfabd\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/index.js\":\"b1fa022b339ccf85\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/plan.js\":\"f5824c5b8f356994\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/plugin.js\":\"aec6d839b500ecb5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/promotion.js\":\"a14e8efaa8f3b351\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/properties.js\":\"52cd5e3bba40d809\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/references.js\":\"4e9183c44eec0466\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/report.js\":\"e5427b2c28df4c57\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/roamMemo.js\":\"a7be4ab9869dc005\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/runtime.js\":\"31ba52c2936fa79b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/schemaReconciliation.js\":\"e815d79133a62c59\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/srsMarkers.js\":\"13af6aaa75ff521b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/todo.js\":\"665f416a48224a5b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/typeCandidates.js\":\"304e20db11f28141\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/types.js\":\"dc9bd5f73e09f1c4\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/search-health/index.js\":\"8d69e758c72bba19\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/search-health/store.js\":\"658caaca2e418181\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/shortcut-help/HeaderItem.js\":\"434fef08556570d3\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"b829422b92c5aaa6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/shortcut-help/index.js\":\"339970734892757d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/shortcut-help/model.js\":\"db1c209db97f133c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/shortcut-help/toggleStore.js\":\"45fdc37c5bc99070\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/shortcut-help/useKeyInspector.js\":\"891f8fb58e119e22\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"6514722b4610f475\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/spatial-navigation/ShellDecorator.js\":\"09fac9b9779a7614\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/spatial-navigation/actions.js\":\"9d634a59c2bc6792\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/spatial-navigation/exclusionsFacet.js\":\"d733fc6141a3cb43\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/spatial-navigation/index.js\":\"5ddf6d5e6d19dbbe\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/spatial-navigation/shell.js\":\"6cc431879bb9e853\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/spatial-navigation/surface.js\":\"f34a5cf5b126c884\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/spatial-navigation/walker.js\":\"41c274ba6ca1a860\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-rescheduling/RescheduleToast.js\":\"a6503fdc9eb670f1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-rescheduling/dataExtension.js\":\"4d61a2eeadcc2795\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-rescheduling/index.js\":\"e765cefc596ff22b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-rescheduling/indicator.js\":\"cb58e7b6cd0f434a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-rescheduling/moveSrsState.js\":\"de2261284fff2c7d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"46a4ef10538a952f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-rescheduling/scheduler.js\":\"775e63452ac32415\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-rescheduling/schema.js\":\"8957ee971735394f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"e28298f81d2f26b7\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-rescheduling/srsClipboard.js\":\"5fb22b59e05ab633\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"07bb1b50f7260fa4\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/DailyNoteReviewHint.js\":\"d7e9866c6d7e8b66\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/DeckPicker.js\":\"927fcd46dfbe9191\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/ReviewControls.js\":\"ee8c9f47eb8b24a4\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/ReviewDeckRenderer.js\":\"897b1404d272dd6a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/ReviewSession.js\":\"5eb532181dc9a97e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/actions.js\":\"b735c65c702f1d04\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/archive.js\":\"d84d10df96811d90\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/dataExtension.js\":\"2324c4b11624b48d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/deck.js\":\"a7654ec52c69fd3a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/dueQuery.js\":\"3537c39c4ccda572\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/gradeDecision.js\":\"cf34a8709bec2f3e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/index.js\":\"1d5c4a7aeb0d7b47\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/keyHints.js\":\"3dfa011f4bf27880\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/reviewCardLayout.js\":\"12d27525837424de\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/reviewProgress.js\":\"6eda745b3d4a1d3e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/schema.js\":\"d4de5b25c8904cd5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/useDueCards.js\":\"f96cd697ad7c4eb6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/startup-metrics/index.js\":\"fc9dd8c694625bca\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/startup-metrics/record.js\":\"17dfb6216f7140f5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/storage-persistence/index.js\":\"de7ab42adc4c4bba\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/storage-persistence/persistenceStatus.js\":\"567a303a003aac56\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/storage-persistence/requestAction.js\":\"32462482afe35acd\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/supertags/TypeChipsDecorator.js\":\"6932b122f8ec69eb\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/supertags/codeMirrorExtensions.js\":\"00284efa3134a437\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/supertags/index.js\":\"a3322782db89dc29\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/supertags/typeAutocomplete.js\":\"a92ff5b6cff2e665\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"cbaf38b966c9be4f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/swipe-quick-actions/actions.js\":\"8f222c6e3ff84d32\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/swipe-quick-actions/anchor.js\":\"d68434f4a9c5849a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/swipe-quick-actions/events.js\":\"c920974be64b75a1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/swipe-quick-actions/gestureActions.js\":\"1d7fcb52a79855b9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/swipe-quick-actions/index.js\":\"349549acbb27f46c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"526d9f960003822f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/sync-metrics/collect.js\":\"e396a2ac1318d551\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/sync-metrics/index.js\":\"4ee0f2d82803b334\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/sync-metrics/record.js\":\"6eb3d6e6587de452\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/system-status/RejectionDialog.js\":\"2ad5de24ae804076\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/system-status/SystemStatusHeaderItem.js\":\"dd16ab7bf597bf48\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/system-status/index.js\":\"c91661f284810974\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/system-status/model.js\":\"58f75d9334f7fd89\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/system-status/queueCounts.js\":\"fe6e80a61849c044\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/system-status/rejectedHelpers.js\":\"02f648043f6ebb51\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/system-status/rematerializeAction.js\":\"9a469275e318488c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/system-status/useHysteresis.js\":\"e0b6e06f2914f2b5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/ColumnHeaders.js\":\"7292553033be83b8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/QueryUi.js\":\"a3deeb2dd774b325\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/TableLayout.js\":\"16f8bb5e560bd33b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/actions.js\":\"1389d5d14a1a5323\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/cellEdits.js\":\"2331f1f23f3e6093\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/childrenViews.js\":\"ffc881f7587d4063\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/columns.js\":\"54292e35deff3187\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/controller.js\":\"f2831c349a62781f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/convert.js\":\"dbe0bed1a7d205b7\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/dataExtension.js\":\"00716661d2d4ace6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/index.js\":\"62f75d27f6a65e43\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/keys.js\":\"01f6b96a79fb49ba\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/model.js\":\"a675a46343ac345b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/query/QueryText.js\":\"e07d9de723b1bb2c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/query/backfill.js\":\"152677843a3e570b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/query/completion.js\":\"be378341e70dde3b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/query/format.js\":\"b96c7ba37196237e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/query/parse.js\":\"0821d942a375eb37\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/query/queryValue.js\":\"1828f01c33f2da31\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/query/registrations.js\":\"4827f77ef948ae0c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/query/source.js\":\"f16f16c58406be17\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/registry.js\":\"6bc5a1c31f02e566\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/rowGutter.js\":\"8abc74384f5a4e1a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/rowVerbs.js\":\"b28e3d682cbb45a8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/schema.js\":\"487e56ebb3b920d8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/sort.js\":\"cbc416494a5b04d2\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/theme-toggle/effect.js\":\"cbfa2eb36fb92bb4\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/theme-toggle/index.js\":\"120ca5be0e824a42\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/theme-toggle/theme.js\":\"386c856753f21b0c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/todo/actions.js\":\"0866687601cfea81\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/todo/dataExtension.js\":\"d838f03a3875509b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/todo/index.js\":\"f2c01703cce5107d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/todo/schema.js\":\"c77e56f297cfc288\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/touch-selection/TouchSelectionLayer.js\":\"ca502241cce630ed\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/touch-selection/actions.js\":\"34563898f7e24ed8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/touch-selection/defaultItems.js\":\"be4918a63ed89956\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/touch-selection/facet.js\":\"a0b2378e283d214b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/touch-selection/holdRecognizer.js\":\"2cf6fdf4c70f88bb\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/touch-selection/index.js\":\"630a8f50197dbcb3\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/update-indicator/UpdateIndicator.js\":\"9568fcd739f7c849\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/update-indicator/index.js\":\"fdd71c322ab59db7\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/update-indicator/loadTimes.js\":\"8fc29357006508f2\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/video-player/VideoNotesRenderer.js\":\"51eb0bd9c490f0d9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/video-player/VideoPlayerRenderer.js\":\"e5dbb782e47519a2\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/video-player/VideoTimeStamp.js\":\"dfb1e46f66e93e63\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/video-player/actions.js\":\"777143cc44f8e4a5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/video-player/index.js\":\"440713c5615c4337\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/video-player/markdown.js\":\"e26027a148b50a8a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/video-player/notes.js\":\"98969a6397b9b497\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/video-player/registry.js\":\"d7ede49aa804f10a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/video-player/remark-timestamps.js\":\"1855eb111f544a14\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/video-player/view.js\":\"fa13491555941bc2\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/vim-link-hints/LinkHints.js\":\"03afdbff0485c2f0\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/vim-link-hints/index.js\":\"fbda2583d846f46d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/vim-link-hints/model.js\":\"baeb9e94d614dc41\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/vim-link-hints/settings.js\":\"c9083ca5e0763058\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/vim-normal-mode/actions.js\":\"7602d6e5462a9dcd\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/vim-normal-mode/index.js\":\"2c005e12935182ef\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/vim-normal-mode/interactions.js\":\"2a5b14089a36daae\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/workspace-header/index.js\":\"211a9740eeefd164\",\"/knowledge-medium/pr-preview/pr-1964/src/registerServiceWorker.js\":\"29ac220efbd81c9f\",\"/knowledge-medium/pr-preview/pr-1964/src/requestPersistentStorage.js\":\"7e8194295007c1c8\",\"/knowledge-medium/pr-preview/pr-1964/src/services/authRequestDeadline.js\":\"0de1ce90b52a2b7d\",\"/knowledge-medium/pr-preview/pr-1964/src/services/authStorage.js\":\"e29a904f09719667\",\"/knowledge-medium/pr-preview/pr-1964/src/services/powersync.js\":\"2cd8a8d40bfa2903\",\"/knowledge-medium/pr-preview/pr-1964/src/services/supabase.js\":\"ff91f03d98314071\",\"/knowledge-medium/pr-preview/pr-1964/src/services/uploadErrorClassifier.js\":\"62c2909855f667cb\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/ActiveContexts.js\":\"710bb6313a045df0\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/HotkeyReconciler.js\":\"af3334e922e1676b\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/WipeLocalDataDialog.js\":\"01722617e897692c\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/actionDispatch.js\":\"09d431df229d1933\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/actionKeyHints.js\":\"03cd3011d0480a0b\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/actionRefItems.js\":\"95df894fb66dda0f\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/applyKeybindingOverrides.js\":\"e33b585c16e1f3f0\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/blockActions.js\":\"8e62094ec9c6258f\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/blockMergeGesture.js\":\"bbe9ba1e8013b7b0\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/canonicalizeChord.js\":\"c35554409ee5f664\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/defaultContexts.js\":\"a1818c4823ccf111\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/defaultShortcuts.js\":\"e31d28ceaad9db09\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/effectiveActions.js\":\"c7fc00866fb5f116\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/formatChord.js\":\"bc99d211ef51b59f\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/gestureAction.js\":\"aa7601d24e961b6c\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/gestureBinding.js\":\"20f30861d657912d\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/holdRegistry.js\":\"bd3af498c3f67ce9\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/keybindingConflicts.js\":\"c1ae3a12efad50c4\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/keybindingOverrides.js\":\"475405c581e4948f\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/pointerAction.js\":\"023c37527cb840e3\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/resolve.js\":\"c98bbc2a59a42b77\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/runAction.js\":\"fab3b2dfeba36ba8\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/sequenceMatcher.js\":\"328b9b1160919ad7\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/types.js\":\"aa8dedb4630be343\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/useActionContext.js\":\"9c1847185e54df21\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/useActionDiscovery.js\":\"8eed76bc7dd77f1e\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/utils.js\":\"8530e297ca60b01f\",\"/knowledge-medium/pr-preview/pr-1964/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1964/src/sw/bootStore.js\":\"9446e5c7bee1d800\",\"/knowledge-medium/pr-preview/pr-1964/src/sw/previewDatabases.js\":\"07cdfd99ab56d81c\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/byteTransform.js\":\"85b3d05fc6c86c40\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/attachmentCleaner.js\":\"ce208ec100a451c6\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/bundle/attachmentParts.js\":\"f3646300b0dbdb3b\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/bundle/bundleParts.js\":\"a028ef675fb2df0a\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/bundle/bundleRecord.js\":\"cb75c8d100b3ce26\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/bundle/manifest.js\":\"8b2a0f11c8fd9a65\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/bundle/takeBundle.js\":\"54787dbc373a2f77\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/bundle/verifyBundle.js\":\"0d81d2807afdeeb8\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/cleaningStage.js\":\"558032c8f63f86fc\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/conversionKey.js\":\"fec9b4101399074d\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/conversionServer.js\":\"4ad7b8b5f8232d95\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/flip.js\":\"3a5dc70a55676b81\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/flipAttempts.js\":\"76f7e27ba89e6ce9\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/pages.js\":\"8360cab49a37877f\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/preflight.js\":\"b9b23e86e97c686b\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/reseal.js\":\"97c41fddeb8971b5\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/runConversion.js\":\"16cea3212d815cf0\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/runLock.js\":\"5742c1bbf27f35c8\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/sealing.js\":\"12724cdeab4cd6a3\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/sealingStage.js\":\"79b1c33a6bbc04a4\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/stage.js\":\"c9d6e3014eec7652\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/verifyReseal.js\":\"6ee593d35adc3463\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/crypto/aad.js\":\"73813e6f43dbf0cf\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/crypto/aead.js\":\"67328e22d7ecbe75\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/crypto/base32.js\":\"1562a12ff3804a68\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/crypto/base64url.js\":\"17b21c90aa19361f\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/crypto/binaryEnvelope.js\":\"e5e47e54a97c3c5c\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/crypto/byteAead.js\":\"1766d81179d941a6\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/crypto/canary.js\":\"c5414d7ebc7f8d30\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/crypto/contentHash.js\":\"baa8bdd2e0c67850\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/crypto/contentKey.js\":\"2ec7bc1e277e74b3\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/crypto/derivedIdNamespace.js\":\"b9af855c7176acd1\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/crypto/envelope.js\":\"da98c30e2737ac94\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/crypto/hex.js\":\"943414976745f9d2\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/crypto/sha256Hex.js\":\"384bd91145041fc8\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/crypto/workspaceKey.js\":\"a4181cc00c898b99\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/keys/conversionState.js\":\"1a883621cba4f49e\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/keys/flows/createEncryptedWorkspace.js\":\"5ff3e2171885a545\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/keys/flows/pastedKey.js\":\"cc90d48ebfdf169e\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"436ab2f4dc02371d\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/keys/flows/upgradeWorkspacePin.js\":\"5f6272b45923a8a3\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/keys/keyStore.js\":\"41169ff76f0d4f37\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/keys/mintWorkspaceKey.js\":\"a4a88411df32c7c1\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/keys/modePin.js\":\"02c8cbd54d423a65\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/keys/openWorkspaceKeys.js\":\"38fe6bf99b1d7e94\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/keys/resolveWorkspaceEntry.js\":\"249f232c5b5cab22\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/keys/resolver.js\":\"98677fea7832188f\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/keys/workspaceAccess.js\":\"0918c2ddc08322b1\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/transform.js\":\"e42e84b868c09d11\",\"/knowledge-medium/pr-preview/pr-1964/src/themeBootDefaults.js\":\"fda30a20179b9adf\",\"/knowledge-medium/pr-preview/pr-1964/src/types.js\":\"63e099c30d24b77a\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/ClientLocalSettings.js\":\"a67ccd10bd13f913\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/abortableSleep.js\":\"2e6d378798513aa0\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/array.js\":\"2f5f6b0dcbd6fd3b\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/backlinkAutocomplete.js\":\"b3cc91ace39592e0\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/blockCrumbs.js\":\"fde249ac6f9db872\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/blockrefAutocomplete.js\":\"548632f09628f40a\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/cadencedIdleJob.js\":\"7c231d9a24db72b8\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/callbackSet.js\":\"3a81b6d105664624\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/clientId.js\":\"32e96fa7d13dcc16\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/codemirror.js\":\"e4a254902f55fc81\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/codemirrorCompletion.js\":\"6a89ee6655cb17f1\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/copy.js\":\"0b40fd5a7c2efb78\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/dailyPage.js\":\"510a59ab3b7b1c74\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/dbForensics.js\":\"30c561c265a49f29\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/dbForensicsHooks.js\":\"50fe2ef7e20cacc5\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/deleteBlockThroughUi.js\":\"55b6cdaf2c24356c\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/dialogs.js\":\"e7bf26101432fef6\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/dom.js\":\"7742e306fefad75f\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/downloadBlob.js\":\"242cf0bf5f952b90\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/drawnWalk.js\":\"1df908206ff207b3\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/exportSqliteDb.js\":\"2b012c88e2204b0d\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/fileSystemAccess.js\":\"d8ae1bc1ff63f826\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/flipSlide.js\":\"ec10b4ffe4c9aed8\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/fnv1a.js\":\"89b06ffb65b03d8e\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/formatBytes.js\":\"4ee4736e5d7b0be7\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/fuzzyRank.js\":\"2133c4fbd1e10420\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/idbKeyedStore.js\":\"451fc285c653faac\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/idleCallbackPolyfill.js\":\"8816cdc622b9387b\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/keyboardAwareScroll.js\":\"53f1a6f5d6d088d7\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/keyboardViewport.js\":\"10e7618379b04431\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/lastWorkspace.js\":\"18eab650b9d11ec4\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/layoutColumns.js\":\"ac02ed0f74b33a6c\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/layoutSessionDom.js\":\"85721bc16941a99f\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/layoutSessionId.js\":\"102af43529e03759\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/linkClickGestures.js\":\"6aa4e995851c0ae5\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/linkTargetAutocomplete.js\":\"333356d253e82f79\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/localDbCorruption.js\":\"a49bd590e941dd6a\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/localDbRecovery.js\":\"3a9d5b40df4ff0ce\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/markdownParser.js\":\"98bc1c8a183d8af0\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/memoize.js\":\"26c999f3f75805fd\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/nameFieldCommit.js\":\"9af71e3b91f68d91\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/nameList.js\":\"8de2ecb69504355d\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/navigation.js\":\"a8fc5201d03ed950\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/omnilinerNamespace.js\":\"0637753a9473dd76\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/opfsPageScan.js\":\"94ea9486b2c4f47f\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/panelClearance.js\":\"67320428746fdd4c\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/panelHistory.js\":\"8a14f4a5c723d707\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/panelLanes.js\":\"e03549650375d134\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/panelLayoutProjection.js\":\"ada8413b7bd662df\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/panelScrollAnchor.js\":\"378830d970c8c42e\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/panelUrlFlags.js\":\"1436f5b78cf42d12\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/platform.js\":\"27d375cbd9dcde92\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/pluralize.js\":\"f1232f9dab83c152\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/propertyCreation.js\":\"a97da3f9de3d0bec\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/propertyNavigation.js\":\"9786a372600dc692\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/propertyValueContext.js\":\"25a135e9cafdcf23\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/react.js\":\"762c286969d1d340\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/relativeDate.js\":\"d9db0745c2637726\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/relativeTime.js\":\"bd39cc2b08aec5c9\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/renderScope.js\":\"ca7cd6fbc1d6000b\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/resolvedThenable.js\":\"984a1a1c8f03059c\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/routing.js\":\"d03289dd3e02cec3\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/safeMode.js\":\"6613f293e65deac6\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/scheduleIdle.js\":\"0558f8cbf38c9060\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/screenWakeLock.js\":\"c079617fd910bc29\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/selection.js\":\"680bd1d9ddca09f1\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/softKeyboardGrab.js\":\"6d3b9c05f5ff6a26\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/startupTimeline.js\":\"0013f99be61e982c\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/state.js\":\"d05f66b7f5c261ea\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/string.js\":\"c9b03cec65db1f58\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/surfaceZoom.js\":\"fa651bab069d0b9f\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/time.js\":\"c9ae4771fa155ffe\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/toast.js\":\"8d70b40aba901bbc\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/toggleStore.js\":\"f3b21a7d6353630c\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/untilStopped.js\":\"2bfb1dbbf57ebe83\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/userActivity.js\":\"790ed15d9b19ff46\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/viewTransition.js\":\"4f772060781f411c\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/viewport.js\":\"5ad1db7c66b6ba7b\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/webLock.js\":\"5e952571c1ba3d32\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/workspaceRecovery.js\":\"bbacf50f8a36bd34\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/workspaceSnapshotStore.js\":\"ab7b341e0c24ef26\",\"/knowledge-medium/pr-preview/pr-1964/src/vendor/react-compiler-runtime.js\":\"ff86619c9856c2f2\",\"/knowledge-medium/pr-preview/pr-1964/src/vendor/react-dom-client.js\":\"c5d8d13d377fb4d4\",\"/knowledge-medium/pr-preview/pr-1964/src/vendor/react-dom-server-edge.js\":\"aa377974132dd930\",\"/knowledge-medium/pr-preview/pr-1964/src/vendor/react-dom-server.js\":\"77d9c80c7abeee6b\",\"/knowledge-medium/pr-preview/pr-1964/src/vendor/react-dom-static-edge.js\":\"b20f9a20444e46bb\",\"/knowledge-medium/pr-preview/pr-1964/src/vendor/react-dom-static.js\":\"98e14f854b2e933f\",\"/knowledge-medium/pr-preview/pr-1964/src/vendor/react-dom-test-utils.js\":\"2f2eb9d963f4e5fb\",\"/knowledge-medium/pr-preview/pr-1964/src/vendor/react-dom.js\":\"c7b6dcb2679432dd\",\"/knowledge-medium/pr-preview/pr-1964/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1964/src/vendor/react-jsx-runtime.js\":\"4f8f87dbd61ae5cd\",\"/knowledge-medium/pr-preview/pr-1964/src/vendor/react.js\":\"f02a22cd7f2a4ea4\",\"/knowledge-medium/pr-preview/pr-1964/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1964/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1964/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

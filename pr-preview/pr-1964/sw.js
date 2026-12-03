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
		buildId: "99790a073dfc-23745279",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1964/\":\"53b0847858bf65e2\",\"/knowledge-medium/pr-preview/pr-1964/index.html\":\"53b0847858bf65e2\",\"/knowledge-medium/pr-preview/pr-1964/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1964/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1964/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1964/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1964/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1964/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1964/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1964/assets/FacadeVFS-BT8xv8cp.js\":\"637ba4fa7aee8c27\",\"/knowledge-medium/pr-preview/pr-1964/assets/OPFSCoopSyncVFS-BcXaW5Ey.js\":\"17c77d3e97a8c014\",\"/knowledge-medium/pr-preview/pr-1964/assets/OPFSWriteAheadVFS-D99L8BUV.js\":\"155e53b90abb515b\",\"/knowledge-medium/pr-preview/pr-1964/assets/wa-sqlite-B8buZJOz.js\":\"7892af378488c56c\",\"/knowledge-medium/pr-preview/pr-1964/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1964/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1964/assets/wa-sqlite-async-BfhFMeM7.js\":\"d249ea86b1c319c3\",\"/knowledge-medium/pr-preview/pr-1964/assets/worker-DPfchMC5.js\":\"1892c19fdc5dc9cf\",\"/knowledge-medium/pr-preview/pr-1964/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1964/chunks/app-CzEbvQpX.js\":\"29ae707bb8c66757\",\"/knowledge-medium/pr-preview/pr-1964/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1964/index.js\":\"1400878dccc4e3cc\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1964/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1964/assets/AccessHandlePoolVFS-DOFVGlMV.js\":\"4676bf20b264b028\",\"/knowledge-medium/pr-preview/pr-1964/assets/IDBBatchAtomicVFS-e0I8qV8-.js\":\"2498f2d2894c64b5\",\"/knowledge-medium/pr-preview/pr-1964/assets/MemoryVFS-BzxRBzYM.js\":\"8f794e2167fc3819\",\"/knowledge-medium/pr-preview/pr-1964/assets/SimpleOpfsFileSystem-BsmrbcNo.js\":\"e15e3deb6ff2ba8a\",\"/knowledge-medium/pr-preview/pr-1964/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1964/assets/mc-wa-sqlite-DAVDsdkg.js\":\"198ba7d6822bc9e6\",\"/knowledge-medium/pr-preview/pr-1964/assets/mc-wa-sqlite-async-31TqYeHG.js\":\"51186f0a2633c0e4\",\"/knowledge-medium/pr-preview/pr-1964/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1964/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1964/chunks/AccessHandlePoolVFS-B9CFJGY6.js\":\"a521665961e63b25\",\"/knowledge-medium/pr-preview/pr-1964/chunks/FacadeVFS-DeVEzRwk.js\":\"9b53a6ab2d80ae4b\",\"/knowledge-medium/pr-preview/pr-1964/chunks/IDBBatchAtomicVFS-ersvCzxZ.js\":\"90a40c403f5fa013\",\"/knowledge-medium/pr-preview/pr-1964/chunks/MemoryVFS--UGsq9Qi.js\":\"db18a43413970841\",\"/knowledge-medium/pr-preview/pr-1964/chunks/OPFSCoopSyncVFS-DZbn28O2.js\":\"c6882bb5b16bbdc0\",\"/knowledge-medium/pr-preview/pr-1964/chunks/OPFSWriteAheadVFS-BmiyL7yT.js\":\"32eb963da85e78fb\",\"/knowledge-medium/pr-preview/pr-1964/chunks/Preview-meU-zJW-.js\":\"53500f667c29161d\",\"/knowledge-medium/pr-preview/pr-1964/chunks/SimpleOpfsFileSystem-D1pc_10a.js\":\"4c32ff9d1f839ee7\",\"/knowledge-medium/pr-preview/pr-1964/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1964/chunks/card-C08E9UYb.js\":\"893cd4925dadbc6c\",\"/knowledge-medium/pr-preview/pr-1964/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1964/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1964/chunks/dist-B-a8azDK.js\":\"f762db73691f56d5\",\"/knowledge-medium/pr-preview/pr-1964/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1964/chunks/freezeExtensionImports-DtGiDVFv.js\":\"4f2cca80f528bfad\",\"/knowledge-medium/pr-preview/pr-1964/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1964/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1964/chunks/mc-wa-sqlite-D_cx3W9r.js\":\"9d620236adb1dc58\",\"/knowledge-medium/pr-preview/pr-1964/chunks/mc-wa-sqlite-async-EkgiyA4V.js\":\"a21db89e498e42cf\",\"/knowledge-medium/pr-preview/pr-1964/chunks/react-31GtDVcu.js\":\"e9cafc36bc2461e1\",\"/knowledge-medium/pr-preview/pr-1964/chunks/react-CQwWGGvg.js\":\"251423e09f66bd0b\",\"/knowledge-medium/pr-preview/pr-1964/chunks/react-CbMyRk-U.js\":\"64ecec9e65cd5976\",\"/knowledge-medium/pr-preview/pr-1964/chunks/react-Cbm_d3Aq.js\":\"95f854c8b8b5f36e\",\"/knowledge-medium/pr-preview/pr-1964/chunks/react-D1Znd5jT.js\":\"164486c9486ffcd5\",\"/knowledge-medium/pr-preview/pr-1964/chunks/react-DfTa8OL8.js\":\"689b939d8b882a2a\",\"/knowledge-medium/pr-preview/pr-1964/chunks/react-DiDVczi6.js\":\"25353e517ff3ab43\",\"/knowledge-medium/pr-preview/pr-1964/chunks/react-dom-server-legacy.browser.production-B7J4hBEJ.js\":\"d9e18e1d56ff7c56\",\"/knowledge-medium/pr-preview/pr-1964/chunks/react-dom-server.browser.production-CVhwm0IS.js\":\"0996e91b1b359102\",\"/knowledge-medium/pr-preview/pr-1964/chunks/react-dom-server.edge.production-B6vuN5WN.js\":\"53922ad25ff3f65e\",\"/knowledge-medium/pr-preview/pr-1964/chunks/react-orC7SrlQ.js\":\"bc43a956d71a0136\",\"/knowledge-medium/pr-preview/pr-1964/chunks/server.browser-DWEtycFd.js\":\"185dd76b11fe89e1\",\"/knowledge-medium/pr-preview/pr-1964/chunks/textarea-CcQExuEy.js\":\"b53c1b6e82bd98e5\",\"/knowledge-medium/pr-preview/pr-1964/chunks/ui-B_1LbsRG.js\":\"49f8a8f21984e14a\",\"/knowledge-medium/pr-preview/pr-1964/chunks/wa-sqlite-BwbEacOj.js\":\"ac802546b9b3ba8c\",\"/knowledge-medium/pr-preview/pr-1964/chunks/wa-sqlite-async-B7YgFJ_b.js\":\"19f4ec51ed356eae\",\"/knowledge-medium/pr-preview/pr-1964/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1964/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1964/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1964/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1964/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1964/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1964/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1964/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1964/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1964/src/App.js\":\"597428176af9d7c8\",\"/knowledge-medium/pr-preview/pr-1964/src/appUpdate.js\":\"549b6211de691caa\",\"/knowledge-medium/pr-preview/pr-1964/src/appVersion.js\":\"167dc9df2bcecf7e\",\"/knowledge-medium/pr-preview/pr-1964/src/bootstrap/initialLayout.js\":\"988ae3b48476cbb0\",\"/knowledge-medium/pr-preview/pr-1964/src/bootstrap/openWorkspaceData.js\":\"6d2f28cfa9011901\",\"/knowledge-medium/pr-preview/pr-1964/src/bootstrap/resolveWorkspace.js\":\"c642a061de400e8f\",\"/knowledge-medium/pr-preview/pr-1964/src/bootstrap/workspaceBootstrap.js\":\"796bdc5ff42727f2\",\"/knowledge-medium/pr-preview/pr-1964/src/components/BlockComponent.js\":\"2c357e3231df75ca\",\"/knowledge-medium/pr-preview/pr-1964/src/components/BlockCrumbs.js\":\"1fea938b2bf01393\",\"/knowledge-medium/pr-preview/pr-1964/src/components/BlockEditor.js\":\"a0f75cd62d0d6d38\",\"/knowledge-medium/pr-preview/pr-1964/src/components/BlockLoadingPlaceholder.js\":\"ed07fecbfa9b0507\",\"/knowledge-medium/pr-preview/pr-1964/src/components/BlockProperties.js\":\"b39e11b9848e353e\",\"/knowledge-medium/pr-preview/pr-1964/src/components/BlockSearchPicker.js\":\"90ec8fc6ac22e3ce\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ConfirmBulkDeleteDialog.js\":\"a7bca031509c38f6\",\"/knowledge-medium/pr-preview/pr-1964/src/components/DividerHandle.js\":\"110fe2afd3b9a790\",\"/knowledge-medium/pr-preview/pr-1964/src/components/DraftEditor.js\":\"c039af5686fcc564\",\"/knowledge-medium/pr-preview/pr-1964/src/components/GutterPill.js\":\"baf6373af223d16c\",\"/knowledge-medium/pr-preview/pr-1964/src/components/Header.js\":\"6e6fb2b644ecbebf\",\"/knowledge-medium/pr-preview/pr-1964/src/components/LazyBlockComponent.js\":\"7c115c8f38adc886\",\"/knowledge-medium/pr-preview/pr-1964/src/components/Login.js\":\"54b8339d4b1cf296\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ZoomableSurface.js\":\"ec9222a2bc616f8c\",\"/knowledge-medium/pr-preview/pr-1964/src/components/editModeKeepalive.js\":\"39ef428a610abafe\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyDisplay/PropertyDisplayScope.js\":\"db47564c561c5f31\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"f79b87a8fceefc93\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyEditors/RefPropertyEditor.js\":\"ef669c0c070dff43\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyEditors/RefTargetTypePicker.js\":\"2b637873c63b21af\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyEditors/SelectPropertyEditor.js\":\"4661cfd674e8c143\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyEditors/TypesPropertyEditor.js\":\"a302171927f8f9f2\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyEditors/defaults.js\":\"0fcc615779de645b\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyEditors/kernelValuePresets.js\":\"e344f06a599d5ba0\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyEditors/selectablePresets.js\":\"a775201e3ea89282\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyEditors/typesPropertyUi.js\":\"c1f253f946304a6a\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyPanel/AddPropertyForm.js\":\"29c882af3e5d7cb9\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyPanel/PropertyPicker.js\":\"25ef525d74bf4f6a\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyPanel/PropertyRow.js\":\"10e31231058eb09a\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyPanel/Rows.js\":\"3e09bfd0de7290f9\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyPanel/actions.js\":\"de3d87b453b18efb\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyPanel/declarationOnly.js\":\"011bb5563f678628\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyPanel/layout.js\":\"4accd9eab2b38f17\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyPanel/model.js\":\"6470889c84ce303b\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyPanel/shapeUi.js\":\"f9204d6fce640b2b\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyPanel/shapes.js\":\"46b212a5ccd017b1\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyPanel/usePropertyEditingActivation.js\":\"6db48e2c1cfef24e\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyPanel/visibility.js\":\"3a58935ff80990d2\",\"/knowledge-medium/pr-preview/pr-1964/src/components/propertyPanelSections.js\":\"104bc8788eed9287\",\"/knowledge-medium/pr-preview/pr-1964/src/components/references/BlockEmbed.js\":\"e861b1183a1b0b4b\",\"/knowledge-medium/pr-preview/pr-1964/src/components/references/BlockLink.js\":\"93ccc1129f2bfd5e\",\"/knowledge-medium/pr-preview/pr-1964/src/components/references/BlockRef.js\":\"000842bb9df71453\",\"/knowledge-medium/pr-preview/pr-1964/src/components/references/CompactReferenceLink.js\":\"1683d2943f16b322\",\"/knowledge-medium/pr-preview/pr-1964/src/components/references/ReferenceLink.js\":\"83cc4fad9200129a\",\"/knowledge-medium/pr-preview/pr-1964/src/components/references/cycleGuard.js\":\"466cbeedf5e0c6a5\",\"/knowledge-medium/pr-preview/pr-1964/src/components/references/cycleGuardContext.js\":\"2c12e6622b42ce37\",\"/knowledge-medium/pr-preview/pr-1964/src/components/references/linkInteraction.js\":\"a4065e87cc172e5f\",\"/knowledge-medium/pr-preview/pr-1964/src/components/references/referenceLayout.js\":\"7f571f574bea890a\",\"/knowledge-medium/pr-preview/pr-1964/src/components/references/useBlockRefAncestors.js\":\"d2717cdb35abae2a\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/BlockGutter.js\":\"587017233d5ad633\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/BlockInfoDialog.js\":\"724d1d788d813a28\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/BlockReadText.js\":\"4b838e84e9c55377\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/BlockTypeBlockRenderer.js\":\"42877fdcc2454960\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/BulletHoverCard.js\":\"f0ef288eaeae59ab\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/CodeMirrorContentRenderer.js\":\"ed12eeb1bafd42f4\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"1f8da14f9d9e385a\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/ColumnResizeHandles.js\":\"a10c4f2109b76cff\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"613b99c749b220fa\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/DefaultBlockRenderer.js\":\"20149ad316f49681\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/LayoutRenderer.js\":\"87de94d04d45611d\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/MarkdownContentRenderer.js\":\"058a8e40974485cc\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/MissingDataRenderer.js\":\"827bfd5d624e527e\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/PanelRenderer.js\":\"b915357175032f88\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/PropertySchemaBlockRenderer.js\":\"4b46e5f508e918b4\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/TopLevelRenderer.js\":\"ec88ab7b8f24eeff\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/blockGutterMode.js\":\"b6b992a8a3fd215b\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/blockTitleText.js\":\"0cb2d574ae0026bb\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/fieldCreationKeydown.js\":\"d04495d1024568a3\",\"/knowledge-medium/pr-preview/pr-1964/src/components/renderer/layoutRootContext.js\":\"e9b3b9ac14e366fd\",\"/knowledge-medium/pr-preview/pr-1964/src/components/typeChip/TypeChip.js\":\"f9124beed6bf2f52\",\"/knowledge-medium/pr-preview/pr-1964/src/components/typeChip/chipStyle.js\":\"d1ba70fba3d6b236\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/anchored-floating.js\":\"9c4261a18bcec639\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/button.js\":\"215063fe61bb1710\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/card.js\":\"07c20d2ce627148d\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/checkbox.js\":\"ba39edddbcbb0c9b\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/collapsible.js\":\"60dc840bad5dc471\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/command.js\":\"a7ab72306a273928\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/context-menu.js\":\"2cc42749469cf571\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/dialog.js\":\"d984a88a3fb3f8f1\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/dropdown-menu.js\":\"a57bb2257122f8ee\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/floating-listbox.js\":\"8c1786336b13b725\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/index.js\":\"1bc70b67038f41f4\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/input.js\":\"75f6e958d1be0b78\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/kbd.js\":\"34cc5aebf77f23a2\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/label.js\":\"c5809a33da38cf4e\",\"/knowledge-medium/pr-preview/pr-1964/src/components/ui/textarea.js\":\"3d6306647e1bcc52\",\"/knowledge-medium/pr-preview/pr-1964/src/components/useEditModeYieldKeepalive.js\":\"47f728bb9d87adc9\",\"/knowledge-medium/pr-preview/pr-1964/src/components/util/BootFallback.js\":\"de2ec4093d525872\",\"/knowledge-medium/pr-preview/pr-1964/src/components/util/FocusedRowLazyMount.js\":\"7533a9402dceddfb\",\"/knowledge-medium/pr-preview/pr-1964/src/components/util/LazyViewportMount.js\":\"37ee7c6281c1307d\",\"/knowledge-medium/pr-preview/pr-1964/src/components/util/LocalDbCorruptionFallback.js\":\"17e9ceced3ff79fa\",\"/knowledge-medium/pr-preview/pr-1964/src/components/util/error.js\":\"db6283d406367630\",\"/knowledge-medium/pr-preview/pr-1964/src/components/util/lazyMountRegistry.js\":\"cfb220f302bd2a31\",\"/knowledge-medium/pr-preview/pr-1964/src/components/util/suspense.js\":\"ab4a5b8c8de1f181\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/CreateWorkspaceDialog.js\":\"af00e05a7901c6d4\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/PendingInvitations.js\":\"004fabaf99bf7216\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/SyncProgress.js\":\"59052fe46fa8db0d\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/UnlockProgress.js\":\"42dab8ed120b795d\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/WorkspaceKeyGate.js\":\"4abfd418fa0d6b3f\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/WorkspaceSettingsDialog.js\":\"eaa2179893d47c72\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/WorkspaceSwitcher.js\":\"9c9f3ace9303e25b\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/WorkspaceSyncGate.js\":\"5c69c03291b31a6e\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/conversion/ConversionFlow.js\":\"dda22496b86804f7\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/conversion/ConversionFlowHost.js\":\"cc34a96f3718db14\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/conversion/EncryptionSection.js\":\"b614d3e09f241721\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/conversion/attachmentPrompts.js\":\"fb49346cc882d463\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/conversion/bundleFolderPrompts.js\":\"198ae6998ebe0653\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/conversion/conversionFlowDeps.js\":\"4bb77c76c41d9f9f\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/conversion/conversionFlowStore.js\":\"457f032e10710ae1\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/conversion/flowUi.js\":\"dd007eecba18fa0a\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/conversion/useConversionRun.js\":\"0969c318d7af3ccc\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/keyUi.js\":\"5f2c8e556fbab817\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/useCloseOnKeyLoss.js\":\"2533a1acf35c91f7\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/useCloseOnServerE2ee.js\":\"383e140ea23af6e4\",\"/knowledge-medium/pr-preview/pr-1964/src/components/workspace/workspaceUnlocked.js\":\"5dee34ca65d2e78a\",\"/knowledge-medium/pr-preview/pr-1964/src/context/backgroundSubtree.js\":\"97b8dcf374f9767a\",\"/knowledge-medium/pr-preview/pr-1964/src/context/block.js\":\"126cf6eef6faaa2a\",\"/knowledge-medium/pr-preview/pr-1964/src/context/layoutWsContext.js\":\"c9543dde4ce97e03\",\"/knowledge-medium/pr-preview/pr-1964/src/context/propertyDisplay.js\":\"adf087a76fe1a6e1\",\"/knowledge-medium/pr-preview/pr-1964/src/context/repo.js\":\"273ce0d56e5c9d98\",\"/knowledge-medium/pr-preview/pr-1964/src/data/aliasClaim.js\":\"bf46a8e338809dd4\",\"/knowledge-medium/pr-preview/pr-1964/src/data/aliasSeatNamespace.js\":\"21e9ae47a81fbd09\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/blockData.js\":\"25d291d180d32556\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/blockType.js\":\"641315a5d5ff9e45\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/changeScope.js\":\"88b8e29e79a32845\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/codecs.js\":\"a59f5b95d8a30dbd\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/derivedData.js\":\"86d30eca2ac692e8\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/errors.js\":\"3fcb2d28266f9b81\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/events.js\":\"15b5bf1652368542\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/handle.js\":\"5a124bc37210a9d0\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/index.js\":\"79e7bdb9412c311c\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/mutator.js\":\"1ccb164a3430c825\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/processor.js\":\"8f55afc0bcbbf973\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/propertySchema.js\":\"f1866b850647d5fe\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/query.js\":\"2831ecfc0fd59d78\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/sameTxProcessor.js\":\"ec771b4a715b37bd\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/schema.js\":\"5a124bc37210a9d0\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/tx.js\":\"5a124bc37210a9d0\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/typedBlockQuery.js\":\"c689eec679900c51\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/user.js\":\"d44fefb6f183f54c\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/valuePresetCore.js\":\"82201eb3f95eac44\",\"/knowledge-medium/pr-preview/pr-1964/src/data/api/valuePresets.js\":\"c1589f84b6f20c34\",\"/knowledge-medium/pr-preview/pr-1964/src/data/attachmentCleanerIOVerb.js\":\"6bf93b40608d3bb1\",\"/knowledge-medium/pr-preview/pr-1964/src/data/block.js\":\"2d392c755c6809ce\",\"/knowledge-medium/pr-preview/pr-1964/src/data/blockCache.js\":\"14e53d77c65f33f2\",\"/knowledge-medium/pr-preview/pr-1964/src/data/blockId.js\":\"ae276ddd7def83c1\",\"/knowledge-medium/pr-preview/pr-1964/src/data/blockLiveness.js\":\"b2db364cbb68314c\",\"/knowledge-medium/pr-preview/pr-1964/src/data/blockMerge.js\":\"366abcdfb7228ccf\",\"/knowledge-medium/pr-preview/pr-1964/src/data/blockSchema.js\":\"225a368df12ff4c9\",\"/knowledge-medium/pr-preview/pr-1964/src/data/blockTypeLookup.js\":\"c8631a3214c336c5\",\"/knowledge-medium/pr-preview/pr-1964/src/data/blockTypes.js\":\"d2b6c26f09e85478\",\"/knowledge-medium/pr-preview/pr-1964/src/data/childrenView.js\":\"05f28f881a765776\",\"/knowledge-medium/pr-preview/pr-1964/src/data/clientContext.js\":\"5c582fc66cf0963a\",\"/knowledge-medium/pr-preview/pr-1964/src/data/dbFileSiblings.js\":\"bffe4fdd57ab05f2\",\"/knowledge-medium/pr-preview/pr-1964/src/data/definitionSeeds.js\":\"e10549a0cf659b10\",\"/knowledge-medium/pr-preview/pr-1964/src/data/derivedIds.js\":\"7fb3e7d0f0652fce\",\"/knowledge-medium/pr-preview/pr-1964/src/data/drawnSubtree.js\":\"3e3f4851b3e9b47a\",\"/knowledge-medium/pr-preview/pr-1964/src/data/facetBridge.js\":\"0eb4de309a051921\",\"/knowledge-medium/pr-preview/pr-1964/src/data/facets.js\":\"74ad341dab2fb82a\",\"/knowledge-medium/pr-preview/pr-1964/src/data/globalState.js\":\"413967e9bb2e0e17\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/aliasClaimRederiveProcessor.js\":\"7bef7f7f2ad38f15\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/ancestorBatch.js\":\"cb9cf7aab30ad473\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/blockTypeTypeifyProcessor.js\":\"0bb6bb5e51464984\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/clientSchema.js\":\"676b92e3b490b734\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/commitPipeline.js\":\"40bbfd00c9ef1362\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/devAssertions.js\":\"4deaea7031aa9d6d\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/firstSync.js\":\"6935d0ed196e0f7e\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/freshInitialLoad.js\":\"2ff13829385fbf84\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/graphBackfillClaim.js\":\"da87fa8e0119b34f\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/handleStore.js\":\"12da224eeb41acbf\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/idleMarkerJobs.js\":\"6a47faab84b376c5\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/initialDownload.js\":\"accfc155567e31eb\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/initializeClientDatabase.js\":\"d114fd29929d306b\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/jsonCanonical.js\":\"3dec1bf0ee35faf2\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/kernelInvalidation.js\":\"6c7583490ad41248\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/kernelProcessors.js\":\"ac9cfa3d22543f14\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/kernelQueries.js\":\"73b18d30ca95d777\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/mergeTypeMembershipProcessor.js\":\"fb4ae0d20878737f\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/normalizeReferencesProcessor.js\":\"5623077acc37ef38\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/poolInstrumentation.js\":\"ac1d639878b7f891\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/processorRunner.js\":\"5473ec7aad100a4b\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/propertyCellBackfill.js\":\"ec30147a3ce91b00\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/propertyChildMint.js\":\"f28c6d06a3ac3b1c\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/propertyChildrenProcessor.js\":\"ec9351ae21c1210f\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/propertyDefinitionChangeProcessor.js\":\"307a550e6a91fffc\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/propertyDefinitionSynthesis.js\":\"d03a461db4de2cb3\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/propertyKeyScan.js\":\"86c31f54917dc883\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/propertySchemaResolution.js\":\"f37ddcc6e3c081d3\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/propertyValueEdits.js\":\"fcf992fa78065613\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/raiseProtocol.js\":\"f82cb8b693ed289e\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/readBatch.js\":\"b7748d3e0ca0ea99\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/readerCatchUp.js\":\"7b1764520a5d77a9\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/refProjection.js\":\"069ff82d917d8e72\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/referenceTargetLookups.js\":\"ae79ef0139060379\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/referenceTargetProcessor.js\":\"5856f031dc26b67e\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/replayMerge.js\":\"6dfabb10beae414f\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/sqlBinds.js\":\"596a7aeff1b28adb\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"dc7a4d6929b258ed\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/syncObserver/arrivalProcessors.js\":\"b6fbd7ea23877bcf\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/syncObserver/invalidate.js\":\"b344b00780456427\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/syncObserver/materialize.js\":\"20eff7d1c9c18dc7\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/syncObserver/observer.js\":\"64bf0643c6f18f37\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/syncObserver/reconcile.js\":\"582b9d4e67b8bffa\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/timingMetrics.js\":\"cb6bb7dfbfd9a159\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/treeQueries.js\":\"af61a7b58eba7030\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/txEngine.js\":\"fd35087c2a4ca6a1\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/txSnapshots.js\":\"cc70f359ae85164c\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/typedBlockQuery.js\":\"0b90895624591658\",\"/knowledge-medium/pr-preview/pr-1964/src/data/internals/undoManager.js\":\"354f5aaa63e171f0\",\"/knowledge-medium/pr-preview/pr-1964/src/data/invalidation.js\":\"4ec1cf1d5eaaa812\",\"/knowledge-medium/pr-preview/pr-1964/src/data/kernelDataExtension.js\":\"782169fee573d198\",\"/knowledge-medium/pr-preview/pr-1964/src/data/kernelPage.js\":\"e36073c5d54fbc33\",\"/knowledge-medium/pr-preview/pr-1964/src/data/kernelValuePresetCores.js\":\"b05adbf7608fc6ed\",\"/knowledge-medium/pr-preview/pr-1964/src/data/localDbCorruptionSignal.js\":\"eb3ab23047d437f8\",\"/knowledge-medium/pr-preview/pr-1964/src/data/localDbStorage.js\":\"1f7b7e247ab29267\",\"/knowledge-medium/pr-preview/pr-1964/src/data/localDbVfs.js\":\"ff944e79d5048831\",\"/knowledge-medium/pr-preview/pr-1964/src/data/localSchema.js\":\"947a277afa7c1f17\",\"/knowledge-medium/pr-preview/pr-1964/src/data/maintenance.js\":\"0f1c7199c73f1bb1\",\"/knowledge-medium/pr-preview/pr-1964/src/data/mergeProperties.js\":\"1f6eb9563196bd50\",\"/knowledge-medium/pr-preview/pr-1964/src/data/metricsConsoleHook.js\":\"f0bab61e3809b2f5\",\"/knowledge-medium/pr-preview/pr-1964/src/data/migrationsPage.js\":\"c5e2f6dd41da7f89\",\"/knowledge-medium/pr-preview/pr-1964/src/data/mutators.js\":\"ec63108f91e4c600\",\"/knowledge-medium/pr-preview/pr-1964/src/data/orderKey.js\":\"80036bcd794c9580\",\"/knowledge-medium/pr-preview/pr-1964/src/data/orderKeyPlacement.js\":\"a9e00b82c34248af\",\"/knowledge-medium/pr-preview/pr-1964/src/data/outlineSurface.js\":\"301c2ed4f0098890\",\"/knowledge-medium/pr-preview/pr-1964/src/data/pendingEditorContent.js\":\"dc9e4da80c9f3955\",\"/knowledge-medium/pr-preview/pr-1964/src/data/pendingUploadsSql.js\":\"52e1997e744bcbf3\",\"/knowledge-medium/pr-preview/pr-1964/src/data/pluginStateExtensions.js\":\"68cf11e446b402bb\",\"/knowledge-medium/pr-preview/pr-1964/src/data/powerSyncLogger.js\":\"6d8e15044a3a3bde\",\"/knowledge-medium/pr-preview/pr-1964/src/data/projectorRuntime.js\":\"f1cb1f6202956229\",\"/knowledge-medium/pr-preview/pr-1964/src/data/properties.js\":\"6e3e147d097c3f45\",\"/knowledge-medium/pr-preview/pr-1964/src/data/propertiesPage.js\":\"9d4a367614cef1c3\",\"/knowledge-medium/pr-preview/pr-1964/src/data/propertyChildren.js\":\"ea05da86fdafdbd3\",\"/knowledge-medium/pr-preview/pr-1964/src/data/propertyDefinitionFanout.js\":\"2a2ffdf44332c32e\",\"/knowledge-medium/pr-preview/pr-1964/src/data/propertyDefinitionMetadata.js\":\"111b454bf1477f37\",\"/knowledge-medium/pr-preview/pr-1964/src/data/propertyDefinitionRegistry.js\":\"69ee0a901c047a54\",\"/knowledge-medium/pr-preview/pr-1964/src/data/propertyDisplayMode.js\":\"ef62258d35894689\",\"/knowledge-medium/pr-preview/pr-1964/src/data/propertyRowCreation.js\":\"7d077fc19e8e297b\",\"/knowledge-medium/pr-preview/pr-1964/src/data/propertySchemaCreation.js\":\"cf805a86aa69ead4\",\"/knowledge-medium/pr-preview/pr-1964/src/data/propertySeeds.js\":\"ec7a56a79b5b0802\",\"/knowledge-medium/pr-preview/pr-1964/src/data/recentsPage.js\":\"416485dee48adff7\",\"/knowledge-medium/pr-preview/pr-1964/src/data/refTargetComparableProperty.js\":\"7f221f1c845e56cc\",\"/knowledge-medium/pr-preview/pr-1964/src/data/referenceBlock.js\":\"e902ae6d2f0fa988\",\"/knowledge-medium/pr-preview/pr-1964/src/data/rejectedUploads.js\":\"e8d1db076dcaf2b9\",\"/knowledge-medium/pr-preview/pr-1964/src/data/releasePowerSyncConnection.js\":\"e66613d6b5c94485\",\"/knowledge-medium/pr-preview/pr-1964/src/data/repo.js\":\"0c207d0cda54d7fb\",\"/knowledge-medium/pr-preview/pr-1964/src/data/repoProvider.js\":\"c4d4fe51908051ed\",\"/knowledge-medium/pr-preview/pr-1964/src/data/rowProperty.js\":\"03bfe8e229eb0ba7\",\"/knowledge-medium/pr-preview/pr-1964/src/data/searchFilter.js\":\"a0942f44199fdcfc\",\"/knowledge-medium/pr-preview/pr-1964/src/data/seedIdentityLedger.js\":\"3ac1e0142b2b0c4f\",\"/knowledge-medium/pr-preview/pr-1964/src/data/stateBlocks.js\":\"7fdf2cf1741d3aca\",\"/knowledge-medium/pr-preview/pr-1964/src/data/structuralEditPolicy.js\":\"72aa0756f5a9946e\",\"/knowledge-medium/pr-preview/pr-1964/src/data/structuralInsert.js\":\"2318bb3e74a933ad\",\"/knowledge-medium/pr-preview/pr-1964/src/data/subtreeDelete.js\":\"f0b3f6dc6fe33c1d\",\"/knowledge-medium/pr-preview/pr-1964/src/data/syncStreamLock.js\":\"87514faa864afe2a\",\"/knowledge-medium/pr-preview/pr-1964/src/data/syncedTableSqlRecognizer.js\":\"8c33af7ae04573f1\",\"/knowledge-medium/pr-preview/pr-1964/src/data/syncedTableWriteGuard.js\":\"8230e60a314e9edf\",\"/knowledge-medium/pr-preview/pr-1964/src/data/targets.js\":\"2aa86f20d120e5ef\",\"/knowledge-medium/pr-preview/pr-1964/src/data/typeColors.js\":\"41fda418ede2ec86\",\"/knowledge-medium/pr-preview/pr-1964/src/data/typeDefinitionMetadata.js\":\"3bb5d7925d490c34\",\"/knowledge-medium/pr-preview/pr-1964/src/data/typeDefinitionRegistry.js\":\"03f57338e753bb08\",\"/knowledge-medium/pr-preview/pr-1964/src/data/typeExtraction.js\":\"a6c53da505f24023\",\"/knowledge-medium/pr-preview/pr-1964/src/data/typeInitialValues.js\":\"46c479f4abce6806\",\"/knowledge-medium/pr-preview/pr-1964/src/data/typePropertyGroups.js\":\"a67776b1d5a945b7\",\"/knowledge-medium/pr-preview/pr-1964/src/data/typeSeeds.js\":\"7979fb5d193d1ef7\",\"/knowledge-medium/pr-preview/pr-1964/src/data/typeTagger.js\":\"d6caceb3947584ef\",\"/knowledge-medium/pr-preview/pr-1964/src/data/typedRecords.js\":\"a3d6010004c6c41a\",\"/knowledge-medium/pr-preview/pr-1964/src/data/typesPage.js\":\"792ed8a78a451009\",\"/knowledge-medium/pr-preview/pr-1964/src/data/userPrefs.js\":\"5938bd41dc0ebc11\",\"/knowledge-medium/pr-preview/pr-1964/src/data/userSchemasService.js\":\"dc0570324055a0c1\",\"/knowledge-medium/pr-preview/pr-1964/src/data/userTypesService.js\":\"f97cf30d7974d16b\",\"/knowledge-medium/pr-preview/pr-1964/src/data/valuePresetRegistry.js\":\"d8616329901da50d\",\"/knowledge-medium/pr-preview/pr-1964/src/data/visibleChildren.js\":\"4c6c437e638b1c02\",\"/knowledge-medium/pr-preview/pr-1964/src/data/workspaceConversion.js\":\"af48bff6350f46ea\",\"/knowledge-medium/pr-preview/pr-1964/src/data/workspaceFirstSync.js\":\"96c94e7611a3f23e\",\"/knowledge-medium/pr-preview/pr-1964/src/data/workspaceIdNamespace.js\":\"439e47583944a95c\",\"/knowledge-medium/pr-preview/pr-1964/src/data/workspaceSchema.js\":\"ab5b7fc157dcebf4\",\"/knowledge-medium/pr-preview/pr-1964/src/data/workspaces.js\":\"7e58df4827805097\",\"/knowledge-medium/pr-preview/pr-1964/src/data/writeAheadLog.js\":\"438398dca627340d\",\"/knowledge-medium/pr-preview/pr-1964/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1964/src/editor/BlockPasteShellDecorator.js\":\"3a7b316e266976fc\",\"/knowledge-medium/pr-preview/pr-1964/src/editor/atTrigger.js\":\"5323161a8410e157\",\"/knowledge-medium/pr-preview/pr-1964/src/editor/autocomplete.js\":\"e363c194cd310c97\",\"/knowledge-medium/pr-preview/pr-1964/src/editor/codeMirrorExtensions.js\":\"655414ee7373a30b\",\"/knowledge-medium/pr-preview/pr-1964/src/editor/contentFlush.js\":\"0ec68764a30e5f0a\",\"/knowledge-medium/pr-preview/pr-1964/src/editor/defaultInteractions.js\":\"e46e040f7ec5b155\",\"/knowledge-medium/pr-preview/pr-1964/src/editor/editSettleSignal.js\":\"64f86bd3a75a5e31\",\"/knowledge-medium/pr-preview/pr-1964/src/editor/insertImage.js\":\"7ab7b68a7de0287e\",\"/knowledge-medium/pr-preview/pr-1964/src/editor/referenceCompletionRange.js\":\"0999c4260ec85b3b\",\"/knowledge-medium/pr-preview/pr-1964/src/editor/referenceTargetTypes.js\":\"79e6919ab0e0b24c\",\"/knowledge-medium/pr-preview/pr-1964/src/editor/syntaxContext.js\":\"862233bd7bc99ef0\",\"/knowledge-medium/pr-preview/pr-1964/src/editor/triggerMatch.js\":\"d2e74c35f40e2315\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/AppRuntimeProvider.js\":\"1621ed1fcc8b4860\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/BlockFocusShellDecorator.js\":\"8ad4416df8ad2e46\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/ExtensionRenderBoundary.js\":\"a45bfb515d4d899d\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/PanelContentRecovery.js\":\"7319b58ce686dd4f\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/apiCatalog.js\":\"e4c6913a63de19a7\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/appRuntimeController.js\":\"fc01aa20f6fe9ac2\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/approveExtensionHere.js\":\"0b638d230a8e307d\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/armedCutAppMount.js\":\"0ee1b01aa4b28410\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/batchableKeyedStore.js\":\"4500e15c22f97799\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/blockInteraction.js\":\"ac291bc274d9dd7a\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/blockSelectionAction.js\":\"3dda40b083a62189\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/buildApprovalRecord.js\":\"4e660ecd1d16acf0\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/compileExtensionModule.js\":\"39e093b7b37ee238\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/compiledModuleCache.js\":\"3aea04a50b0ffac9\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/continuousGestures.js\":\"208f3755f805616e\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/core.js\":\"2afa0e5493efffbf\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/defaultRenderers.js\":\"f4536ebb4e57676a\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/definitionFanoutAppMount.js\":\"37636461f498210e\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/dialogAppMount.js\":\"cbc0b3ca3cedba20\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/dynamicExtensionSeeds.js\":\"6f74a436f14c65d5\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/dynamicExtensions.js\":\"fbe83c6304835552\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/exampleExtensions.js\":\"93c4f24c1c5df451\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/extensionApprovalStatus.js\":\"b24cba9060a18565\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/extensionImportPolicy.js\":\"8397f4bd125f4f02\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/extensionLoadErrorToast.js\":\"3396eaef1d6be1ac\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/extensionLoadErrors.js\":\"23bd48242e30cf21\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/extensionLookup.js\":\"50a85d9535155618\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/extensionToggles.js\":\"261a4ef5148c3082\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/extensionUtilitiesCss.js\":\"ce89de416dbb17d3\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/kernelPageDeletionGuard.js\":\"11786bcbbb54c589\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/liveRuntime.js\":\"7a930a249fbc958d\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/normalizeExtensionSource.js\":\"f1ee03077a9a2472\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/openExtensionsSettings.js\":\"9b57de17a8b27d03\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/overridesCache.js\":\"6b8d74916230ebe6\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/pluginIds.js\":\"6cb503adb0167cd6\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/processorRejectionToast.js\":\"65ecb5d6f03385bf\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/runtimeActions.js\":\"0e651ac49c8cae17\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/runtimeContext.js\":\"dc4623fd14401e73\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/staticAppExtensions.js\":\"bbc50ad0145d0ad1\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/staticDataExtensions.js\":\"307fd3d4f9e943b4\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/toastAppMount.js\":\"3a1e46265c0d8d7b\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/transpileExtension.js\":\"01e2e1b731713fab\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/useOverrides.js\":\"89f8831ddfe4750c\",\"/knowledge-medium/pr-preview/pr-1964/src/extensions/useShortcutSurfaceActivations.js\":\"261add0507e3a785\",\"/knowledge-medium/pr-preview/pr-1964/src/facets/discoverToggleTree.js\":\"690ebb6d259382b2\",\"/knowledge-medium/pr-preview/pr-1964/src/facets/facet.js\":\"56eb382a91c8f1d2\",\"/knowledge-medium/pr-preview/pr-1964/src/facets/resolveAppRuntime.js\":\"bddd16aa5dafca60\",\"/knowledge-medium/pr-preview/pr-1964/src/facets/runtimeEvents.js\":\"315d022f01e56f9c\",\"/knowledge-medium/pr-preview/pr-1964/src/facets/togglable.js\":\"835af300aa04d439\",\"/knowledge-medium/pr-preview/pr-1964/src/facets/variantFacet.js\":\"1b825c7f2ee9fff3\",\"/knowledge-medium/pr-preview/pr-1964/src/facets/verbFacet.js\":\"92599f68a7e1f9b1\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/block.js\":\"3c125af965ddfe3b\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/focusedChild.js\":\"b8cb5324312197a6\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/propertySchemas.js\":\"d3585a3645f4c5bc\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/typeRegistry.js\":\"26e9ea9716e15563\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/useAncestorCrumbs.js\":\"f9fb8532c9dbe26b\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/useAutocompleteListbox.js\":\"0d62752dd46cdc15\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/useDebouncedSearch.js\":\"1dfb6662e1233a39\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/useDebouncedValue.js\":\"97c7f42d636aa9ef\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/useFacetValue.js\":\"96220d6661fa6352\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/useIsFocalRender.js\":\"7c4ab0dd6aadc5d1\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/useIsReadOnly.js\":\"8201bc39c35911d9\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/useMaterializeBacklog.js\":\"42ef81ff20bdee65\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/useMinuteClock.js\":\"57b4a1ed51171fda\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/usePanelLayoutProjection.js\":\"2c86202dc67f912b\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/usePendingInvitations.js\":\"7821b9c84f8993cd\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/useRendererRegistry.js\":\"2d408b4099cd3e33\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/useRetainedFieldRows.js\":\"f69feb500c696229\",\"/knowledge-medium/pr-preview/pr-1964/src/hooks/useWorkspaces.js\":\"7174b9fa96932834\",\"/knowledge-medium/pr-preview/pr-1964/src/lib/utils.js\":\"62013f9be3818d1e\",\"/knowledge-medium/pr-preview/pr-1964/src/main.js\":\"6b9e60eeb6b0a265\",\"/knowledge-medium/pr-preview/pr-1964/src/markdown/MarkdownImage.js\":\"33cd3dca62bec6d6\",\"/knowledge-medium/pr-preview/pr-1964/src/markdown/blockSeparators.js\":\"4db5da8bc6fd7b67\",\"/knowledge-medium/pr-preview/pr-1964/src/markdown/context.js\":\"755c5194480bf6d6\",\"/knowledge-medium/pr-preview/pr-1964/src/markdown/defaultMarkdownExtension.js\":\"56a6de2e2a668051\",\"/knowledge-medium/pr-preview/pr-1964/src/markdown/extensions.js\":\"ca8857eeead7f673\",\"/knowledge-medium/pr-preview/pr-1964/src/markdown/renderMarkdownHtml.js\":\"33b24b55a8d9e32f\",\"/knowledge-medium/pr-preview/pr-1964/src/minimal-editor.js\":\"d348da837a937fda\",\"/knowledge-medium/pr-preview/pr-1964/src/paste/armedCut.js\":\"acd88a306e638fce\",\"/knowledge-medium/pr-preview/pr-1964/src/paste/captureMediaVerb.js\":\"93760e9058ab4ef4\",\"/knowledge-medium/pr-preview/pr-1964/src/paste/clipboard.js\":\"f2cc97e817eac649\",\"/knowledge-medium/pr-preview/pr-1964/src/paste/decision.js\":\"b9211e1a7ac87814\",\"/knowledge-medium/pr-preview/pr-1964/src/paste/operations.js\":\"5a97b6a96a70330a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/account-header/AccountHeaderItem.js\":\"dd8d6262af17f5ef\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/account-header/index.js\":\"d2326ed00f6a967e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"5683880de40fe43c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-dispatch-companion/askAgent.js\":\"0916134f730ade7b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-dispatch-companion/askedStore.js\":\"579cc9d5f8a4b985\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"c334b6b0c2c05ce9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-dispatch-companion/chipState.js\":\"fa9b15efb44463db\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-dispatch-companion/dataExtension.js\":\"5b977c5bc8848efb\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-dispatch-companion/index.js\":\"3470bb51458aa389\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"e20a8482a229e695\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-dispatch-companion/retryAgent.js\":\"a7a18cbe437fdd52\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-dispatch-companion/schema.js\":\"3a952442f87cad7f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/AgentTokensDialog.js\":\"26811cfc2b0dfbd9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/BridgePairingDialog.js\":\"93a3d3ce133df8c5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/addMedia.js\":\"a7fc5a3b56447cfa\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/agentViews/backlinks.js\":\"b7a385f18cdca641\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/agentViews/block.js\":\"447241b4fce5e68d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/agentViews/context.js\":\"3bd69c1586cbeed5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/agentViews/displayIds.js\":\"d1be85c2d64b48e1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/agentViews/index.js\":\"e615b2d37716d339\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/agentViews/outline.js\":\"1a58f6de5c4b28cb\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/agentViews/properties.js\":\"b2bde32f225a695d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/agentViews/refs.js\":\"89b42e64a31187ae\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"25d04df2e65de453\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/agentViews/search.js\":\"a74673256e0b57d4\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/agentViews/shared.js\":\"3752baba5e9048a2\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"f92ab75e96f71899\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/agentViews/text.js\":\"36b9c6ba0473ad8d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/agentWrites.js\":\"1c6f16cbd34863d1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/authoringCatalog.js\":\"69a2b5ce439ecedd\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/blockRefTargets.js\":\"a34f554df1dea646\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/bridge.js\":\"84f3f8ada6feb3eb\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/bridgeLoop.js\":\"37217c112b3e628d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/changeHistory.js\":\"833e46853e894599\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/commands.js\":\"84ce576a15b270f5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/commentsCommands.js\":\"5de3788fcea5f895\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/dataExtension.js\":\"2044a808a5c0d745\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/dataModelGuide.js\":\"b243effa493cf827\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/dayPropertyInputs.js\":\"b1d3b2ef49d51438\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/describeRuntime.js\":\"f58965caa19104bf\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/extensionLint.js\":\"958352d0d9d9ce03\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/grainAudit.js\":\"7fc42669b4455b38\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/healthCommand.js\":\"ec8b3eccc77b5812\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/index.js\":\"0188b9cf4299db9c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/presetIdentity.js\":\"413eeb389af2a65f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"19f370b3a9d7791f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/readMedia.js\":\"5f435a463eaa8865\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/schema.js\":\"dbaea376383a6b3d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/serialization.js\":\"0c5c319e86b436ec\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/targets.js\":\"429e53a7bf5a0790\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/tokens.js\":\"867cade3cb47d40d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/watchEvents.js\":\"5f24d7171cca12d4\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/workspaceGuard.js\":\"c3733b9f267dcd0b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/agent-runtime/writeCommands.js\":\"da240ca302711dc7\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/alias/AliasCollisionToast.js\":\"6721ea4e763e122f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/alias/DuplicateNameBanner.js\":\"a95f8318ce81f475\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/alias/collisionMerge.js\":\"26a57004d197114f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/alias/dataExtension.js\":\"85f97a5f4177bb4d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/alias/index.js\":\"740c48df5cc8e9f0\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/alias/mergeCollisionAction.js\":\"3956af053fa3be18\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/alias/pageStyling.js\":\"fde32a33119ece3c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/alias/rejectionToast.js\":\"dee96ee19a5c992c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/alias/syncProcessor.js\":\"510bea915604045c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/actions.js\":\"acf424b96fe0ebdf\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/addComment.js\":\"345bea7e90efcfc1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/anchor.js\":\"f5e623f192f7533d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/anchorState.js\":\"8cb7aed52aeb0a47\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/commentCard.js\":\"d12029d8286fef84\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/commentLinks.js\":\"0b223e3e0a768535\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/commentMoveActions.js\":\"e71f04490cc5ec90\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/commentTargetPicker.js\":\"4525a5962e5de578\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/confirmThreadDeletion.js\":\"b103fc41146c6a8f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/container.js\":\"27f37d9479f7e53c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/dataExtension.js\":\"b0cac73a668f164e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/deleteComment.js\":\"19dcdcde2b16522a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/highlights.js\":\"e5dfc5dff2a7dd4c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/index.js\":\"4e2a2fd27f6858e4\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/linkedCommentsPill.js\":\"3045ab1d826fb0a9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/margin.js\":\"ac63542c5b437a89\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/marginAnchorLinks.js\":\"464fa5d818a35bd8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/marginSchema.js\":\"401f07dab16085ad\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/newComment.js\":\"1656c72a683f81c0\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/placement.js\":\"dac059d48522c29c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/queries.js\":\"0f02a8d85d0b8bb6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/quotePosition.js\":\"8a4e877dc65b0eec\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/quotedIn.js\":\"c44ba42e2069b04a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/quotedRange.js\":\"f91b1cba9f71931d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/rangeRefs.js\":\"c2d63f5af90ac915\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/readHighlights.js\":\"43ae855d08ac1393\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/readSelection.js\":\"1f3a3bf194be7735\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/readSelectionUi.js\":\"bc473eef23758382\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/reanchor.js\":\"f0eff7d72cabea3d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/schema.js\":\"ecc8728243799e77\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/scope.js\":\"b158df3f6a8590d5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/scopeThreads.js\":\"1bb392570b8ada3c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/splitRetarget.js\":\"13b9b2a8c0900137\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/suggestionCard.js\":\"f6b05ab0c5a32b06\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/suggestions.js\":\"d1886a2a524dd3e9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/summaries.js\":\"02fdf1e70e53619a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/summaryBatch.js\":\"df7a3c150d473296\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/surface.js\":\"ddce920ab2af2ffb\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/threadNavigation.js\":\"62e35336b61619c0\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/threads.js\":\"39def95629ee7f2b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/ui.js\":\"b71a6457bc27e7d9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/annotations/uiStore.js\":\"a057795c613f8c31\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/app-intents/appIntents.js\":\"cd790bcad4040f17\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/app-intents/index.js\":\"a9af3f586542490b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/app-update-prompt/index.js\":\"e0f8da3a5b9f89fc\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/app-update-prompt/status.js\":\"18c5b287ad6b97a6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"e8863c4ad38f746e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/MediaBlockRenderer.js\":\"c05470baeca5231b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/MediaDownLaneReplicator.js\":\"98ecf8e202e5c809\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/MediaUploadReconciler.js\":\"4506dccc174deb6e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/assetDownLane.js\":\"4681f6e984360e0d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/assetResolver.js\":\"91a051f422c8cc1f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/assetUpload.js\":\"ca98d8a7521aeeab\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/attachmentCleanerIO.js\":\"d9016b0a578329b7\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/audit/supabaseAuditIO.js\":\"6b0e02f73441fdc8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/blobStore.js\":\"39e500e904874d7f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/browserMedia.js\":\"976e3a048775913d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/byteStore.js\":\"257bc17761183baf\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/cleanerIO.js\":\"9eef8f519a8ea16f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/cleanupAttachments.js\":\"c64598e0ba799c7e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/dataExtension.js\":\"402856a2cd93c542\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/downLane.js\":\"6831724c170b0c2b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/index.js\":\"9813888ad7e4863c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/insertImageContribution.js\":\"5a63a929f4e9a2dc\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/laneArming.js\":\"8d5147d7a46bf8b0\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/laneLock.js\":\"da87c6a2b127078a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/mediaBlock.js\":\"7525d29410767280\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/mediaCapture.js\":\"2f9af9159a832474\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/mediaLanes.js\":\"1b798c4c62c292dd\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/mediaViewers.js\":\"aee7adff0c3038f7\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/mediaViewersFacet.js\":\"8e650dfda2d26c35\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/pasteCapture.js\":\"6653c6bdd45902c6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/resolver.js\":\"b2eeb47aee3ceb8a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/retryUploadsAction.js\":\"c3965686c9bede32\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/storagePaths.js\":\"0267e0b7e2c7f53d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/uploadDrain.js\":\"d80a726f1c5274cb\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/uploadLaneStatus.js\":\"f1fae87c9c4e8626\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/uploadReconcile.js\":\"17f8f47449edcd2c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/uploadRecovery.js\":\"77978216ef3589d8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/uploadStore.js\":\"47f649b1cc305c7e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/attachments/useAssetObjectUrl.js\":\"08b120f5d100026b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"4f71583fbce64915\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks-view/BacklinksViewSection.js\":\"257724bc82d796f8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks-view/facet.js\":\"5dd14a2747cb39ba\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks-view/index.js\":\"88a969dd74f7e36d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks-view/prop.js\":\"e9d42bad000eff8b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/BacklinkFilters.js\":\"7bd57094a98e1d9b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"b7d5e87128abf0e1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/BlockEntry.js\":\"776a89d1eae699d8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/LinkedReferences.js\":\"baff71f889e1522e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"5629190f30e1e554\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/dailyNoteDefaults.js\":\"a316d0eb1f5b49b5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/dataExtension.js\":\"744bc2e91af7612c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/edgeExclusions.js\":\"da607c587276ab13\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/filterProperty.js\":\"cc9f5c6c861061ab\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/index.js\":\"f6cf21e695b8c5a7\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"c2e431f6dc71ac1f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/inline-counts/applies.js\":\"4cabdcf95f7a1047\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/inline-counts/countQuery.js\":\"1c5a73d0f78e5262\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/inline-counts/expansionStore.js\":\"1a5ea76b3ff48322\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/inline-counts/index.js\":\"d090b78e719e9c2e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"e7877945c86cb8e0\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/presentationInvalidation.js\":\"e5a41c64a95c7ded\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/propertyEditorOverride.js\":\"cd606021af782b82\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/propertyFilter.js\":\"eea03317eb1f2029\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/query.js\":\"365cb0de4b514715\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/resolveFilter.js\":\"d76044275f47bf47\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/sourceBatch.js\":\"fab3bd674baa8e4b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/sources.js\":\"df85aee1a10fcfe9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/useBacklinks.js\":\"c75e1f2e9c48b01b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"7ffcccc9f9b8500b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/birthday/BirthdayCelebration.js\":\"751010fa70fffaec\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/birthday/BirthdayOverlay.js\":\"0b01ff1735c234bd\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/birthday/gate.js\":\"7ed44db5e85dd0f9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/birthday/index.js\":\"c485b67184c9b5c7\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/birthday/wolfTheme.js\":\"b2ff9abb41537943\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-drag/BlockDragLayer.js\":\"eeec794a219f3b70\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-drag/dragController.js\":\"ebe2f5747ef47834\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-drag/dropTarget.js\":\"93c8dff8e5ed2d7f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-drag/index.js\":\"e7797e8a07d40aff\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-drag/projection.js\":\"e9fca9e466f69b90\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-info/BlockMetaCard.js\":\"ba9a0867a284de38\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-info/index.js\":\"2a454696db2bc192\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-tagging/AddTagDialog.js\":\"40bb82928a8e8098\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"f5623d7e72221695\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-tagging/TagNameIssueHint.js\":\"8de38beaa27acf0e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-tagging/addTagAction.js\":\"3e617387508c9906\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-tagging/appendTag.js\":\"0d7433fa938505d7\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-tagging/config.js\":\"5134ae087f676158\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-tagging/dataExtension.js\":\"ac74a3d8bdd8305e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-tagging/index.js\":\"19a4b938eb21db8f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/block-tagging/propertyEditorOverride.js\":\"94c829160926e950\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/breadcrumbs/BreadcrumbList.js\":\"a78455d5191d5c6c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"735e1e63fe5cdafd\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/breadcrumbs/Breadcrumbs.js\":\"7d01293cc816bda8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"538524516603c02b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"a2b638aacc150719\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/breadcrumbs/index.js\":\"2de9b677191a9eb4\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"ba4a47ec77646eb4\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/character-counter/CharacterCountItem.js\":\"4ad5d98a25e2e0ab\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/character-counter/ProfilePropertyEditor.js\":\"c5ea6c32a5f346df\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/character-counter/actions.js\":\"02b580f92837d972\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/character-counter/blockType.js\":\"1d222d374fc97bd2\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/character-counter/charCount.js\":\"84551e25a65764d7\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/character-counter/dataExtension.js\":\"fbe555688125610b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/character-counter/index.js\":\"24dca3c2bfde8e51\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/character-counter/profiles.js\":\"b4f8c211dd306ff4\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/character-counter/properties.js\":\"ac33b06e586331e4\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/character-counter/subtree.js\":\"f84c00ef20429790\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/character-counter/textCounts.js\":\"3f0346557bb21cb9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/colemak-keybindings/index.js\":\"52fef2a2be15ed49\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/command-palette/CommandPalette.js\":\"dc1f1e057cce9b82\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/command-palette/HeaderItem.js\":\"8edecdf552990d72\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/command-palette/context.js\":\"32477174e4af6d7e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/command-palette/index.js\":\"39dd6ba68a50174b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/command-palette/selection.js\":\"110685b6bed397bc\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/command-palette/toggleStore.js\":\"ecf2e28a0cbb0bd4\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/command-palette/useCommandPaletteActions.js\":\"8256df8f48da6035\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/contributors/ContributorBadges.js\":\"14adcf483c400e44\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/contributors/ProfilePicture.js\":\"f0617093a6d95138\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/contributors/author.js\":\"d70760764d971430\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/contributors/codeMirrorExtensions.js\":\"7620f4e9f4583c60\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/contributors/dataExtension.js\":\"66f074637858739b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/contributors/index.js\":\"26576f58722d0f59\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/contributors/mentionAutocomplete.js\":\"33c716937dbede33\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/contributors/processor.js\":\"46bafd2a7ec8d066\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/contributors/profiles.js\":\"46e223e2e73cc96a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/contributors/queries.js\":\"f1a59682de98178f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/contributors/schema.js\":\"84bacf0dd0b17997\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/contributors/useCommentAuthor.js\":\"153378b6aa689800\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"cc8c4632ec3170d5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/cursor-follows-scroll/followOrigin.js\":\"328c75b7fb2b6eda\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/cursor-follows-scroll/index.js\":\"e544e1c6dbbab4e0\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"9ad6bcc6c6e9d005\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"540d873d414986a9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/CalendarGrid.js\":\"e57aff838d3582c7\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/DailyNotePicker.js\":\"8faff37637673621\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"a8b20d2e91349f40\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/DateNavDecorator.js\":\"64e31fc8c6e16e04\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/DateScrubOverlay.js\":\"41ee8d777b8ce458\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/DayPropertyControl.js\":\"f712ef915c686c80\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/DayValueReferenceControl.js\":\"b7f1578b6c7fbc80\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/HeaderItem.js\":\"e98a54e10cd02d57\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/ReschedulePicker.js\":\"3740e5310841baf9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/SpreadDatesDialog.js\":\"63d9b8a231d5a416\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/actions.js\":\"153f9541b81c1083\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/blockDateAdapter.js\":\"588867243993d327\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/calendar.js\":\"6d788586ca4da364\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/dailyNotes.js\":\"b25f59273e175f8b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/dataExtension.js\":\"2d75f5837c472e4c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/dateScrubActions.js\":\"8ae5b1340d1c8a7e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/dateScrubGesture.js\":\"48f741489bd4ad88\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/dateScrubGestureActions.js\":\"aab82d962524ad10\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/dateScrubRecognizer.js\":\"61d25cefb6ac359a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/dayProperty.js\":\"4f80acb969985c0c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"fcf7989be5df71cf\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/deletionGuard.js\":\"5bca32baf77d8a8a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/dueQuery.js\":\"47905a1480cb9de7\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/index.js\":\"f9ea15c82b3172f1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/landing.js\":\"35bffa16e51be64b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/localSchema.js\":\"756f9c736a421072\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/referenceDateAdapter.js\":\"68b69c194f95ce33\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/rescheduleAction.js\":\"31c749544bc2ebae\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/schema.js\":\"a49d5520628c9edc\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/spreadBlockDates.js\":\"7dad0862098d3cbe\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/spreadDatesAction.js\":\"8435affb0a57250d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/today.js\":\"b8994e673d1eb83e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"43d706445e0bf3f8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"fb74bc68b5564d3d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/data-integrity/audit.js\":\"a56463458af75404\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/data-integrity/auditAction.js\":\"500ed097c99f94a9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/data-integrity/auditRanges.js\":\"2e740f1a954c7ea9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/data-integrity/diagnosticsSource.js\":\"c09d66677c2aff98\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/data-integrity/divergenceScan.js\":\"d9fd0d3b01daba05\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/data-integrity/index.js\":\"c7f327b30f12f06d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/data-integrity/propertyChildrenChecks.js\":\"3ec2867641bdf332\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/data-integrity/referencesMirror.js\":\"8854c0e0cedbb965\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/data-integrity/rowJson.js\":\"73adb976eb807464\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/data-integrity/schedule.js\":\"faed924bded1d907\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/data-integrity/store.js\":\"237531e92f91f1b3\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-maintenance/action.js\":\"e189661027687c9e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-maintenance/index.js\":\"546516bf9f89bce2\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-maintenance/plugin.js\":\"8786a5abd4f09d81\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"7b0395dab1478f2d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-mirror/actions.js\":\"357e74b1bf489bac\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-mirror/changeMarker.js\":\"cb95c70aff475288\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-mirror/diagnostics.js\":\"69c98e5c2761667a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-mirror/fileSystemAccess.js\":\"98aa532ad28770e6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-mirror/filenames.js\":\"99d14a4e629b1d85\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-mirror/index.js\":\"5fdf7131549f0468\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-mirror/mirror.js\":\"b5349f7dfed0feb8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-mirror/runLock.js\":\"9919e60579bdaf00\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-mirror/runtimeHealth.js\":\"20cd82e1868d3b9a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-mirror/schedule.js\":\"8931139bb3719f2a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/db-mirror/store.js\":\"4be03d1216068c34\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/default-themes/index.js\":\"9a3490fd16470104\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/default-themes/themes.js\":\"b5de05682c214c65\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/diagnostics/facet.js\":\"17424d5f9a96ac59\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/diagnostics/useDiagnostics.js\":\"88fa61a40cbe8802\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extension-prompts/dismissals.js\":\"031770946d8ee4f2\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extension-prompts/index.js\":\"26c69da53f5ea010\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extension-prompts/status.js\":\"143c29cb767a4801\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extension-prompts/store.js\":\"a70ab607513c1417\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"e34b1227c78c3bfc\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extensions-settings/ExtensionsSettings.js\":\"9efb09ba7c1a5a83\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extensions-settings/actions.js\":\"f8e6184029dc3655\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extensions-settings/config.js\":\"d18a7673143abd26\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extensions-settings/dataExtension.js\":\"1adaf1e2c6fffd04\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extensions-settings/effect.js\":\"9f3448fb0c2e5ff5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extensions-settings/index.js\":\"c08d28f85eb2ff07\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extensions-settings/propertyEditorOverride.js\":\"df6fb08414d19f12\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extensions-settings/useToggleTree.js\":\"f12aab72dd393ae3\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extract-type/ExtractTypeDialog.js\":\"c6795e6eedb72163\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"079c5f32b1ca343f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extract-type/PropertyShapePicker.js\":\"853a7ca19f969bee\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extract-type/action.js\":\"1e561762573fc1f8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/extract-type/index.js\":\"ae290ca71b0ba2b2\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/find-replace/FindReplaceDialog.js\":\"0e81eef3b9213861\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/find-replace/HeaderItem.js\":\"3e89b8ca071bda7a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/find-replace/dataExtension.js\":\"5c4e6a5dcff04b69\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/find-replace/index.js\":\"af9403f9a805092f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/find-replace/search.js\":\"5d696149bff48af6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/find-replace/toggleStore.js\":\"0094cf3046ee6c50\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/LocationPropertyEditor.js\":\"485d945dc905805e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/MapView.js\":\"bf47d4fe47aee6c2\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/blockTypes.js\":\"a06e07cc60023ebf\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/codeMirrorExtensions.js\":\"361bf656a2c5c457\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/createOrFindPlace.js\":\"88befa303b8f8193\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/currentLocation.js\":\"974bba53149d51ea\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/dataExtension.js\":\"56826a712b13aab8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/geoContentDecorator.js\":\"81cb549160f0ae76\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/googlePlacesClient.js\":\"454aef1526d985dd\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/index.js\":\"423b0148c243ccf7\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/locationsPage.js\":\"18a5d488e6dcbaf1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/mapViewport.js\":\"87f85bc8db96e027\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/pickCurrentLocation.js\":\"04c29de1ea322229\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/placeAutocomplete.js\":\"83ea19a13ed0c42e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/placeNameCollision.js\":\"e5a187f37f1fdd72\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/properties.js\":\"1829e96d68c0b894\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/propertyEditorOverrides.js\":\"31eaaa7dc78c612e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/query.js\":\"a4504ca2e2d9b1ff\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/geo/usePlaceSearch.js\":\"aacb6e168af48dbc\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"b2893b4125f84bcb\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"880ec8efa1c5a70d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"63cd259d9458cb6c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/grouped-backlinks/config.js\":\"ba2f4a6bfa3a82c7\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/grouped-backlinks/dataExtension.js\":\"8ff05c372fd026fa\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/grouped-backlinks/facet.js\":\"e6862efc60180d09\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/grouped-backlinks/grouping.js\":\"f3ac7bf4c8a463b1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/grouped-backlinks/index.js\":\"66d539bc96d7afaf\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"88885f7069ce8b94\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/grouped-backlinks/query.js\":\"4097259d4a1b50cb\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/grouped-backlinks/resolveConfig.js\":\"f806984fcb467af2\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"b671db4afff72a8d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"52e5ed14e4618cdc\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/html-document/HtmlDocumentContent.js\":\"9689d688de3bec88\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/html-document/HtmlFrame.js\":\"6fbbd49c4b747a7b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/html-document/actions.js\":\"1927694f7efce5f6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/html-document/blockType.js\":\"dac98aead468f7d0\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/html-document/confirmRunScripts.js\":\"a268e9c5878eff33\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/html-document/dataExtension.js\":\"89c87e763fe55c96\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/html-document/frameAnnotations.js\":\"4553cf9fc68efb9e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/html-document/frameDocument.js\":\"eec56534ca7105f9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/html-document/frameTheme.js\":\"24de89878d62a55a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/html-document/index.js\":\"392f69c82ae0e3df\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/html-document/scriptConsent.js\":\"18a1302f4537f52d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/html-document/sourceMap.js\":\"29080510d0b29830\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/html-document/useDocumentScripts.js\":\"c0bcde0027298cc5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/interaction-metrics/index.js\":\"f90b36c99a7850d9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/interaction-metrics/record.js\":\"564972c1e239620f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/interaction-metrics/recordStore.js\":\"8d6d2eb8d95e7550\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/interaction-metrics/responsiveness.js\":\"71c62bdaa5d3c810\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/interaction-metrics/schedule.js\":\"8ad68e96874f2436\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/interaction-metrics/sessionContext.js\":\"9c6a966ce4f5c2cc\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"e2f9eca68868d88c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"7ea612eeb04b84fa\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/keybindings-settings/actions.js\":\"408076832f510307\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/keybindings-settings/config.js\":\"037cefd57477b58c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/keybindings-settings/dataExtension.js\":\"56d597035bba7a1b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/keybindings-settings/effect.js\":\"fe930f805cca1f82\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/keybindings-settings/index.js\":\"2ec8b0d9f362b7fc\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/keybindings-settings/keyCapture.js\":\"a84a701360372a36\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/keybindings-settings/overrideStore.js\":\"1c049f345702ead3\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"2a68a139181e11d5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/left-sidebar/HeaderItem.js\":\"b83c16ef8afb6989\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/left-sidebar/LeftSidebar.js\":\"75d2de17ccd62dc0\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/left-sidebar/actions.js\":\"77f290b60131a79f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/left-sidebar/facet.js\":\"f148926e62b210ce\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/left-sidebar/index.js\":\"e381c8c7c8a45e1a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/left-sidebar/shortcuts.js\":\"e52d9a1ef23d4923\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/left-sidebar/toggleStore.js\":\"a838c69b32803055\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/merge-blocks/MergePicker.js\":\"d4cfd588d3f0c915\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/merge-blocks/index.js\":\"c911ca6574e8ae4e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/merge-blocks/mergeAction.js\":\"1eddb5fbca06053b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/merge-blocks/strategy.js\":\"35ee2289e38b8d96\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/mobile-bottom-nav/Button.js\":\"f7c9acc15c479408\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"8366c2e94cbf64d3\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/mobile-bottom-nav/defaultItems.js\":\"1d0d82cc3be75c7c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/mobile-bottom-nav/facet.js\":\"ecb7e4a79a2c2e4e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/mobile-bottom-nav/index.js\":\"9f686141f9fcab88\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"5c53a60ae33aae9f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/mobile-keyboard-toolbar/actions.js\":\"7d1f411f0e9bea3e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"78d58ea2e122424d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/mobile-keyboard-toolbar/facet.js\":\"5faae52f9b988046\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/mobile-keyboard-toolbar/index.js\":\"75fcb5fba416529d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/move-blocks/MoveDestinationPicker.js\":\"96013aa4f2d7742e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/move-blocks/blockSubtreeMembership.js\":\"10191b6dc496d15b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/move-blocks/contextMenuItem.js\":\"251fad44af637eb2\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/move-blocks/index.js\":\"ae553d1b2daa9f35\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/move-blocks/moveAction.js\":\"e90f238e7c45a5bf\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/move-blocks/moveBlocks.js\":\"8625d57a17ad5abe\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/move-blocks/selectionAfterMove.js\":\"9c405e5d3c29f71c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/onboarding/TutorialBanner.js\":\"43703b3fe8b157e2\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/onboarding/action.js\":\"ddfb94b318f6eacc\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/onboarding/bannerDismissal.js\":\"861668e56501638d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/onboarding/documents/cheatSheet.js\":\"86d2f86bd8dede8a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/onboarding/index.js\":\"ce2873bfcee64d98\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/onboarding/keys.js\":\"a930dffa3e3f08a8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/onboarding/landing.js\":\"1a046c93cab687e4\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/onboarding/outline.js\":\"4d221ff8ef62930d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/onboarding/seed.js\":\"ba459306e40bf615\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/perf-monitor/PerfTrendDialog.js\":\"e7e11bb2d8c847d4\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/perf-monitor/analyze.js\":\"0459cb376e751ae2\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/perf-monitor/diagnosticsSource.js\":\"8f292cb5acf87077\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/perf-monitor/index.js\":\"d63837a15cab01dc\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/perf-monitor/load.js\":\"09e3d3744e90d0f5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/perf-monitor/monitorRun.js\":\"ea00ec45ad0861b4\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/perf-monitor/schedule.js\":\"2153d78bb5273f80\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/perf-monitor/series.js\":\"2b048ea34c1f646b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/perf-monitor/store.js\":\"fa879d6fe22f7496\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/perf-monitor/trendAction.js\":\"8ea1ed66a628893d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/perf-monitor/verdict.js\":\"f8c573d59cc4889a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/plain-outliner/clickToEditAction.js\":\"f5cb78349fa34d62\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/plain-outliner/index.js\":\"a849f09988789f74\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/plain-outliner/interactions.js\":\"b8f02a2f8e51c52a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"3bf109b3fdd03d30\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/properties-migration/MigrationGate.js\":\"6707a6c4eb147922\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/properties-migration/MigrationGateDialog.js\":\"d6bc18400bf110d6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/properties-migration/action.js\":\"6b6c1328d8cb446b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/properties-migration/index.js\":\"7f9d5c6da7e03a1b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/properties-migration/localRunMessage.js\":\"1940a4e9fa1df774\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/properties-migration/plugin.js\":\"5b277a830950ac1c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/properties-migration/progressReport.js\":\"b373ee7e0390fc20\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/properties-migration/sweepProgress.js\":\"38b49d4ae875575a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/property-rows/FieldRowRenderer.js\":\"0f3f06fe9bdb22a3\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/property-rows/ValueRowRenderer.js\":\"cf23f8c610ed6a58\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/property-rows/actions.js\":\"6bd9da11cb594120\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/property-rows/autocomplete.js\":\"e6483f14afb1c07e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/property-rows/fieldRow.js\":\"fd36edfe29263a4a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/property-rows/index.js\":\"f58fa7d0eb0542f5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/property-rows/referenceWarning.js\":\"f52a0a1b82345486\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/property-rows/valueAutocomplete.js\":\"99d5c0bb2c95564f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/property-rows/valueSchema.js\":\"5b08c738b1ce13b5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/quick-find/HeaderItem.js\":\"3034102d568f9a90\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/quick-find/QuickFind.js\":\"c9128861ba39a097\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/quick-find/index.js\":\"e746ca9e69f3036d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/quick-find/recents.js\":\"b0b8b57667bc5887\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/quick-find/resultItems.js\":\"d200281ec041ff29\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/quick-find/selection.js\":\"f2cac7c3f127c480\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/quick-find/toggleStore.js\":\"b3e1cf3262897797\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/recents/HeaderItem.js\":\"5d6284991a44e8d0\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/recents/RecentsPageBlockRenderer.js\":\"d3f1b6a624fe668d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/recents/grouping.js\":\"30d063246eb3fbec\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/recents/index.js\":\"e256703ad86952f1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/recents/target.js\":\"9ccfc2abe7395302\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/codeMirrorExtensions.js\":\"78a1d1b09a9100d6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/contentPrefill.js\":\"5303d5a654eef4c0\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/dataExtension.js\":\"aad84929ad3fdb17\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/index.js\":\"718866e41193e788\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"9007ad8fced5a629\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/invalidation.js\":\"128054a46fcbc9ea\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/localSchema.js\":\"20c0be8a14b11a27\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/markdown/blockrefs/index.js\":\"3de1abbf6743f771\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"f24847fc271527ee\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/markdown/index.js\":\"8903cc99bc2d24d8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/markdown/referenceNode.js\":\"28920b01860d9dd6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/markdown/remark-reference-occurrences.js\":\"093362c318281373\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"3101fa0ec7db4c9f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/markdown/wikilinks/index.js\":\"1de4bec14c62bd5f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"92be08fb0bfbe2d2\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"6fae7cb8505dfd51\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/mergeRetargetProcessor.js\":\"80a1522971f0a098\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/parseFence.js\":\"789806da41776653\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/referenceParser.js\":\"d0452ae3a474237a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/referenceProjection.js\":\"a4d3722d98fbe212\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/referencesProcessor.js\":\"0c5a0f7d6b551d68\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/renameProcessor.js\":\"52634738cdad7d31\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/references/spanReplacement.js\":\"f9dfda9ce780bb26\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/rich-paste/htmlToOutline.js\":\"7fc066398c42e46b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/rich-paste/index.js\":\"2e3cd90e9ba14965\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/rich-paste/normalizeClipboardDom.js\":\"9acb22ad05531678\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/rich-paste/pasteDecision.js\":\"a5d9bbd4a7152a7b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/action.js\":\"ddad85cedf0ca36f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/blockIds.js\":\"96ee5f7654a9009d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/content.js\":\"6f38365b43626e8e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/effect.js\":\"146bd84986fb0dcc\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/ids.js\":\"de21522176360457\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/import.js\":\"a47f44a1defba3a7\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/index.js\":\"e8029626c4881dcf\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/plan.js\":\"54f00d0e7bb3cdbe\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/plugin.js\":\"83a3de5caaadb803\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/promotion.js\":\"71d3b4126b76ee1c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/properties.js\":\"db7616c0f58c81ed\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/references.js\":\"7a87317f78d790d7\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/report.js\":\"6555ff641a8b08ad\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/roamMemo.js\":\"e4f58e5a8c6602a9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/runtime.js\":\"85586c85cb28c9a9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/schemaReconciliation.js\":\"42bec54603c1cab2\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/srsMarkers.js\":\"b219efe9c291878c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/todo.js\":\"14cb27f863fa1c79\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/typeCandidates.js\":\"ba18afc0f48632a5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/roam-import/types.js\":\"5f21b8d0a3191ef0\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/search-health/index.js\":\"8dd440c456ab5530\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/search-health/store.js\":\"902e91ae4e2e8a59\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/shortcut-help/HeaderItem.js\":\"37f7b6b9c2d241c1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"0c77562f6f848467\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/shortcut-help/index.js\":\"7e2d9ebb1711a4c9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/shortcut-help/model.js\":\"8acf9e1efa427b74\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/shortcut-help/toggleStore.js\":\"9238122bd101068d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/shortcut-help/useKeyInspector.js\":\"46289c4e2c98bb34\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"5e2911b5cf325f60\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/spatial-navigation/ShellDecorator.js\":\"710fd7d27a6310ed\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/spatial-navigation/actions.js\":\"7bbcf6f354aa8596\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/spatial-navigation/exclusionsFacet.js\":\"be2d68038208988a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/spatial-navigation/index.js\":\"4e20f36f89341a3f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/spatial-navigation/shell.js\":\"9e92f2077c50059c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/spatial-navigation/surface.js\":\"0cec5127b2cb060e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/spatial-navigation/walker.js\":\"bcf8d7842557ef69\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-rescheduling/RescheduleToast.js\":\"f7e477a141195a8e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-rescheduling/dataExtension.js\":\"762305140e9b17d3\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-rescheduling/index.js\":\"70844d94f24b3781\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-rescheduling/indicator.js\":\"b6117e64ad31d1ca\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-rescheduling/moveSrsState.js\":\"cfc2d6a9ae134302\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"a50d0706f77c05f6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-rescheduling/scheduler.js\":\"9b49a11a485935e1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-rescheduling/schema.js\":\"9ce45865f494c967\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"c47a8467ee9e0ef5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-rescheduling/srsClipboard.js\":\"377df318f2e6ba4a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"f3df636d41386898\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/DailyNoteReviewHint.js\":\"11186c17aaf96a2b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/DeckPicker.js\":\"4fcce5ad83dc02df\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/ReviewControls.js\":\"33250490aec2004b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/ReviewDeckRenderer.js\":\"9757035bebb715c1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/ReviewSession.js\":\"ff691b778ecef662\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/actions.js\":\"4b2cff080fddbad2\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/archive.js\":\"692da825165145ef\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/dataExtension.js\":\"6d70132a3d903fc7\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/deck.js\":\"7e73ca4e97c88023\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/dueQuery.js\":\"039c020551363764\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/gradeDecision.js\":\"0ba9cf1cf5aece7f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/index.js\":\"ef0e932b4e578dee\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/keyHints.js\":\"e9fdc7719eebc2ab\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/reviewCardLayout.js\":\"ef1d11c1bf80d880\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/reviewProgress.js\":\"aebdddf845279fc1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/schema.js\":\"02e203083d1ec0e8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/srs-review/useDueCards.js\":\"4c3dfcbc7c1ab3a0\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/startup-metrics/index.js\":\"2175594ce3fb7c89\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/startup-metrics/record.js\":\"8e9298c215d8b303\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/storage-persistence/index.js\":\"c4b3198bb16a25e1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/storage-persistence/persistenceStatus.js\":\"3faa35c1cf88fa88\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/storage-persistence/requestAction.js\":\"75df91bb047079af\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/supertags/TypeChipsDecorator.js\":\"cbe8c49bb6a404a5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/supertags/codeMirrorExtensions.js\":\"30d00e9971ad3604\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/supertags/index.js\":\"089e5595236fcfe5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/supertags/typeAutocomplete.js\":\"c23ec48a352e514b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"1d7cb8909e65725d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/swipe-quick-actions/actions.js\":\"e6b3b8eb9bf03c53\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/swipe-quick-actions/anchor.js\":\"c6d7c27f8bfb8d7b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/swipe-quick-actions/events.js\":\"47a40d45071167e7\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/swipe-quick-actions/gestureActions.js\":\"6f11b86ca9feb9bc\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/swipe-quick-actions/index.js\":\"fd54becd8ce90c9b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"3b795a38e2e3cc3d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/sync-metrics/collect.js\":\"b6f9a1980bea3a78\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/sync-metrics/index.js\":\"ee0bf61e1dfa84cf\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/sync-metrics/record.js\":\"38fa3154ea1565db\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/system-status/RejectionDialog.js\":\"e9fdfe520807fd8b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/system-status/SystemStatusHeaderItem.js\":\"87b76cc45613ec88\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/system-status/index.js\":\"5f1eb98cc9be6a00\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/system-status/model.js\":\"35f7bf9f012393ec\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/system-status/queueCounts.js\":\"05b7569b72dd3ed9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/system-status/rejectedHelpers.js\":\"aef52c7311402164\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/system-status/rematerializeAction.js\":\"03afacae5644b05e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/system-status/useHysteresis.js\":\"e8e481c9f0e1683e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/ColumnHeaders.js\":\"adc66536fd50d72d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/QueryUi.js\":\"f50367a622c02ef1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/TableLayout.js\":\"44a93a1f10137dab\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/actions.js\":\"1bcbee0a181a8f8f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/cellEdits.js\":\"2cc28392c8dcb00b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/childrenViews.js\":\"2d375e12660fee32\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/columns.js\":\"3aa2898d29aa7a1f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/controller.js\":\"d3bd91e7819dd3be\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/convert.js\":\"38eba06ca5a28e03\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/dataExtension.js\":\"23a4ff93cc3dae36\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/index.js\":\"4e9be3138c3a7ecc\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/keys.js\":\"f39c2b27b6130be5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/model.js\":\"5452c66aba5470b6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/query/QueryText.js\":\"87208217659f2a71\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/query/backfill.js\":\"aee6dccc5f957df1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/query/completion.js\":\"8043ec4c3f9e6c19\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/query/format.js\":\"6b8cc1ea8fd2b54e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/query/parse.js\":\"ac0ce9545bae479b\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/query/queryValue.js\":\"e686c6ec6a50938d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/query/registrations.js\":\"9237fe349118787e\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/query/source.js\":\"791633f7c60237ed\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/registry.js\":\"c2fcec4ad68aa3cd\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/rowGutter.js\":\"57a60a483e850eec\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/rowVerbs.js\":\"c72b2e6e002b12e5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/schema.js\":\"ed01382e7d7493d9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/tables/sort.js\":\"41c3b050c6916a24\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/theme-toggle/effect.js\":\"a4fc302d87045cf1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/theme-toggle/index.js\":\"5b61c3055ac22cdf\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/theme-toggle/theme.js\":\"f250c5f9c5d9ece5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/todo/actions.js\":\"db8898cfd56e8546\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/todo/dataExtension.js\":\"857435c9a34e8c9c\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/todo/index.js\":\"58c1a7deeca88a0a\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/todo/schema.js\":\"3dffa9de6621696d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/touch-selection/TouchSelectionLayer.js\":\"5b53eb6415f091bf\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/touch-selection/actions.js\":\"a3cf9dc2557019d2\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/touch-selection/defaultItems.js\":\"93cd37edcd9001d8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/touch-selection/facet.js\":\"bab9a12b1cdbb2a9\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/touch-selection/holdRecognizer.js\":\"52e94278ae057d1f\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/touch-selection/index.js\":\"46583aee8be5b8f1\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/update-indicator/UpdateIndicator.js\":\"32f52348ce5a8045\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/update-indicator/index.js\":\"0fcd22944e13cfc3\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/update-indicator/loadTimes.js\":\"6dd5ee4b8367b3ed\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/video-player/VideoNotesRenderer.js\":\"aedec9c1ac976db8\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/video-player/VideoPlayerRenderer.js\":\"14dbf7000387e1c7\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/video-player/VideoTimeStamp.js\":\"3aefd22f72a4540d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/video-player/actions.js\":\"57aeba5075c56338\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/video-player/index.js\":\"0c6398550de69dd5\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/video-player/markdown.js\":\"b0d68bac6ffab338\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/video-player/notes.js\":\"982cead3bf669cba\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/video-player/registry.js\":\"c9cccfb164cb929d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/video-player/remark-timestamps.js\":\"454490bc8639fb31\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/video-player/view.js\":\"ae0adb9489eac32d\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/vim-link-hints/LinkHints.js\":\"c1f2c002f51c38f6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/vim-link-hints/index.js\":\"91bf3d651a59cc32\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/vim-link-hints/model.js\":\"2e766ff7f5fba052\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/vim-link-hints/settings.js\":\"8ef0933013f36610\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/vim-normal-mode/actions.js\":\"442c66b013d03af6\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/vim-normal-mode/index.js\":\"f301e46e5beb9e89\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/vim-normal-mode/interactions.js\":\"9b9941befdbca5da\",\"/knowledge-medium/pr-preview/pr-1964/src/plugins/workspace-header/index.js\":\"284acb787bfd23f8\",\"/knowledge-medium/pr-preview/pr-1964/src/registerServiceWorker.js\":\"204aadcb45af083b\",\"/knowledge-medium/pr-preview/pr-1964/src/requestPersistentStorage.js\":\"8e94ccab901bca96\",\"/knowledge-medium/pr-preview/pr-1964/src/services/authRequestDeadline.js\":\"cf0ef9f2d7bd99ce\",\"/knowledge-medium/pr-preview/pr-1964/src/services/authStorage.js\":\"5182f1db3b9823f3\",\"/knowledge-medium/pr-preview/pr-1964/src/services/powersync.js\":\"d87cc8766a474952\",\"/knowledge-medium/pr-preview/pr-1964/src/services/supabase.js\":\"19b9065cbcaa644b\",\"/knowledge-medium/pr-preview/pr-1964/src/services/uploadErrorClassifier.js\":\"81de0cb65ff00698\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/ActiveContexts.js\":\"fdd23d4387219c43\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/HotkeyReconciler.js\":\"8ce9d0456f0bb5c7\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/WipeLocalDataDialog.js\":\"fd0c4eac5d98aa2e\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/actionDispatch.js\":\"693f8170063d4007\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/actionKeyHints.js\":\"f0c9c394a0544635\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/actionRefItems.js\":\"756cd9108cadea0f\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/applyKeybindingOverrides.js\":\"05bdbf0b608d789f\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/blockActions.js\":\"276a5fe3a5f14d43\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/blockMergeGesture.js\":\"67d2cfb35906da9f\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/canonicalizeChord.js\":\"3e88c3a4e65b1499\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/defaultContexts.js\":\"4cf4f03f08bda607\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/defaultShortcuts.js\":\"a9335a1140f38fe2\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/effectiveActions.js\":\"bf673bca2b32441e\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/formatChord.js\":\"c2a0d06743c49cc7\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/gestureAction.js\":\"b417138e1c42e55d\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/gestureBinding.js\":\"dd9d832eecd1192b\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/holdRegistry.js\":\"7734f8115b854973\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/keybindingConflicts.js\":\"1c046328109455a6\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/keybindingOverrides.js\":\"029548b3c13e795a\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/pointerAction.js\":\"57bf155d690dbb52\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/resolve.js\":\"1cd016ea42b8f1d0\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/runAction.js\":\"cf1362d8e85579db\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/sequenceMatcher.js\":\"2ed9221b57341310\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/types.js\":\"01f264a5204ec317\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/useActionContext.js\":\"f16340033c995eb9\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/useActionDiscovery.js\":\"ddac677a891d4b15\",\"/knowledge-medium/pr-preview/pr-1964/src/shortcuts/utils.js\":\"ceb6676ead5ce6a2\",\"/knowledge-medium/pr-preview/pr-1964/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1964/src/sw/bootStore.js\":\"93d71d089b9f5963\",\"/knowledge-medium/pr-preview/pr-1964/src/sw/previewDatabases.js\":\"2ea60e2421745d6f\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/byteTransform.js\":\"93ef90e3fc515d10\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/attachmentCleaner.js\":\"7bb0f28b025e0380\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/bundle/attachmentParts.js\":\"7b4f7dfa876d7220\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/bundle/bundleParts.js\":\"e40fbc365934e5ab\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/bundle/bundleRecord.js\":\"773f9d9267a53289\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/bundle/manifest.js\":\"5348d7934f89f3fc\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/bundle/takeBundle.js\":\"2f0025035f694400\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/bundle/verifyBundle.js\":\"6b8fcbdea4768cfa\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/cleaningStage.js\":\"9c45b05da1f8a9bd\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/conversionKey.js\":\"8c2865371a78702c\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/conversionServer.js\":\"b6526acfc1fdbbf3\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/flip.js\":\"c2e526738f7a15dd\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/flipAttempts.js\":\"d7b0be8cbd3b9c57\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/pages.js\":\"6e4b39578c3d89fa\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/preflight.js\":\"fe1bc27fbb137506\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/reseal.js\":\"bb06bbeb00728762\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/runConversion.js\":\"e95d26331292f8ec\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/runLock.js\":\"732b8020b32a14e9\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/sealing.js\":\"9669c5d261d49119\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/sealingStage.js\":\"b66979224bad2b96\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/stage.js\":\"27e14b5c7fd74fc5\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/conversion/verifyReseal.js\":\"58a2102056f10a8f\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/crypto/aad.js\":\"9cf8f34cb8ca954f\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/crypto/aead.js\":\"4968e3c9766ca0d3\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/crypto/base32.js\":\"59a70af8bb3b40e4\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/crypto/base64url.js\":\"65e904ea6d58d5e2\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/crypto/binaryEnvelope.js\":\"9d36d6932ccf8411\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/crypto/byteAead.js\":\"7e87612a1ec85ae0\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/crypto/canary.js\":\"720bd98194e2204c\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/crypto/contentHash.js\":\"86d7a9f13a90a9fa\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/crypto/contentKey.js\":\"8670cc86ace8b11c\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/crypto/derivedIdNamespace.js\":\"1cc0fad41bd52db2\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/crypto/envelope.js\":\"b1cac3e3abe298e4\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/crypto/hex.js\":\"2ceb47103203053c\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/crypto/sha256Hex.js\":\"e7387bde041b7b64\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/crypto/workspaceKey.js\":\"e208af57a9e811c6\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/keys/conversionState.js\":\"e493d99f0eaa1afe\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/keys/flows/createEncryptedWorkspace.js\":\"fa66e2feada256e8\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/keys/flows/pastedKey.js\":\"2f458063745d9d10\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"368e20211d3610cc\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/keys/flows/upgradeWorkspacePin.js\":\"31094d275663dbf7\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/keys/keyStore.js\":\"e92c02069f561818\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/keys/mintWorkspaceKey.js\":\"cd8d1040b1c8f08a\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/keys/modePin.js\":\"b5fcc5c228a76c42\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/keys/openWorkspaceKeys.js\":\"8adcac605cf17467\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/keys/resolveWorkspaceEntry.js\":\"87b358156f97375a\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/keys/resolver.js\":\"7e2cabcd6d8366a5\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/keys/workspaceAccess.js\":\"bd7f44b6fc5fa905\",\"/knowledge-medium/pr-preview/pr-1964/src/sync/transform.js\":\"efd92c38463a633a\",\"/knowledge-medium/pr-preview/pr-1964/src/themeBootDefaults.js\":\"293c5898f32b94cb\",\"/knowledge-medium/pr-preview/pr-1964/src/types.js\":\"e3ba6636b3b96ad5\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/ClientLocalSettings.js\":\"1b03d9e305deabda\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/abortableSleep.js\":\"ffa38ee2598ca0af\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/array.js\":\"6e467e30494badb3\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/backlinkAutocomplete.js\":\"db734c02dc34b0ec\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/blockCrumbs.js\":\"ffd81d1b06cc459d\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/blockrefAutocomplete.js\":\"044de1e1de9a2f58\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/cadencedIdleJob.js\":\"69cb34c06367d3a5\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/callbackSet.js\":\"8d59a55ed38369c7\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/clientId.js\":\"c9cda957ed17bc75\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/codemirror.js\":\"61b05ad3e8e66fd1\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/codemirrorCompletion.js\":\"6e5ec0fdc3efbf7c\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/copy.js\":\"6e0d3508e8c46408\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/dailyPage.js\":\"0aff8e7fa630ddeb\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/dbForensics.js\":\"885df81a9f3115da\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/dbForensicsHooks.js\":\"d0a2973b3674e6a2\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/deleteBlockThroughUi.js\":\"eb7fc980462f3b9f\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/dialogs.js\":\"abefccaace55e098\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/dom.js\":\"d7f0958e2b3d3acd\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/downloadBlob.js\":\"75a9bba2c5997bf7\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/drawnWalk.js\":\"f159efbf8322d714\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/exportSqliteDb.js\":\"55263edd51334712\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/fileSystemAccess.js\":\"99b1ca05488dface\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/flipSlide.js\":\"c2f5abb30f048ba3\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/fnv1a.js\":\"c04458eb1687f4e8\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/formatBytes.js\":\"c7133a92a6b28718\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/fuzzyRank.js\":\"ffe3df0accd5c1f6\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/idbKeyedStore.js\":\"b811a8d7cd2bb9f8\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/idleCallbackPolyfill.js\":\"5674e8b0bd31bea4\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/keyboardAwareScroll.js\":\"465549f4a386d547\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/keyboardViewport.js\":\"a61dfdc35837c87d\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/lastWorkspace.js\":\"535e92b835f2b081\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/layoutColumns.js\":\"d7bb14e0d7d27ffd\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/layoutSessionDom.js\":\"19cc1937a878628f\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/layoutSessionId.js\":\"0334aa694d654ee5\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/linkClickGestures.js\":\"c8748a7ee13c1ddd\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/linkTargetAutocomplete.js\":\"e6b5429fe253534f\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/localDbCorruption.js\":\"e86fc7c0ed2153f3\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/localDbRecovery.js\":\"e9d444e56269b0f2\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/markdownParser.js\":\"fcb7dcc6af11302e\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/memoize.js\":\"55524cf804a5a6f4\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/nameFieldCommit.js\":\"3cd7a4374b62e3e8\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/nameList.js\":\"f7f86732d2578260\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/navigation.js\":\"25afea993739525d\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/omnilinerNamespace.js\":\"c23b5b89ba0826ba\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/opfsPageScan.js\":\"3d081d34f9ba2aeb\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/panelClearance.js\":\"3be25c5125131c07\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/panelHistory.js\":\"b43b1b7ff68d687f\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/panelLanes.js\":\"fbc6edce19cc6dd5\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/panelLayoutProjection.js\":\"78e691f38b0341a4\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/panelScrollAnchor.js\":\"03f51eba67112401\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/panelUrlFlags.js\":\"dd7e4d3378623f27\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/platform.js\":\"7e4e3c9b71b7d9e4\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/pluralize.js\":\"5790a202cd98b6e6\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/propertyCreation.js\":\"680e57816429c34b\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/propertyNavigation.js\":\"0881f1752ac87332\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/propertyValueContext.js\":\"7533304aea4e9273\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/react.js\":\"4d150485cafdc91b\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/relativeDate.js\":\"c09ebaf801fed4a2\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/relativeTime.js\":\"9747e1815fe9fbb9\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/renderScope.js\":\"d8b2702af49afc36\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/resolvedThenable.js\":\"e3e3bd8fb6d975d3\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/routing.js\":\"a6b14bac281344d9\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/safeMode.js\":\"922bbb94cbb91b44\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/scheduleIdle.js\":\"251ba0a91b695c86\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/screenWakeLock.js\":\"a4ea32e027a0ef1b\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/selection.js\":\"f5408b166ff6b8bb\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/softKeyboardGrab.js\":\"cc6143096246cc6c\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/startupTimeline.js\":\"cfe6c86655c2fbe4\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/state.js\":\"c3de6a096e7e2b5a\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/string.js\":\"b09f127d02ebd8c6\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/surfaceZoom.js\":\"a638daca50a58dd8\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/time.js\":\"16553cc2cecbaf7f\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/toast.js\":\"10441102af049111\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/toggleStore.js\":\"483274d40ff2da5d\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/untilStopped.js\":\"e9a72f10a6a1efae\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/userActivity.js\":\"4d16db76077e022b\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/viewTransition.js\":\"bb83465f93c78138\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/viewport.js\":\"b35770cca4e9b22c\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/webLock.js\":\"bc6a9f9b7c15b659\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/workspaceRecovery.js\":\"00d0d201762cbbc2\",\"/knowledge-medium/pr-preview/pr-1964/src/utils/workspaceSnapshotStore.js\":\"34428c58e142286e\",\"/knowledge-medium/pr-preview/pr-1964/src/vendor/react-compiler-runtime.js\":\"e541d3d1234a7d89\",\"/knowledge-medium/pr-preview/pr-1964/src/vendor/react-dom-client.js\":\"8373a314c42ed74d\",\"/knowledge-medium/pr-preview/pr-1964/src/vendor/react-dom-server-edge.js\":\"9798d85d9f586b30\",\"/knowledge-medium/pr-preview/pr-1964/src/vendor/react-dom-server.js\":\"7c63a265067b7cdf\",\"/knowledge-medium/pr-preview/pr-1964/src/vendor/react-dom-static-edge.js\":\"e9142fe7c5124100\",\"/knowledge-medium/pr-preview/pr-1964/src/vendor/react-dom-static.js\":\"921fba43050122bd\",\"/knowledge-medium/pr-preview/pr-1964/src/vendor/react-dom-test-utils.js\":\"b91239aba52f5da5\",\"/knowledge-medium/pr-preview/pr-1964/src/vendor/react-dom.js\":\"12e9bfd252e3b205\",\"/knowledge-medium/pr-preview/pr-1964/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1964/src/vendor/react-jsx-runtime.js\":\"f9787f6a791a05c7\",\"/knowledge-medium/pr-preview/pr-1964/src/vendor/react.js\":\"a42439a5086e9ede\",\"/knowledge-medium/pr-preview/pr-1964/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1964/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1964/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

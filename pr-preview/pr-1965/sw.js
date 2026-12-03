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
		buildId: "a172f2a41635-fac8a0f8",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1965/\":\"559887124a88a95b\",\"/knowledge-medium/pr-preview/pr-1965/index.html\":\"559887124a88a95b\",\"/knowledge-medium/pr-preview/pr-1965/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1965/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1965/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1965/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1965/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1965/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1965/app.css\":\"aecd838431901431\",\"/knowledge-medium/pr-preview/pr-1965/assets/FacadeVFS-BksZFC-a.js\":\"57d2a6c2303ed102\",\"/knowledge-medium/pr-preview/pr-1965/assets/OPFSCoopSyncVFS-BYgkgBT5.js\":\"b8b9940cdbad68a4\",\"/knowledge-medium/pr-preview/pr-1965/assets/OPFSWriteAheadVFS-D1mTB5Jy.js\":\"5089b022bdc92c8a\",\"/knowledge-medium/pr-preview/pr-1965/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1965/assets/wa-sqlite-async-4gmnEMy9.js\":\"0ed00c114b4520b1\",\"/knowledge-medium/pr-preview/pr-1965/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1965/assets/wa-sqlite-xnStmid5.js\":\"a1f4d33c41d12042\",\"/knowledge-medium/pr-preview/pr-1965/assets/worker-DLeWyBw_.js\":\"5f99e720a5093411\",\"/knowledge-medium/pr-preview/pr-1965/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1965/chunks/app-CS66XJL0.js\":\"c3d7d10eb1dd3eeb\",\"/knowledge-medium/pr-preview/pr-1965/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1965/index.js\":\"45494057285ba138\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1965/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1965/assets/AccessHandlePoolVFS-C_9GpEBd.js\":\"4656d4e8890122b7\",\"/knowledge-medium/pr-preview/pr-1965/assets/IDBBatchAtomicVFS-eKuQzBog.js\":\"fad240cd88771574\",\"/knowledge-medium/pr-preview/pr-1965/assets/MemoryVFS-CXQ4Sfjn.js\":\"fa42b7400010788a\",\"/knowledge-medium/pr-preview/pr-1965/assets/SimpleOpfsFileSystem-CeJxIHGM.js\":\"87190ab19abaeaae\",\"/knowledge-medium/pr-preview/pr-1965/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1965/assets/mc-wa-sqlite-DAX58jys.js\":\"de189bf3c998b8fa\",\"/knowledge-medium/pr-preview/pr-1965/assets/mc-wa-sqlite-async-BFy9R9fn.js\":\"5b9a3cb5852a2cdc\",\"/knowledge-medium/pr-preview/pr-1965/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1965/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1965/chunks/AccessHandlePoolVFS-D7Tslqeo.js\":\"2a97bfd532943018\",\"/knowledge-medium/pr-preview/pr-1965/chunks/FacadeVFS-D6OZmZ7m.js\":\"a3de302e2e075f92\",\"/knowledge-medium/pr-preview/pr-1965/chunks/IDBBatchAtomicVFS-BBMgKzYW.js\":\"cc63a0b5fab6c66f\",\"/knowledge-medium/pr-preview/pr-1965/chunks/MemoryVFS-CS_1VEmY.js\":\"89664c6b7aa43238\",\"/knowledge-medium/pr-preview/pr-1965/chunks/OPFSCoopSyncVFS-BvrRvsjL.js\":\"cabf0ab578d58611\",\"/knowledge-medium/pr-preview/pr-1965/chunks/OPFSWriteAheadVFS-DNW00Uqb.js\":\"abe15960f08bfd70\",\"/knowledge-medium/pr-preview/pr-1965/chunks/Preview-9xRbJbwQ.js\":\"0b9ea20a863bf1fb\",\"/knowledge-medium/pr-preview/pr-1965/chunks/SimpleOpfsFileSystem-Daltli6h.js\":\"70cc2bc7ac755dee\",\"/knowledge-medium/pr-preview/pr-1965/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1965/chunks/card-B0j8jkZU.js\":\"fb2573ac0ee40192\",\"/knowledge-medium/pr-preview/pr-1965/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1965/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1965/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1965/chunks/dist-WLux_oyp.js\":\"00e4bbe6842774e2\",\"/knowledge-medium/pr-preview/pr-1965/chunks/freezeExtensionImports-AlvIItrG.js\":\"f4030f71d458665c\",\"/knowledge-medium/pr-preview/pr-1965/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1965/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1965/chunks/mc-wa-sqlite-MVnNQ2JO.js\":\"981fdb67c02acc59\",\"/knowledge-medium/pr-preview/pr-1965/chunks/mc-wa-sqlite-async-BNpkoNB7.js\":\"761e9a4e8ed5246f\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-Ai_BSwGJ.js\":\"7dec7c51ac422395\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-BysAdo_M.js\":\"df3304b78f9ece20\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-CWVYx8K7.js\":\"0c9a742ed89dddf7\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-CbKEi4uK.js\":\"ae3c07c7c2b69279\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-D9e7SyFf.js\":\"a884d5630e222227\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-DQIhqtv2.js\":\"7cc8ebca2e8ab172\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-DRv1V7vv.js\":\"4903fdc32aae0895\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-_icjZkkR.js\":\"8045e1977fc6e021\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-dom-server-legacy.browser.production-BNem-_ns.js\":\"955f523bf77afb78\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-dom-server.browser.production-BFj03ZFI.js\":\"7be052e2012003d1\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-dom-server.edge.production-BswGPVIg.js\":\"1031b76f0fdbaf8d\",\"/knowledge-medium/pr-preview/pr-1965/chunks/server.browser-Dr4cp9Ik.js\":\"5b8bfa2e8c4d6915\",\"/knowledge-medium/pr-preview/pr-1965/chunks/textarea-BW2RjYVA.js\":\"110a3b065cced788\",\"/knowledge-medium/pr-preview/pr-1965/chunks/ui-ClU2Nt2_.js\":\"6ae4de9dd0bdf655\",\"/knowledge-medium/pr-preview/pr-1965/chunks/wa-sqlite-BlBQJsLn.js\":\"442d98ed3f095b55\",\"/knowledge-medium/pr-preview/pr-1965/chunks/wa-sqlite-async-uieluOSS.js\":\"c3dec70bc2930ad2\",\"/knowledge-medium/pr-preview/pr-1965/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1965/extension-utilities.css\":\"be3ad3b7890ad79c\",\"/knowledge-medium/pr-preview/pr-1965/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1965/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1965/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1965/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1965/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1965/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1965/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1965/src/App.js\":\"5402ccb49315f47d\",\"/knowledge-medium/pr-preview/pr-1965/src/appUpdate.js\":\"ef354feac294c128\",\"/knowledge-medium/pr-preview/pr-1965/src/appVersion.js\":\"75875da2ffc91654\",\"/knowledge-medium/pr-preview/pr-1965/src/bootstrap/initialLayout.js\":\"9ffec217af61465a\",\"/knowledge-medium/pr-preview/pr-1965/src/bootstrap/openWorkspaceData.js\":\"dac629697c52b3e4\",\"/knowledge-medium/pr-preview/pr-1965/src/bootstrap/resolveWorkspace.js\":\"447b86b31f62529a\",\"/knowledge-medium/pr-preview/pr-1965/src/bootstrap/workspaceBootstrap.js\":\"30275f1ebd680447\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockComponent.js\":\"795026befd87818a\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockCrumbs.js\":\"12e9e5a85dec2ca0\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockEditor.js\":\"328fb8f0fab401a5\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockLoadingPlaceholder.js\":\"bfd8dd3b8fa0cf75\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockProperties.js\":\"807b5dd54240a122\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockSearchPicker.js\":\"4ae7699d91ba3d1e\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ConfirmBulkDeleteDialog.js\":\"2ea533a5efddffcb\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ConsentDialog.js\":\"7219e7ba5392ce51\",\"/knowledge-medium/pr-preview/pr-1965/src/components/DividerHandle.js\":\"b891db0a8c8e2f62\",\"/knowledge-medium/pr-preview/pr-1965/src/components/DraftEditor.js\":\"c7964c516c8bfc33\",\"/knowledge-medium/pr-preview/pr-1965/src/components/GutterPill.js\":\"f3e1e25233a16522\",\"/knowledge-medium/pr-preview/pr-1965/src/components/Header.js\":\"1be5daf307e0345b\",\"/knowledge-medium/pr-preview/pr-1965/src/components/LazyBlockComponent.js\":\"6fe44a89d33594ac\",\"/knowledge-medium/pr-preview/pr-1965/src/components/Login.js\":\"4adebc030476c16d\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ZoomableSurface.js\":\"50743a0eb9e521bd\",\"/knowledge-medium/pr-preview/pr-1965/src/components/editModeKeepalive.js\":\"5ea72787ab1a2c8b\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyDisplay/PropertyDisplayScope.js\":\"a05bf7e0049541d8\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"5b40f97687f83179\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/RefPropertyEditor.js\":\"c3626d04ec593f76\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/RefTargetTypePicker.js\":\"e32e63ea0562cb65\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/SelectPropertyEditor.js\":\"8baa13876ba66cea\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/TypesPropertyEditor.js\":\"6471acdb10f5ff49\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/defaults.js\":\"a0e38c75fd849d91\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/kernelValuePresets.js\":\"f6214923e66ea0b7\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/selectablePresets.js\":\"68648f100d555028\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/typesPropertyUi.js\":\"07540e03dbfeea2e\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/AddPropertyForm.js\":\"2a98192a0b7b4ad8\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/PropertyPicker.js\":\"bb823485113dbe01\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/PropertyRow.js\":\"141bf5c72e70b41d\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/Rows.js\":\"4d309cf390fb8959\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/actions.js\":\"5aed6fb82754f7e8\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/declarationOnly.js\":\"601d757466df8f40\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/layout.js\":\"485a8e7ea9b7b38c\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/model.js\":\"c4901c34d7af1bcb\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/shapeUi.js\":\"79a31c9fff334f6c\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/shapes.js\":\"f8d240dfc9253783\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/usePropertyEditingActivation.js\":\"4e493334ffddf95d\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/visibility.js\":\"0d91282f316ef968\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanelSections.js\":\"1d2b30a63dbcde21\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/BlockEmbed.js\":\"f3a4d5d7511c401e\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/BlockLink.js\":\"544f93207c94467d\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/BlockRef.js\":\"fc88b488ef54041b\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/CompactReferenceLink.js\":\"8988900781fad225\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/ReferenceLink.js\":\"37707ba1644f1fbf\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/cycleGuard.js\":\"d8afee5225abbfee\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/cycleGuardContext.js\":\"e72647fa09c089a5\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/linkInteraction.js\":\"7febf0c8d8b74237\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/referenceLayout.js\":\"b14d0252fa03d599\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/useBlockRefAncestors.js\":\"90e603c41ad58a0d\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/BlockGutter.js\":\"d6cdf73c9387b8f4\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/BlockInfoDialog.js\":\"b091c9bd10bb2bf6\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/BlockReadText.js\":\"6bea23c6fedea4b6\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/BlockTypeBlockRenderer.js\":\"71bcdc849ffc293e\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/BulletHoverCard.js\":\"92e0da58b1c17167\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/CodeMirrorContentRenderer.js\":\"cc2f2cdeee9708a7\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"c4265cb9d8b2f013\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/ColumnResizeHandles.js\":\"f6d4eceb068e2771\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"a1406de09b6dec48\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/DefaultBlockRenderer.js\":\"f7d66e65aa42e3e6\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/LayoutRenderer.js\":\"0b140b323e42b383\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/MarkdownContentRenderer.js\":\"13f98478a196e3f3\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/MissingDataRenderer.js\":\"a3a4153f74f4b3aa\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/PanelRenderer.js\":\"99ca3e24834e715f\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/PropertySchemaBlockRenderer.js\":\"b1c5c5f6c648014f\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/TopLevelRenderer.js\":\"ef4f9e900888b310\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/blockGutterMode.js\":\"cbd571ebc197cbe8\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/blockTitleText.js\":\"72a5ec2311090d0d\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/fieldCreationKeydown.js\":\"fb761652fc5d469b\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/layoutRootContext.js\":\"7c01ff54167756df\",\"/knowledge-medium/pr-preview/pr-1965/src/components/typeChip/TypeChip.js\":\"369cf6d47c507186\",\"/knowledge-medium/pr-preview/pr-1965/src/components/typeChip/chipStyle.js\":\"34d0236db347e66f\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/anchored-floating.js\":\"51439f93acc51c97\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/button.js\":\"4cfa2e530bae791b\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/card.js\":\"2e2d1fcf68447987\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/checkbox.js\":\"b18befd0cc707fe9\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/collapsible.js\":\"00f282b3dac681a9\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/command.js\":\"fb1b89df33d8c289\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/context-menu.js\":\"49101954548473ec\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/dialog.js\":\"5553fb094ea3d00c\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/dropdown-menu.js\":\"4d143b78f6531f4f\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/floating-listbox.js\":\"70ec5acf5332030c\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/index.js\":\"00b0a8f611ec5231\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/input.js\":\"0526ab1f0a4be2ea\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/kbd.js\":\"25b4fc56d3175ff7\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/label.js\":\"de2edd94f14ed894\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/textarea.js\":\"2cd37cd7cfed6bb7\",\"/knowledge-medium/pr-preview/pr-1965/src/components/useEditModeYieldKeepalive.js\":\"040ffc01a0c308a7\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/BootFallback.js\":\"0a41614637e20b10\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/FocusedRowLazyMount.js\":\"218071346e4796ef\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/LazyViewportMount.js\":\"1dd7ffe98d45134b\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/LocalDbCorruptionFallback.js\":\"11a093f474fde5f3\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/error.js\":\"ca7c41399bb161ea\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/lazyMountRegistry.js\":\"6d57ba04d89d146a\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/suspense.js\":\"0a7009c42f18d5f2\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/CreateWorkspaceDialog.js\":\"de259f238685388d\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/PendingInvitations.js\":\"71a08024b7bb73d9\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/SyncProgress.js\":\"3f2f70a5b6561614\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/UnlockProgress.js\":\"745f03f89012c26b\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/WorkspaceKeyGate.js\":\"7caef9dd5f6dbdd2\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/WorkspaceSettingsDialog.js\":\"deaea8b585dd3979\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/WorkspaceSwitcher.js\":\"4fd8e8afcf561820\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/WorkspaceSyncGate.js\":\"a66e4b080a3923a0\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/ConversionFlow.js\":\"2cb70b8e9b30ec82\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/ConversionFlowHost.js\":\"f7a456836ccccf11\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/EncryptionSection.js\":\"c99079cb97baaa94\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/attachmentPrompts.js\":\"0eb0a544d91ff6cb\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/bundleFolderPrompts.js\":\"fe3e8ceb2a4039b7\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/conversionFlowDeps.js\":\"42a7b5d2f279edb3\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/conversionFlowStore.js\":\"58f4f899d622690f\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/flowUi.js\":\"1fbb7764b3b50004\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/useConversionRun.js\":\"c00ff31b9424947c\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/keyUi.js\":\"c934621e7820b7c3\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/useCloseOnKeyLoss.js\":\"e008d56b233bd5cf\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/useCloseOnServerE2ee.js\":\"7843ceed2254755f\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/workspaceUnlocked.js\":\"ca0986ce0fa12ea7\",\"/knowledge-medium/pr-preview/pr-1965/src/context/backgroundSubtree.js\":\"c07b4e10beb67ddb\",\"/knowledge-medium/pr-preview/pr-1965/src/context/block.js\":\"9a005c3037e12d11\",\"/knowledge-medium/pr-preview/pr-1965/src/context/layoutWsContext.js\":\"d98678c1467cfe93\",\"/knowledge-medium/pr-preview/pr-1965/src/context/propertyDisplay.js\":\"d973e17914644c37\",\"/knowledge-medium/pr-preview/pr-1965/src/context/repo.js\":\"ce71a3795f3e59ab\",\"/knowledge-medium/pr-preview/pr-1965/src/data/aliasClaim.js\":\"2b23074515b31e14\",\"/knowledge-medium/pr-preview/pr-1965/src/data/aliasSeatNamespace.js\":\"e6789bca2051769f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/blockData.js\":\"543407fb3f417927\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/blockType.js\":\"3349e7df2bc06bed\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/changeScope.js\":\"0b201c38c371908c\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/codecs.js\":\"d2417cd92e798795\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/derivedData.js\":\"f358cd02b70d5521\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/errors.js\":\"5a095064229bc010\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/events.js\":\"ff331033fa7f5f13\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/handle.js\":\"46c096075159b7aa\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/index.js\":\"5da3500e4604d464\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/mutator.js\":\"04adf2f4218effb1\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/processor.js\":\"7de96bd02bbd7caf\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/propertySchema.js\":\"915814db3cc65967\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/query.js\":\"138b18dba2ec2a8a\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/sameTxProcessor.js\":\"237238960f18ee72\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/schema.js\":\"46c096075159b7aa\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/tx.js\":\"46c096075159b7aa\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/typedBlockQuery.js\":\"c6abd99bdd93e7d7\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/user.js\":\"f2bc9e4838758486\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/valuePresetCore.js\":\"572a11188a56bee7\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/valuePresets.js\":\"b7dd7b8e5057a83e\",\"/knowledge-medium/pr-preview/pr-1965/src/data/attachmentCleanerIOVerb.js\":\"17d39b32cbcdff36\",\"/knowledge-medium/pr-preview/pr-1965/src/data/block.js\":\"629219843e0193f1\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockCache.js\":\"36232b9c19d00c65\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockId.js\":\"551343ae1735f76d\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockLiveness.js\":\"9a7ad94bc4327b28\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockMerge.js\":\"cefe601ee5b2ae04\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockSchema.js\":\"2857109304545bd0\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockTypeLookup.js\":\"5a9da89a1a691bd8\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockTypes.js\":\"6739bf78f708f1da\",\"/knowledge-medium/pr-preview/pr-1965/src/data/childrenView.js\":\"76bb8b6f584457f3\",\"/knowledge-medium/pr-preview/pr-1965/src/data/clientContext.js\":\"29f573634f5f99a1\",\"/knowledge-medium/pr-preview/pr-1965/src/data/dbFileSiblings.js\":\"079f3b342e8f19d5\",\"/knowledge-medium/pr-preview/pr-1965/src/data/definitionSeeds.js\":\"ae8af80d186bdf7e\",\"/knowledge-medium/pr-preview/pr-1965/src/data/derivedIds.js\":\"6ff2c5a34ebeb52b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/drawnSubtree.js\":\"a6bb3efbd11c533c\",\"/knowledge-medium/pr-preview/pr-1965/src/data/facetBridge.js\":\"ee52ce56b8ff774c\",\"/knowledge-medium/pr-preview/pr-1965/src/data/facets.js\":\"c583cb90a4d1bdfe\",\"/knowledge-medium/pr-preview/pr-1965/src/data/globalState.js\":\"3dc8c5ab344a3323\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/aliasClaimRederiveProcessor.js\":\"4bc19072133398c1\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/ancestorBatch.js\":\"5e25506e383d1be7\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/blockTypeTypeifyProcessor.js\":\"a2626f7c483d3d72\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/clientSchema.js\":\"d119ddbf389a98d7\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/commitPipeline.js\":\"f722f5a25fcb15e1\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/devAssertions.js\":\"d8c72e85c791b867\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/firstSync.js\":\"e0f31bb24c4db20d\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/freshInitialLoad.js\":\"e38f6b95a860ef4a\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/graphBackfillClaim.js\":\"f08c9275d478f2f7\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/handleStore.js\":\"562a51249f228986\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/idleMarkerJobs.js\":\"d9b54029ff3e326f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/initialDownload.js\":\"23135d0f878b4797\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/initializeClientDatabase.js\":\"8e8da20dbc85f59e\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/jsonCanonical.js\":\"e98ea8257a2227e7\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/kernelInvalidation.js\":\"78912c37ea051f10\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/kernelProcessors.js\":\"4fe04d8b05f44bff\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/kernelQueries.js\":\"092bb4bb3d247542\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/mergeTypeMembershipProcessor.js\":\"dbed50db14f46a36\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/normalizeReferencesProcessor.js\":\"544169c5d7159513\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/poolInstrumentation.js\":\"5fad8ebbe1824ce1\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/processorRunner.js\":\"3bc90c6faf0fe267\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyCellBackfill.js\":\"e5cc7dfbecabf192\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyChildMint.js\":\"116e13f2eb602f4e\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyChildrenProcessor.js\":\"2a47fa54a2230515\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyDefinitionChangeProcessor.js\":\"fa95272c9053e255\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyDefinitionSynthesis.js\":\"25aca55ae991791a\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyKeyScan.js\":\"f6b5ad03d2a71632\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertySchemaResolution.js\":\"e980cffd25247267\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyValueEdits.js\":\"d0b74da4747d6d37\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/raiseProtocol.js\":\"e3dc4e1cccf214c8\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/readBatch.js\":\"e6764939ed19251b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/readerCatchUp.js\":\"e6d59b97fe16c847\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/refProjection.js\":\"339b5d5e7d0bcf66\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/referenceTargetLookups.js\":\"e5c4a31904106d6b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/referenceTargetProcessor.js\":\"5b0da0e6b4088e6a\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/replayMerge.js\":\"ce6a2aca783d3ca0\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/sqlBinds.js\":\"d3d95aca725d850d\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"f7590de1ae6adf4d\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/arrivalProcessors.js\":\"848f64b2aabcc19d\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/invalidate.js\":\"ee4829c61a1145a0\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/materialize.js\":\"1b183c5d0753ec88\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/observer.js\":\"2aa5e6324114dfd7\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/reconcile.js\":\"7771a16d6969343f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/timingMetrics.js\":\"abd300b88803e83c\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/treeQueries.js\":\"ab62de08091e6489\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/txEngine.js\":\"1e5d2e8f107ab242\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/txSnapshots.js\":\"acad474091590e94\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/typedBlockQuery.js\":\"65d1975b3206a2f7\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/undoManager.js\":\"90eef218b050773c\",\"/knowledge-medium/pr-preview/pr-1965/src/data/invalidation.js\":\"2c2a27277603a189\",\"/knowledge-medium/pr-preview/pr-1965/src/data/kernelDataExtension.js\":\"0c9d1cc112a847e9\",\"/knowledge-medium/pr-preview/pr-1965/src/data/kernelPage.js\":\"8eee621d1a7ebd70\",\"/knowledge-medium/pr-preview/pr-1965/src/data/kernelValuePresetCores.js\":\"f6a597cb11e4ef5a\",\"/knowledge-medium/pr-preview/pr-1965/src/data/localDbCorruptionSignal.js\":\"a6292161682acfaa\",\"/knowledge-medium/pr-preview/pr-1965/src/data/localDbStorage.js\":\"65bc92322164ab51\",\"/knowledge-medium/pr-preview/pr-1965/src/data/localDbVfs.js\":\"8c1a2a586d67666d\",\"/knowledge-medium/pr-preview/pr-1965/src/data/localSchema.js\":\"df87da9b2eab12ef\",\"/knowledge-medium/pr-preview/pr-1965/src/data/maintenance.js\":\"ff9705d5448b2674\",\"/knowledge-medium/pr-preview/pr-1965/src/data/mergeProperties.js\":\"dc819b20f25bd0f1\",\"/knowledge-medium/pr-preview/pr-1965/src/data/metricsConsoleHook.js\":\"35375a62ecf69421\",\"/knowledge-medium/pr-preview/pr-1965/src/data/migrationsPage.js\":\"a99cef105822f7cf\",\"/knowledge-medium/pr-preview/pr-1965/src/data/mutators.js\":\"91b659eb19fa7572\",\"/knowledge-medium/pr-preview/pr-1965/src/data/orderKey.js\":\"1f0cae094d2e3bda\",\"/knowledge-medium/pr-preview/pr-1965/src/data/orderKeyPlacement.js\":\"7bfb3021671d64d6\",\"/knowledge-medium/pr-preview/pr-1965/src/data/outlineSurface.js\":\"9283d4ecc4b65f8b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/pendingEditorContent.js\":\"d85243b2a64a4da4\",\"/knowledge-medium/pr-preview/pr-1965/src/data/pendingUploadsSql.js\":\"f92a8d933ac5aa95\",\"/knowledge-medium/pr-preview/pr-1965/src/data/pluginStateExtensions.js\":\"d40113e45176e90c\",\"/knowledge-medium/pr-preview/pr-1965/src/data/powerSyncLogger.js\":\"b2934dcd35cffc9f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/projectorRuntime.js\":\"16fdf55abff0c83f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/properties.js\":\"6e5522a3684ebfc5\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertiesPage.js\":\"c6c5780ec5179559\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyChildren.js\":\"a21e77061b2d0e4c\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyDefinitionFanout.js\":\"6be8adcb6a8a92c9\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyDefinitionMetadata.js\":\"884a65bcc97347f9\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyDefinitionRegistry.js\":\"c066a87a246c9d24\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyDisplayMode.js\":\"a09c5ea0db457b1a\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyRowCreation.js\":\"55254447d4695002\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertySchemaCreation.js\":\"975a4199a61a9e87\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertySeeds.js\":\"3ada26f9a516b0d8\",\"/knowledge-medium/pr-preview/pr-1965/src/data/recentsPage.js\":\"4b49960e66821d5b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/refTargetComparableProperty.js\":\"29547f8d4f19cf5b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/referenceBlock.js\":\"2d310b449c518ce5\",\"/knowledge-medium/pr-preview/pr-1965/src/data/rejectedUploads.js\":\"0e8a6bcc041158dd\",\"/knowledge-medium/pr-preview/pr-1965/src/data/releasePowerSyncConnection.js\":\"ab6345f607b21a99\",\"/knowledge-medium/pr-preview/pr-1965/src/data/repo.js\":\"39ad0298c1a03fa7\",\"/knowledge-medium/pr-preview/pr-1965/src/data/repoProvider.js\":\"c88619e6f946244b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/rowProperty.js\":\"a35d661cfed09e42\",\"/knowledge-medium/pr-preview/pr-1965/src/data/searchFilter.js\":\"46d0bd866d542913\",\"/knowledge-medium/pr-preview/pr-1965/src/data/seedIdentityLedger.js\":\"92ff45bb9eecaa42\",\"/knowledge-medium/pr-preview/pr-1965/src/data/stateBlocks.js\":\"ac8d5b9aa8833041\",\"/knowledge-medium/pr-preview/pr-1965/src/data/structuralEditPolicy.js\":\"39d8a9c7413d142f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/structuralInsert.js\":\"f64e7df60fc42835\",\"/knowledge-medium/pr-preview/pr-1965/src/data/subtreeDelete.js\":\"73ea9d81c268c80e\",\"/knowledge-medium/pr-preview/pr-1965/src/data/syncStreamLock.js\":\"34a2ac315f46cca8\",\"/knowledge-medium/pr-preview/pr-1965/src/data/syncedTableSqlRecognizer.js\":\"4496c5ab34464590\",\"/knowledge-medium/pr-preview/pr-1965/src/data/syncedTableWriteGuard.js\":\"9360eb797824b2cc\",\"/knowledge-medium/pr-preview/pr-1965/src/data/targets.js\":\"f561c8b69fd88d69\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeColors.js\":\"184dccd07ddee751\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeDefinitionMetadata.js\":\"122ba6aa82bf2c7b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeDefinitionRegistry.js\":\"fabb16f0f34883fe\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeExtraction.js\":\"23a6580f48e0a517\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeInitialValues.js\":\"3cdc0cf6c8a36e6b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typePropertyGroups.js\":\"4adf52c4bb305c71\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeSeeds.js\":\"176f08dad3d7f821\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeTagger.js\":\"ed2970d19f530bbe\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typedRecords.js\":\"a26d65c7f1f482b9\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typesPage.js\":\"3949755e9b47d39a\",\"/knowledge-medium/pr-preview/pr-1965/src/data/userPrefs.js\":\"1c3ab85aaaf260a2\",\"/knowledge-medium/pr-preview/pr-1965/src/data/userSchemasService.js\":\"20ee6787bee8b46e\",\"/knowledge-medium/pr-preview/pr-1965/src/data/userTypesService.js\":\"b621d5001f230268\",\"/knowledge-medium/pr-preview/pr-1965/src/data/valuePresetRegistry.js\":\"76ea778893229764\",\"/knowledge-medium/pr-preview/pr-1965/src/data/visibleChildren.js\":\"7b6bf5fd72fe0cda\",\"/knowledge-medium/pr-preview/pr-1965/src/data/workspaceConversion.js\":\"7485d96dd9502b5b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/workspaceFirstSync.js\":\"1b058ab44c3d1992\",\"/knowledge-medium/pr-preview/pr-1965/src/data/workspaceIdNamespace.js\":\"3600f3acb2536994\",\"/knowledge-medium/pr-preview/pr-1965/src/data/workspaceSchema.js\":\"006fb6b3113607dc\",\"/knowledge-medium/pr-preview/pr-1965/src/data/workspaces.js\":\"ebfedeaaef09e499\",\"/knowledge-medium/pr-preview/pr-1965/src/data/writeAheadLog.js\":\"e28d42d3e2b09d05\",\"/knowledge-medium/pr-preview/pr-1965/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/BlockPasteShellDecorator.js\":\"e3ba9ae30dc66848\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/atTrigger.js\":\"e4b3b5204e574716\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/autocomplete.js\":\"c37408c8e8bbe9be\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/codeMirrorExtensions.js\":\"c7e705199958e606\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/contentFlush.js\":\"0762aca64bf1d521\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/defaultInteractions.js\":\"52b6a2b4be8705aa\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/editSettleSignal.js\":\"963fe91a6c70c1ca\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/insertImage.js\":\"2fd4400b106e5f36\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/referenceCompletionRange.js\":\"df3468b6ca2212e4\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/referenceTargetTypes.js\":\"11ba230e1cd3107d\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/syntaxContext.js\":\"f9ba86620fe2d3cb\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/triggerMatch.js\":\"e719821555a625ad\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/AppRuntimeProvider.js\":\"eed58e5529535539\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/BlockFocusShellDecorator.js\":\"623c001063965f41\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/ExtensionRenderBoundary.js\":\"95908f592b361329\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/PanelContentRecovery.js\":\"2aa9fa1129157a9c\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/apiCatalog.js\":\"d403bfe98a0850d3\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/appRuntimeController.js\":\"932e65e0736b521d\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/approveExtensionHere.js\":\"f585d046a1349f55\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/armedCutAppMount.js\":\"5d34dd7cb21a0ee1\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/batchableKeyedStore.js\":\"bbe2adfcf27f9717\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/blockInteraction.js\":\"1274efc453cc4387\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/blockSelectionAction.js\":\"cd8eeccca24dfdc0\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/buildApprovalRecord.js\":\"589b2a8e82efe418\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/compileExtensionModule.js\":\"4e42b193620de49b\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/compiledModuleCache.js\":\"2b860dc4decd832c\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/confirmExtensionApproval.js\":\"65f3a4f57070212d\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/continuousGestures.js\":\"b1d1126a878e212f\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/core.js\":\"9d6c2495371140b9\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/defaultRenderers.js\":\"132c34dfd6cc99fa\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/definitionFanoutAppMount.js\":\"f40c7b831f7d6ffa\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/dialogAppMount.js\":\"0ac817fb7fb7d7c7\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/dynamicExtensionSeeds.js\":\"fe0f103a8072e401\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/dynamicExtensions.js\":\"0e336d15dc45a549\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/exampleExtensions.js\":\"c37997c707a54052\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionApprovalStatus.js\":\"dce5c17e3aa547a5\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionImportPolicy.js\":\"d0f25978661a7030\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionLoadErrorToast.js\":\"5875edea5ca754da\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionLoadErrors.js\":\"abcda1f9029189ae\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionLookup.js\":\"f8b16f98e93b96b2\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionToggles.js\":\"ce37042a4bc02b83\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionUtilitiesCss.js\":\"74ead342818a388a\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/kernelPageDeletionGuard.js\":\"47f2af545cffb69b\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/liveRuntime.js\":\"2612f76a4548e1b4\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/normalizeExtensionSource.js\":\"1b5863f7db2092ac\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/openExtensionsSettings.js\":\"81cd9aff560e2423\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/overridesCache.js\":\"974441aee7905700\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/pluginIds.js\":\"466e79dbd7b40972\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/processorRejectionToast.js\":\"84a9a552b545aa1a\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/runtimeActions.js\":\"83c1ee0f2e846b4b\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/runtimeContext.js\":\"b1ff2725d2aab311\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/staticAppExtensions.js\":\"9eb59a1436d2b428\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/staticDataExtensions.js\":\"7210d0e81ede5a7d\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/toastAppMount.js\":\"76e702abb58fd780\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/transpileExtension.js\":\"2796598dd35b6833\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/useOverrides.js\":\"8bff3fc508eb5154\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/useShortcutSurfaceActivations.js\":\"e7c0719b0411ced3\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/discoverToggleTree.js\":\"8c47a3cea716ce8b\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/facet.js\":\"efb6b093cb224543\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/resolveAppRuntime.js\":\"fd270f6d5af953fa\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/runtimeEvents.js\":\"cd788e192f9d6b53\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/togglable.js\":\"54d40f20f78c5a45\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/variantFacet.js\":\"ec3429eb3821a01c\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/verbFacet.js\":\"7e5f3acb419dbe1c\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/block.js\":\"035d347cd19677f7\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/focusedChild.js\":\"5cd9f9d7843dfc15\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/propertySchemas.js\":\"addf0762920aaa68\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/typeRegistry.js\":\"a6c8eee2892acab2\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useAncestorCrumbs.js\":\"987e988b9ce617c9\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useAutocompleteListbox.js\":\"e24ad6f6ad2ecfb2\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useDebouncedSearch.js\":\"91157ba84bb8623b\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useDebouncedValue.js\":\"ccc5b000c764e4a2\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useFacetValue.js\":\"875ae755f01eb0ce\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useIsFocalRender.js\":\"ab28148e59b88741\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useIsReadOnly.js\":\"7ef8f27cb1de9547\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useMaterializeBacklog.js\":\"3ef49cee8c1018c8\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useMinuteClock.js\":\"bdacc4c3135838bf\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/usePanelLayoutProjection.js\":\"a4d7080b42dee02b\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/usePendingInvitations.js\":\"832a1b149c3acb09\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useRendererRegistry.js\":\"450549603eaca100\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useRetainedFieldRows.js\":\"245055930fc2573c\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useWorkspaces.js\":\"88534e7f374b6dc0\",\"/knowledge-medium/pr-preview/pr-1965/src/lib/utils.js\":\"c91d8080f61fd98e\",\"/knowledge-medium/pr-preview/pr-1965/src/main.js\":\"7ff479a2d4fa3b49\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/MarkdownImage.js\":\"3396edaa909dad3e\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/blockSeparators.js\":\"54c073cb8daf94f7\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/context.js\":\"afd91b26bb76658f\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/defaultMarkdownExtension.js\":\"b239f7ca8ae8a5d8\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/extensions.js\":\"269c3163c07f2c45\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/renderMarkdownHtml.js\":\"f1b8cd4d477c2fb1\",\"/knowledge-medium/pr-preview/pr-1965/src/minimal-editor.js\":\"78a8d5cf94e8dc25\",\"/knowledge-medium/pr-preview/pr-1965/src/paste/armedCut.js\":\"944b1f775541c3c4\",\"/knowledge-medium/pr-preview/pr-1965/src/paste/captureMediaVerb.js\":\"772c1e692ecc266a\",\"/knowledge-medium/pr-preview/pr-1965/src/paste/clipboard.js\":\"0c12ec0401e9374b\",\"/knowledge-medium/pr-preview/pr-1965/src/paste/decision.js\":\"643098bdb15b1363\",\"/knowledge-medium/pr-preview/pr-1965/src/paste/operations.js\":\"a707832905abbbbf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/account-header/AccountHeaderItem.js\":\"837377d9f3ef3e4a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/account-header/index.js\":\"067cfc07d27d879f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"a5ef35f1d24494ce\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/askAgent.js\":\"857c8f96fd91aa75\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/askedStore.js\":\"932a7387e0f095de\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"be44d9b2434e4972\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/chipState.js\":\"28e93edec63275c4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/dataExtension.js\":\"9bd39268442b9a63\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/index.js\":\"04b40855c0a59180\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"e83db6cd312c2e14\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/retryAgent.js\":\"e8229c6dda98c6c8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/schema.js\":\"eda253051f7a48b7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/AgentTokensDialog.js\":\"e712269706195366\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/BridgePairingDialog.js\":\"51ac2b45b1805c20\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/addMedia.js\":\"843f3c77b114783b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/backlinks.js\":\"7a751f12d6ec717b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/block.js\":\"1766b82699bfee0d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/context.js\":\"65bb3f9acf178941\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/displayIds.js\":\"6970a23fcfb838cb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/index.js\":\"665392756222f3ae\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/outline.js\":\"8ed9612809d5c7dc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/properties.js\":\"8c9928b9b69e5812\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/refs.js\":\"0c9cee755f136fce\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"7d814b3256e1e0cf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/search.js\":\"8e9a46aa9d32e191\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/shared.js\":\"881414a38e3fef8c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"832dfe5f456e2902\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/text.js\":\"cd064048beee71b3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentWrites.js\":\"3bb4d136c2a3dce8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/authoringCatalog.js\":\"7b556a8884b477e0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/blockRefTargets.js\":\"52700179ead8a4cd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/bridge.js\":\"dda3aece16c4ea70\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/bridgeLoop.js\":\"4988155a7b4227f7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/changeHistory.js\":\"8323adb255d2170e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/commands.js\":\"6546665ad6cba737\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/commentsCommands.js\":\"fc6b6b716270ebe4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/dataExtension.js\":\"97f38980128eb75d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/dataModelGuide.js\":\"9bfe77af2fb6886c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/dayPropertyInputs.js\":\"1237d73cf581c321\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/describeRuntime.js\":\"7e742021989b0a77\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/extensionLint.js\":\"414e8936bdbf3051\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/grainAudit.js\":\"89a7a0010f0e5b1f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/healthCommand.js\":\"cfbee489bbe5c35a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/index.js\":\"34f8400c3c7de6aa\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/presetIdentity.js\":\"1823373dd63ea4d2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"5bbe6bd3192a0eeb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/readMedia.js\":\"11783710075d1a48\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/schema.js\":\"be77a9e85f94fdfe\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/serialization.js\":\"38ca1323427c10ca\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/targets.js\":\"e28026e83222c9ed\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/tokens.js\":\"3a2e945856633ff9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/watchEvents.js\":\"05efcec3e0b21a68\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/workspaceGuard.js\":\"9de650651ef0d4f0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/writeCommands.js\":\"75e5c01a0ea9c02f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/AliasCollisionToast.js\":\"7cf68284f1c482bc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/DuplicateNameBanner.js\":\"29692e951539b621\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/collisionMerge.js\":\"89194365b211b0de\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/dataExtension.js\":\"760c48890464d1b2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/index.js\":\"0ab5102168c2ab6a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/mergeCollisionAction.js\":\"c8231bcc2d6e1495\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/pageStyling.js\":\"a126702c2395ed67\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/rejectionToast.js\":\"d227b13269edb7db\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/syncProcessor.js\":\"37136518ac4edc87\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/actions.js\":\"c0306e4e56674dc1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/addComment.js\":\"8bb04b1df64e27cc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/anchor.js\":\"a2ef66617ab90abb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/anchorState.js\":\"6d886a24540a1a10\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/commentCard.js\":\"2f31be7c8e46706b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/commentLinks.js\":\"60ea16a21d1095c0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/commentMoveActions.js\":\"c5b92acde9125df5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/commentTargetPicker.js\":\"431cfb93cf0cac72\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/confirmThreadDeletion.js\":\"ed221b6a44dae20a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/container.js\":\"0570b51e2deb761a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/dataExtension.js\":\"7c89f2cbcf364e8a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/deleteComment.js\":\"55c8a764ad36ce98\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/highlights.js\":\"b37c209c065519b3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/index.js\":\"1ed87d4bff1b4392\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/linkedCommentsPill.js\":\"1251b119173bd024\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/margin.js\":\"dcd13b20b4ad19b3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/marginAnchorLinks.js\":\"53c8580391119cdb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/marginSchema.js\":\"83fe33fc36cbf693\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/newComment.js\":\"7b1df4d222931429\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/placement.js\":\"d8c65d16587a685a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/queries.js\":\"3377dec2d60c36bd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/quotePosition.js\":\"b6363a13761f91af\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/quotedIn.js\":\"ebb3ced2e84a4255\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/quotedRange.js\":\"441450fc5910844f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/rangeRefs.js\":\"b1bffa69277ad750\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/readHighlights.js\":\"baa8379d0306a4c1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/readSelection.js\":\"8cee99ff904e202e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/readSelectionUi.js\":\"07de7e6123e09fd0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/reanchor.js\":\"1b3377ffaadf26c8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/schema.js\":\"4e10a4e3295f168e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/scope.js\":\"154f2c625bcf92cd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/scopeThreads.js\":\"1980c6b1d6bfdbf2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/splitRetarget.js\":\"594bb6f5baecfc6f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/suggestionCard.js\":\"3ad34b1cce979b4f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/suggestions.js\":\"4030fc9905b67f3f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/summaries.js\":\"f7c0445d2f3165db\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/summaryBatch.js\":\"07021c3606035470\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/surface.js\":\"0c76b451fe42ae2d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/threadNavigation.js\":\"fe83695bd3db4e8b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/threads.js\":\"f4a1744135855980\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/ui.js\":\"951f407915548552\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/uiStore.js\":\"09ea9826dd60d3a6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/app-intents/appIntents.js\":\"dad5eaf1837530e3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/app-intents/confirmSharedContent.js\":\"7227d78ccfdc4721\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/app-intents/index.js\":\"110bd32b653caa71\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/app-update-prompt/index.js\":\"e4377ac520daaf35\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/app-update-prompt/status.js\":\"b4fc4cc345a45a25\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"47217e599350c5d3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/MediaBlockRenderer.js\":\"496fed85bbe80106\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/MediaDownLaneReplicator.js\":\"51e7c150447d6189\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/MediaUploadReconciler.js\":\"a08c903c8493d310\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/assetDownLane.js\":\"c949883de3898e47\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/assetResolver.js\":\"e2b66e07db807228\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/assetUpload.js\":\"0868c01cd5d00895\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/attachmentCleanerIO.js\":\"7a6f0c3a1bc1de4a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/supabaseAuditIO.js\":\"0db01728b1cc369a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/blobStore.js\":\"dc7060b6fd6af337\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/browserMedia.js\":\"8b6bc8fdc63cccd4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/byteStore.js\":\"c299b9e358d4d40e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/cleanerIO.js\":\"9470df1be77909af\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/cleanupAttachments.js\":\"1ea414018ed204eb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/dataExtension.js\":\"a8d3c312dd959368\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/downLane.js\":\"ea64828937635340\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/index.js\":\"73db0775c9a3094b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/insertImageContribution.js\":\"f36737aa41fbad17\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/laneArming.js\":\"60f3bd2b31230941\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/laneLock.js\":\"0ae8bbdd93d57681\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/mediaBlock.js\":\"08634d7b0bdf8384\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/mediaCapture.js\":\"b8ddfd965c98d1d7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/mediaLanes.js\":\"08a9363d97941555\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/mediaViewers.js\":\"da471fdc400baae3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/mediaViewersFacet.js\":\"bd28c3c573e6c5ca\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/pasteCapture.js\":\"a3be7966dbe202d6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/resolver.js\":\"1f8fc80fd3516222\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/retryUploadsAction.js\":\"98ca9948402115df\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/storagePaths.js\":\"e95eff6b1e3b030e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/uploadDrain.js\":\"4eef2ad29e1dc45e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/uploadLaneStatus.js\":\"9c8a94884e8f9024\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/uploadReconcile.js\":\"bc96c6379d587f64\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/uploadRecovery.js\":\"4e7bfb4036dc1c67\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/uploadStore.js\":\"d5ed25bd3868da26\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/useAssetObjectUrl.js\":\"f29b54e5f5f1cd8b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"3072390cb3bfaeee\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks-view/BacklinksViewSection.js\":\"5eb2cb212e67e044\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks-view/facet.js\":\"f07f0b534784d51f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks-view/index.js\":\"1b63dc3aeaee3898\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks-view/prop.js\":\"48a694e32d50df7a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/BacklinkFilters.js\":\"6a0d7d8a425767ef\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"894fbec87f65e1ef\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/BlockEntry.js\":\"cecc65ba57ee664e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/LinkedReferences.js\":\"207967b89f8cbb72\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"5af46079ae8735e4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/dailyNoteDefaults.js\":\"1a7f5da93eb015be\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/dataExtension.js\":\"95ba8ffa711987ce\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/edgeExclusions.js\":\"2f5ec4054359b9f4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/filterProperty.js\":\"ed2484f585bead45\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/index.js\":\"8c503cad2b15007e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"fd9717f526d03ba9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/applies.js\":\"3ca2c2383de8f67c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/countQuery.js\":\"1eefbc01e3f732aa\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/expansionStore.js\":\"9d4dacf44b3246d3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/index.js\":\"4879317a1040d1d4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"687dbfc5fed18968\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/presentationInvalidation.js\":\"a9ee7d81d1294693\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/propertyEditorOverride.js\":\"e497e6557073aa28\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/propertyFilter.js\":\"03101d5fd446fad2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/query.js\":\"a21dc96861f85688\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/resolveFilter.js\":\"e01924828a5500ce\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/sourceBatch.js\":\"513dd37ef44dab78\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/sources.js\":\"86094d0a884a955c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/useBacklinks.js\":\"1ed211b53c4c42fa\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"5ff8b811b4766bae\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/birthday/BirthdayCelebration.js\":\"8d67cf6a58a74c01\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/birthday/BirthdayOverlay.js\":\"1b347bea55c09178\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/birthday/gate.js\":\"c67f0fd9516d713d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/birthday/index.js\":\"f7b22a94dcc154b5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/birthday/wolfTheme.js\":\"0310e098fe77fc1a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-drag/BlockDragLayer.js\":\"b540e792ba613a85\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-drag/dragController.js\":\"3dbe394f2e7462a8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-drag/dropTarget.js\":\"6c0ad71a59192c82\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-drag/index.js\":\"4b788cdbc7bc0e51\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-drag/projection.js\":\"a74c9529bd3e3d32\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-info/BlockMetaCard.js\":\"ecaf96c29f1f7dbc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-info/index.js\":\"b95ac59e4577c8c5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/AddTagDialog.js\":\"ac460b33429faf93\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"58aefd8f0066f069\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/TagNameIssueHint.js\":\"df3dcae251fdf6be\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/addTagAction.js\":\"40bf57622ce8948a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/appendTag.js\":\"bd2541839069c532\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/config.js\":\"53a303773627e246\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/dataExtension.js\":\"3fd52b9ece012561\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/index.js\":\"c0463d2e7e1f6bf4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/propertyEditorOverride.js\":\"e2a9fe843c30d5bc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/BreadcrumbList.js\":\"15f000088b19610e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"94121f48fb771253\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/Breadcrumbs.js\":\"09ab2cbf3d4c2188\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"08ec30dc142dce26\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"fa11221b7843637f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/index.js\":\"892794a29bbe063d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"29fc3767159edd43\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/CharacterCountItem.js\":\"801400e42763db4c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/ProfilePropertyEditor.js\":\"11d332aa5fbd286d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/actions.js\":\"fba922a4de037e4a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/blockType.js\":\"360c6f496b82e300\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/charCount.js\":\"f323b6fda44a8b7f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/dataExtension.js\":\"4b74cdc605d5eaab\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/index.js\":\"37c612c80407ce38\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/profiles.js\":\"04f84fa62c7a9b11\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/properties.js\":\"b30cdb4c4fbfb381\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/subtree.js\":\"d2b9cbd00f54e5a6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/textCounts.js\":\"abe340a3e2882ab5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/colemak-keybindings/index.js\":\"0de76c2dfb452ad7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/CommandPalette.js\":\"f7d32ab55ef20e1c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/HeaderItem.js\":\"ba88cca9c1c68ef0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/context.js\":\"44f6226c7a0e84d4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/index.js\":\"bbbd35e5d01d93b8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/selection.js\":\"3212c5769958217c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/toggleStore.js\":\"c56e9820b841edd3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/useCommandPaletteActions.js\":\"0876574e2349dbbc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/ContributorBadges.js\":\"a5985398d98c3a9c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/ProfilePicture.js\":\"4b8e61ab4d5ab8d5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/author.js\":\"05f8bbf05f89dacb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/codeMirrorExtensions.js\":\"c865daf5bde90b04\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/dataExtension.js\":\"94939e8b3efbf946\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/index.js\":\"98422cacc2c5007a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/mentionAutocomplete.js\":\"f01956846cddcc56\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/processor.js\":\"3bacbed0736f68d0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/profiles.js\":\"ba537aec3c78f65c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/queries.js\":\"e5397794dad768d7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/schema.js\":\"f85ecd9301fdbd02\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/useCommentAuthor.js\":\"74b54fdc5152d35f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"e168108734773b38\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/cursor-follows-scroll/followOrigin.js\":\"db603b457d12a4a9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/cursor-follows-scroll/index.js\":\"b3d1cecbb2475267\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"4ecc195c2d01d72b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"dfaee1740a19c06f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/CalendarGrid.js\":\"230aa9c62cac7421\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DailyNotePicker.js\":\"284a965779c037ab\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"826a2e2a599a846d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DateNavDecorator.js\":\"b56e801b5c0b41ba\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DateScrubOverlay.js\":\"5c53813e08a82b21\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DayPropertyControl.js\":\"ab1068492871bfbc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DayValueReferenceControl.js\":\"40f2ee652d33d31c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/HeaderItem.js\":\"cc0b9ef2b9cca60e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/ReschedulePicker.js\":\"5a54956f9914cb93\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/SpreadDatesDialog.js\":\"88256085907f09ef\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/actions.js\":\"e26ae97e5c6a117c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/blockDateAdapter.js\":\"229a35ac4014836b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/calendar.js\":\"2977a7fe23433ffc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dailyNotes.js\":\"0e49c6cbb4c093db\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dataExtension.js\":\"1ca91c9079dfc03f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dateScrubActions.js\":\"86865f48348fa47c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dateScrubGesture.js\":\"d943a558926cb650\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dateScrubGestureActions.js\":\"b05fa492f03295b0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dateScrubRecognizer.js\":\"0db7907d0d3ad597\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dayProperty.js\":\"5cb30aa6e5b31fec\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"e25116e4d7804c9f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/deletionGuard.js\":\"18c32a6cdfe06ae3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dueQuery.js\":\"dcbbac4bd44aa430\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/index.js\":\"12d852430b115ecb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/landing.js\":\"2aac9c0ca34152b8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/localSchema.js\":\"4fce58a56b47f792\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/referenceDateAdapter.js\":\"abbbaa9b5f6f4d9a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/rescheduleAction.js\":\"3f6d8f7f52f99298\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/schema.js\":\"82cb688a36abcc87\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/spreadBlockDates.js\":\"0a0a0a4c4cd2d7e0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/spreadDatesAction.js\":\"434fa39ae2ea1099\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/today.js\":\"9b94a9bec6590b66\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"ed45b0399ed6f67e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"7f11e1fd370816d8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/audit.js\":\"e516fedb74cde18e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/auditAction.js\":\"39c7ae9e6b6632eb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/auditRanges.js\":\"e54905d4ed28f03a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/diagnosticsSource.js\":\"ff56ab6c54108095\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/divergenceScan.js\":\"9946bb22fce0469d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/index.js\":\"34e1320130259339\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/propertyChildrenChecks.js\":\"5ef717e557f2d425\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/referencesMirror.js\":\"86cfea6a16808f52\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/rowJson.js\":\"48fc5aa0aa9f1a33\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/schedule.js\":\"1ca294e115194a4f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/store.js\":\"061a252b81fc075d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-maintenance/action.js\":\"63ce38037a1d16fc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-maintenance/index.js\":\"1f6268f93d7a1fdc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-maintenance/plugin.js\":\"16f9bb943cd86c09\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"b23f170e29b3deb7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/actions.js\":\"7b58a7d450dc575a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/changeMarker.js\":\"41c15b14dc794009\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/diagnostics.js\":\"0740095b4b8b7fbe\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/fileSystemAccess.js\":\"ca9b749fa303346a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/filenames.js\":\"688345e734c92d59\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/index.js\":\"44f4e46800a19c00\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/mirror.js\":\"8bad99fd60b1bcee\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/runLock.js\":\"20f62314a734049c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/runtimeHealth.js\":\"62ef14e880657136\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/schedule.js\":\"ad820f9093016f1e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/store.js\":\"d4028318b7d1530b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/default-themes/index.js\":\"e3d745bfaec5cf24\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/default-themes/themes.js\":\"94a5ea4e6bdca93b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/diagnostics/facet.js\":\"69330844bcd0d746\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/diagnostics/useDiagnostics.js\":\"270830ca0d47c229\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extension-prompts/dismissals.js\":\"ce08691e344dbb1f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extension-prompts/index.js\":\"733f7730dc198970\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extension-prompts/status.js\":\"2120f5496ad12c53\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extension-prompts/store.js\":\"d46b8843165735c8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"ae65c7ded3f88c25\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/ExtensionsSettings.js\":\"0f6871e0dbbe4889\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/actions.js\":\"bd9935a0bcc3a0cf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/config.js\":\"212588ec775aa3f8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/dataExtension.js\":\"2dadba30ce319e38\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/effect.js\":\"93806e111ec5036e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/index.js\":\"bda195516964208b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/propertyEditorOverride.js\":\"526426f7c4d66aef\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/useToggleTree.js\":\"b19176eefa243503\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extract-type/ExtractTypeDialog.js\":\"2686623a2f79af5a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"b38100ecbcfdc4ef\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extract-type/PropertyShapePicker.js\":\"2cf89dbe43d46918\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extract-type/action.js\":\"3e3b8c87789ae866\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extract-type/index.js\":\"0b227cea2d69cb24\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/FindReplaceDialog.js\":\"f0f2e61a41186094\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/HeaderItem.js\":\"96b26eb0ffa669ad\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/dataExtension.js\":\"67584abdb4608428\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/index.js\":\"f2a581615d4c76e7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/search.js\":\"e35e85bc61aeb5bd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/toggleStore.js\":\"31a4434a9ec136c6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/LocationPropertyEditor.js\":\"afe6bdb1c99f1a65\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/MapView.js\":\"7f0017576f9ee653\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/blockTypes.js\":\"1cbde615e485ebe7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/codeMirrorExtensions.js\":\"a2244c6c8522fb6a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/createOrFindPlace.js\":\"08746cb57d6e7d68\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/currentLocation.js\":\"bb53ac9d0307202a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/dataExtension.js\":\"6d075ce34e7bf30e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/geoContentDecorator.js\":\"f63b14ce0bc37049\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/googlePlacesClient.js\":\"deea37417a1e02ca\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/index.js\":\"9c26d5e90cb2b6bc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/locationsPage.js\":\"15dab421f5eae9ce\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/mapViewport.js\":\"c8cd30546d469664\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/pickCurrentLocation.js\":\"bf5a26947e11b00f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/placeAutocomplete.js\":\"1b8e0880103d87c7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/placeNameCollision.js\":\"e02bffd4b74f416e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/properties.js\":\"64c8814ead069a8e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/propertyEditorOverrides.js\":\"897330f5cbca7b62\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/query.js\":\"2b8a32aaac9a50dd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/usePlaceSearch.js\":\"c94a5f172f3738a5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"4f50824e23130df6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"4bfc7b43bd9280cd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"f90f6bc44d85a72e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/config.js\":\"f4a76b78d296893f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/dataExtension.js\":\"d48bffb0422e7b8c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/facet.js\":\"693792af4825d2bb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/grouping.js\":\"99e493a5108e34e7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/index.js\":\"48f7012eca61480c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"2f34916f0c2b8538\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/query.js\":\"376bcb165220bd05\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/resolveConfig.js\":\"61908c341bc24174\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"6253ee7328d9064c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"c1a86192ee765f74\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/HtmlDocumentContent.js\":\"4ff3bb4c10768a6f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/HtmlFrame.js\":\"c40a5d6d01bd9bda\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/actions.js\":\"6683a7ff1afda3b5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/blockType.js\":\"6f2b2d46299a6095\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/confirmRunScripts.js\":\"7757a1f4622bfcb2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/dataExtension.js\":\"86a29f69bb12cbbb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/frameAnnotations.js\":\"6edcfd9181137ce0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/frameDocument.js\":\"f0d6447261c47f95\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/frameTheme.js\":\"b1fccc1d559e04ac\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/index.js\":\"e24ebc2181cf7c72\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/scriptConsent.js\":\"d60c533ae066718b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/sourceMap.js\":\"e4511d8f27d970f6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/useDocumentScripts.js\":\"40e635dd49e4e589\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/index.js\":\"0b666bea377c8b64\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/record.js\":\"357e7bf3d6a8602b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/recordStore.js\":\"049d8bd117bc8e4e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/responsiveness.js\":\"cfb538f827b02a29\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/schedule.js\":\"6e6385d7764ef307\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/sessionContext.js\":\"b39f1a18a27b3f04\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"c7997bc03fa4b723\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"34b3e2b0a8cc9261\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/actions.js\":\"ca736e1d7b3babe9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/config.js\":\"50269ed9d8046bb1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/dataExtension.js\":\"f0dc03e022ae7687\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/effect.js\":\"3f4509b5beca5d1c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/index.js\":\"c4f0fd30a108fbd3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/keyCapture.js\":\"e261a8acf841d7f3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/overrideStore.js\":\"11f0fa490d28d737\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"184764897c297535\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/HeaderItem.js\":\"96a335961382c60f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/LeftSidebar.js\":\"a6fde079554483ba\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/actions.js\":\"149cdd901d876387\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/facet.js\":\"6239dde00726950f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/index.js\":\"62bc4a67eb1eeb49\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/shortcuts.js\":\"e9089920a088f065\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/toggleStore.js\":\"e1c437a2584a9445\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/merge-blocks/MergePicker.js\":\"31d8c4f90d1ad9e9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/merge-blocks/index.js\":\"b24ffc405536456c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/merge-blocks/mergeAction.js\":\"7b6dab151794bb7c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/merge-blocks/strategy.js\":\"d5e23b074e57590e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-bottom-nav/Button.js\":\"e3c61ab087413e80\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"edcf4384df3a250e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-bottom-nav/defaultItems.js\":\"705487fe75e2d02c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-bottom-nav/facet.js\":\"794e21a34cc3e8e9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-bottom-nav/index.js\":\"826fa0a12c1a9fc1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"f605350ee7b42812\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-keyboard-toolbar/actions.js\":\"0338e11a469a45fc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"aa6fe1c282d1fa5a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-keyboard-toolbar/facet.js\":\"49b053259f13daba\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-keyboard-toolbar/index.js\":\"7df8c0e6668f71c4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/MoveDestinationPicker.js\":\"9dc4abef634bc6e2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/blockSubtreeMembership.js\":\"ae1dff21e4d5749f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/contextMenuItem.js\":\"dbcae209729b5e79\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/index.js\":\"6041334bdeb6561f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/moveAction.js\":\"0bc042b8c1a07724\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/moveBlocks.js\":\"a47fa8276861bbea\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/selectionAfterMove.js\":\"aaf73c27bddbea58\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/TutorialBanner.js\":\"6afaab10ff3219c4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/action.js\":\"d5fbf052c23e8b32\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/bannerDismissal.js\":\"6bd6ed94880829b3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/documents/cheatSheet.js\":\"7260b819363efa60\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/index.js\":\"78c69919124ce7fd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/keys.js\":\"d14e5f843d49e4ea\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/landing.js\":\"241e26830e0ba194\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/outline.js\":\"de81a101b533a6d9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/seed.js\":\"561db4d47e4177e1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/PerfTrendDialog.js\":\"6c291094de70ce3b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/analyze.js\":\"e2c9f5671fb4c010\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/diagnosticsSource.js\":\"c798b552f4f3e015\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/index.js\":\"fe39f03dd30bd5df\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/load.js\":\"1314822710326a67\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/monitorRun.js\":\"7c92f8861bfba3dc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/schedule.js\":\"2584a1c350e868d8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/series.js\":\"8a84379c3ee1c035\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/store.js\":\"0f662ee75a95643c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/trendAction.js\":\"29282978e405f026\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/verdict.js\":\"a40e371ddd4f399a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/plain-outliner/clickToEditAction.js\":\"c3ff3dc3f9659806\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/plain-outliner/index.js\":\"91d5a6be4e47b740\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/plain-outliner/interactions.js\":\"bb1be706253c4512\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"e8c89268d990753f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/MigrationGate.js\":\"40f6c048c7b78b18\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/MigrationGateDialog.js\":\"d25a47b7c8316543\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/action.js\":\"4e9639e27f98c5f4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/index.js\":\"3ab4beeba75094db\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/localRunMessage.js\":\"ec29e4606ed5a73f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/plugin.js\":\"e1c4ebbb6765197e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/progressReport.js\":\"dbe936599a929c17\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/sweepProgress.js\":\"ff4ec824cad580bf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/FieldRowRenderer.js\":\"1d448079fe3cbe11\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/ValueRowRenderer.js\":\"5d0bac2d86018b93\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/actions.js\":\"19432bfa8eaf9599\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/autocomplete.js\":\"7703dae781b4c966\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/fieldRow.js\":\"28f0235612bfaa26\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/index.js\":\"5978117273be7841\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/referenceWarning.js\":\"a8309d36299eac91\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/valueAutocomplete.js\":\"9e523bc0532be74d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/valueSchema.js\":\"1332dd605b4a3f76\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/HeaderItem.js\":\"64b25c660623190d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/QuickFind.js\":\"5f218362efa27831\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/index.js\":\"050cbc6b8d062919\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/recents.js\":\"e060d3323aa0c58d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/resultItems.js\":\"d9be48c0ee196ee7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/selection.js\":\"045191d32f040260\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/toggleStore.js\":\"b0b62313f161cb81\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/recents/HeaderItem.js\":\"3ff843c05771eeca\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/recents/RecentsPageBlockRenderer.js\":\"deba114107699886\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/recents/grouping.js\":\"6afcf8141c32210a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/recents/index.js\":\"3047aa338a7bc093\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/recents/target.js\":\"2e9afad20e095be8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/codeMirrorExtensions.js\":\"feb179d3a098085e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/contentPrefill.js\":\"a1cd8f13d1fcf56e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/dataExtension.js\":\"5bff75ad0fd36bee\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/index.js\":\"c1462b6dc19fbb30\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"08b394d180ed9e4f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/invalidation.js\":\"fedd7b36e60d05eb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/localSchema.js\":\"6178755664f37e7c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/blockrefs/index.js\":\"1bf76b86dead04a5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"8f355695e3d5d86f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/index.js\":\"e38951f56198b55b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/referenceNode.js\":\"e0b13ba967286f5f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/remark-reference-occurrences.js\":\"027824d221ef25cc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"f59b334e6449a125\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/wikilinks/index.js\":\"d6dee3c948fcd8ea\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"f5369c56e7273822\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"0cd1108a96708dc3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/mergeRetargetProcessor.js\":\"57569383c48d5e95\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/parseFence.js\":\"dab4fba79609d50c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/referenceParser.js\":\"d36ed20b1eaa84a3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/referenceProjection.js\":\"e1f743bf4273c1be\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/referencesProcessor.js\":\"d7dfe9d9d7964df7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/renameProcessor.js\":\"54ea6a13df8e2726\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/spanReplacement.js\":\"84046651500aa6b0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/rich-paste/htmlToOutline.js\":\"31c4dccc422a31b4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/rich-paste/index.js\":\"98a5c766705971e8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/rich-paste/normalizeClipboardDom.js\":\"f33b8ddc0b5952d3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/rich-paste/pasteDecision.js\":\"0dfac9d483035775\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/action.js\":\"b8209bafa66ab5b7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/blockIds.js\":\"d8cbe73695371fab\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/content.js\":\"91e36ec6959b36d8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/effect.js\":\"557be9b35fedafc6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/ids.js\":\"59b3eda69987fc07\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/import.js\":\"b71a91250fd7c144\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/index.js\":\"18370ef9531d1bd2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/plan.js\":\"1fee178c4788f653\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/plugin.js\":\"57b77a2542db06b5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/promotion.js\":\"fa998cf4b401703e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/properties.js\":\"1ad6bab8db448f46\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/references.js\":\"3eb667e1bec8f315\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/report.js\":\"28acf7c7fda17e55\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/roamMemo.js\":\"9819c439cb38e7e6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/runtime.js\":\"0456fab1068ecb23\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/schemaReconciliation.js\":\"b6e760635c3f6901\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/srsMarkers.js\":\"72f569dd0282a895\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/todo.js\":\"622b7ec67abc20e8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/typeCandidates.js\":\"b4b547271336727c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/types.js\":\"a9b3794008e28509\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/search-health/index.js\":\"5f004b3372478d95\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/search-health/store.js\":\"f8366559255bcb34\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/HeaderItem.js\":\"5c348198e5b2001b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"661de462cfc94140\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/index.js\":\"8b6dcbe09c9a113b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/model.js\":\"73e7027916def5c6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/toggleStore.js\":\"6b76387a48badf76\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/useKeyInspector.js\":\"68df74d9ac9fb929\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"0dde6e80227614ce\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/ShellDecorator.js\":\"9b46bb208463c571\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/actions.js\":\"7e71979a82a26128\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/exclusionsFacet.js\":\"e1eca881611da72c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/index.js\":\"81b1a1e839e2964a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/shell.js\":\"e66bd8d7cfdcccfd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/surface.js\":\"4dd63a06363e0012\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/walker.js\":\"99468ee9d2e664cb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/RescheduleToast.js\":\"f90331f0d7e98633\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/dataExtension.js\":\"85cd2f76c8b066c3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/index.js\":\"0feb65b0e3b41442\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/indicator.js\":\"204f06c7d5eac691\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/moveSrsState.js\":\"58dea64db67a1863\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"be6963de529afccc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/scheduler.js\":\"f8c4e717a9b6649a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/schema.js\":\"4c94e18650a6cc29\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"095aa28c7f9e4f3f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/srsClipboard.js\":\"8dd516807740f67c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"08085d6d21f69c00\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/DailyNoteReviewHint.js\":\"654496d1ad89506e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/DeckPicker.js\":\"6b24f5a5dd287724\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/ReviewControls.js\":\"72fc584756a0e551\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/ReviewDeckRenderer.js\":\"46fcdbbb0f3899f7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/ReviewSession.js\":\"ac6a78ab1d0832fc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/actions.js\":\"fec552492ad66449\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/archive.js\":\"22fbabc382108a14\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/dataExtension.js\":\"cc85fd44813b94a6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/deck.js\":\"c3e6437f8cb8d53d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/dueQuery.js\":\"7c1fc2c8a9a0cd23\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/gradeDecision.js\":\"d302a7e47310ce3b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/index.js\":\"c5dc8d97768d6820\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/keyHints.js\":\"a32cb6eaf1a9f113\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/reviewCardLayout.js\":\"9e4dc5b9946ab672\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/reviewProgress.js\":\"8f4c8c70dea25609\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/schema.js\":\"38435b135eba8257\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/useDueCards.js\":\"18b16f28b6a457e0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/startup-metrics/index.js\":\"d538e4322d1ce362\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/startup-metrics/record.js\":\"e405f2e35d910a57\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/storage-persistence/index.js\":\"b871bf014d6f187c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/storage-persistence/persistenceStatus.js\":\"5d0348dc56c4a092\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/storage-persistence/requestAction.js\":\"9157e05def5de257\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/supertags/TypeChipsDecorator.js\":\"b8a419f680d46524\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/supertags/codeMirrorExtensions.js\":\"55eae5072782f3eb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/supertags/index.js\":\"270b59b9e4667fb1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/supertags/typeAutocomplete.js\":\"98c385fe1baf2a23\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"4ba95e5e2651f271\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/actions.js\":\"7cbfb7c06a990363\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/anchor.js\":\"8379fd80834cbd12\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/events.js\":\"50776c6ade462489\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/gestureActions.js\":\"519ea8c6dcb0d3a5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/index.js\":\"6e9d00a9fd4d4aeb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"f1603b9ca3eda364\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/sync-metrics/collect.js\":\"e857683858225af0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/sync-metrics/index.js\":\"28dd504bc05d4979\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/sync-metrics/record.js\":\"fc3632d2b33c05e0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/RejectionDialog.js\":\"676d6d7e221316b9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/SystemStatusHeaderItem.js\":\"4f36db5c539cdc91\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/index.js\":\"9fa681e48945589f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/model.js\":\"b543735ecba62df2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/queueCounts.js\":\"1e0f2eed71af8efb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/rejectedHelpers.js\":\"9f5227b443c40e17\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/rematerializeAction.js\":\"126157cde6170771\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/useHysteresis.js\":\"3a3fc75949ecb5de\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/ColumnHeaders.js\":\"afcbb5a9bfee2e13\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/QueryUi.js\":\"f2e3d937214a9869\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/TableLayout.js\":\"2a56bea02bc6eaf0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/actions.js\":\"67ecf944251932e2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/cellEdits.js\":\"263b1e77c8c60df5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/childrenViews.js\":\"c822407de9110af1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/columns.js\":\"7dcb54743b1a3552\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/controller.js\":\"d4d8a0a3067387c7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/convert.js\":\"1277a5f43e6d6e6d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/dataExtension.js\":\"bc53494050bd55d9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/index.js\":\"bd079c365a237ee8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/keys.js\":\"8da2f429ff135ffe\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/model.js\":\"31498e827fcaf1f7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/QueryText.js\":\"a8baefd7b983efd4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/backfill.js\":\"2c60bd33b8175e36\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/completion.js\":\"88f39ec592f5c563\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/format.js\":\"bb4dc1f2643c5534\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/parse.js\":\"ced380180877a3e9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/queryValue.js\":\"790c0be1a3c9487f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/registrations.js\":\"04c36652ccd05165\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/source.js\":\"28da88fd39ecf14d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/registry.js\":\"3e8bbf3da911f0f2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/rowGutter.js\":\"d94e9d658b6c6e19\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/rowVerbs.js\":\"b1f3ef256b91139c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/schema.js\":\"64c03a11e3c7802f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/sort.js\":\"a5385b62592abde6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/theme-toggle/effect.js\":\"4b02167c70413b09\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/theme-toggle/index.js\":\"0844481182db01cd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/theme-toggle/theme.js\":\"0e9c507aee722e3c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/todo/actions.js\":\"0c023e186a5cf87f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/todo/dataExtension.js\":\"a77c1f314233c77b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/todo/index.js\":\"03b551ae5e1e0733\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/todo/schema.js\":\"9d328465289d400f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/TouchSelectionLayer.js\":\"34fc702a1f5bd93a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/actions.js\":\"92a925cc10cf2973\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/defaultItems.js\":\"f7c9db6f8374bb9b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/facet.js\":\"981caafb9c74b26c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/holdRecognizer.js\":\"c115816ab0308a08\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/index.js\":\"05de8693491fc84a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/update-indicator/UpdateIndicator.js\":\"33bab023a6d97b56\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/update-indicator/index.js\":\"fba4106e567bbbf4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/update-indicator/loadTimes.js\":\"e4e10793447331c1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/VideoNotesRenderer.js\":\"7570c6e63113c3e1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/VideoPlayerRenderer.js\":\"8a5a81ddcc77ae45\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/VideoTimeStamp.js\":\"b2309771dac02583\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/actions.js\":\"22e0abce87375ecd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/index.js\":\"931d8bb7e0c44181\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/markdown.js\":\"960cc4ea98fedde9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/notes.js\":\"83c0821fd76c2515\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/registry.js\":\"5a3d7cc34f45f110\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/remark-timestamps.js\":\"35472a285bd016b7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/view.js\":\"91316f51f4d5fa4e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-link-hints/LinkHints.js\":\"a28fc5c63416421a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-link-hints/index.js\":\"e72dd239e94771a7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-link-hints/model.js\":\"da9df373252560ab\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-link-hints/settings.js\":\"ab50d4ff6a1ac529\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-normal-mode/actions.js\":\"161e8a1efc91cfd0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-normal-mode/index.js\":\"3214f2a4b569ffcb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-normal-mode/interactions.js\":\"f721c7ffb93850c9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/workspace-header/index.js\":\"b02e8a383c1a8cdb\",\"/knowledge-medium/pr-preview/pr-1965/src/registerServiceWorker.js\":\"84816a3061d8c241\",\"/knowledge-medium/pr-preview/pr-1965/src/requestPersistentStorage.js\":\"98dbc9bb4c501e64\",\"/knowledge-medium/pr-preview/pr-1965/src/services/authRequestDeadline.js\":\"5b55d557b6ac20aa\",\"/knowledge-medium/pr-preview/pr-1965/src/services/authStorage.js\":\"fbfbe9ea58f33407\",\"/knowledge-medium/pr-preview/pr-1965/src/services/powersync.js\":\"1329f187b9fc2db3\",\"/knowledge-medium/pr-preview/pr-1965/src/services/supabase.js\":\"b99a05294fff6f6c\",\"/knowledge-medium/pr-preview/pr-1965/src/services/uploadErrorClassifier.js\":\"6ea49a3147df6d4b\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/ActiveContexts.js\":\"f68f340a378fd62f\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/HotkeyReconciler.js\":\"a9bc79873241b493\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/WipeLocalDataDialog.js\":\"fba35c49d223f8be\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/actionDispatch.js\":\"e17113902867e5ca\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/actionKeyHints.js\":\"9da3c41639f0f1a6\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/actionRefItems.js\":\"70bf6a25e2e95cb4\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/applyKeybindingOverrides.js\":\"7643933885c0bea9\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/blockActions.js\":\"89b3654cdefa9dbf\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/blockMergeGesture.js\":\"071e0ce59d724a97\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/canonicalizeChord.js\":\"b0272b4a64d69e98\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/defaultContexts.js\":\"75934f967107a586\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/defaultShortcuts.js\":\"d048b4a6d5e9c005\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/effectiveActions.js\":\"4157281346d0bda5\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/formatChord.js\":\"ed046cd7b8d8bce9\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/gestureAction.js\":\"a92ffefc6eb02915\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/gestureBinding.js\":\"7fe8476574efcbae\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/holdRegistry.js\":\"a1d204c060f80e21\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/keybindingConflicts.js\":\"92f1f60f4c695a4e\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/keybindingOverrides.js\":\"c8a81243f9a7eba2\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/pointerAction.js\":\"3d79d88af8331517\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/resolve.js\":\"f20e639a4a9aefc3\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/runAction.js\":\"e7c2e62e2e273c1f\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/sequenceMatcher.js\":\"4287ab3c761f0794\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/types.js\":\"35d1922a0c82a848\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/useActionContext.js\":\"28363ca3e46aa2da\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/useActionDiscovery.js\":\"91dc010a898268c5\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/utils.js\":\"9861cdc96c2b19fb\",\"/knowledge-medium/pr-preview/pr-1965/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1965/src/sw/bootStore.js\":\"74336a6047eb0987\",\"/knowledge-medium/pr-preview/pr-1965/src/sw/previewDatabases.js\":\"99b38ab7600ac977\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/byteTransform.js\":\"3bfd5d5f3b5ecc9a\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/attachmentCleaner.js\":\"1b17bd60c9b4546a\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/attachmentParts.js\":\"f69185ed1a517d5c\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/bundleParts.js\":\"5df0dad512d4dfc7\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/bundleRecord.js\":\"62b0587f928e20cc\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/manifest.js\":\"ea7cdbffe3bb819a\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/takeBundle.js\":\"2fda9e6a18e7cb07\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/verifyBundle.js\":\"79c06498750a0bdf\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/cleaningStage.js\":\"454ed43f3a1333eb\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/conversionKey.js\":\"1c859fd78d3fe606\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/conversionServer.js\":\"ef40c74768526e22\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/flip.js\":\"ebd20d8d73a7d779\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/flipAttempts.js\":\"c0fd32ba07d00d84\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/pages.js\":\"a01b5ee613c82fbd\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/preflight.js\":\"869f11620afb26b3\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/reseal.js\":\"4015f6a062162c7e\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/runConversion.js\":\"925986cdffcd58f4\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/runLock.js\":\"7df27818aa7e8b60\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/sealing.js\":\"424dc4ffe1cad86f\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/sealingStage.js\":\"543f57db74b260dd\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/stage.js\":\"94f7117c45da4472\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/verifyReseal.js\":\"2d69a4bf33bada37\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/aad.js\":\"fad98bdbc79dbe94\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/aead.js\":\"d8e0a45d9229ccce\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/base32.js\":\"57d3dcbcf33b814d\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/base64url.js\":\"3181b34e0f9c4ed9\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/binaryEnvelope.js\":\"287fc35dcc1a6efc\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/byteAead.js\":\"60849d07000b29f3\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/canary.js\":\"b87094ffe5bcd126\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/contentHash.js\":\"cdb044456255eb0d\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/contentKey.js\":\"0ef44cdb43bd15e1\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/derivedIdNamespace.js\":\"8a67b55509836ca3\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/envelope.js\":\"bfde553f5b7f26bb\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/hex.js\":\"64b50c9b60e95145\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/sha256Hex.js\":\"8a8bf341513641c6\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/workspaceKey.js\":\"f580e2163ab13b95\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/conversionState.js\":\"3d4b63e72f5910b3\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/flows/createEncryptedWorkspace.js\":\"e4ef26c058d65391\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/flows/pastedKey.js\":\"38c88556aecbfea3\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"13e758ea2a5e9a5a\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/flows/upgradeWorkspacePin.js\":\"2b1002d4da4240e3\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/keyStore.js\":\"bc2c5c9928853a6a\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/mintWorkspaceKey.js\":\"bfec3bff1241348e\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/modePin.js\":\"644936b65436b18e\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/openWorkspaceKeys.js\":\"97a1f6ca69e688df\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/resolveWorkspaceEntry.js\":\"1f55e8386a11cfc9\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/resolver.js\":\"773552960dd5b138\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/workspaceAccess.js\":\"c1898db913ffdfd7\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/transform.js\":\"a24a9492c68d992a\",\"/knowledge-medium/pr-preview/pr-1965/src/themeBootDefaults.js\":\"d309e5766950e979\",\"/knowledge-medium/pr-preview/pr-1965/src/types.js\":\"c5dcb859bc58a282\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/ClientLocalSettings.js\":\"287725cfeb240407\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/abortableSleep.js\":\"9bc03d091ab2b9fc\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/array.js\":\"889ca883c4049323\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/backlinkAutocomplete.js\":\"3978204f7a41e849\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/blockCrumbs.js\":\"faa27b498bad5320\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/blockrefAutocomplete.js\":\"5ccffdb5f9cf456b\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/cadencedIdleJob.js\":\"ecb06b5c521b79dc\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/callbackSet.js\":\"cccc1af60ead1726\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/clientId.js\":\"e0805659c53a6027\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/codemirror.js\":\"f199492e2c6989e2\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/codemirrorCompletion.js\":\"6100f8f46eb568c2\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/copy.js\":\"12892f1a8ba1d760\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/dailyPage.js\":\"c856489f19fa309d\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/dbForensics.js\":\"2ac855b53da73c9b\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/dbForensicsHooks.js\":\"2c02f0f019919b75\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/deleteBlockThroughUi.js\":\"0a40c17f39161fbc\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/dialogs.js\":\"cbef4d011af2b616\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/dom.js\":\"5b4b1651bb125971\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/downloadBlob.js\":\"4a48f179b169364c\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/drawnWalk.js\":\"09c02d00664a6abc\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/exportSqliteDb.js\":\"b21fa703dae8715c\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/fileSystemAccess.js\":\"3c286bdf9a78f949\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/flipSlide.js\":\"a3e14e5a308990bf\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/fnv1a.js\":\"0017840b8d974f6d\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/formatBytes.js\":\"1119cac0162608f6\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/fuzzyRank.js\":\"1b9573ebc7a22119\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/idbKeyedStore.js\":\"ed978535b6f4b6d2\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/idleCallbackPolyfill.js\":\"ebc232f9309b5ce8\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/keyboardAwareScroll.js\":\"3e7b76f2b9473a11\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/keyboardViewport.js\":\"fca6a1316bd193cf\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/lastWorkspace.js\":\"4cd0ac2d539da706\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/layoutColumns.js\":\"f349e6bfadfae05e\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/layoutSessionDom.js\":\"f92bc2abda1b5711\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/layoutSessionId.js\":\"d7d90bcceab68541\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/linkClickGestures.js\":\"a15acec39a9e1594\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/linkTargetAutocomplete.js\":\"7daab7cd47f026af\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/localDbCorruption.js\":\"4963492bd6c5703a\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/localDbRecovery.js\":\"25490798baae4f0f\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/markdownParser.js\":\"5d5609991cae546e\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/memoize.js\":\"bd16063ac7533ed6\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/nameFieldCommit.js\":\"dbaa59b655792e80\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/nameList.js\":\"18bc6e4e1826cdf2\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/navigation.js\":\"b5811171d3fbd9e2\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/omnilinerNamespace.js\":\"7ef0213006a09cbf\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/opfsPageScan.js\":\"dd9ff17c8780bc78\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelClearance.js\":\"ae0496cf9bd3d4e1\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelHistory.js\":\"2447376082981791\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelLanes.js\":\"9c7b046775cbfd72\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelLayoutProjection.js\":\"3533fd1abf763a98\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelScrollAnchor.js\":\"c8335236ead23763\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelUrlFlags.js\":\"5d33f4da097be3e2\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/platform.js\":\"cde84bb5cc3d727c\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/pluralize.js\":\"18431dd381ba390a\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/propertyCreation.js\":\"f88f91a3ae1556ad\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/propertyNavigation.js\":\"8890a4d83478d05d\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/propertyValueContext.js\":\"4551edbf31bb6b63\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/react.js\":\"29126b05908bd981\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/relativeDate.js\":\"86148aa4a4d96658\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/relativeTime.js\":\"9fa4d75cf6e97e99\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/renderScope.js\":\"8754e2be062461d3\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/resolvedThenable.js\":\"f6c7b21883c27942\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/routing.js\":\"cd9a223c2a14d1f9\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/safeMode.js\":\"a2b7276bef6b1b94\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/scheduleIdle.js\":\"dd78eca5078ce5a5\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/screenWakeLock.js\":\"2d79ef0e78ca4f3f\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/selection.js\":\"a8fa4a30a8475037\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/softKeyboardGrab.js\":\"68fed95aa6aa2ceb\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/startupTimeline.js\":\"ac53b80503b7955d\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/state.js\":\"34f864190ef4f676\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/string.js\":\"99f73b4b2b555709\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/surfaceZoom.js\":\"c77ec8002705a5dd\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/time.js\":\"c99ee605965830a3\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/toast.js\":\"bce2ccb978671984\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/toggleStore.js\":\"2cf528a5aec4d972\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/untilStopped.js\":\"3b8f9b5394b885f9\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/userActivity.js\":\"d4970f39c3e68298\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/viewTransition.js\":\"c83d7bfadcd70153\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/viewport.js\":\"229f486a4612d3a3\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/webLock.js\":\"0d971e5b3abeece8\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/workspaceRecovery.js\":\"f660dde259bf82ba\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/workspaceSnapshotStore.js\":\"e5aa47d341cff683\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-compiler-runtime.js\":\"fd7531e1278fba42\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-client.js\":\"d1ebf3ea5f2e1f6a\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-server-edge.js\":\"b99af7fcfcf2ba8b\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-server.js\":\"0c345f0fe3d3eb73\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-static-edge.js\":\"93bf27eab4eae041\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-static.js\":\"fc908a8522762abd\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-test-utils.js\":\"d6d4a5a615adc680\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom.js\":\"51a96ce6c642648f\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-jsx-runtime.js\":\"d99d0d473c249b03\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react.js\":\"c1d7b68c860b1352\",\"/knowledge-medium/pr-preview/pr-1965/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1965/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1965/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

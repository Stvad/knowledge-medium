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
		buildId: "4c875ca49a7c-bf7a3cb7",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1965/\":\"66e8030b3b009215\",\"/knowledge-medium/pr-preview/pr-1965/index.html\":\"66e8030b3b009215\",\"/knowledge-medium/pr-preview/pr-1965/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1965/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1965/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1965/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1965/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1965/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1965/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1965/assets/FacadeVFS-BksZFC-a.js\":\"57d2a6c2303ed102\",\"/knowledge-medium/pr-preview/pr-1965/assets/OPFSCoopSyncVFS-BYgkgBT5.js\":\"b8b9940cdbad68a4\",\"/knowledge-medium/pr-preview/pr-1965/assets/OPFSWriteAheadVFS-D1mTB5Jy.js\":\"5089b022bdc92c8a\",\"/knowledge-medium/pr-preview/pr-1965/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1965/assets/wa-sqlite-async-4gmnEMy9.js\":\"0ed00c114b4520b1\",\"/knowledge-medium/pr-preview/pr-1965/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1965/assets/wa-sqlite-xnStmid5.js\":\"a1f4d33c41d12042\",\"/knowledge-medium/pr-preview/pr-1965/assets/worker-DLeWyBw_.js\":\"5f99e720a5093411\",\"/knowledge-medium/pr-preview/pr-1965/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1965/chunks/app-DTyqgCkX.js\":\"67022d29fa4e67a5\",\"/knowledge-medium/pr-preview/pr-1965/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1965/index.js\":\"7246a8851e70566e\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1965/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1965/assets/AccessHandlePoolVFS-C_9GpEBd.js\":\"4656d4e8890122b7\",\"/knowledge-medium/pr-preview/pr-1965/assets/IDBBatchAtomicVFS-eKuQzBog.js\":\"fad240cd88771574\",\"/knowledge-medium/pr-preview/pr-1965/assets/MemoryVFS-CXQ4Sfjn.js\":\"fa42b7400010788a\",\"/knowledge-medium/pr-preview/pr-1965/assets/SimpleOpfsFileSystem-CeJxIHGM.js\":\"87190ab19abaeaae\",\"/knowledge-medium/pr-preview/pr-1965/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1965/assets/mc-wa-sqlite-DAX58jys.js\":\"de189bf3c998b8fa\",\"/knowledge-medium/pr-preview/pr-1965/assets/mc-wa-sqlite-async-BFy9R9fn.js\":\"5b9a3cb5852a2cdc\",\"/knowledge-medium/pr-preview/pr-1965/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1965/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1965/chunks/AccessHandlePoolVFS-uO_jMM4u.js\":\"75e68ada9e3e8111\",\"/knowledge-medium/pr-preview/pr-1965/chunks/FacadeVFS-BFSs7lp_.js\":\"06fd78671cc9a4f8\",\"/knowledge-medium/pr-preview/pr-1965/chunks/IDBBatchAtomicVFS-BlKC8i6j.js\":\"c0ee61208ac4548f\",\"/knowledge-medium/pr-preview/pr-1965/chunks/MemoryVFS-J6GuVIKT.js\":\"1aef0a6872b22648\",\"/knowledge-medium/pr-preview/pr-1965/chunks/OPFSCoopSyncVFS-Dljpm_CG.js\":\"d648d56b0ead369a\",\"/knowledge-medium/pr-preview/pr-1965/chunks/OPFSWriteAheadVFS-CNXsvn-X.js\":\"e6467f8735a9875a\",\"/knowledge-medium/pr-preview/pr-1965/chunks/Preview-D3nBsqJF.js\":\"6d703afd390a4c1b\",\"/knowledge-medium/pr-preview/pr-1965/chunks/SimpleOpfsFileSystem-CEDIgwup.js\":\"34b59669574bc097\",\"/knowledge-medium/pr-preview/pr-1965/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1965/chunks/card-C7PQIZqB.js\":\"7a5b5184b07315c6\",\"/knowledge-medium/pr-preview/pr-1965/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1965/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1965/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1965/chunks/dist-DF13G47_.js\":\"d59899525357d591\",\"/knowledge-medium/pr-preview/pr-1965/chunks/freezeExtensionImports-DHFNyqv9.js\":\"64a094caa750854f\",\"/knowledge-medium/pr-preview/pr-1965/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1965/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1965/chunks/mc-wa-sqlite-MVnNQ2JO.js\":\"981fdb67c02acc59\",\"/knowledge-medium/pr-preview/pr-1965/chunks/mc-wa-sqlite-async-BNpkoNB7.js\":\"761e9a4e8ed5246f\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-BK7qJHYM.js\":\"b21b1f2279449295\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-BMmMZNEe.js\":\"e5110ea13aca0a1d\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-C0G9UePn.js\":\"4a4e9ce4c992d5e9\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-Cmnd2uoD.js\":\"9252bdc5b482689b\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-DX-fUZy0.js\":\"c90b24f1f28bb6c2\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-dMpes2wM.js\":\"433261f7ee6e7394\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-dom-server-legacy.browser.production-Bu7molkY.js\":\"1aec0501a2660dfe\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-dom-server.browser.production-DfQ-MxEA.js\":\"e03ebfb06cadef72\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-dom-server.edge.production-Dty9nt6T.js\":\"df04493c615ed610\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-gJ7qpDUH.js\":\"6c53eb5fbbbb7c9c\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-h0zCziac.js\":\"4160ab94ce6ebde2\",\"/knowledge-medium/pr-preview/pr-1965/chunks/server.browser-Osz4-YUF.js\":\"a402753b8e75e58c\",\"/knowledge-medium/pr-preview/pr-1965/chunks/textarea-Lg9YcF5s.js\":\"c6223835ea3043d8\",\"/knowledge-medium/pr-preview/pr-1965/chunks/ui-CIcIXTpW.js\":\"b33496124cce9ac9\",\"/knowledge-medium/pr-preview/pr-1965/chunks/wa-sqlite-BlBQJsLn.js\":\"442d98ed3f095b55\",\"/knowledge-medium/pr-preview/pr-1965/chunks/wa-sqlite-async-uieluOSS.js\":\"c3dec70bc2930ad2\",\"/knowledge-medium/pr-preview/pr-1965/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1965/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1965/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1965/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1965/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1965/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1965/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1965/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1965/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1965/src/App.js\":\"3fb7c19256bfab16\",\"/knowledge-medium/pr-preview/pr-1965/src/appUpdate.js\":\"4d23bf881073d325\",\"/knowledge-medium/pr-preview/pr-1965/src/appVersion.js\":\"c2b508ab9b67726e\",\"/knowledge-medium/pr-preview/pr-1965/src/bootstrap/initialLayout.js\":\"c808ebca386175d7\",\"/knowledge-medium/pr-preview/pr-1965/src/bootstrap/openWorkspaceData.js\":\"d0e962a187d4218c\",\"/knowledge-medium/pr-preview/pr-1965/src/bootstrap/resolveWorkspace.js\":\"c5545be803c9eb14\",\"/knowledge-medium/pr-preview/pr-1965/src/bootstrap/workspaceBootstrap.js\":\"1037e1dfdff29f63\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockComponent.js\":\"d33d2387cde2a42e\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockCrumbs.js\":\"cd37c1db6342809b\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockEditor.js\":\"a5674d5a751ce898\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockLoadingPlaceholder.js\":\"03fdf018b6b40e26\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockProperties.js\":\"4710b5ec08283cc0\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockSearchPicker.js\":\"981ed7a834add427\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ConfirmBulkDeleteDialog.js\":\"02ad3b9154af8cbf\",\"/knowledge-medium/pr-preview/pr-1965/src/components/DividerHandle.js\":\"b3c8dcee83cca9d9\",\"/knowledge-medium/pr-preview/pr-1965/src/components/DraftEditor.js\":\"012151481e3314db\",\"/knowledge-medium/pr-preview/pr-1965/src/components/GutterPill.js\":\"4dc20586f65fa2c1\",\"/knowledge-medium/pr-preview/pr-1965/src/components/Header.js\":\"7be78e53254cc757\",\"/knowledge-medium/pr-preview/pr-1965/src/components/LazyBlockComponent.js\":\"78596a262a194385\",\"/knowledge-medium/pr-preview/pr-1965/src/components/Login.js\":\"b51b22ba91ee917e\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ZoomableSurface.js\":\"833c4ddfe092962c\",\"/knowledge-medium/pr-preview/pr-1965/src/components/editModeKeepalive.js\":\"0a998b4fc31b6fc2\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyDisplay/PropertyDisplayScope.js\":\"0dee862bd7cb9d1b\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"8e134873f66f096a\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/RefPropertyEditor.js\":\"3b0cbd79add6c810\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/RefTargetTypePicker.js\":\"36f5430cb2f71886\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/SelectPropertyEditor.js\":\"0f53181609297a65\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/TypesPropertyEditor.js\":\"316d3e32e7366e16\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/defaults.js\":\"5bca2b7f291f2420\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/kernelValuePresets.js\":\"e5c4fa41a87357e4\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/selectablePresets.js\":\"0a1cf421f3e1751b\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/typesPropertyUi.js\":\"faa34c3a1682bb8f\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/AddPropertyForm.js\":\"85620237840d8945\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/PropertyPicker.js\":\"dbced456f6c73d91\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/PropertyRow.js\":\"778cdc18cd972476\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/Rows.js\":\"656a079cf1513b92\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/actions.js\":\"2b341acede2a7230\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/declarationOnly.js\":\"e75a628b1ffa2a94\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/layout.js\":\"6558a0b212c18c5c\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/model.js\":\"8f1d79ed1d772c1a\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/shapeUi.js\":\"91eab3a18fd6882b\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/shapes.js\":\"8434668f7e24e5b4\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/usePropertyEditingActivation.js\":\"adfb2560dff872dd\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/visibility.js\":\"bfa27d653c528b63\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanelSections.js\":\"03e889001ccb83e4\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/BlockEmbed.js\":\"6def2061ffdab67e\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/BlockLink.js\":\"aefb084cbd420f81\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/BlockRef.js\":\"06c60b61191f10bb\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/CompactReferenceLink.js\":\"e379514d442fcbfb\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/ReferenceLink.js\":\"4ea4a6c5dfd89af0\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/cycleGuard.js\":\"73c5d3c5ae66e484\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/cycleGuardContext.js\":\"c4de8cbd4883809e\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/linkInteraction.js\":\"72bd395aae3913fe\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/referenceLayout.js\":\"db1895e0e275303c\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/useBlockRefAncestors.js\":\"75eacb231f419656\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/BlockGutter.js\":\"c982f134e13e9cab\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/BlockInfoDialog.js\":\"ceca3cddbdfeae00\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/BlockReadText.js\":\"7f42c816e65c6a6c\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/BlockTypeBlockRenderer.js\":\"1722886885155250\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/BulletHoverCard.js\":\"39dbd617589b95f7\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/CodeMirrorContentRenderer.js\":\"7ce8f9fcbc154870\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"f7d1b880f7806946\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/ColumnResizeHandles.js\":\"4503169c30d42c87\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"861441bd4340dbb0\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/DefaultBlockRenderer.js\":\"3a3ed0a1e1fa8b76\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/LayoutRenderer.js\":\"750716267e4f5705\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/MarkdownContentRenderer.js\":\"51fefcbba758c6ab\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/MissingDataRenderer.js\":\"26f6f94107774e99\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/PanelRenderer.js\":\"c9a0de6abbf300d6\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/PropertySchemaBlockRenderer.js\":\"f275f842b2dcb23c\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/TopLevelRenderer.js\":\"4c9f204d99911640\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/blockGutterMode.js\":\"58f2007c48e1277a\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/blockTitleText.js\":\"ca3bd0a2dde1061c\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/fieldCreationKeydown.js\":\"c0a6319dced15914\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/layoutRootContext.js\":\"ac7edd34e1f4ab67\",\"/knowledge-medium/pr-preview/pr-1965/src/components/typeChip/TypeChip.js\":\"3ce317eb11b3892c\",\"/knowledge-medium/pr-preview/pr-1965/src/components/typeChip/chipStyle.js\":\"4ac10d51e294aa22\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/anchored-floating.js\":\"cae8c7580a2c2869\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/button.js\":\"6177060c439c42b3\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/card.js\":\"7d550e733dc81fba\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/checkbox.js\":\"d818301be1eeea69\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/collapsible.js\":\"3568fb5924d384a6\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/command.js\":\"3ffd48dd9056f549\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/context-menu.js\":\"773731f70a7bc2b1\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/dialog.js\":\"47e4fd84ac51ca03\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/dropdown-menu.js\":\"742a917cef2e0c47\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/floating-listbox.js\":\"49e49352a1a00b47\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/index.js\":\"c17bbcdac372c569\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/input.js\":\"251527eddcb540e7\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/kbd.js\":\"6e20d46621525371\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/label.js\":\"6e2fbc85e60b9541\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/textarea.js\":\"69c601169a20d165\",\"/knowledge-medium/pr-preview/pr-1965/src/components/useEditModeYieldKeepalive.js\":\"8d1725e29af99028\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/BootFallback.js\":\"73cc5663bd857168\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/FocusedRowLazyMount.js\":\"1da1a646c1449737\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/LazyViewportMount.js\":\"c1660486faa52c2e\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/LocalDbCorruptionFallback.js\":\"55c5ef5f10bde6b9\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/error.js\":\"3b765a5948b075d0\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/lazyMountRegistry.js\":\"a4d3757b88b4f7fd\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/suspense.js\":\"5dfa1e32041c6b8f\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/CreateWorkspaceDialog.js\":\"b9f0f92defbbf7b8\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/PendingInvitations.js\":\"1ac194de1745d5f4\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/SyncProgress.js\":\"7d202d731a207744\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/UnlockProgress.js\":\"54993e406d4d93dc\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/WorkspaceKeyGate.js\":\"0cc4f7e6f314309a\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/WorkspaceSettingsDialog.js\":\"84f175b30a51258e\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/WorkspaceSwitcher.js\":\"bef53e080a67d8a0\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/WorkspaceSyncGate.js\":\"0095f0282a1cd972\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/ConversionFlow.js\":\"e4d48d80aac66a9f\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/ConversionFlowHost.js\":\"82a97aa445fb8751\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/EncryptionSection.js\":\"024e10fd4815d4db\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/attachmentPrompts.js\":\"8e0a623984c208d1\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/bundleFolderPrompts.js\":\"8d0211570cb2f3ec\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/conversionFlowDeps.js\":\"b306cdc5932650f0\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/conversionFlowStore.js\":\"96b688763f19b0e2\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/flowUi.js\":\"78d699cc1e6ddc45\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/useConversionRun.js\":\"9cfb47af138b02db\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/keyUi.js\":\"ee4e944433f178c7\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/useCloseOnKeyLoss.js\":\"b4f5c169be5f45b2\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/useCloseOnServerE2ee.js\":\"3342bdc4ed73d23a\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/workspaceUnlocked.js\":\"939f45bcbdd5197d\",\"/knowledge-medium/pr-preview/pr-1965/src/context/backgroundSubtree.js\":\"b681288df668a724\",\"/knowledge-medium/pr-preview/pr-1965/src/context/block.js\":\"67619619281d092e\",\"/knowledge-medium/pr-preview/pr-1965/src/context/layoutWsContext.js\":\"bd313516cfa30222\",\"/knowledge-medium/pr-preview/pr-1965/src/context/propertyDisplay.js\":\"b6619b258a5b800d\",\"/knowledge-medium/pr-preview/pr-1965/src/context/repo.js\":\"74c3217c44ab9834\",\"/knowledge-medium/pr-preview/pr-1965/src/data/aliasClaim.js\":\"7e862d082dfbfd16\",\"/knowledge-medium/pr-preview/pr-1965/src/data/aliasSeatNamespace.js\":\"a9803b901a654a4c\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/blockData.js\":\"3817662dafcc93e3\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/blockType.js\":\"b179385781d30276\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/changeScope.js\":\"ad5ed7dee393dca9\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/codecs.js\":\"2bacee20fc063dfd\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/derivedData.js\":\"3843d7c0833de4ce\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/errors.js\":\"732049be910810cc\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/events.js\":\"363b83b1476f39f1\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/handle.js\":\"e5e04501373c06f6\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/index.js\":\"1bf92d4c29e10926\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/mutator.js\":\"60176ec5feed51e4\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/processor.js\":\"08fdba0969944140\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/propertySchema.js\":\"ac7244ee2c6f6d26\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/query.js\":\"0180310e33cf01ec\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/sameTxProcessor.js\":\"b3f03338633e1e4e\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/schema.js\":\"e5e04501373c06f6\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/tx.js\":\"e5e04501373c06f6\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/typedBlockQuery.js\":\"a7a6f9e3ff0b9d74\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/user.js\":\"ac4e2a125e496b4c\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/valuePresetCore.js\":\"3200a31a5e5fffb6\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/valuePresets.js\":\"1c200d701f62c137\",\"/knowledge-medium/pr-preview/pr-1965/src/data/attachmentCleanerIOVerb.js\":\"72e3d81e1a387abe\",\"/knowledge-medium/pr-preview/pr-1965/src/data/block.js\":\"fe500a5a556d0ece\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockCache.js\":\"15e80902073f1143\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockId.js\":\"8113a85f914088b2\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockLiveness.js\":\"8ebc3bbb286576ce\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockMerge.js\":\"bb3d1f8cd57ee9fb\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockSchema.js\":\"cc329c20470120b2\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockTypeLookup.js\":\"354e5d45c24db756\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockTypes.js\":\"caee4744ec6c33ad\",\"/knowledge-medium/pr-preview/pr-1965/src/data/childrenView.js\":\"87f0025375e2ad06\",\"/knowledge-medium/pr-preview/pr-1965/src/data/clientContext.js\":\"f2ffc8c4853b45fb\",\"/knowledge-medium/pr-preview/pr-1965/src/data/dbFileSiblings.js\":\"357454e19840d8b2\",\"/knowledge-medium/pr-preview/pr-1965/src/data/definitionSeeds.js\":\"1c532f43c7521d2b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/derivedIds.js\":\"4cb101528a1fc848\",\"/knowledge-medium/pr-preview/pr-1965/src/data/drawnSubtree.js\":\"d8a38addb323d379\",\"/knowledge-medium/pr-preview/pr-1965/src/data/facetBridge.js\":\"311222ca26e78233\",\"/knowledge-medium/pr-preview/pr-1965/src/data/facets.js\":\"1c1b922405240209\",\"/knowledge-medium/pr-preview/pr-1965/src/data/globalState.js\":\"7dcfe3823897221d\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/aliasClaimRederiveProcessor.js\":\"2bec88897d81c2a2\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/ancestorBatch.js\":\"5b3bb76ab9244329\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/blockTypeTypeifyProcessor.js\":\"c9d76d1b52e10c36\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/clientSchema.js\":\"bd607b48c44ba1f5\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/commitPipeline.js\":\"2373414774dadbbb\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/devAssertions.js\":\"02ade9add3a5add4\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/firstSync.js\":\"7c6cea07ee76b764\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/freshInitialLoad.js\":\"57f01b3a29aacdca\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/graphBackfillClaim.js\":\"88a84ac4c03e9809\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/handleStore.js\":\"ecd4f974951f1872\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/idleMarkerJobs.js\":\"c1218e751e11308c\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/initialDownload.js\":\"12497fe9e5baaa89\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/initializeClientDatabase.js\":\"c24a57342c6adc98\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/jsonCanonical.js\":\"1492e99ff6867959\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/kernelInvalidation.js\":\"fb73d8ba47b5dd95\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/kernelProcessors.js\":\"eaafddffe71d611d\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/kernelQueries.js\":\"9141c0d9af3440c6\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/mergeTypeMembershipProcessor.js\":\"8c75c87f89be2cac\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/normalizeReferencesProcessor.js\":\"8878d4838ba22c6f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/poolInstrumentation.js\":\"39c31842cc5157a0\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/processorRunner.js\":\"4c2ccc90fd95b66f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyCellBackfill.js\":\"996bd737acee44e6\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyChildMint.js\":\"ed5c97ef60675f2e\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyChildrenProcessor.js\":\"a7807344a20f1da7\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyDefinitionChangeProcessor.js\":\"d0874fb63ec8256b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyDefinitionSynthesis.js\":\"391a6b4b9df026bd\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyKeyScan.js\":\"12768fb3b2783926\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertySchemaResolution.js\":\"2d1c4a9ef6ab32ff\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyValueEdits.js\":\"894a782ed57050fe\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/raiseProtocol.js\":\"64865a8840b261e8\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/readBatch.js\":\"a8ab1fe42b1d6907\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/readerCatchUp.js\":\"673544cd044f538c\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/refProjection.js\":\"73c53d673c4f1401\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/referenceTargetLookups.js\":\"04abe53a91db5f61\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/referenceTargetProcessor.js\":\"9b7d27fbc947cebb\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/replayMerge.js\":\"5a4a9d9181339dd8\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/sqlBinds.js\":\"7dd2baff4044ad49\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"7ef84a0c59cd45be\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/arrivalProcessors.js\":\"6d7dc8f217a62a29\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/invalidate.js\":\"4650fffb081ace2d\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/materialize.js\":\"3b4efa582d784e8b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/observer.js\":\"cbc97a10b8276836\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/reconcile.js\":\"00a82a0831ae7558\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/timingMetrics.js\":\"6f6fb0981cf9c4ab\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/treeQueries.js\":\"c43b69da869cdf3a\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/txEngine.js\":\"e65b2ce8892a7d35\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/txSnapshots.js\":\"42cb63529000cc17\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/typedBlockQuery.js\":\"7f734f8ed90ce164\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/undoManager.js\":\"ad0ae28dd02aa25a\",\"/knowledge-medium/pr-preview/pr-1965/src/data/invalidation.js\":\"f160cb2ad57cff48\",\"/knowledge-medium/pr-preview/pr-1965/src/data/kernelDataExtension.js\":\"b8ba41d5cdca182c\",\"/knowledge-medium/pr-preview/pr-1965/src/data/kernelPage.js\":\"d9bd93bdaae9af4a\",\"/knowledge-medium/pr-preview/pr-1965/src/data/kernelValuePresetCores.js\":\"2d1791ea11107489\",\"/knowledge-medium/pr-preview/pr-1965/src/data/localDbCorruptionSignal.js\":\"13d8afcb5eec976f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/localDbStorage.js\":\"912bec728b45e742\",\"/knowledge-medium/pr-preview/pr-1965/src/data/localDbVfs.js\":\"b1c28454753f6ba5\",\"/knowledge-medium/pr-preview/pr-1965/src/data/localSchema.js\":\"eaec7f39c5f36f13\",\"/knowledge-medium/pr-preview/pr-1965/src/data/maintenance.js\":\"a3edee9fdf3c3fc4\",\"/knowledge-medium/pr-preview/pr-1965/src/data/mergeProperties.js\":\"e9d585617b31febc\",\"/knowledge-medium/pr-preview/pr-1965/src/data/metricsConsoleHook.js\":\"4700b681a7eb9f95\",\"/knowledge-medium/pr-preview/pr-1965/src/data/migrationsPage.js\":\"e0460007701eae25\",\"/knowledge-medium/pr-preview/pr-1965/src/data/mutators.js\":\"27b8ea1c62b1db17\",\"/knowledge-medium/pr-preview/pr-1965/src/data/orderKey.js\":\"4262731265075c54\",\"/knowledge-medium/pr-preview/pr-1965/src/data/orderKeyPlacement.js\":\"70b6a5bfb9d97945\",\"/knowledge-medium/pr-preview/pr-1965/src/data/outlineSurface.js\":\"ece90d22108e3821\",\"/knowledge-medium/pr-preview/pr-1965/src/data/pendingEditorContent.js\":\"1f06ca086789ab4c\",\"/knowledge-medium/pr-preview/pr-1965/src/data/pendingUploadsSql.js\":\"2423e9beb7b3cbee\",\"/knowledge-medium/pr-preview/pr-1965/src/data/pluginStateExtensions.js\":\"821cf0f774082fbc\",\"/knowledge-medium/pr-preview/pr-1965/src/data/powerSyncLogger.js\":\"4f930f996db7aa86\",\"/knowledge-medium/pr-preview/pr-1965/src/data/projectorRuntime.js\":\"bc4980bc53e22efb\",\"/knowledge-medium/pr-preview/pr-1965/src/data/properties.js\":\"6aa924c4ebf31ce6\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertiesPage.js\":\"b5596d3ec126d889\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyChildren.js\":\"d51cdfe81f4dc63b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyDefinitionFanout.js\":\"f6754c9e2a4182cb\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyDefinitionMetadata.js\":\"58fe331d168a8eca\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyDefinitionRegistry.js\":\"8ef04919457a0950\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyDisplayMode.js\":\"95fd78f9ce831717\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyRowCreation.js\":\"066c3f4f284d5c8c\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertySchemaCreation.js\":\"96d4187d56bd4004\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertySeeds.js\":\"67bd255dc66a9845\",\"/knowledge-medium/pr-preview/pr-1965/src/data/recentsPage.js\":\"0b0062588d28a7f3\",\"/knowledge-medium/pr-preview/pr-1965/src/data/refTargetComparableProperty.js\":\"51c959c33c725698\",\"/knowledge-medium/pr-preview/pr-1965/src/data/referenceBlock.js\":\"3abfe2371c012e68\",\"/knowledge-medium/pr-preview/pr-1965/src/data/rejectedUploads.js\":\"05602d3c7e002010\",\"/knowledge-medium/pr-preview/pr-1965/src/data/releasePowerSyncConnection.js\":\"d334b73b677f004d\",\"/knowledge-medium/pr-preview/pr-1965/src/data/repo.js\":\"7d311e1c5183b68f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/repoProvider.js\":\"e73281089fe9586e\",\"/knowledge-medium/pr-preview/pr-1965/src/data/rowProperty.js\":\"42eabc6c1aa7dfc7\",\"/knowledge-medium/pr-preview/pr-1965/src/data/searchFilter.js\":\"8e77903f57515703\",\"/knowledge-medium/pr-preview/pr-1965/src/data/seedIdentityLedger.js\":\"67e5c6ff1ea94dfb\",\"/knowledge-medium/pr-preview/pr-1965/src/data/stateBlocks.js\":\"879e220958fd913b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/structuralEditPolicy.js\":\"1d00295b18210579\",\"/knowledge-medium/pr-preview/pr-1965/src/data/structuralInsert.js\":\"2a05e41078915798\",\"/knowledge-medium/pr-preview/pr-1965/src/data/subtreeDelete.js\":\"b28671eefc185a04\",\"/knowledge-medium/pr-preview/pr-1965/src/data/syncStreamLock.js\":\"1bb94865580e9b94\",\"/knowledge-medium/pr-preview/pr-1965/src/data/syncedTableSqlRecognizer.js\":\"1928448e96608f6b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/syncedTableWriteGuard.js\":\"82cd0d59deb4cb46\",\"/knowledge-medium/pr-preview/pr-1965/src/data/targets.js\":\"581bb8da58cbd7bb\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeColors.js\":\"f648e3dc8eb8a62b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeDefinitionMetadata.js\":\"23dbb0f087c9f5c2\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeDefinitionRegistry.js\":\"d0173195d7f9f2be\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeExtraction.js\":\"b585a2f04d12db36\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeInitialValues.js\":\"f6eaa80d20dc45a9\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typePropertyGroups.js\":\"55a4b28bc30889d5\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeSeeds.js\":\"00d9ccf1c1db5331\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeTagger.js\":\"87ebe227b23b728d\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typedRecords.js\":\"7a01ab6f4563b374\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typesPage.js\":\"a5d276ed745f7247\",\"/knowledge-medium/pr-preview/pr-1965/src/data/userPrefs.js\":\"c9427e9d3236c8f2\",\"/knowledge-medium/pr-preview/pr-1965/src/data/userSchemasService.js\":\"8ae6c57f92851816\",\"/knowledge-medium/pr-preview/pr-1965/src/data/userTypesService.js\":\"20d2d1efd87d0119\",\"/knowledge-medium/pr-preview/pr-1965/src/data/valuePresetRegistry.js\":\"32dccfdeccdba6af\",\"/knowledge-medium/pr-preview/pr-1965/src/data/visibleChildren.js\":\"2fdad1dd45d5623b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/workspaceConversion.js\":\"e0e121f993c52bb9\",\"/knowledge-medium/pr-preview/pr-1965/src/data/workspaceFirstSync.js\":\"328482786d75d540\",\"/knowledge-medium/pr-preview/pr-1965/src/data/workspaceIdNamespace.js\":\"f49fc2956c15d8ac\",\"/knowledge-medium/pr-preview/pr-1965/src/data/workspaceSchema.js\":\"ec27d38584d9a90a\",\"/knowledge-medium/pr-preview/pr-1965/src/data/workspaces.js\":\"0c5a20628eaba044\",\"/knowledge-medium/pr-preview/pr-1965/src/data/writeAheadLog.js\":\"deaead335a488221\",\"/knowledge-medium/pr-preview/pr-1965/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/BlockPasteShellDecorator.js\":\"b70cdc4656bf9b29\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/atTrigger.js\":\"daba6aa7d2458028\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/autocomplete.js\":\"63317ac3c8fba3d1\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/codeMirrorExtensions.js\":\"9db2cd62da7905a7\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/contentFlush.js\":\"2b51dfb34044743a\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/defaultInteractions.js\":\"41ae9ca5d45ad6c3\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/editSettleSignal.js\":\"6ace30c1da2f760b\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/insertImage.js\":\"903b462b5659b881\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/referenceCompletionRange.js\":\"6f68c7e14cff79e7\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/referenceTargetTypes.js\":\"ad0c53d533dd0992\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/syntaxContext.js\":\"f42e8e59279b48fd\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/triggerMatch.js\":\"1863e2360b625dfc\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/AppRuntimeProvider.js\":\"4808b0e6324836cd\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/BlockFocusShellDecorator.js\":\"412a864bb61e5dcd\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/ExtensionRenderBoundary.js\":\"34cd5a16de2b2729\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/PanelContentRecovery.js\":\"d333b9cbea8d94c1\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/apiCatalog.js\":\"06599fa713715d58\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/appRuntimeController.js\":\"1a89f374a42414c6\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/approveExtensionHere.js\":\"1113658fdfe5e8d6\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/armedCutAppMount.js\":\"1b4119bb8a9a1726\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/batchableKeyedStore.js\":\"39971e0b2a04575d\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/blockInteraction.js\":\"deaba80ca83ae68f\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/blockSelectionAction.js\":\"af447caf0f71a1fd\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/buildApprovalRecord.js\":\"7d024916ca1412ab\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/compileExtensionModule.js\":\"0b7b86724224c185\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/compiledModuleCache.js\":\"e5c4af671be8ea39\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/continuousGestures.js\":\"cd91d4f74224b5e7\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/core.js\":\"e803854db27f9867\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/defaultRenderers.js\":\"e0a4bf9741b8ef4d\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/definitionFanoutAppMount.js\":\"2ecf03abc7857201\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/dialogAppMount.js\":\"000be34cb6288c4e\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/dynamicExtensionSeeds.js\":\"2198bd30a5d1a714\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/dynamicExtensions.js\":\"b767e2b9903717d1\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/exampleExtensions.js\":\"95abd318705a47b1\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionApprovalStatus.js\":\"e64b2668af9d14fb\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionImportPolicy.js\":\"e509edf116f1c3cc\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionLoadErrorToast.js\":\"091a1541a9eb88c0\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionLoadErrors.js\":\"3ab16bb87df5b8cd\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionLookup.js\":\"8538eeb5b301438c\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionToggles.js\":\"15d80d240c5f3d59\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionUtilitiesCss.js\":\"335b1837063d57bf\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/kernelPageDeletionGuard.js\":\"d347eb341253fad8\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/liveRuntime.js\":\"62202d9bf5cc1519\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/normalizeExtensionSource.js\":\"6bf7136634d71ceb\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/openExtensionsSettings.js\":\"5aeae96515422343\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/overridesCache.js\":\"62773e1d048dcee8\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/pluginIds.js\":\"57bc18dddfb841ea\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/processorRejectionToast.js\":\"dc1b25b66019ccc0\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/runtimeActions.js\":\"20bc023de729edcc\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/runtimeContext.js\":\"68fbbfb6404dd383\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/staticAppExtensions.js\":\"37d17febee6a09bd\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/staticDataExtensions.js\":\"7b6f021824429000\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/toastAppMount.js\":\"81d6c3be9f5bea20\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/transpileExtension.js\":\"27016ca022d3644a\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/useOverrides.js\":\"a55784053ca17ed8\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/useShortcutSurfaceActivations.js\":\"a3a8c702996481dc\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/discoverToggleTree.js\":\"cd6ba5daf3c9e61c\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/facet.js\":\"3b8b2156f9a0df55\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/resolveAppRuntime.js\":\"49d0a14c41abebda\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/runtimeEvents.js\":\"fa5a3760699ab685\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/togglable.js\":\"9cf257536dd11cd2\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/variantFacet.js\":\"5ba80bc9e8d601da\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/verbFacet.js\":\"89676662bab337ff\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/block.js\":\"1df4e5482c8bdb53\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/focusedChild.js\":\"4a9a7ab2a1a06df6\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/propertySchemas.js\":\"b2a874c6435e769e\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/typeRegistry.js\":\"136268bb983cde45\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useAncestorCrumbs.js\":\"d0d53d078fafff95\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useAutocompleteListbox.js\":\"3db0a63c56fbd573\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useDebouncedSearch.js\":\"1000022a006b054c\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useDebouncedValue.js\":\"14ec6fa71d297e7c\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useFacetValue.js\":\"8de13df8a1cc1e9a\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useIsFocalRender.js\":\"94559626329c1fcd\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useIsReadOnly.js\":\"369b52a3f9e66dff\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useMaterializeBacklog.js\":\"5004b7801cc4ddfa\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useMinuteClock.js\":\"8f186ed9301806db\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/usePanelLayoutProjection.js\":\"998ad39905588f94\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/usePendingInvitations.js\":\"3909dcc5ea2f8319\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useRendererRegistry.js\":\"b9daa7df175579ba\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useRetainedFieldRows.js\":\"9ba56d24f2d5e8a9\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useWorkspaces.js\":\"ee69ca298394928c\",\"/knowledge-medium/pr-preview/pr-1965/src/lib/utils.js\":\"e071d16606e05c36\",\"/knowledge-medium/pr-preview/pr-1965/src/main.js\":\"bd6b8c28ab671cd9\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/MarkdownImage.js\":\"e984dbb8fc15e3cf\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/blockSeparators.js\":\"4af1212f44908a02\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/context.js\":\"f68c9b3c5570d8a4\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/defaultMarkdownExtension.js\":\"3a5da8fd879204cc\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/extensions.js\":\"e9f1ca1dbcbb36fa\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/renderMarkdownHtml.js\":\"225b503ec104a799\",\"/knowledge-medium/pr-preview/pr-1965/src/minimal-editor.js\":\"64a1e481d8b44e04\",\"/knowledge-medium/pr-preview/pr-1965/src/paste/armedCut.js\":\"eb169dfc8545c781\",\"/knowledge-medium/pr-preview/pr-1965/src/paste/captureMediaVerb.js\":\"7505d0f12a89350c\",\"/knowledge-medium/pr-preview/pr-1965/src/paste/clipboard.js\":\"03451666e1529480\",\"/knowledge-medium/pr-preview/pr-1965/src/paste/decision.js\":\"40f3d4deb32b7af5\",\"/knowledge-medium/pr-preview/pr-1965/src/paste/operations.js\":\"fc8bf31b89d9ddbb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/account-header/AccountHeaderItem.js\":\"60add4f07e5b06b3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/account-header/index.js\":\"22e273351873d3f1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"dbad1252bd628dcc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/askAgent.js\":\"c204d4df5d435cd2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/askedStore.js\":\"18475c086fcc0c10\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"cdf8cc3c269ee7ca\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/chipState.js\":\"9e7ba5f566b1a6cf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/dataExtension.js\":\"2a10e8db6ce3c184\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/index.js\":\"7db3d2fb6a6a8027\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"ac726c4c854e7c2b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/retryAgent.js\":\"159e9e0caa41e65d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/schema.js\":\"9e16518b9b3450d0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/AgentTokensDialog.js\":\"3f5fd9235145b8e0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/BridgePairingDialog.js\":\"ef8f03150c2289eb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/addMedia.js\":\"166b2a622f111291\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/backlinks.js\":\"26ffb6f3bdf755f0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/block.js\":\"9ecafbffb7e3e462\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/context.js\":\"6c19a9be394d4e91\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/displayIds.js\":\"9b59614d6961a4d5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/index.js\":\"b86b301ef2c9565c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/outline.js\":\"897b090edde46cdd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/properties.js\":\"d5a1e220a43bd03a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/refs.js\":\"8c67f2e4bd22e424\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"c4fc01a20912b4e4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/search.js\":\"8d9dd5b506516310\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/shared.js\":\"29afffd8323f4bd7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"acd8f6f7f95724fa\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/text.js\":\"4bd0d4f35c4d87c0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentWrites.js\":\"f4b634902898d82c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/authoringCatalog.js\":\"bce076ff5820066d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/blockRefTargets.js\":\"baef908c68b4230e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/bridge.js\":\"a5f803a362ef4949\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/bridgeLoop.js\":\"7f1bf757bd43352c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/changeHistory.js\":\"88d9a65dc8ca9169\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/commands.js\":\"53cae813b40cbe9c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/commentsCommands.js\":\"8da0e88edd01cafc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/dataExtension.js\":\"2e91f49e95e0c7f7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/dataModelGuide.js\":\"dc05551de0f04d80\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/dayPropertyInputs.js\":\"46288615d2cf01af\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/describeRuntime.js\":\"4be16a4eed361e93\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/extensionLint.js\":\"5d5f9ad5694e53b6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/grainAudit.js\":\"2a76405bbc7a6cc2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/healthCommand.js\":\"5c8d206af6d7db56\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/index.js\":\"02528c567fdd7806\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/presetIdentity.js\":\"3746af022add6a23\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"aa5bdf0bb3dadf2a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/readMedia.js\":\"36fcb0c02f7d5c2a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/schema.js\":\"efdd237c238c287a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/serialization.js\":\"adc3613910ac7ffb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/targets.js\":\"df47ae2f43dfe854\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/tokens.js\":\"ecb73093745fdde4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/watchEvents.js\":\"8d7591c92275bbac\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/workspaceGuard.js\":\"7d0366a29366329c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/writeCommands.js\":\"96ae044e014cec87\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/AliasCollisionToast.js\":\"e8c0f2c8a43b7630\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/DuplicateNameBanner.js\":\"2e00079d9350c915\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/collisionMerge.js\":\"b18a708e94087f77\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/dataExtension.js\":\"6e60a250df40c9b1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/index.js\":\"7627b6d31e652073\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/mergeCollisionAction.js\":\"85de91c71bbbc73f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/pageStyling.js\":\"97440b07b8cc636c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/rejectionToast.js\":\"af74d25b8fb87d79\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/syncProcessor.js\":\"6860c11c77b885de\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/actions.js\":\"74bdffba3d19f83e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/addComment.js\":\"4c8e9337aa6896fb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/anchor.js\":\"0eae8458babcd8cc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/anchorState.js\":\"4516fba7a7142d88\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/commentCard.js\":\"e6091450b491f929\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/commentLinks.js\":\"81fa78d5c461ecf3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/commentMoveActions.js\":\"2b8b0e49bf1720a3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/commentTargetPicker.js\":\"25638745ae91d351\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/confirmThreadDeletion.js\":\"41b6d36aef3fa83f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/container.js\":\"9fe070669b75863e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/dataExtension.js\":\"80cd57d6f5df5607\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/deleteComment.js\":\"15630bb6af0ed823\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/highlights.js\":\"680e701ac3ea8cdf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/index.js\":\"fe4bd09ee6af9ed9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/linkedCommentsPill.js\":\"4aae1eb960c2ee30\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/margin.js\":\"1cc153dbb66fb913\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/marginAnchorLinks.js\":\"785eda9532c6601c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/marginSchema.js\":\"855f91c1d8db768d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/newComment.js\":\"043fea028490f6c1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/placement.js\":\"f49ca275e9ebdaf9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/queries.js\":\"f3bf5610679030e0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/quotePosition.js\":\"679fcfe3f7365439\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/quotedIn.js\":\"85ae58492dfddf64\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/quotedRange.js\":\"f28957d7c027723a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/rangeRefs.js\":\"60b13c3894129cdc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/readHighlights.js\":\"2ade0bab210f9b34\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/readSelection.js\":\"c79a640b3f9900f2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/readSelectionUi.js\":\"5879c80e85528494\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/reanchor.js\":\"9ca798ad4429a199\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/schema.js\":\"61c7e251034c2c4b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/scope.js\":\"86d6fc666feaaa5e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/scopeThreads.js\":\"90675a78d21634d9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/splitRetarget.js\":\"c12574c93de28022\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/suggestionCard.js\":\"b0a062001b7fb8c4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/suggestions.js\":\"58df37fe8099434f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/summaries.js\":\"6141caaf4944f83e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/summaryBatch.js\":\"6ee93cf8662314de\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/surface.js\":\"bfe902e7e380080e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/threadNavigation.js\":\"a63f4b4461092ce8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/threads.js\":\"08ca56d64597d3d7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/ui.js\":\"6222908903f5ade0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/uiStore.js\":\"31f455c838b7cccd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/app-intents/appIntents.js\":\"53c5b2ebeee410fc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/app-intents/index.js\":\"e90e18267b8e0e62\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/app-update-prompt/index.js\":\"a205e118d968ed66\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/app-update-prompt/status.js\":\"fa490b12a6cfb236\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"fd54c3efeb95c048\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/MediaBlockRenderer.js\":\"bb5c18d0dbc2b424\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/MediaDownLaneReplicator.js\":\"ee851933cf17e529\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/MediaUploadReconciler.js\":\"a495dad01402d94c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/assetDownLane.js\":\"8defb6ec51ae0be7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/assetResolver.js\":\"3e6e0537483ea63e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/assetUpload.js\":\"fac4e3a8ea3aed6d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/attachmentCleanerIO.js\":\"56ebc262395a8680\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/supabaseAuditIO.js\":\"529db99d8284e6a5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/blobStore.js\":\"6d6d2aa166de205e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/browserMedia.js\":\"ec1f1fbc27a92680\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/byteStore.js\":\"673388628f560a80\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/cleanerIO.js\":\"ec257a7f9caac5ec\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/cleanupAttachments.js\":\"352f5a98d4568bdc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/dataExtension.js\":\"635f5b0367c17cd6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/downLane.js\":\"f0b19d8ddcfc5be1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/index.js\":\"d7e2880768520ebc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/insertImageContribution.js\":\"6a3e5951e9832e53\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/laneArming.js\":\"75d4c5bfad06f52d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/laneLock.js\":\"d6fd3fc4180627c0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/mediaBlock.js\":\"cf556a27bca436e8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/mediaCapture.js\":\"b5f6060fe7ba7404\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/mediaLanes.js\":\"066181bf38b645e3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/mediaViewers.js\":\"6e3b3368dcb6d125\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/mediaViewersFacet.js\":\"1d5414441d9a9585\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/pasteCapture.js\":\"f05c0641cc906b9f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/resolver.js\":\"0b64538a519e9ee7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/retryUploadsAction.js\":\"5521025649705cbb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/storagePaths.js\":\"042722f8c6e463f2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/uploadDrain.js\":\"4eb3102502591bb2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/uploadLaneStatus.js\":\"e448b1df86cfe1d7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/uploadReconcile.js\":\"2e5bb26473947a1c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/uploadRecovery.js\":\"5f15d040d6055840\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/uploadStore.js\":\"d28a40b27ea456e1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/useAssetObjectUrl.js\":\"8a17437e26ae2350\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"144b24855428a599\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks-view/BacklinksViewSection.js\":\"2c86937085a66d86\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks-view/facet.js\":\"022cfcdc836dddb9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks-view/index.js\":\"c22945f43b12fef6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks-view/prop.js\":\"2269791b35873b07\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/BacklinkFilters.js\":\"1858f2498404b075\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"e4616c8a4d511367\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/BlockEntry.js\":\"cc81ace7d4af67e1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/LinkedReferences.js\":\"cfec488f7b855ad6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"7cbfd418db259c6c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/dailyNoteDefaults.js\":\"c1288410a35d586e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/dataExtension.js\":\"b0da203629a1bb85\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/edgeExclusions.js\":\"ac61531670f848fa\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/filterProperty.js\":\"36c2ac22d9b87126\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/index.js\":\"6a9b0a97bd3298fe\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"17a711e7692414ff\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/applies.js\":\"a6a78eb2c7c24d05\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/countQuery.js\":\"9c9e44b4601e3452\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/expansionStore.js\":\"2874bde4a8bab7a5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/index.js\":\"a9396f9a22de9c81\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"e71f2924740deb19\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/presentationInvalidation.js\":\"47f42c4636b76323\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/propertyEditorOverride.js\":\"b0ee9a3f18ce5866\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/propertyFilter.js\":\"54ca19864da84784\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/query.js\":\"2c739a01bd03051b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/resolveFilter.js\":\"3d92ea39120d020e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/sourceBatch.js\":\"11cda37478f0e0cf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/sources.js\":\"0d5ec4a660eeb0af\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/useBacklinks.js\":\"dccc873371018fe5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"42f47b033fd98550\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/birthday/BirthdayCelebration.js\":\"f535598a7d099a1f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/birthday/BirthdayOverlay.js\":\"14df91469eb29165\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/birthday/gate.js\":\"3e57b5ef2dbb11f6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/birthday/index.js\":\"27660d3a712567a5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/birthday/wolfTheme.js\":\"f1d08b2d939676d7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-drag/BlockDragLayer.js\":\"15ec12f291fc4f97\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-drag/dragController.js\":\"dd6ba7ce2dfe37ee\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-drag/dropTarget.js\":\"a4d28e55dbf6f27d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-drag/index.js\":\"f6a4d261edacddfe\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-drag/projection.js\":\"6e75b1733f19ee5f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-info/BlockMetaCard.js\":\"c7a1836eab46164d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-info/index.js\":\"d5d5745ec70510d2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/AddTagDialog.js\":\"6e09ccc7f72cf848\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"081c7dc5b5549147\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/TagNameIssueHint.js\":\"ccd9a1467f86c41f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/addTagAction.js\":\"e5c3c08bc1e176e8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/appendTag.js\":\"4fa6db7229657783\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/config.js\":\"d72a8fe8024c3f64\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/dataExtension.js\":\"75f2be19a496ba8b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/index.js\":\"29de1124d89734a8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/propertyEditorOverride.js\":\"fa1b60ab142f5b64\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/BreadcrumbList.js\":\"494b02ce578d49be\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"2c31564ab2c76d31\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/Breadcrumbs.js\":\"b9fa2d4722e44a2a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"9d1f9de0245d362f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"e23fce51c099f5f0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/index.js\":\"842da46114ed7567\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"a39b348e3443e250\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/CharacterCountItem.js\":\"f813c8403111d998\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/ProfilePropertyEditor.js\":\"3b74319121ed6d44\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/actions.js\":\"2df408d6cc543bd1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/blockType.js\":\"0146b2b7f20995b0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/charCount.js\":\"43b13665876f0512\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/dataExtension.js\":\"c3143379188be692\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/index.js\":\"4b0ccec20b1cb35b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/profiles.js\":\"92a1abeca07828dc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/properties.js\":\"d8cf9b31bd4299e4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/subtree.js\":\"107cb67cab469e94\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/textCounts.js\":\"b30d9a3cec0e79b4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/colemak-keybindings/index.js\":\"226336cd6ab5fa26\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/CommandPalette.js\":\"0ffbe27cb13050a0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/HeaderItem.js\":\"453d4617e88cc8cc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/context.js\":\"64dbd5c843fba9da\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/index.js\":\"5605aa0cfc0e7f6f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/selection.js\":\"c2e890f9542df65f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/toggleStore.js\":\"87f7a6a77e75f88a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/useCommandPaletteActions.js\":\"304629ecc620a5a2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/ContributorBadges.js\":\"b11d0faedfa4d198\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/ProfilePicture.js\":\"42c0a67533e58704\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/author.js\":\"78d5b3f1a165cc0f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/codeMirrorExtensions.js\":\"7bef4a50e19f56d9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/dataExtension.js\":\"43cf0892a389fc78\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/index.js\":\"15898a728ce7aa3d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/mentionAutocomplete.js\":\"727db5176c0e30e8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/processor.js\":\"412ddd2c29b43f42\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/profiles.js\":\"4cabd8751218f7c2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/queries.js\":\"92b579e3de17acbe\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/schema.js\":\"7eba7c09dd43c569\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/useCommentAuthor.js\":\"1da1522e3682f147\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"b5b281d4b1602798\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/cursor-follows-scroll/followOrigin.js\":\"49755f52f13aacb1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/cursor-follows-scroll/index.js\":\"c6444602981714ec\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"eee5665d82cb0912\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"c7c37e3177c5e6fe\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/CalendarGrid.js\":\"b10b1b675bbe7917\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DailyNotePicker.js\":\"5dc90dbc24a214c4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"19b99f437423c45e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DateNavDecorator.js\":\"4b7774a0ab1f642a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DateScrubOverlay.js\":\"5985b1547b753fd1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DayPropertyControl.js\":\"8e1970f8c32275c0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DayValueReferenceControl.js\":\"466cd5d6480bc040\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/HeaderItem.js\":\"d900f52721e5a2b3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/ReschedulePicker.js\":\"13aad1d0e5f5b85a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/SpreadDatesDialog.js\":\"0be0e2b3b4c38441\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/actions.js\":\"83f390240a0dda5d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/blockDateAdapter.js\":\"5823137636294b18\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/calendar.js\":\"76f215a43be78f47\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dailyNotes.js\":\"dfff9417738092e8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dataExtension.js\":\"1fa826e7d20d3090\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dateScrubActions.js\":\"17410bd3d14f1bdd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dateScrubGesture.js\":\"80749479976383eb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dateScrubGestureActions.js\":\"d96612d002750511\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dateScrubRecognizer.js\":\"eaf540d69f603e84\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dayProperty.js\":\"2a4fb03b76c38303\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"37aff7eb83ec1462\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/deletionGuard.js\":\"a00eac6be6f5afe0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dueQuery.js\":\"99a7d3439a3676c7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/index.js\":\"0f85e596f8eb17cd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/landing.js\":\"4e10c032ea97de59\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/localSchema.js\":\"1a0ea27a7ca765a6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/referenceDateAdapter.js\":\"8e63020a87bf381b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/rescheduleAction.js\":\"8deecd0585241cf1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/schema.js\":\"f57f5779d3c3d314\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/spreadBlockDates.js\":\"6b1191d9b215faa8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/spreadDatesAction.js\":\"49cb69b9644d9354\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/today.js\":\"46c6e9fe178cf631\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"a2221ecbed550804\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"d913163331be75a1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/audit.js\":\"732de316b3be5845\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/auditAction.js\":\"84ce7e05fcf06f8d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/auditRanges.js\":\"d5c7f82924c30552\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/diagnosticsSource.js\":\"e2c264bbceedf6ff\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/divergenceScan.js\":\"ea4d495e82cb86c9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/index.js\":\"11bba7ef3b4ae25f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/propertyChildrenChecks.js\":\"7668fcefc26cb5a8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/referencesMirror.js\":\"42f2a661f17535a7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/rowJson.js\":\"8f4ac9ec35f7438c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/schedule.js\":\"6fef7bf646836a4c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/store.js\":\"1561601669b6f40f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-maintenance/action.js\":\"b128ab2a6b9ee48d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-maintenance/index.js\":\"f3c447a542b0d216\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-maintenance/plugin.js\":\"3eb817686b8fe568\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"60f1309322d814cb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/actions.js\":\"c854c1f813358139\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/changeMarker.js\":\"073276ba5bf5e6a8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/diagnostics.js\":\"5340374ec114829b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/fileSystemAccess.js\":\"4942f5a441beacd9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/filenames.js\":\"94af9c50be05d13d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/index.js\":\"641620d93424b0c2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/mirror.js\":\"8275c48a4ca987c2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/runLock.js\":\"4ffd26ffabeb55cc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/runtimeHealth.js\":\"3445e7618a25d5cf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/schedule.js\":\"a1814841af5275ad\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/store.js\":\"225c283536e6732b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/default-themes/index.js\":\"018d5f4f95549369\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/default-themes/themes.js\":\"f5591a0d2e5652e6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/diagnostics/facet.js\":\"018d613b6927526e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/diagnostics/useDiagnostics.js\":\"10040381679f1975\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extension-prompts/dismissals.js\":\"f2478763cc7fd3b7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extension-prompts/index.js\":\"c85340514eb27450\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extension-prompts/status.js\":\"b814578a191c6a36\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extension-prompts/store.js\":\"3770bfb09ed35992\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"d1a70c892a4c3995\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/ExtensionsSettings.js\":\"efcf7609d5121cba\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/actions.js\":\"5c47d34d702dcd30\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/config.js\":\"5ac05f9bd4751f0e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/dataExtension.js\":\"5bc9c9f760c1a3f7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/effect.js\":\"0b66dc7440a7f23a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/index.js\":\"f94f779a0c231de4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/propertyEditorOverride.js\":\"f842cbef24b78911\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/useToggleTree.js\":\"7765f8313bf18cb8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extract-type/ExtractTypeDialog.js\":\"91a52b62f7333a79\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"e87f1f72ea2e7174\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extract-type/PropertyShapePicker.js\":\"7216e47ca68ea110\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extract-type/action.js\":\"9dbebbf2e23edb9c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extract-type/index.js\":\"a8b1f432691bd433\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/FindReplaceDialog.js\":\"21013a68512f5310\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/HeaderItem.js\":\"360845b02b18fac4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/dataExtension.js\":\"5dde8386ef898fa6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/index.js\":\"68eaba39f4ebb567\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/search.js\":\"87e14d0f8ae54c84\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/toggleStore.js\":\"cd1377ba4945b95f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/LocationPropertyEditor.js\":\"9e30ba28bd1a9ce0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/MapView.js\":\"d26bc76dda1cf68e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/blockTypes.js\":\"8e912e837063c6a9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/codeMirrorExtensions.js\":\"391baece550d4ffe\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/createOrFindPlace.js\":\"091700e768dea4d2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/currentLocation.js\":\"8de9823b9621e1b8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/dataExtension.js\":\"d4884f2e75e99c6d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/geoContentDecorator.js\":\"f204e3136b30dd50\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/googlePlacesClient.js\":\"4f8b1942e4ed46d0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/index.js\":\"9711be30eeb10891\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/locationsPage.js\":\"b1e5dd0c9e49d424\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/mapViewport.js\":\"8a86f97f5dc0bd8f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/pickCurrentLocation.js\":\"83eda508810cafbf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/placeAutocomplete.js\":\"ba5ced02ce502a0c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/placeNameCollision.js\":\"7ffdd0aacebe3dd4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/properties.js\":\"666d531a09cd0db1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/propertyEditorOverrides.js\":\"f2e7f1e3f06e22be\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/query.js\":\"581cedf92666d0bd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/usePlaceSearch.js\":\"154c34517f281902\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"242cc5c3865af4e0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"f58e749fa6b49eaa\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"292500ae565b8734\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/config.js\":\"ce160f50c5447679\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/dataExtension.js\":\"4c8ebfd3269e9219\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/facet.js\":\"7d5aa0203f556ae7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/grouping.js\":\"b468d550b68bb22f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/index.js\":\"3a0916e923225cbd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"a3f025becca660cb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/query.js\":\"838cee0146ba106f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/resolveConfig.js\":\"87bdcfc4c6689150\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"120214177378bd1f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"ee81cf2e28a86c84\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/HtmlDocumentContent.js\":\"be5befdae509e6f9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/HtmlFrame.js\":\"155fae0876d722bc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/actions.js\":\"21f9b75c20176eb6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/blockType.js\":\"20ebeca12650b247\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/confirmRunScripts.js\":\"a05ad4c538f9d839\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/dataExtension.js\":\"74e0e454d211830c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/frameAnnotations.js\":\"48b2a39c9154007f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/frameDocument.js\":\"f6b67d0209d43c3b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/frameTheme.js\":\"2905c4617218c8f5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/index.js\":\"7808b1b62fdd448a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/scriptConsent.js\":\"cac640f6f6f20200\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/sourceMap.js\":\"959dd406e3c53066\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/useDocumentScripts.js\":\"6ef190d4bae63917\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/index.js\":\"1826fe4ff709c6ac\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/record.js\":\"49bbda9732935c73\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/recordStore.js\":\"b1287ecc6bcf6c44\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/responsiveness.js\":\"39d20e135805e047\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/schedule.js\":\"797db7cf6d3e67d7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/sessionContext.js\":\"5aa796decdeae65a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"0a14a0b4f53065a9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"ae67ae1ca9b9343b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/actions.js\":\"4dba132f51df844a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/config.js\":\"e2e4029989560e03\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/dataExtension.js\":\"3a71aa6b397d8c15\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/effect.js\":\"986203361c13a0b1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/index.js\":\"ec5a3d2955562349\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/keyCapture.js\":\"51a4929b3c130ee0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/overrideStore.js\":\"e81785e372bb0bd6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"e255bb631d55c735\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/HeaderItem.js\":\"dfcb73509504a25e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/LeftSidebar.js\":\"a548c24185781668\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/actions.js\":\"c87df9e2bcc43b94\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/facet.js\":\"5bc770820831a627\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/index.js\":\"de0079d2cb0aac95\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/shortcuts.js\":\"5b9837f59da5d4b1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/toggleStore.js\":\"cace95e62626d36b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/merge-blocks/MergePicker.js\":\"688e8d7192e3a6c6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/merge-blocks/index.js\":\"9bfa6ed3da3c24b4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/merge-blocks/mergeAction.js\":\"c79ba614698cee28\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/merge-blocks/strategy.js\":\"0cd2937234fb34a5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-bottom-nav/Button.js\":\"2fb623595597c8b7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"8b011ad041486eec\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-bottom-nav/defaultItems.js\":\"abcaf88d8c785bba\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-bottom-nav/facet.js\":\"1fb4e1556619f334\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-bottom-nav/index.js\":\"4c5eaaf361d172a9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"aa94ae923225cb96\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-keyboard-toolbar/actions.js\":\"9b7dd7e72dd922d5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"1815f1fc992b0483\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-keyboard-toolbar/facet.js\":\"4c3f1133d01f979f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-keyboard-toolbar/index.js\":\"b25751b505a931b5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/MoveDestinationPicker.js\":\"a8024744ad14b012\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/blockSubtreeMembership.js\":\"c40662f23e6bb66c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/contextMenuItem.js\":\"87e04cdaf3799325\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/index.js\":\"7f70c7ee5eb16229\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/moveAction.js\":\"0fd66abd1c99e4bb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/moveBlocks.js\":\"fdb36e67887dc954\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/selectionAfterMove.js\":\"ac4ed2a04a337426\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/TutorialBanner.js\":\"a6f2837e0f59a373\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/action.js\":\"2d502a5e991d3f8f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/bannerDismissal.js\":\"4f955e3b99200700\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/documents/cheatSheet.js\":\"88c1cb327fd00a36\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/index.js\":\"3a833004c011ad32\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/keys.js\":\"60ba30eaadacfff0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/landing.js\":\"81caa32528af76ce\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/outline.js\":\"99050c17877e1d1b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/seed.js\":\"ca985c9912dc725b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/PerfTrendDialog.js\":\"97f90b6b08d57db5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/analyze.js\":\"969c2e802069f84f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/diagnosticsSource.js\":\"6ac90cec35f8e8d7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/index.js\":\"77929d7626cc0a84\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/load.js\":\"b3ec49371f2626b3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/monitorRun.js\":\"4e3458e12f5450dc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/schedule.js\":\"3fd6ba35b11bb9e2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/series.js\":\"5310d66ef0433692\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/store.js\":\"3fc0958a2712d16f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/trendAction.js\":\"7be699c1c5d86619\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/verdict.js\":\"eb5c99ba55248ea1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/plain-outliner/clickToEditAction.js\":\"efd68febc3a78e2b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/plain-outliner/index.js\":\"4f807b4033545bd4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/plain-outliner/interactions.js\":\"708cc558310a65bc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"37e6216040529ac5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/MigrationGate.js\":\"e69a23ad5c903dcd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/MigrationGateDialog.js\":\"a916ee92965d1786\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/action.js\":\"1fbcaac7528d0c26\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/index.js\":\"482b793f4e886b24\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/localRunMessage.js\":\"dcbf8957b9499531\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/plugin.js\":\"ef3c0addd9e1ca69\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/progressReport.js\":\"43a20873c5f47945\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/sweepProgress.js\":\"b278bf024b89f1da\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/FieldRowRenderer.js\":\"abc9b2278d1b53ef\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/ValueRowRenderer.js\":\"cc01b9cf4ae0cde3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/actions.js\":\"3eeadea13cfc8247\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/autocomplete.js\":\"5007da654e2caa3f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/fieldRow.js\":\"0e084b36c05acf35\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/index.js\":\"94f3f1f1cb4e82d9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/referenceWarning.js\":\"17adf2d9432950ae\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/valueAutocomplete.js\":\"f2fa2ada81fbea32\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/valueSchema.js\":\"0d2095656a30f083\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/HeaderItem.js\":\"d4dabf5e4459cf7c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/QuickFind.js\":\"94e11f24599838b4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/index.js\":\"3fad73fcacbb7ec9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/recents.js\":\"ba4908e527186d61\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/resultItems.js\":\"3b580c4255fd9f8f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/selection.js\":\"34f2f208b9b02401\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/toggleStore.js\":\"3915783bfa3f2fb5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/recents/HeaderItem.js\":\"cb955ded1b8c3b41\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/recents/RecentsPageBlockRenderer.js\":\"d79e82a3f11dede1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/recents/grouping.js\":\"7aa8d126e7efc92e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/recents/index.js\":\"99b307102386bc72\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/recents/target.js\":\"e2f94b2d71b934a9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/codeMirrorExtensions.js\":\"17f713dfd8ca5272\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/contentPrefill.js\":\"782b31221c969eff\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/dataExtension.js\":\"5b494bd0eb848b85\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/index.js\":\"014d644151777325\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"d6fd1d4036b09cae\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/invalidation.js\":\"60723562e0850b05\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/localSchema.js\":\"17a9bbaa3b841e9d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/blockrefs/index.js\":\"892e1e1181b34307\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"9dbef55ba8b36e63\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/index.js\":\"99ac9167eeb6ff96\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/referenceNode.js\":\"b1f8a5035077e528\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/remark-reference-occurrences.js\":\"81404b0c952d6403\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"b182143530677fd1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/wikilinks/index.js\":\"cb563fe0682091f7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"a98d07091d5a6ceb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"1bd8054e504b681d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/mergeRetargetProcessor.js\":\"40fc7aa81cfb88d2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/parseFence.js\":\"311e4e5d2780c4ac\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/referenceParser.js\":\"b2eadeb2c3d2251a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/referenceProjection.js\":\"287fe83592e2c01d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/referencesProcessor.js\":\"42ff7c4fb3be1a6f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/renameProcessor.js\":\"8e2eb2e37740bf06\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/spanReplacement.js\":\"7e1d5a1892200b58\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/rich-paste/htmlToOutline.js\":\"f814deb88e1fc6e2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/rich-paste/index.js\":\"760a91a60faaf684\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/rich-paste/normalizeClipboardDom.js\":\"a1c5bc403138d9c6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/rich-paste/pasteDecision.js\":\"03d787da907d00bd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/action.js\":\"0a9004d84257ed92\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/blockIds.js\":\"9457bba8502a75dc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/content.js\":\"4273d5f66155c51d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/effect.js\":\"a00c828e4dae327c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/ids.js\":\"9c894ced9a4e2c03\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/import.js\":\"1d8ec77afc2c3a37\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/index.js\":\"d6dc7b657531cf04\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/plan.js\":\"4299f6a961f3f19b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/plugin.js\":\"d22b215732e2fe34\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/promotion.js\":\"d29f490c24d5dd49\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/properties.js\":\"3ff928f3475a4db5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/references.js\":\"f2a55df97022acef\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/report.js\":\"730f4052461ca227\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/roamMemo.js\":\"bd4111e96af6945c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/runtime.js\":\"942ed49bc693cc14\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/schemaReconciliation.js\":\"bbc209bd2f951205\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/srsMarkers.js\":\"93b5ef3cea6d1718\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/todo.js\":\"4e088be121c41000\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/typeCandidates.js\":\"3eb43f7cce562a6c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/types.js\":\"8ca8bea700255923\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/search-health/index.js\":\"009eb688aa1b9865\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/search-health/store.js\":\"48f7f92db90cd18f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/HeaderItem.js\":\"0c40d5245a7ebcfd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"b0274022a89b371c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/index.js\":\"83895530b4aca462\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/model.js\":\"122d91d8fcfb87fc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/toggleStore.js\":\"e103a0a4035d3bc9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/useKeyInspector.js\":\"b9dae225771963ed\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"ab6f1e3584ba65e8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/ShellDecorator.js\":\"fe7180b9929ec12a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/actions.js\":\"78ee64f178702e5d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/exclusionsFacet.js\":\"8d10e8c68c78bc76\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/index.js\":\"7237888333adcc2d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/shell.js\":\"8e5af34b3bfa4d7a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/surface.js\":\"f3cdb61079d4f85b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/walker.js\":\"7486225c3f261bc8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/RescheduleToast.js\":\"28525b1f2716bc06\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/dataExtension.js\":\"f109ca286783c0df\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/index.js\":\"d2966022cdddcc0d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/indicator.js\":\"ca78013a7f013b2e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/moveSrsState.js\":\"cc25c3ea1bd067d5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"a32b72421a0294ce\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/scheduler.js\":\"26501f996e190f22\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/schema.js\":\"8813c8858562d8ab\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"eff259acfda5a8a1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/srsClipboard.js\":\"9c1254d170d5abc0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"2c22849fab67d0c9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/DailyNoteReviewHint.js\":\"fb0cf68da7736441\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/DeckPicker.js\":\"d66fa1459b513628\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/ReviewControls.js\":\"fdd657b09e80c860\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/ReviewDeckRenderer.js\":\"dcbacb142955f83c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/ReviewSession.js\":\"036dc1aaa5bb57b3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/actions.js\":\"0930d0e79f05c8bb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/archive.js\":\"762b55b6a335bbba\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/dataExtension.js\":\"7b8ee09694253e5a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/deck.js\":\"74f37e4af0fea310\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/dueQuery.js\":\"a1e7d8c42fb241c0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/gradeDecision.js\":\"1f02195f579962ff\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/index.js\":\"665e20ba10cfea3a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/keyHints.js\":\"402cad5b0cd7d051\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/reviewCardLayout.js\":\"af5b77951bf0db9f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/reviewProgress.js\":\"2642e9dd79bf7d33\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/schema.js\":\"f5221e28cbac1987\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/useDueCards.js\":\"eaaf142d485b2246\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/startup-metrics/index.js\":\"692d3c54fb7a60b4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/startup-metrics/record.js\":\"5d9f61193c8d818b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/storage-persistence/index.js\":\"745e388eec17cbe5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/storage-persistence/persistenceStatus.js\":\"a502bf9434306fa5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/storage-persistence/requestAction.js\":\"f507d82c757a983a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/supertags/TypeChipsDecorator.js\":\"5e4aff4da1f515a5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/supertags/codeMirrorExtensions.js\":\"b7eeaadff87312f5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/supertags/index.js\":\"8c273444add8b058\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/supertags/typeAutocomplete.js\":\"35049890733b0c7c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"1ace1585af3d7b97\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/actions.js\":\"7e98ea8e378cf41e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/anchor.js\":\"97359bdb93a1b6ab\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/events.js\":\"ae5c7457e38fa27c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/gestureActions.js\":\"492a2bbf877821fe\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/index.js\":\"426b645b40d0d6b9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"b77b2790e58396f4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/sync-metrics/collect.js\":\"f54a923278119c7f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/sync-metrics/index.js\":\"dd0b55349e75c160\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/sync-metrics/record.js\":\"61edfbbac16e34d7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/RejectionDialog.js\":\"1b70c66d316b5007\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/SystemStatusHeaderItem.js\":\"fe315e40a4b1e872\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/index.js\":\"1df9b041c8dbd0f9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/model.js\":\"3dd80ccbb4b7e0e6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/queueCounts.js\":\"b7a52ad7bb880408\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/rejectedHelpers.js\":\"7c1bd8a3711fd37d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/rematerializeAction.js\":\"bc0f338e0189bd7b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/useHysteresis.js\":\"e5d82871eb698d70\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/ColumnHeaders.js\":\"093720b1ebb6fe05\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/QueryUi.js\":\"2fbf3996e26f1959\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/TableLayout.js\":\"15cea375f638f147\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/actions.js\":\"7af136fa0d24c3b5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/cellEdits.js\":\"f71b4aa3bf1268b2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/childrenViews.js\":\"fa3098393b2cf72e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/columns.js\":\"69f202b82490f840\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/controller.js\":\"3519f5e950b25d8c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/convert.js\":\"0807ec3b62528617\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/dataExtension.js\":\"003d565790909153\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/index.js\":\"52563e3049891305\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/keys.js\":\"761bd345c3e39941\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/model.js\":\"4820c7a5655d087c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/QueryText.js\":\"61391e3169019a59\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/backfill.js\":\"b35789a809b97133\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/completion.js\":\"26f3b21a54608eb8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/format.js\":\"74f4f432dfe7c12f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/parse.js\":\"9abc8fffb988e50a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/queryValue.js\":\"ad5a4459b7b12339\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/registrations.js\":\"8b2bcdc8acdadb12\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/source.js\":\"8150d16afb022625\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/registry.js\":\"43a6f06adb75eb42\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/rowGutter.js\":\"0242bc991ed1a5a4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/rowVerbs.js\":\"aae1e0a47f59edbe\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/schema.js\":\"147418d8f4d1ccb2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/sort.js\":\"3a0483ebb02397c3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/theme-toggle/effect.js\":\"8b120dd04744854f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/theme-toggle/index.js\":\"c524b9aad64e9637\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/theme-toggle/theme.js\":\"41d74d8d5a5057f9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/todo/actions.js\":\"59e2f586098d0aac\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/todo/dataExtension.js\":\"7f607efc0f4e9982\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/todo/index.js\":\"a0c8230feaf222dd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/todo/schema.js\":\"b6628d5509efc4e3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/TouchSelectionLayer.js\":\"9ab452ae5d5e5d6b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/actions.js\":\"8cb6a69bfeefb777\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/defaultItems.js\":\"4485c5d7d1a061fe\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/facet.js\":\"21b60ac41956e16f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/holdRecognizer.js\":\"46c1d646e858d9b9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/index.js\":\"c54832e5cec9614d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/update-indicator/UpdateIndicator.js\":\"1d65238cb977e4dd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/update-indicator/index.js\":\"5729e52486fd6c55\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/update-indicator/loadTimes.js\":\"3db92bdf8fe2a2ce\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/VideoNotesRenderer.js\":\"72a562bd6c9769b9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/VideoPlayerRenderer.js\":\"b4456b8f70e6da19\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/VideoTimeStamp.js\":\"61a8fbd160d8e81d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/actions.js\":\"f27109be60128df3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/index.js\":\"52b7ee6502922133\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/markdown.js\":\"6f42b0185527eba6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/notes.js\":\"76dcb725322e623c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/registry.js\":\"9b028ba597e07006\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/remark-timestamps.js\":\"d6e503584b1283fb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/view.js\":\"4d0c235ce374ad05\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-link-hints/LinkHints.js\":\"df266c0f6d654da8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-link-hints/index.js\":\"f393c8db79ee4816\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-link-hints/model.js\":\"1521f0efed491d76\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-link-hints/settings.js\":\"a36c156e73ae4747\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-normal-mode/actions.js\":\"412d73abd52c6420\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-normal-mode/index.js\":\"b1b21784c7154a15\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-normal-mode/interactions.js\":\"7192c428afb5e4ab\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/workspace-header/index.js\":\"765f56115b72bcd8\",\"/knowledge-medium/pr-preview/pr-1965/src/registerServiceWorker.js\":\"2fb62d7e3370839b\",\"/knowledge-medium/pr-preview/pr-1965/src/requestPersistentStorage.js\":\"3c21f434fec47d0d\",\"/knowledge-medium/pr-preview/pr-1965/src/services/authRequestDeadline.js\":\"8ad9837343ecc3dd\",\"/knowledge-medium/pr-preview/pr-1965/src/services/authStorage.js\":\"aa5636849cd3f4ea\",\"/knowledge-medium/pr-preview/pr-1965/src/services/powersync.js\":\"d3607266b3c1c325\",\"/knowledge-medium/pr-preview/pr-1965/src/services/supabase.js\":\"997782f51aa7ef71\",\"/knowledge-medium/pr-preview/pr-1965/src/services/uploadErrorClassifier.js\":\"76d219b2b974d030\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/ActiveContexts.js\":\"6836700dd955190e\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/HotkeyReconciler.js\":\"287e666a11e31f58\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/WipeLocalDataDialog.js\":\"9de812f3b75b1ed4\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/actionDispatch.js\":\"51b3b6753e525fa9\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/actionKeyHints.js\":\"7385d28856f8f029\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/actionRefItems.js\":\"67ba37b08255bc2e\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/applyKeybindingOverrides.js\":\"d5e9fd9ad944eaa3\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/blockActions.js\":\"4cfe6328bbf85104\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/blockMergeGesture.js\":\"738af491f01bbfe1\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/canonicalizeChord.js\":\"581632fb30016b7d\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/defaultContexts.js\":\"a619537988c782e3\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/defaultShortcuts.js\":\"5396007c89893f0c\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/effectiveActions.js\":\"c1a5f2532d612c69\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/formatChord.js\":\"59a7018cec6bf1e1\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/gestureAction.js\":\"6113b0067331418d\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/gestureBinding.js\":\"59b39099e83014ca\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/holdRegistry.js\":\"ea4dcc63c6738e2f\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/keybindingConflicts.js\":\"5dca6e88500cf5f3\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/keybindingOverrides.js\":\"d24f49b4bd3449ca\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/pointerAction.js\":\"8f20d8d62977b7fc\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/resolve.js\":\"f579ce9ce8127d68\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/runAction.js\":\"d6a16f2ca6940276\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/sequenceMatcher.js\":\"c584cd434eaf6b93\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/types.js\":\"f147ba4c3dab9474\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/useActionContext.js\":\"a7346d7a129d1683\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/useActionDiscovery.js\":\"19e38a764f9bf9a9\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/utils.js\":\"be7b96d06405e1a7\",\"/knowledge-medium/pr-preview/pr-1965/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1965/src/sw/bootStore.js\":\"cf6ac0d0e1db28be\",\"/knowledge-medium/pr-preview/pr-1965/src/sw/previewDatabases.js\":\"b00aa05ce61fc6d1\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/byteTransform.js\":\"a682dfcf14d95c7c\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/attachmentCleaner.js\":\"8187c61c98412ba1\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/attachmentParts.js\":\"4d2958b01552ffc8\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/bundleParts.js\":\"ef300d475500c3fa\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/bundleRecord.js\":\"9b8276f2d938f1ea\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/manifest.js\":\"e5edddb5f9118bc9\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/takeBundle.js\":\"47fc50eb93893194\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/verifyBundle.js\":\"57a2b8d30295575a\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/cleaningStage.js\":\"f1b19b8be367ec01\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/conversionKey.js\":\"1e9911c5d4240846\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/conversionServer.js\":\"9e7e7fd96780bd66\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/flip.js\":\"5c00c6b187e886e2\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/flipAttempts.js\":\"437f1035f308916a\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/pages.js\":\"a79ec6ee44e56d2c\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/preflight.js\":\"dc81afe2b2c2c7f1\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/reseal.js\":\"52c816b677d88271\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/runConversion.js\":\"9c664f859d6a7d71\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/runLock.js\":\"78741dfc6fbe5edb\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/sealing.js\":\"581515aff4f9c8b9\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/sealingStage.js\":\"600de09d482fa4a8\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/stage.js\":\"fd97ff6425484bdf\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/verifyReseal.js\":\"b259aea3afdc5cf1\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/aad.js\":\"602fd442b6e3a64b\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/aead.js\":\"dbec1213e00d426c\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/base32.js\":\"3d1fda4148d9ae77\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/base64url.js\":\"af1ed3c6777cbb4a\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/binaryEnvelope.js\":\"1325c3a72a3a6285\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/byteAead.js\":\"b386acb2dd1d7228\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/canary.js\":\"08ad57a08d651546\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/contentHash.js\":\"61215184570e71e9\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/contentKey.js\":\"93d5f1f2d77ab470\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/derivedIdNamespace.js\":\"0dd06dfbf83f6235\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/envelope.js\":\"9c7066c7db79d058\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/hex.js\":\"a54bcc1b063e246d\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/sha256Hex.js\":\"e9809b4282f3dd39\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/workspaceKey.js\":\"b49fb1a1b38cbb78\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/conversionState.js\":\"6e4a191fc558dfdb\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/flows/createEncryptedWorkspace.js\":\"8483cf9cfc64e606\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/flows/pastedKey.js\":\"675d558e18dd6723\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"3ee4dcc049d318be\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/flows/upgradeWorkspacePin.js\":\"7863932ddf4dace3\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/keyStore.js\":\"2d22b2464adfdbd6\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/mintWorkspaceKey.js\":\"2f8993aa94dbe6cd\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/modePin.js\":\"54c7301adb4642f3\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/openWorkspaceKeys.js\":\"63b7749312da0864\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/resolveWorkspaceEntry.js\":\"7d17829d0893274b\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/resolver.js\":\"4c672736cba1c01c\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/workspaceAccess.js\":\"0fbcf8d2c2d9b307\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/transform.js\":\"2acdbd25e063f4ef\",\"/knowledge-medium/pr-preview/pr-1965/src/themeBootDefaults.js\":\"21e0d8b5d64d3f25\",\"/knowledge-medium/pr-preview/pr-1965/src/types.js\":\"ef63177a2a7338fc\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/ClientLocalSettings.js\":\"5a44f2ea958a74ef\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/abortableSleep.js\":\"96908091fa0f42a3\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/array.js\":\"af99bb4a86a1ea20\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/backlinkAutocomplete.js\":\"7e484b0290910651\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/blockCrumbs.js\":\"ad3c0228b605d482\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/blockrefAutocomplete.js\":\"01b97953e122d5ee\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/cadencedIdleJob.js\":\"e28ad12620e0ecee\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/callbackSet.js\":\"00db5d7860174d89\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/clientId.js\":\"1f440bb4bf835f96\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/codemirror.js\":\"23a8ccfcc7acaf9d\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/codemirrorCompletion.js\":\"3be5f7b8a8102903\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/copy.js\":\"45dc5cbe7e89013b\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/dailyPage.js\":\"82243f8a2315253a\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/dbForensics.js\":\"ed7bcca70bd0b43b\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/dbForensicsHooks.js\":\"01e030121cf0f21d\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/deleteBlockThroughUi.js\":\"50ffc84e6644a7aa\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/dialogs.js\":\"b315866e9d743ac3\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/dom.js\":\"c510c4084d1aa0dd\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/downloadBlob.js\":\"bd961a323ed60670\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/drawnWalk.js\":\"11b62f921539a49f\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/exportSqliteDb.js\":\"265af7ac91c6c165\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/fileSystemAccess.js\":\"2f0ed0085ce1ca4b\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/flipSlide.js\":\"a0b518cc137690a1\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/fnv1a.js\":\"57dfe5ce14a50242\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/formatBytes.js\":\"151f8f833905b362\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/fuzzyRank.js\":\"31f9041e669125ce\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/idbKeyedStore.js\":\"143b01b775683df9\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/idleCallbackPolyfill.js\":\"3ffc12fc80e03233\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/keyboardAwareScroll.js\":\"fc02030d61f1867a\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/keyboardViewport.js\":\"9288521ccdd8119e\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/lastWorkspace.js\":\"b048aa087f046305\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/layoutColumns.js\":\"2293dab26d8df25b\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/layoutSessionDom.js\":\"a34b66d639dc67eb\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/layoutSessionId.js\":\"e8cc59c203ea96eb\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/linkClickGestures.js\":\"f70afbdd04bfbd32\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/linkTargetAutocomplete.js\":\"6a8c23489cfec5f2\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/localDbCorruption.js\":\"6a01b7bb767cd8ce\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/localDbRecovery.js\":\"947054c156c91e39\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/markdownParser.js\":\"6dfd4c4c300e2850\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/memoize.js\":\"af99b43d2ad90d0c\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/nameFieldCommit.js\":\"3c61663039957583\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/nameList.js\":\"f9a86c4c697d8019\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/navigation.js\":\"f3afde739883e884\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/omnilinerNamespace.js\":\"f9e332b0ef2debab\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/opfsPageScan.js\":\"ed09a8c25f0cbecd\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelClearance.js\":\"9dd9912e5a5b01f8\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelHistory.js\":\"b97d7f3051157d53\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelLanes.js\":\"0e8cdc29d7d60b59\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelLayoutProjection.js\":\"0f62df4849396b3d\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelScrollAnchor.js\":\"c29e5f2930f90378\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelUrlFlags.js\":\"5427bcf830e85d29\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/platform.js\":\"32cb2554e0693352\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/pluralize.js\":\"c30f96423908601a\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/propertyCreation.js\":\"0eafdcecb5e3f0be\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/propertyNavigation.js\":\"1864b62f93962947\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/propertyValueContext.js\":\"daf154e1f5b5be2a\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/react.js\":\"7f0ae58e1cf6bdfc\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/relativeDate.js\":\"75431eff1be212ab\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/relativeTime.js\":\"e9cd17410c079b7b\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/renderScope.js\":\"2d57e0de4400cbb9\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/resolvedThenable.js\":\"265c409c94d07251\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/routing.js\":\"6b6721369b9c8aea\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/safeMode.js\":\"fc89b49fe8946962\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/scheduleIdle.js\":\"defb4d2529917bf7\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/screenWakeLock.js\":\"e4f3fa8a26786231\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/selection.js\":\"4e0fb195c43477e8\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/softKeyboardGrab.js\":\"4b56d132e46c5ea4\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/startupTimeline.js\":\"e848c5d8bfedbc32\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/state.js\":\"8bdb78f033ac9fbf\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/string.js\":\"4ef92138a2501784\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/surfaceZoom.js\":\"a0fc728dfa645b7d\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/time.js\":\"43ab19788d321d82\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/toast.js\":\"fb8d20696ef9279c\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/toggleStore.js\":\"3ae921981a4f2f3e\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/untilStopped.js\":\"29e13bb7377c2c6a\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/userActivity.js\":\"78948f9569a1f010\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/viewTransition.js\":\"ae55320de41e2881\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/viewport.js\":\"8b03d7b72b521999\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/webLock.js\":\"eb3c7ecb1484c029\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/workspaceRecovery.js\":\"ffe710c030f71c2f\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/workspaceSnapshotStore.js\":\"4e38064cfe88f810\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-compiler-runtime.js\":\"09795173caafeae4\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-client.js\":\"7083908c5fc41cd5\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-server-edge.js\":\"4b5b14c5ed0a81bb\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-server.js\":\"3b3ee5b789bd76d5\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-static-edge.js\":\"0743b0a77400b71c\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-static.js\":\"81026b0b2642fa6c\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-test-utils.js\":\"4c0270f111b9eeb3\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom.js\":\"0de95bb218d2a4e9\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-jsx-runtime.js\":\"e57837e90d1bdd90\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react.js\":\"a605357820b1db24\",\"/knowledge-medium/pr-preview/pr-1965/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1965/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1965/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

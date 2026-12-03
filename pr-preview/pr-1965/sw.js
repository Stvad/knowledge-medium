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
		buildId: "cb60031a3022-19d8bff0",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1965/\":\"118449230f4d4f4b\",\"/knowledge-medium/pr-preview/pr-1965/index.html\":\"118449230f4d4f4b\",\"/knowledge-medium/pr-preview/pr-1965/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1965/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1965/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1965/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1965/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1965/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1965/app.css\":\"aecd838431901431\",\"/knowledge-medium/pr-preview/pr-1965/assets/FacadeVFS-BksZFC-a.js\":\"57d2a6c2303ed102\",\"/knowledge-medium/pr-preview/pr-1965/assets/OPFSCoopSyncVFS-BYgkgBT5.js\":\"b8b9940cdbad68a4\",\"/knowledge-medium/pr-preview/pr-1965/assets/OPFSWriteAheadVFS-D1mTB5Jy.js\":\"5089b022bdc92c8a\",\"/knowledge-medium/pr-preview/pr-1965/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1965/assets/wa-sqlite-async-4gmnEMy9.js\":\"0ed00c114b4520b1\",\"/knowledge-medium/pr-preview/pr-1965/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1965/assets/wa-sqlite-xnStmid5.js\":\"a1f4d33c41d12042\",\"/knowledge-medium/pr-preview/pr-1965/assets/worker-DLeWyBw_.js\":\"5f99e720a5093411\",\"/knowledge-medium/pr-preview/pr-1965/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1965/chunks/app-B8lJmRsn.js\":\"7b8fb82dab51aaed\",\"/knowledge-medium/pr-preview/pr-1965/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1965/index.js\":\"397ffe48ecf23f85\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1965/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1965/assets/AccessHandlePoolVFS-C_9GpEBd.js\":\"4656d4e8890122b7\",\"/knowledge-medium/pr-preview/pr-1965/assets/IDBBatchAtomicVFS-eKuQzBog.js\":\"fad240cd88771574\",\"/knowledge-medium/pr-preview/pr-1965/assets/MemoryVFS-CXQ4Sfjn.js\":\"fa42b7400010788a\",\"/knowledge-medium/pr-preview/pr-1965/assets/SimpleOpfsFileSystem-CeJxIHGM.js\":\"87190ab19abaeaae\",\"/knowledge-medium/pr-preview/pr-1965/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1965/assets/mc-wa-sqlite-DAX58jys.js\":\"de189bf3c998b8fa\",\"/knowledge-medium/pr-preview/pr-1965/assets/mc-wa-sqlite-async-BFy9R9fn.js\":\"5b9a3cb5852a2cdc\",\"/knowledge-medium/pr-preview/pr-1965/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1965/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1965/chunks/AccessHandlePoolVFS-DNfkWYax.js\":\"df8c72b313d68193\",\"/knowledge-medium/pr-preview/pr-1965/chunks/FacadeVFS-rO80dKQ1.js\":\"d3dc66d029f8eeda\",\"/knowledge-medium/pr-preview/pr-1965/chunks/IDBBatchAtomicVFS-Bm1BjYim.js\":\"3208aad868937500\",\"/knowledge-medium/pr-preview/pr-1965/chunks/MemoryVFS-BFR7VB68.js\":\"0dcb0c1b81c737dc\",\"/knowledge-medium/pr-preview/pr-1965/chunks/OPFSCoopSyncVFS-D6ZGybwX.js\":\"ec7636ecb4d99d1f\",\"/knowledge-medium/pr-preview/pr-1965/chunks/OPFSWriteAheadVFS-Bny82zzd.js\":\"6e01f31b994561c7\",\"/knowledge-medium/pr-preview/pr-1965/chunks/Preview-DGoTkWqN.js\":\"562ec88bae6e0735\",\"/knowledge-medium/pr-preview/pr-1965/chunks/SimpleOpfsFileSystem-B9uusQ1o.js\":\"cbfd59c2969fb777\",\"/knowledge-medium/pr-preview/pr-1965/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1965/chunks/card-BruboLGx.js\":\"b6c3b4e173bdd76c\",\"/knowledge-medium/pr-preview/pr-1965/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1965/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1965/chunks/dist-BuVW-BoO.js\":\"5463dc7c17ac0e1f\",\"/knowledge-medium/pr-preview/pr-1965/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1965/chunks/freezeExtensionImports-CscQ41H9.js\":\"242e769bdaf1c732\",\"/knowledge-medium/pr-preview/pr-1965/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1965/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1965/chunks/mc-wa-sqlite-MVnNQ2JO.js\":\"981fdb67c02acc59\",\"/knowledge-medium/pr-preview/pr-1965/chunks/mc-wa-sqlite-async-BNpkoNB7.js\":\"761e9a4e8ed5246f\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-9BpSF6K8.js\":\"5b043c5a4a351dab\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-BF28yGDr.js\":\"03f5de6530eb4669\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-C2TvO6gb.js\":\"fc15db27faf310cc\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-DMyUvJQB.js\":\"a3836615f0b5211c\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-DUcOIxHl.js\":\"bbc4d76cc934cc32\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-DihbtC3T.js\":\"3e7885450952206a\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-PyM0_OQt.js\":\"820c66b406f63903\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-dom-server-legacy.browser.production-DsA7tTGW.js\":\"7ededb72642077be\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-dom-server.browser.production-BolA-fIk.js\":\"1a19f1402a73c586\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-dom-server.edge.production-QSje7wqp.js\":\"80023aab271e9279\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-otC6zJ24.js\":\"cc64e33b52955398\",\"/knowledge-medium/pr-preview/pr-1965/chunks/server.browser-CUwtcEpE.js\":\"166a9f287c7db087\",\"/knowledge-medium/pr-preview/pr-1965/chunks/textarea-BuWvEkJW.js\":\"2cdec9720d978b9c\",\"/knowledge-medium/pr-preview/pr-1965/chunks/ui-R8tyLhfv.js\":\"ee18daf5d1353fce\",\"/knowledge-medium/pr-preview/pr-1965/chunks/wa-sqlite-BlBQJsLn.js\":\"442d98ed3f095b55\",\"/knowledge-medium/pr-preview/pr-1965/chunks/wa-sqlite-async-uieluOSS.js\":\"c3dec70bc2930ad2\",\"/knowledge-medium/pr-preview/pr-1965/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1965/extension-utilities.css\":\"be3ad3b7890ad79c\",\"/knowledge-medium/pr-preview/pr-1965/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1965/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1965/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1965/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1965/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1965/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1965/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1965/src/App.js\":\"a33b9d603a972fcb\",\"/knowledge-medium/pr-preview/pr-1965/src/appUpdate.js\":\"f62c49848fdf04b2\",\"/knowledge-medium/pr-preview/pr-1965/src/appVersion.js\":\"d22a3ea20529aaff\",\"/knowledge-medium/pr-preview/pr-1965/src/bootstrap/initialLayout.js\":\"0ee73038d55d86cb\",\"/knowledge-medium/pr-preview/pr-1965/src/bootstrap/openWorkspaceData.js\":\"d670b6ecc9300a34\",\"/knowledge-medium/pr-preview/pr-1965/src/bootstrap/resolveWorkspace.js\":\"d89133f40e5eeaf9\",\"/knowledge-medium/pr-preview/pr-1965/src/bootstrap/workspaceBootstrap.js\":\"f24d3800ed53dc6c\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockComponent.js\":\"afb0bf58162aef91\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockCrumbs.js\":\"7c243fd87f5988e4\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockEditor.js\":\"187ef301c8f35199\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockLoadingPlaceholder.js\":\"1ff9625294fdf0aa\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockProperties.js\":\"4cecd302bdb50b92\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockSearchPicker.js\":\"36381a79a0ff28bd\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ConfirmBulkDeleteDialog.js\":\"a9c17b264289a34e\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ConsentDialog.js\":\"f5a9d9dc1d53c5c4\",\"/knowledge-medium/pr-preview/pr-1965/src/components/DividerHandle.js\":\"5e25b3095fcf4d18\",\"/knowledge-medium/pr-preview/pr-1965/src/components/DraftEditor.js\":\"77a1882c326c4471\",\"/knowledge-medium/pr-preview/pr-1965/src/components/GutterPill.js\":\"d6ba0dc42fd3a425\",\"/knowledge-medium/pr-preview/pr-1965/src/components/Header.js\":\"e8a20a938b50eedc\",\"/knowledge-medium/pr-preview/pr-1965/src/components/LazyBlockComponent.js\":\"9067a452f88eba4a\",\"/knowledge-medium/pr-preview/pr-1965/src/components/Login.js\":\"a7f134b951a26cd4\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ZoomableSurface.js\":\"ecb532ab1f2a2c11\",\"/knowledge-medium/pr-preview/pr-1965/src/components/editModeKeepalive.js\":\"5d0f5e23c9d98680\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyDisplay/PropertyDisplayScope.js\":\"ff193aeae7fe8aea\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"811a56aad2fdefbf\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/RefPropertyEditor.js\":\"1ab7a51081baaff6\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/RefTargetTypePicker.js\":\"4a6d48bab698026e\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/SelectPropertyEditor.js\":\"861bfa87ef55c2f4\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/TypesPropertyEditor.js\":\"f3a857586da14793\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/defaults.js\":\"f9df9fb857d49d54\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/kernelValuePresets.js\":\"75d3ee88154e12d9\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/selectablePresets.js\":\"7ac1609eccfbd55f\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/typesPropertyUi.js\":\"16f12d8930c2182e\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/AddPropertyForm.js\":\"c9a3c6d5da66e9e8\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/PropertyPicker.js\":\"c8220411d0b521f6\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/PropertyRow.js\":\"0dea696efbbb4692\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/Rows.js\":\"9e535abc8e2efa4e\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/actions.js\":\"b324da1643207073\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/declarationOnly.js\":\"d08652a32e2a8ff3\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/layout.js\":\"250b3b93137734b3\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/model.js\":\"a990c84b8f00261f\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/shapeUi.js\":\"c94d65fea9d5ad4d\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/shapes.js\":\"60680d0308e7d4d5\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/usePropertyEditingActivation.js\":\"0a4354ea09cf8616\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/visibility.js\":\"ec3a2434a0f2a7f3\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanelSections.js\":\"f0ac98ff03bcca18\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/BlockEmbed.js\":\"dabb643a90af7c22\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/BlockLink.js\":\"e2b0291376ff6b53\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/BlockRef.js\":\"299060962e665db5\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/CompactReferenceLink.js\":\"24ed394e0794f8e0\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/ReferenceLink.js\":\"ea9cffedbae8b1b3\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/cycleGuard.js\":\"53a584382e118a89\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/cycleGuardContext.js\":\"88fcd14bfe120875\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/linkInteraction.js\":\"d8f9e9db5dc980e4\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/referenceLayout.js\":\"b33495374c34d0b2\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/useBlockRefAncestors.js\":\"c10502ea1a2d22b1\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/BlockGutter.js\":\"f7a1986baa2d0b3c\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/BlockInfoDialog.js\":\"56af59a6dd4c00f5\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/BlockReadText.js\":\"687ee13c8de8a22a\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/BlockTypeBlockRenderer.js\":\"39a42ebdcc0ddd1b\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/BulletHoverCard.js\":\"c7328179a941136b\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/CodeMirrorContentRenderer.js\":\"3ca672de3a8a4a07\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"af35d5bcbec1893b\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/ColumnResizeHandles.js\":\"24db4e8ccd646b6c\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"2c6dcc7188b6f8d7\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/DefaultBlockRenderer.js\":\"7ba16ae29579fdab\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/LayoutRenderer.js\":\"1fc35cc93bbef119\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/MarkdownContentRenderer.js\":\"84ee4d4be152de7b\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/MissingDataRenderer.js\":\"5bb3b52d16d9ca29\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/PanelRenderer.js\":\"248daf30d9ab0f65\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/PropertySchemaBlockRenderer.js\":\"811f09c27e683ec8\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/TopLevelRenderer.js\":\"8949ed8a9a1a6fb4\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/blockGutterMode.js\":\"f5b1c24a7f4e3efe\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/blockTitleText.js\":\"40d51428b4a7b3c6\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/fieldCreationKeydown.js\":\"55fbb67202eae6eb\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/layoutRootContext.js\":\"1fe32f8aeaf47723\",\"/knowledge-medium/pr-preview/pr-1965/src/components/typeChip/TypeChip.js\":\"d049c559073d91cb\",\"/knowledge-medium/pr-preview/pr-1965/src/components/typeChip/chipStyle.js\":\"d4e1c540ada3decc\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/anchored-floating.js\":\"cbad9176d617d2c0\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/button.js\":\"54917d15c93cd248\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/card.js\":\"bd26175482fc4f20\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/checkbox.js\":\"a1b232ae21937b7f\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/collapsible.js\":\"1e8122e005dc55dc\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/command.js\":\"17c808006d5ae10c\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/context-menu.js\":\"62efe06b6d7c3876\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/dialog.js\":\"d59b83a9990384fc\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/dropdown-menu.js\":\"9142e866aedd29dd\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/floating-listbox.js\":\"fd47002d595da949\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/index.js\":\"8b10028e85055d2b\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/input.js\":\"15f7a6e9ad7a3ed6\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/kbd.js\":\"006c8886c43f0bd9\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/label.js\":\"54eb417ce4c45bdc\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/textarea.js\":\"5fac6e70b6aba52f\",\"/knowledge-medium/pr-preview/pr-1965/src/components/useEditModeYieldKeepalive.js\":\"8d8f51f819c3a4fd\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/BootFallback.js\":\"17175824d251b84e\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/FocusedRowLazyMount.js\":\"f3cda0d738c9b442\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/LazyViewportMount.js\":\"e0ac705cf13bd439\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/LocalDbCorruptionFallback.js\":\"c7160b25ce2c36de\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/error.js\":\"897c37469e9808cd\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/lazyMountRegistry.js\":\"57fabf78fc77894a\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/suspense.js\":\"de53a8fca6caed23\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/CreateWorkspaceDialog.js\":\"0231d2419697b22b\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/PendingInvitations.js\":\"8c2694983cfa2d8d\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/SyncProgress.js\":\"ebe02bdf47746913\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/UnlockProgress.js\":\"90929f571673d1fa\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/WorkspaceKeyGate.js\":\"9af11e6c400dc8a7\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/WorkspaceSettingsDialog.js\":\"a97fc1be3c406654\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/WorkspaceSwitcher.js\":\"c3e2e69605ef7cf2\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/WorkspaceSyncGate.js\":\"3f763fc9f4a022aa\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/ConversionFlow.js\":\"4a66ccf191cbf464\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/ConversionFlowHost.js\":\"79c5a9f8122756ee\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/EncryptionSection.js\":\"b8208643f08a557c\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/attachmentPrompts.js\":\"33e423f35529876e\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/bundleFolderPrompts.js\":\"18ec0f67d5800ab2\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/conversionFlowDeps.js\":\"a16376c8b398fa1b\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/conversionFlowStore.js\":\"d69d5b65a60b094a\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/flowUi.js\":\"449a7b2b3d3cce6a\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/useConversionRun.js\":\"e9bff6b58ec3de14\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/keyUi.js\":\"80fb395039c94921\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/useCloseOnKeyLoss.js\":\"f0f6eb4564342f03\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/useCloseOnServerE2ee.js\":\"1c0c93d0dc37b105\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/workspaceUnlocked.js\":\"a6f239a43d4d3dac\",\"/knowledge-medium/pr-preview/pr-1965/src/context/backgroundSubtree.js\":\"3ca0ff91699b2a26\",\"/knowledge-medium/pr-preview/pr-1965/src/context/block.js\":\"00be29a8be6b9fc1\",\"/knowledge-medium/pr-preview/pr-1965/src/context/layoutWsContext.js\":\"6c2b79a6b1f4dc55\",\"/knowledge-medium/pr-preview/pr-1965/src/context/propertyDisplay.js\":\"3946a8ab0f8e2fe4\",\"/knowledge-medium/pr-preview/pr-1965/src/context/repo.js\":\"c4b7135ccf6f0f6c\",\"/knowledge-medium/pr-preview/pr-1965/src/data/aliasClaim.js\":\"385fcbc4d0f5fd3c\",\"/knowledge-medium/pr-preview/pr-1965/src/data/aliasSeatNamespace.js\":\"33895daf4b33a773\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/blockData.js\":\"3cccead5979fa2e3\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/blockType.js\":\"56f7ce82712ef99f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/changeScope.js\":\"43ab6ee77da16b23\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/codecs.js\":\"555cfa7dd084e151\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/derivedData.js\":\"5c2b2f294352c6d6\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/errors.js\":\"893198bf4ba936cb\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/events.js\":\"3acfeed682b4b7bb\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/handle.js\":\"99670f77234484fa\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/index.js\":\"4c894d0b0e569cdc\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/mutator.js\":\"de9a903346314ca4\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/processor.js\":\"adbca144d000e3f6\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/propertySchema.js\":\"c1fe10d42dafe854\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/query.js\":\"b9ba00dddc48cff1\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/sameTxProcessor.js\":\"3e0a33a9c7607818\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/schema.js\":\"99670f77234484fa\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/tx.js\":\"99670f77234484fa\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/typedBlockQuery.js\":\"22096616d9ea0b61\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/user.js\":\"97029af0a1c82774\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/valuePresetCore.js\":\"44df26bd1eb517b2\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/valuePresets.js\":\"1e8331bc98e20afc\",\"/knowledge-medium/pr-preview/pr-1965/src/data/attachmentCleanerIOVerb.js\":\"8389d63683c994d8\",\"/knowledge-medium/pr-preview/pr-1965/src/data/block.js\":\"0dc96b6168eab5dc\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockCache.js\":\"f7d6231d703abf81\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockId.js\":\"bf2c3561d8d84121\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockLiveness.js\":\"c7e82fac41d2c2d2\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockMerge.js\":\"004e90e90d2bf807\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockSchema.js\":\"b569efaf3a3947f0\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockTypeLookup.js\":\"db4d3edaaea47d32\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockTypes.js\":\"7d935b1f045d9a03\",\"/knowledge-medium/pr-preview/pr-1965/src/data/childrenView.js\":\"e774233f2179a954\",\"/knowledge-medium/pr-preview/pr-1965/src/data/clientContext.js\":\"cb9179f6bbc42758\",\"/knowledge-medium/pr-preview/pr-1965/src/data/dbFileSiblings.js\":\"aa16f99d7c094af4\",\"/knowledge-medium/pr-preview/pr-1965/src/data/definitionSeeds.js\":\"d98fc5afadb91ae4\",\"/knowledge-medium/pr-preview/pr-1965/src/data/derivedIds.js\":\"a28fd92187bf18f7\",\"/knowledge-medium/pr-preview/pr-1965/src/data/drawnSubtree.js\":\"dac1a22116232c25\",\"/knowledge-medium/pr-preview/pr-1965/src/data/facetBridge.js\":\"0a082a0d76ad5bbe\",\"/knowledge-medium/pr-preview/pr-1965/src/data/facets.js\":\"e0e8f9d45c939a17\",\"/knowledge-medium/pr-preview/pr-1965/src/data/globalState.js\":\"8317e16da8ec255f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/aliasClaimRederiveProcessor.js\":\"545c3d50d1f62fe0\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/ancestorBatch.js\":\"537851531026f8a8\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/blockTypeTypeifyProcessor.js\":\"86658100e66b43c5\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/clientSchema.js\":\"ba2268a787a9bf0d\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/commitPipeline.js\":\"cf340960dabbb900\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/devAssertions.js\":\"76dd08c9e9b50b85\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/firstSync.js\":\"5da00cf11f4f9ed8\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/freshInitialLoad.js\":\"a2029ba436feccf8\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/graphBackfillClaim.js\":\"e29ccbdb765d7eb6\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/handleStore.js\":\"eb37c12094db33fd\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/idleMarkerJobs.js\":\"5be7d6a07fd739d1\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/initialDownload.js\":\"0c560e143d8ccda5\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/initializeClientDatabase.js\":\"e61aefc212609806\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/jsonCanonical.js\":\"93d3afb20210d1c3\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/kernelInvalidation.js\":\"dad4761b6bad9e7a\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/kernelProcessors.js\":\"ee31e7914c3a5574\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/kernelQueries.js\":\"38d0e8979966b8e6\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/mergeTypeMembershipProcessor.js\":\"9e54ea8851c5acf8\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/normalizeReferencesProcessor.js\":\"6286c7105d368b3e\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/poolInstrumentation.js\":\"c6ad2ae6402bd11e\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/processorRunner.js\":\"3f0fb136f07cd024\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyCellBackfill.js\":\"e9d1e4631d4ca7c1\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyChildMint.js\":\"af5e5a339522ed92\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyChildrenProcessor.js\":\"31f157f3bcac7b90\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyDefinitionChangeProcessor.js\":\"4bec9c4c17fdfe83\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyDefinitionSynthesis.js\":\"841564d104e110ff\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyKeyScan.js\":\"009c4aab38811def\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertySchemaResolution.js\":\"14acfb59eba36bd5\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyValueEdits.js\":\"e1a18de4a281bde3\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/raiseProtocol.js\":\"608f1958a232eb25\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/readBatch.js\":\"00b5bcf45133b23b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/readerCatchUp.js\":\"45021553c5ca2f94\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/refProjection.js\":\"e585b7c55771c8dc\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/referenceTargetLookups.js\":\"68747177b6e78884\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/referenceTargetProcessor.js\":\"dda8502473d451fb\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/replayMerge.js\":\"55abf758c0744a46\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/sqlBinds.js\":\"0f9515d3e0c391c9\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"02e39a4581b923b0\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/arrivalProcessors.js\":\"979416978975b511\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/invalidate.js\":\"116bf10b2e5b43ce\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/materialize.js\":\"253d7169e74c5b6b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/observer.js\":\"c07f3e286ae86268\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/reconcile.js\":\"a3fb5797f8136c05\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/timingMetrics.js\":\"ca5d3b3e56901b0b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/treeQueries.js\":\"4d7c75feda6f8b91\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/txEngine.js\":\"f8a6c67acbf9370e\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/txSnapshots.js\":\"b2e1a49f9dbbaccf\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/typedBlockQuery.js\":\"62da89648440c4e8\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/undoManager.js\":\"b997fec71ac398fb\",\"/knowledge-medium/pr-preview/pr-1965/src/data/invalidation.js\":\"75741f6f2bc695dc\",\"/knowledge-medium/pr-preview/pr-1965/src/data/kernelDataExtension.js\":\"33fbd3c9da1dae46\",\"/knowledge-medium/pr-preview/pr-1965/src/data/kernelPage.js\":\"a6e7825c2c9c78c7\",\"/knowledge-medium/pr-preview/pr-1965/src/data/kernelValuePresetCores.js\":\"8102c9eef96abd20\",\"/knowledge-medium/pr-preview/pr-1965/src/data/localDbCorruptionSignal.js\":\"9d066bf8b29458e2\",\"/knowledge-medium/pr-preview/pr-1965/src/data/localDbStorage.js\":\"3c3952b5d4d8b65c\",\"/knowledge-medium/pr-preview/pr-1965/src/data/localDbVfs.js\":\"15ed3c80fbb9e14f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/localSchema.js\":\"b80c633bb268f103\",\"/knowledge-medium/pr-preview/pr-1965/src/data/maintenance.js\":\"e8ae1166f01a4d64\",\"/knowledge-medium/pr-preview/pr-1965/src/data/mergeProperties.js\":\"dfeace18cc030923\",\"/knowledge-medium/pr-preview/pr-1965/src/data/metricsConsoleHook.js\":\"60e9b17a294f5450\",\"/knowledge-medium/pr-preview/pr-1965/src/data/migrationsPage.js\":\"e86d3df8b12b5cf4\",\"/knowledge-medium/pr-preview/pr-1965/src/data/mutators.js\":\"790c9ab5f7f8f86c\",\"/knowledge-medium/pr-preview/pr-1965/src/data/orderKey.js\":\"28ee69a95f46176c\",\"/knowledge-medium/pr-preview/pr-1965/src/data/orderKeyPlacement.js\":\"095516a88169778c\",\"/knowledge-medium/pr-preview/pr-1965/src/data/outlineSurface.js\":\"c5d51b59d2fddc3c\",\"/knowledge-medium/pr-preview/pr-1965/src/data/pendingEditorContent.js\":\"bc3821278c62e69d\",\"/knowledge-medium/pr-preview/pr-1965/src/data/pendingUploadsSql.js\":\"c636350923fcc561\",\"/knowledge-medium/pr-preview/pr-1965/src/data/pluginStateExtensions.js\":\"62f707fd7e759ac4\",\"/knowledge-medium/pr-preview/pr-1965/src/data/powerSyncLogger.js\":\"87c3e456ef1e8e16\",\"/knowledge-medium/pr-preview/pr-1965/src/data/projectorRuntime.js\":\"b6e3c16e48874d79\",\"/knowledge-medium/pr-preview/pr-1965/src/data/properties.js\":\"1f112f0c69e16457\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertiesPage.js\":\"3b35e12fb2a0faac\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyChildren.js\":\"f36abaa6f29d3229\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyDefinitionFanout.js\":\"d650f80a181dd5a6\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyDefinitionMetadata.js\":\"df1f86802af9554d\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyDefinitionRegistry.js\":\"26568a73578388df\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyDisplayMode.js\":\"9a396fa1e8c91a1d\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyRowCreation.js\":\"3431d9f045735476\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertySchemaCreation.js\":\"75c7807a7ac27de2\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertySeeds.js\":\"95285bcf4766ead2\",\"/knowledge-medium/pr-preview/pr-1965/src/data/recentsPage.js\":\"173e56130a2beada\",\"/knowledge-medium/pr-preview/pr-1965/src/data/refTargetComparableProperty.js\":\"99ea15a07cf8c12d\",\"/knowledge-medium/pr-preview/pr-1965/src/data/referenceBlock.js\":\"42d048179a0cc7c5\",\"/knowledge-medium/pr-preview/pr-1965/src/data/rejectedUploads.js\":\"7309ab910e53a24d\",\"/knowledge-medium/pr-preview/pr-1965/src/data/releasePowerSyncConnection.js\":\"c99c8265674331a1\",\"/knowledge-medium/pr-preview/pr-1965/src/data/repo.js\":\"bbced506315274fa\",\"/knowledge-medium/pr-preview/pr-1965/src/data/repoProvider.js\":\"914d73e2f688be06\",\"/knowledge-medium/pr-preview/pr-1965/src/data/rowProperty.js\":\"cd773f72c68d9d74\",\"/knowledge-medium/pr-preview/pr-1965/src/data/searchFilter.js\":\"9af005fc27891636\",\"/knowledge-medium/pr-preview/pr-1965/src/data/seedIdentityLedger.js\":\"c5b1934cec80dcbf\",\"/knowledge-medium/pr-preview/pr-1965/src/data/stateBlocks.js\":\"1e2dd5299353c363\",\"/knowledge-medium/pr-preview/pr-1965/src/data/structuralEditPolicy.js\":\"ad7529baf92e453a\",\"/knowledge-medium/pr-preview/pr-1965/src/data/structuralInsert.js\":\"b462d5f1181b9d73\",\"/knowledge-medium/pr-preview/pr-1965/src/data/subtreeDelete.js\":\"d7996e6733d9c78d\",\"/knowledge-medium/pr-preview/pr-1965/src/data/syncStreamLock.js\":\"e7c6ba99effc9ad3\",\"/knowledge-medium/pr-preview/pr-1965/src/data/syncedTableSqlRecognizer.js\":\"d9226feb037871b3\",\"/knowledge-medium/pr-preview/pr-1965/src/data/syncedTableWriteGuard.js\":\"2d72c53875e1a2fe\",\"/knowledge-medium/pr-preview/pr-1965/src/data/targets.js\":\"fdd47f0dc38c7712\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeColors.js\":\"cc2bfb1aff9867fc\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeDefinitionMetadata.js\":\"8d74fe972c520c56\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeDefinitionRegistry.js\":\"2eacecb9e3d1cbab\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeExtraction.js\":\"e42ccc269b34510e\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeInitialValues.js\":\"8972c521774cfc00\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typePropertyGroups.js\":\"b479ff40e7a92107\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeSeeds.js\":\"4c66c0c93c4fdf6d\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeTagger.js\":\"8ef5e78ed5715646\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typedRecords.js\":\"549baf79416105b4\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typesPage.js\":\"efcf525aea20ccad\",\"/knowledge-medium/pr-preview/pr-1965/src/data/userPrefs.js\":\"136032d57f3dd31f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/userSchemasService.js\":\"4f609763832e7f15\",\"/knowledge-medium/pr-preview/pr-1965/src/data/userTypesService.js\":\"ae64ba8ad87c10e7\",\"/knowledge-medium/pr-preview/pr-1965/src/data/valuePresetRegistry.js\":\"7e06e2b91a2f3e7c\",\"/knowledge-medium/pr-preview/pr-1965/src/data/visibleChildren.js\":\"9dae149803e0f101\",\"/knowledge-medium/pr-preview/pr-1965/src/data/workspaceConversion.js\":\"c34ac2a923ef098a\",\"/knowledge-medium/pr-preview/pr-1965/src/data/workspaceFirstSync.js\":\"6237508f6a02e10e\",\"/knowledge-medium/pr-preview/pr-1965/src/data/workspaceIdNamespace.js\":\"874de53e182e1895\",\"/knowledge-medium/pr-preview/pr-1965/src/data/workspaceSchema.js\":\"f99f0eff7cd6a384\",\"/knowledge-medium/pr-preview/pr-1965/src/data/workspaces.js\":\"6aae58c49cf02263\",\"/knowledge-medium/pr-preview/pr-1965/src/data/writeAheadLog.js\":\"b2d5e97d817abd21\",\"/knowledge-medium/pr-preview/pr-1965/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/BlockPasteShellDecorator.js\":\"aa3a006a31f95cf9\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/atTrigger.js\":\"1c5c998999dc09b6\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/autocomplete.js\":\"11b3a6a82848d9a7\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/codeMirrorExtensions.js\":\"be94554467945c0e\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/contentFlush.js\":\"4fb591dae67eb06f\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/defaultInteractions.js\":\"3e6769df5f28bcbe\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/editSettleSignal.js\":\"a9b4ca1cc090cb88\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/insertImage.js\":\"307aabf11084f120\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/referenceCompletionRange.js\":\"95a1c389d5b6a33f\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/referenceTargetTypes.js\":\"f0159663e04ad0a5\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/syntaxContext.js\":\"61daa11fd0bdc7f2\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/triggerMatch.js\":\"7e43506721845ca0\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/AppRuntimeProvider.js\":\"dae93ceacae7e1c2\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/BlockFocusShellDecorator.js\":\"018ec713bc6ecb32\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/ExtensionRenderBoundary.js\":\"7ed80ae403c7ecfd\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/PanelContentRecovery.js\":\"e8b67dadec3fa55e\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/apiCatalog.js\":\"0b2749b4d75112d0\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/appRuntimeController.js\":\"e1902f1f4c4b22c9\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/approveExtensionHere.js\":\"1ee8e0378c902d38\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/armedCutAppMount.js\":\"c9c82c293a7dea5f\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/batchableKeyedStore.js\":\"cbf08417fc05bbb9\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/blockInteraction.js\":\"b4305b2d05cdf589\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/blockSelectionAction.js\":\"2cfab567ac0a7fc8\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/buildApprovalRecord.js\":\"31e0e240f3aefe5a\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/compileExtensionModule.js\":\"264008faca913958\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/compiledModuleCache.js\":\"1792b38c2a371427\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/confirmExtensionApproval.js\":\"f24506a903e20737\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/continuousGestures.js\":\"7220a302c6fc2caf\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/core.js\":\"5e8c9730f911bcf7\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/defaultRenderers.js\":\"af38cc52cad98d63\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/definitionFanoutAppMount.js\":\"be2fca11ceede2a4\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/dialogAppMount.js\":\"9b1c7a369577a976\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/dynamicExtensionSeeds.js\":\"ba413d76dd12a6bc\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/dynamicExtensions.js\":\"efe8c6da14e01c2d\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/exampleExtensions.js\":\"e9f6e506ac619d0c\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionApprovalStatus.js\":\"e97492bf625866d8\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionImportPolicy.js\":\"cf5504a80cef2854\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionLoadErrorToast.js\":\"22312e9326297048\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionLoadErrors.js\":\"9da734a951b9eeaa\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionLookup.js\":\"54518512ff074d7d\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionToggles.js\":\"579a454a96834578\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionUtilitiesCss.js\":\"60c0e1462beabb86\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/kernelPageDeletionGuard.js\":\"397f3ac8e10a9883\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/liveRuntime.js\":\"dbf32da6ecfc20e2\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/normalizeExtensionSource.js\":\"a1d66162fe62a8b4\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/openExtensionsSettings.js\":\"4c7de210cd101abe\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/overridesCache.js\":\"cf6b9291aa0b5cd5\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/pluginIds.js\":\"4428d5d2c229d05d\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/processorRejectionToast.js\":\"850ac3c36a7cc35d\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/runtimeActions.js\":\"93439261ad548ca7\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/runtimeContext.js\":\"2b45a1e9195a0e43\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/staticAppExtensions.js\":\"f841a1716fe90969\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/staticDataExtensions.js\":\"659dd4872daa1169\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/toastAppMount.js\":\"03fe455b26dc1aad\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/transpileExtension.js\":\"cb3d9db0a5a5f330\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/useOverrides.js\":\"531588cb9cfb9547\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/useShortcutSurfaceActivations.js\":\"db9476ede387f6bb\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/discoverToggleTree.js\":\"738b72ac713b4954\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/facet.js\":\"c065fb707b152b6f\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/resolveAppRuntime.js\":\"c9f2ccdedb7c0874\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/runtimeEvents.js\":\"cdd28a31a7e8731b\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/togglable.js\":\"4eb44e61830f33dd\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/variantFacet.js\":\"de1e4b9e9ac88f31\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/verbFacet.js\":\"2528647215905bee\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/block.js\":\"79b55060466413ec\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/focusedChild.js\":\"1532970526c956d1\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/propertySchemas.js\":\"f51d9a68bea683d1\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/typeRegistry.js\":\"85ae8a7af2cc2fd6\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useAncestorCrumbs.js\":\"c68265d89f7d202c\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useAutocompleteListbox.js\":\"d731c71b6fc5fa67\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useDebouncedSearch.js\":\"7ee6260829e0cb89\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useDebouncedValue.js\":\"caff25b416652bcc\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useFacetValue.js\":\"89b567e8beca79a9\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useIsFocalRender.js\":\"aa1472e5fc92615d\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useIsReadOnly.js\":\"acd48f3a1e6ba749\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useMaterializeBacklog.js\":\"69d0202856fa3321\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useMinuteClock.js\":\"a42ff3add703ad37\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/usePanelLayoutProjection.js\":\"9e1cf81167f41bdf\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/usePendingInvitations.js\":\"9123f8848bf240fd\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useRendererRegistry.js\":\"039bc59696527ff3\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useRetainedFieldRows.js\":\"3eb253d9a9b8b8c0\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useWorkspaces.js\":\"ecc090b22112ac20\",\"/knowledge-medium/pr-preview/pr-1965/src/lib/utils.js\":\"36277b418335bb4b\",\"/knowledge-medium/pr-preview/pr-1965/src/main.js\":\"381c9e9cf5887ff3\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/MarkdownImage.js\":\"98ab627c27e68968\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/blockSeparators.js\":\"6706913953b1dacd\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/context.js\":\"41a4ed177f928c7b\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/defaultMarkdownExtension.js\":\"81f948a25c0a13d3\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/extensions.js\":\"e911e16f8f988439\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/renderMarkdownHtml.js\":\"23730aa7893496c4\",\"/knowledge-medium/pr-preview/pr-1965/src/minimal-editor.js\":\"c07fb2e346fcc411\",\"/knowledge-medium/pr-preview/pr-1965/src/paste/armedCut.js\":\"0b24d3c9fcbba716\",\"/knowledge-medium/pr-preview/pr-1965/src/paste/captureMediaVerb.js\":\"42a07d98cbb20518\",\"/knowledge-medium/pr-preview/pr-1965/src/paste/clipboard.js\":\"8df4d99551ebb64a\",\"/knowledge-medium/pr-preview/pr-1965/src/paste/decision.js\":\"c3259c14283a05af\",\"/knowledge-medium/pr-preview/pr-1965/src/paste/operations.js\":\"fea62caf7acefdde\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/account-header/AccountHeaderItem.js\":\"695dea8019246b1e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/account-header/index.js\":\"ec8c8658f7397861\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"74cb451e8dc159e2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/askAgent.js\":\"25babb14e0611c30\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/askedStore.js\":\"46eba366e7f674b4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"37e77c5e2dcc22fe\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/chipState.js\":\"caef0ece766c0360\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/dataExtension.js\":\"b1d336dee442ce3c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/index.js\":\"6003d987935e244a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"6670a60b6aeeeb9a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/retryAgent.js\":\"b81b172487d67c22\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/schema.js\":\"ed6dfa8e4d1fbe52\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/AgentTokensDialog.js\":\"c9be4722497aa502\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/BridgePairingDialog.js\":\"ee0de88d9e35c15a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/addMedia.js\":\"1161cdd50e69cf0a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/backlinks.js\":\"87bf0de1107fa0d7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/block.js\":\"3f7664a3110a63b0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/context.js\":\"49efe54690a38c8b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/displayIds.js\":\"ba12b92bd26d1707\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/index.js\":\"c5cb07d252358f31\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/outline.js\":\"38518ab5ba673a96\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/properties.js\":\"4c03bb3589a45852\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/refs.js\":\"d435cf8510b91350\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"660aaeaae958b0ce\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/search.js\":\"cd8441be6de3206d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/shared.js\":\"86857a14193183b5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"6e280255c6fa259f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/text.js\":\"ccf0573f90299157\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentWrites.js\":\"8747ab8ff1bcd001\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/authoringCatalog.js\":\"ce21a48cb1a0861a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/blockRefTargets.js\":\"170b44c472fbb99f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/bridge.js\":\"6fee28c27c069ab9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/bridgeLoop.js\":\"0f3876ee1a21ec4d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/changeHistory.js\":\"21a8fd7dd87f22f9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/commands.js\":\"7a5627e8dd49af0c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/commentsCommands.js\":\"71330d0758db384b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/dataExtension.js\":\"bb30ad4159c6b1cb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/dataModelGuide.js\":\"b93ac3c296f79b9e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/dayPropertyInputs.js\":\"b81579f4d16e1d61\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/describeRuntime.js\":\"a802c52c3b885ff7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/extensionLint.js\":\"7889d269bbb4cd9d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/grainAudit.js\":\"6b73d7c7dd1df3f7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/healthCommand.js\":\"ea02ca622b4945ce\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/index.js\":\"43570f9360fe5479\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/presetIdentity.js\":\"30518105aed2056f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"d3d5b2986d0d1466\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/readMedia.js\":\"3189b2b0b7b17740\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/schema.js\":\"2cddaa2b4f58207d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/serialization.js\":\"0b456c63f23dacad\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/targets.js\":\"916b48c79e96fc73\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/tokens.js\":\"db25aa123bed621b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/watchEvents.js\":\"973e3cd0d3485d03\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/workspaceGuard.js\":\"25c2098311c1eba7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/writeCommands.js\":\"d60a4505be076385\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/AliasCollisionToast.js\":\"61de3ac832b515fb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/DuplicateNameBanner.js\":\"f9d147a30d459880\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/collisionMerge.js\":\"2477db32bfc87ff5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/dataExtension.js\":\"5bfe2b85d47c238f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/index.js\":\"f8bfd5d1d7b48ae3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/mergeCollisionAction.js\":\"13ab16f5aa0a6982\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/pageStyling.js\":\"28094dadfe6389ea\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/rejectionToast.js\":\"1c0378f3c93364cd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/syncProcessor.js\":\"03fa33bd729ad65d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/actions.js\":\"8aa7bd082ce631e3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/addComment.js\":\"9d2973c9921df30f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/anchor.js\":\"5b821a1af22c7caf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/anchorState.js\":\"a513af8cbf106148\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/commentCard.js\":\"4ad44ef53dae835e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/commentLinks.js\":\"a8e650b7a68ce28b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/commentMoveActions.js\":\"770221c9f2cca47f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/commentTargetPicker.js\":\"b3e7901d0980e597\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/confirmThreadDeletion.js\":\"b59af4ed9d0c4737\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/container.js\":\"f937ddc4f22927aa\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/dataExtension.js\":\"64678256bd3d7a67\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/deleteComment.js\":\"913f6032513b22ff\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/highlights.js\":\"9dbb553aa831ebcc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/index.js\":\"f64191be3bcd5abf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/linkedCommentsPill.js\":\"f0805ed9cdf64017\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/margin.js\":\"58220e5e500b3c33\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/marginAnchorLinks.js\":\"4cd0464814aa52cf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/marginSchema.js\":\"eefe234ef64444d2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/newComment.js\":\"fe7356fbd253fd8f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/placement.js\":\"0e049d9d794bd4af\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/queries.js\":\"17629c9f8e76a5ea\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/quotePosition.js\":\"2c7ab9ab947866e1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/quotedIn.js\":\"fcd05d8816e727f3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/quotedRange.js\":\"254e9ad312336a18\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/rangeRefs.js\":\"f1eac9168312d405\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/readHighlights.js\":\"e7c49cd1bb79b185\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/readSelection.js\":\"498c6e81101005eb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/readSelectionUi.js\":\"1a577a3d59662e22\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/reanchor.js\":\"28a2aa5d425b53a6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/schema.js\":\"c57e9e743dc59fdf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/scope.js\":\"dc8398a7a7440d3a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/scopeThreads.js\":\"8758bc111e344bc2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/splitRetarget.js\":\"08bbf4a1108ec476\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/suggestionCard.js\":\"fb386dc1e4d7cbba\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/suggestions.js\":\"ffdf2372308d7c1a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/summaries.js\":\"c478761a5a0c21cf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/summaryBatch.js\":\"0303259598bfdaf6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/surface.js\":\"8cca4f27ddeba567\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/threadNavigation.js\":\"a4994b53047099a2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/threads.js\":\"3c10aa227b3ea141\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/ui.js\":\"44a5d22b2bd3029f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/uiStore.js\":\"95e341c09d3498bb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/app-intents/appIntents.js\":\"17abeb015eff0509\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/app-intents/confirmSharedContent.js\":\"0a25ef72cde30c59\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/app-intents/index.js\":\"1e9b8079191c9afc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/app-update-prompt/index.js\":\"6a561f3c6ba5768d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/app-update-prompt/status.js\":\"56ac7e1a738af49e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"713c0fd3569629a4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/MediaBlockRenderer.js\":\"953834423a960619\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/MediaDownLaneReplicator.js\":\"11486347ef4f19bd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/MediaUploadReconciler.js\":\"750d9973d7bd504b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/assetDownLane.js\":\"0ed10fdce5474e01\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/assetResolver.js\":\"c90b7ad16051dc6a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/assetUpload.js\":\"916f6c6b5ee0d932\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/attachmentCleanerIO.js\":\"8c533f7b4fca2853\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/supabaseAuditIO.js\":\"614b248cc1e8c53e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/blobStore.js\":\"1a84d7021aa59e15\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/browserMedia.js\":\"6ba69ff7822ff6e8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/byteStore.js\":\"293b0cbd5e241f58\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/cleanerIO.js\":\"e793ad5ccd328da0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/cleanupAttachments.js\":\"1746cbab082c42aa\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/dataExtension.js\":\"77fdf8ddd9c10fe0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/downLane.js\":\"675ab45b70a28aaa\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/index.js\":\"01b059afc141ae2a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/insertImageContribution.js\":\"b028d5b1ab69f6ab\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/laneArming.js\":\"0dd92c91e8c61d2f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/laneLock.js\":\"858b92dc967011ad\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/mediaBlock.js\":\"5de68f91433e40ba\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/mediaCapture.js\":\"ff808aef0be51c3e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/mediaLanes.js\":\"aad1f6d6885d62b5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/mediaViewers.js\":\"9e05d7ca3e0e4d01\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/mediaViewersFacet.js\":\"00e05bb09a1a1c08\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/pasteCapture.js\":\"4b13468321381c69\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/resolver.js\":\"5bce05e2f13f1910\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/retryUploadsAction.js\":\"eca454479dc2e2ec\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/storagePaths.js\":\"634e3c7607c86dce\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/uploadDrain.js\":\"e02e3cece2d3b74f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/uploadLaneStatus.js\":\"8e11ee5d3369e27b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/uploadReconcile.js\":\"97e3173673a54123\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/uploadRecovery.js\":\"485daa00cfe3f17b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/uploadStore.js\":\"43746ca750c3348c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/useAssetObjectUrl.js\":\"4fe631fe1c80c879\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"33e2f36ce7a3dac1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks-view/BacklinksViewSection.js\":\"81de967fe9e59ae0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks-view/facet.js\":\"d2581cce21cce9a9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks-view/index.js\":\"d86ca6e9be76fb55\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks-view/prop.js\":\"3f3e4e178b170c95\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/BacklinkFilters.js\":\"fe369413fcea1a42\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"807f592bcedb5b3f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/BlockEntry.js\":\"dc7c7df697bff18d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/LinkedReferences.js\":\"d1da43933160595a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"5b4eac7b7b13215c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/dailyNoteDefaults.js\":\"871393eece97a3ed\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/dataExtension.js\":\"df28ae9dfc0c1d98\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/edgeExclusions.js\":\"15648c250331acfe\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/filterProperty.js\":\"6a26c0d5495ce15c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/index.js\":\"228460326b95cbd8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"daf68459c0cc3589\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/applies.js\":\"f02bc0e604cc822c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/countQuery.js\":\"bcc3e9236f622f27\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/expansionStore.js\":\"593b31203e7dc986\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/index.js\":\"1664e3fbfecc2f05\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"d9b53c6a3be65f93\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/presentationInvalidation.js\":\"ff0f19185fbb1307\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/propertyEditorOverride.js\":\"73e764845baa2a0e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/propertyFilter.js\":\"8b02660c2d9766a8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/query.js\":\"0d125a552c3fffbe\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/resolveFilter.js\":\"50b03fbc734c8f02\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/sourceBatch.js\":\"1bb3279970e3ea72\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/sources.js\":\"2bef38d8adb81e59\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/useBacklinks.js\":\"1f7516d9a58136a4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"1a6330d3a809f1b1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/birthday/BirthdayCelebration.js\":\"979e6911e8a7ea9e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/birthday/BirthdayOverlay.js\":\"a3d200178adb3a9c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/birthday/gate.js\":\"568655c9b3e42afa\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/birthday/index.js\":\"b4fa644b103b6475\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/birthday/wolfTheme.js\":\"b67ef7e32ccf6275\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-drag/BlockDragLayer.js\":\"fec064870b061bce\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-drag/dragController.js\":\"7dab0bc639855a2c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-drag/dropTarget.js\":\"ea3ae5295aef54d9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-drag/index.js\":\"8a437a852b121db9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-drag/projection.js\":\"ffa4271873e32c1c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-info/BlockMetaCard.js\":\"45c7f74d575ba019\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-info/index.js\":\"c4dee556088ab44d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/AddTagDialog.js\":\"562434588af71380\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"54fff8d615266c93\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/TagNameIssueHint.js\":\"93f62e92b057bff0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/addTagAction.js\":\"ac3123c9782ca7c9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/appendTag.js\":\"96489cdb323f3c77\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/config.js\":\"d544e2de3d388acf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/dataExtension.js\":\"8c353eb974dd20b5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/index.js\":\"21f5afb8136aec34\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/propertyEditorOverride.js\":\"11013b0e4ce178cb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/BreadcrumbList.js\":\"898671470e231555\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"461ad39850226e51\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/Breadcrumbs.js\":\"2866eaf758f03ea0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"72a34e502f6d8887\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"ca9b9b0adbb5d447\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/index.js\":\"57256f93063d884a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"dbbd164f90d5f861\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/CharacterCountItem.js\":\"374c85601f225ba3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/ProfilePropertyEditor.js\":\"c87dfa350c3f6edb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/actions.js\":\"14a036f90bc40bb2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/blockType.js\":\"f67e3f684bf41624\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/charCount.js\":\"195856080add81da\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/dataExtension.js\":\"fcf6af49d16176da\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/index.js\":\"a2ea5588faf2f2e3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/profiles.js\":\"d5e33aa6b8af083f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/properties.js\":\"5b73dd8ff9217f85\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/subtree.js\":\"0c69d0bbb21e1e33\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/textCounts.js\":\"67eb17674f591930\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/colemak-keybindings/index.js\":\"1d8471a202194d19\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/CommandPalette.js\":\"40b293e479acaa41\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/HeaderItem.js\":\"d1202d53e1ead461\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/context.js\":\"99de0bb9b2ec4d46\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/index.js\":\"8bf7220f8354f394\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/selection.js\":\"6efacc3958c2b9ca\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/toggleStore.js\":\"0ac241e1adb046c2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/useCommandPaletteActions.js\":\"1d1b64e73db699cc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/ContributorBadges.js\":\"159e2cff1e0991a4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/ProfilePicture.js\":\"21576c38ec368163\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/author.js\":\"255307b722db554c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/codeMirrorExtensions.js\":\"d679eba9df1a8a00\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/dataExtension.js\":\"1c730f4d557977fa\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/index.js\":\"a2d2245c3d2f2281\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/mentionAutocomplete.js\":\"5cc69009f0e30003\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/processor.js\":\"2b47c3b21b3fc56a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/profiles.js\":\"994c2e76cc368bd1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/queries.js\":\"a029b7bba00d8e2e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/schema.js\":\"2e9d9b7373b72811\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/useCommentAuthor.js\":\"d1d225728bcc7f40\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"892d851f7849b238\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/cursor-follows-scroll/followOrigin.js\":\"21c182a03d402daa\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/cursor-follows-scroll/index.js\":\"896949574aaa5e6f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"e27d9e13ab47a144\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"22667319e2f1d391\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/CalendarGrid.js\":\"e94267c489945ee5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DailyNotePicker.js\":\"11721b63e76b9452\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"fd00b65ad4b4dbdc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DateNavDecorator.js\":\"4e94c70f76b285ec\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DateScrubOverlay.js\":\"ed24e2b6282efbba\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DayPropertyControl.js\":\"f68fbed439deee52\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DayValueReferenceControl.js\":\"bcbde837fad288a9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/HeaderItem.js\":\"ac29c6302f795909\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/ReschedulePicker.js\":\"6d4fd1af6f871e50\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/SpreadDatesDialog.js\":\"ebaeba90e6102925\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/actions.js\":\"3cdc7694c472665c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/blockDateAdapter.js\":\"8a96c8947552ff17\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/calendar.js\":\"fa3cc515b8bf948a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dailyNotes.js\":\"ceda49c7dd2b9777\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dataExtension.js\":\"16edd9e82daa0e38\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dateScrubActions.js\":\"274987e492b4efc5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dateScrubGesture.js\":\"c0f99714e232c5dd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dateScrubGestureActions.js\":\"18240aea8a36578a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dateScrubRecognizer.js\":\"c7f60f90f73a554f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dayProperty.js\":\"e066d60ad39bbb1d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"07205cc7bf02b2da\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/deletionGuard.js\":\"82f5dbce1c749a41\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dueQuery.js\":\"555cf24260a7955e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/index.js\":\"423fe668718b8252\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/landing.js\":\"ba983908bd0fdbc6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/localSchema.js\":\"f366da947a3c686b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/referenceDateAdapter.js\":\"c5d017ef4524aa0d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/rescheduleAction.js\":\"861bf4f0dd75a134\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/schema.js\":\"ecc1ba16ff70c9fb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/spreadBlockDates.js\":\"36881ea78570cc3c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/spreadDatesAction.js\":\"136753ee13baf8b7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/today.js\":\"d4703b60d58c162e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"fdc9675876d88478\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"ef9912e6259fecc7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/audit.js\":\"237d1d15ee7809f5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/auditAction.js\":\"0dc09573d6d8ae8d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/auditRanges.js\":\"662a774d565c464c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/diagnosticsSource.js\":\"3d5d8185f31beb17\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/divergenceScan.js\":\"89cc23d5db08c032\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/index.js\":\"8a144db168f08839\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/propertyChildrenChecks.js\":\"2b4ef46d64d2d077\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/referencesMirror.js\":\"1c6049f860951e43\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/rowJson.js\":\"23db63c6f8c047db\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/schedule.js\":\"47933e79883d445a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/store.js\":\"1cd52ade8e306cab\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-maintenance/action.js\":\"46fb4032bd8612f2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-maintenance/index.js\":\"07101f8aa953a661\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-maintenance/plugin.js\":\"57bcbf2cbae4e8d4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"e5c7b1f7515d397e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/actions.js\":\"6da9a9feb70565ca\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/changeMarker.js\":\"5ab908ada478fd6a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/diagnostics.js\":\"5a897d6d1c55d28d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/fileSystemAccess.js\":\"259ee9bcb0d32744\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/filenames.js\":\"6fd1752a19409198\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/index.js\":\"ae7ae56761eb80c7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/mirror.js\":\"da911fab27422b64\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/runLock.js\":\"2e63835ac7df5cab\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/runtimeHealth.js\":\"3f71bfc3af8ee769\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/schedule.js\":\"7648fa33704d5236\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/store.js\":\"ca3c0c8684ac6a26\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/default-themes/index.js\":\"9f23d93f732575af\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/default-themes/themes.js\":\"3f5bc392d4911c11\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/diagnostics/facet.js\":\"faf8eebe52f2d217\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/diagnostics/useDiagnostics.js\":\"70d263567f679a49\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extension-prompts/dismissals.js\":\"620f978e61a0f86d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extension-prompts/index.js\":\"81ab060454fbb21d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extension-prompts/status.js\":\"dc884dbc4d021e1c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extension-prompts/store.js\":\"d44464693814011d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"23578128dd1e8f15\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/ExtensionsSettings.js\":\"0fec42e1fc7e5cb3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/actions.js\":\"4c574ff0c8614dd2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/config.js\":\"572da5199283acb1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/dataExtension.js\":\"8673d1e0374afe6c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/effect.js\":\"0d2f1b767a046398\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/index.js\":\"6edb18e36f53fba2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/propertyEditorOverride.js\":\"92d204fa4aa2441c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/useToggleTree.js\":\"952eb3cc4220520b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extract-type/ExtractTypeDialog.js\":\"2f0535e157d380f4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"b2586e0a3e281974\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extract-type/PropertyShapePicker.js\":\"8f0087493086c11b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extract-type/action.js\":\"d30bac95630d1974\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extract-type/index.js\":\"bc677d2ac23c4c61\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/FindReplaceDialog.js\":\"8abbd2afc177ea74\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/HeaderItem.js\":\"e87edbce4cd54a82\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/dataExtension.js\":\"403500ed18fd9f58\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/index.js\":\"95e9dd56ad0bac96\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/search.js\":\"df98615b416102dd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/toggleStore.js\":\"d5aafb62ab726401\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/LocationPropertyEditor.js\":\"569e06fa740acaec\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/MapView.js\":\"81657319479ad08c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/blockTypes.js\":\"4c09fa894932cb56\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/codeMirrorExtensions.js\":\"2518749818f90077\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/createOrFindPlace.js\":\"c0cd4f388819f018\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/currentLocation.js\":\"0d821917f0cd2726\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/dataExtension.js\":\"bf80d40bd0c69da7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/geoContentDecorator.js\":\"2732dc89b88e71a5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/googlePlacesClient.js\":\"4c451a7ceb988173\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/index.js\":\"413d04f31ec6c3f8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/locationsPage.js\":\"20c75b4a20610c3c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/mapViewport.js\":\"ebc2ed753165bb3e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/pickCurrentLocation.js\":\"523d9340034f95ac\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/placeAutocomplete.js\":\"cdeb3e01d4600f43\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/placeNameCollision.js\":\"062c3ab452e960e3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/properties.js\":\"bf7f77ebcb6d94d5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/propertyEditorOverrides.js\":\"ab51e8616254f113\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/query.js\":\"801e35ac457a401d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/usePlaceSearch.js\":\"800a92ccc845f66f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"22276902d8d32333\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"04078754713dd1c2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"139537b1c217faed\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/config.js\":\"a268ddeeeae5e873\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/dataExtension.js\":\"156121dd786a5490\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/facet.js\":\"4900ed67749d2e8e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/grouping.js\":\"6a0f3ef8d1df8ab5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/index.js\":\"c30e9bb9d2b4e6bb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"6e740c6b29e9abdc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/query.js\":\"8cb860df885ed7b4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/resolveConfig.js\":\"0b74bd769afbfc2a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"f72501f1d321e7d9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"60ab4b24ba880189\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/HtmlDocumentContent.js\":\"c87154d4cefcc847\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/HtmlFrame.js\":\"97113de33e35f6a0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/actions.js\":\"aebd5736f2cbe4cf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/blockType.js\":\"8e6336d1e4b6d6b0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/confirmRunScripts.js\":\"bb9701dd61b84d97\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/dataExtension.js\":\"a1c024f873d7d169\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/frameAnnotations.js\":\"ebf889031e68a61a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/frameDocument.js\":\"7d7875ba5eb529ad\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/frameTheme.js\":\"15e6c12e421a7624\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/index.js\":\"0edca52db5d5b5cd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/scriptConsent.js\":\"5786917c0f94adb7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/sourceMap.js\":\"df3489b42974f1d3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/useDocumentScripts.js\":\"8de2f55bf01529cb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/index.js\":\"6a6c568df4d649a4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/record.js\":\"dadff90b79af2cb2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/recordStore.js\":\"71122685df6ace3e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/responsiveness.js\":\"e34c91a37c3a1413\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/schedule.js\":\"cc98ffb0173e31fe\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/sessionContext.js\":\"086cfe598b5bb168\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"31f923c5275f3854\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"9d89934d41edb0b1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/actions.js\":\"776ea85697bcd900\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/config.js\":\"175f4b83262b2857\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/dataExtension.js\":\"b374ce438c6ba4a9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/effect.js\":\"880226ffc53cd612\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/index.js\":\"042c49b3890141a9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/keyCapture.js\":\"db00fe949a4878fa\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/overrideStore.js\":\"55e51dddd3262ad2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"bebd46b3adb776b6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/HeaderItem.js\":\"5f56a97d51ad8eb8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/LeftSidebar.js\":\"ce306261df47deae\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/actions.js\":\"2a2bd0a98d11e6ff\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/facet.js\":\"3273bfd0f4aabc8f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/index.js\":\"5ba903078a8e4f96\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/shortcuts.js\":\"2e9f9d9c63a76a39\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/toggleStore.js\":\"f17e4bd7afc12da7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/merge-blocks/MergePicker.js\":\"49fa4fc34ef4f92a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/merge-blocks/index.js\":\"e7c30f2e7f030517\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/merge-blocks/mergeAction.js\":\"29d82e6073686873\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/merge-blocks/strategy.js\":\"20ba9fade8fa5fce\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-bottom-nav/Button.js\":\"356f94fbcd28c10d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"2f59cb3acfc4daf5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-bottom-nav/defaultItems.js\":\"600fc0c9720b812a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-bottom-nav/facet.js\":\"980a04e501d1705b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-bottom-nav/index.js\":\"cd6521f1c46b5bda\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"e2e3d77dd4f2eaac\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-keyboard-toolbar/actions.js\":\"9f155a33e1722c14\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"a0d8e1b1e14f3853\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-keyboard-toolbar/facet.js\":\"1509f8022e956524\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-keyboard-toolbar/index.js\":\"9b9d31a3b9f8aaae\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/MoveDestinationPicker.js\":\"6455c8dd4aeccd04\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/blockSubtreeMembership.js\":\"63bda95117e985b5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/contextMenuItem.js\":\"7158a9e4f8a1ba5e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/index.js\":\"83524650e8067c41\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/moveAction.js\":\"b327b447bbf1e8af\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/moveBlocks.js\":\"5d5f36d4490d2ecf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/selectionAfterMove.js\":\"9bdf61a01e8b4772\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/TutorialBanner.js\":\"3492294eb2ee9414\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/action.js\":\"43d786173e24737a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/bannerDismissal.js\":\"180046a77d0fef79\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/documents/cheatSheet.js\":\"baf9d1742ef876e3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/index.js\":\"66a13e8970644a04\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/keys.js\":\"e2b151ed4f5c6585\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/landing.js\":\"f934a96160ceeabc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/outline.js\":\"b1f10fcaf89e0ac8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/seed.js\":\"beed1966fab2ce33\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/PerfTrendDialog.js\":\"f13f7406e255c2c5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/analyze.js\":\"d6331898ebfca53f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/diagnosticsSource.js\":\"a4edf83c9de3e35f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/index.js\":\"7e8abee6b38d5ae0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/load.js\":\"4ed398f08de91598\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/monitorRun.js\":\"ecaeec3209414f23\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/schedule.js\":\"a69685f2fef63602\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/series.js\":\"b6a34d176f8fce57\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/store.js\":\"12f03373c4032f64\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/trendAction.js\":\"a93015a626233e0b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/verdict.js\":\"a39965313e92f0f8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/plain-outliner/clickToEditAction.js\":\"03435752c45e7e09\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/plain-outliner/index.js\":\"410e3753e2b55858\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/plain-outliner/interactions.js\":\"f98bf11d5ed4df8e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"33d16a4e8197cca6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/MigrationGate.js\":\"8ae359bdfe2f9669\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/MigrationGateDialog.js\":\"527d0d7945a844b9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/action.js\":\"12f2cf37265dd87c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/index.js\":\"f5f5be984c6c3266\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/localRunMessage.js\":\"71695c7d96d924cd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/plugin.js\":\"afc134fdff14fda5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/progressReport.js\":\"70018b36b33d44f7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/sweepProgress.js\":\"57f9ca90862b8d9a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/FieldRowRenderer.js\":\"048b1ba9774744c6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/ValueRowRenderer.js\":\"02f2fc8bff29404c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/actions.js\":\"e4d02e6847d72224\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/autocomplete.js\":\"8a97634c40a0b387\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/fieldRow.js\":\"fe8a59dc6ced097f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/index.js\":\"24e98da0ebc6fa84\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/referenceWarning.js\":\"475066be7f6023f8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/valueAutocomplete.js\":\"bccb43728242a69f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/valueSchema.js\":\"71621700585bf6b8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/HeaderItem.js\":\"12145ec226ca775d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/QuickFind.js\":\"5fd76545349fad49\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/index.js\":\"c7fd51bf7eee108c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/recents.js\":\"5574da985be7d07f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/resultItems.js\":\"56e9d1dd23a80c76\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/selection.js\":\"3d5841bff2f19f3d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/toggleStore.js\":\"96f9ab6ca7bd0348\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/recents/HeaderItem.js\":\"a264e6b00bfdcd36\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/recents/RecentsPageBlockRenderer.js\":\"b108cc402d67920b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/recents/grouping.js\":\"504fed49a5f89a25\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/recents/index.js\":\"dbcb020ad8cb46af\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/recents/target.js\":\"bcdb4c0154aeb3e7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/codeMirrorExtensions.js\":\"7f228f94f8ca8a7b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/contentPrefill.js\":\"eae4c4ea906b6cca\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/dataExtension.js\":\"12f09be04f02dc3f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/index.js\":\"d3068d0eec0d6417\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"712011730e93cc16\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/invalidation.js\":\"fa082a3b2cf969fe\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/localSchema.js\":\"6ccc49a592a4916b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/blockrefs/index.js\":\"a0d7f1bae5bd0773\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"f94b7c7821a68fe1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/index.js\":\"672ae12394ce3fba\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/referenceNode.js\":\"5fd18d99d93e7ef8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/remark-reference-occurrences.js\":\"d02bbbad0111a28b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"9db26db8c88494f2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/wikilinks/index.js\":\"1739e60118904118\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"c69b66c5302bf208\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"29c84cec0e5150bc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/mergeRetargetProcessor.js\":\"32298bbdb832e05a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/parseFence.js\":\"a424a1ad41bb6efd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/referenceParser.js\":\"47fe33a26b635152\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/referenceProjection.js\":\"d48cd611bee668f8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/referencesProcessor.js\":\"04332737b770b2a4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/renameProcessor.js\":\"906e2019cd94aade\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/spanReplacement.js\":\"ab2575c98f012c6a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/rich-paste/htmlToOutline.js\":\"df3a66313d5f74a2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/rich-paste/index.js\":\"c58f3e59b02b29d6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/rich-paste/normalizeClipboardDom.js\":\"1e6868906415f436\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/rich-paste/pasteDecision.js\":\"530a464cc72eaa06\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/action.js\":\"d254b03a447e48c4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/blockIds.js\":\"0178f9d5eef6c739\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/content.js\":\"ee1736bd62a67a0d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/effect.js\":\"f731ef638ad55562\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/ids.js\":\"2d55e2d71a228df1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/import.js\":\"0b3a5cbf09b9c3f0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/index.js\":\"3e7dd423a184ce4f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/plan.js\":\"56823111768b7a34\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/plugin.js\":\"653164e93ee7f37f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/promotion.js\":\"c32925a652f5bfc5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/properties.js\":\"3ddb38a4d1c17e08\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/references.js\":\"1c208220e4d86a8b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/report.js\":\"ad8fb0bec9162c6a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/roamMemo.js\":\"1d2153a974737528\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/runtime.js\":\"878c577201b44ce8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/schemaReconciliation.js\":\"e0beb9c4c8220d5a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/srsMarkers.js\":\"6953e4467e701f95\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/todo.js\":\"5679f91c01a7e017\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/typeCandidates.js\":\"1f721bff79edcff9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/types.js\":\"fe46f37f764a83f1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/search-health/index.js\":\"2ed2bc36f92f6e0a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/search-health/store.js\":\"87832ed7130ace55\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/HeaderItem.js\":\"42d944ea5b79610c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"50e00f8eb7440a9a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/index.js\":\"84a2d4ae4e2ed757\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/model.js\":\"bdc5370f8d64611f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/toggleStore.js\":\"48344296c87493f7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/useKeyInspector.js\":\"84b70c41d5b10ca2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"da70055fa709c916\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/ShellDecorator.js\":\"10c8ac5cc5cb42be\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/actions.js\":\"38b5ff83800980c9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/exclusionsFacet.js\":\"88245d545abcdcad\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/index.js\":\"c61af593eada2c19\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/shell.js\":\"9d3712300c6a466a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/surface.js\":\"5d98079369031749\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/walker.js\":\"9a5a391816ec6e17\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/RescheduleToast.js\":\"bc88f64e74186f64\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/dataExtension.js\":\"1a89706326feff12\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/index.js\":\"398c9f9bbe930f73\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/indicator.js\":\"931d297f92225fd3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/moveSrsState.js\":\"dcc48f5d79fafcdd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"1f16a20c51b7ab5d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/scheduler.js\":\"3cd5eca5c0180eaa\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/schema.js\":\"31ac5abae2dea8f3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"d8094b13915f50dd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/srsClipboard.js\":\"4954dd7ac6628bdc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"b2ab831a38f131fc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/DailyNoteReviewHint.js\":\"b34089ebd80bde46\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/DeckPicker.js\":\"9dd80377a27b38a6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/ReviewControls.js\":\"839834485823c01b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/ReviewDeckRenderer.js\":\"bca0d70084710947\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/ReviewSession.js\":\"b7861e420711fa65\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/actions.js\":\"9cf9fd7f9aca6388\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/archive.js\":\"ccfed80a2071710e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/dataExtension.js\":\"ffb8ac9a6bd61a16\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/deck.js\":\"35db31f5b1a52df6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/dueQuery.js\":\"8918d8213464e3c7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/gradeDecision.js\":\"9912ce34ef36bc7a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/index.js\":\"039b7717be8ec688\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/keyHints.js\":\"60fe0012d757536a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/reviewCardLayout.js\":\"9f46b43476d5dcfb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/reviewProgress.js\":\"14555ddcce79f30b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/schema.js\":\"0cfc3c791db50bde\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/useDueCards.js\":\"1fb898be69fc6ee7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/startup-metrics/index.js\":\"62af99a29426f552\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/startup-metrics/record.js\":\"e31f1ca7d9a1f082\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/storage-persistence/index.js\":\"841e9fd9c7cdfa5b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/storage-persistence/persistenceStatus.js\":\"7fe8be9ec535ac32\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/storage-persistence/requestAction.js\":\"08d8012748bf4b04\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/supertags/TypeChipsDecorator.js\":\"f783186d2bde92db\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/supertags/codeMirrorExtensions.js\":\"f9fff2383163f20b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/supertags/index.js\":\"cbcd9f5293599059\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/supertags/typeAutocomplete.js\":\"617f23b7a7390f95\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"5da2c7586d04f043\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/actions.js\":\"1523d061ba2d5d99\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/anchor.js\":\"b6024c87aaa6e45e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/events.js\":\"9cf8a748030afaa6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/gestureActions.js\":\"1e16ad5c501595ac\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/index.js\":\"18343d7b4d6f96f4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"51e14c225f6e8e57\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/sync-metrics/collect.js\":\"38819a8f5bfb1622\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/sync-metrics/index.js\":\"eeb09cde296d3415\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/sync-metrics/record.js\":\"c8beaa9396b292b5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/RejectionDialog.js\":\"208df30c002dbda7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/SystemStatusHeaderItem.js\":\"cc9d9db7ba82d645\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/index.js\":\"3745d94f44f7934b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/model.js\":\"f8b46d6f49f9d542\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/queueCounts.js\":\"0c0c4aa2ccf1c344\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/rejectedHelpers.js\":\"4dc7c7792c631ac9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/rematerializeAction.js\":\"88d1831d98c07a42\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/useHysteresis.js\":\"72a88bd087473cfd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/ColumnHeaders.js\":\"b489fdbf0d4af8d0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/QueryUi.js\":\"23e1fdb068c9e440\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/TableLayout.js\":\"cad5fa70a80d3b83\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/actions.js\":\"2aa1bd7c75867e1b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/cellEdits.js\":\"12f7eae31fb33e62\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/childrenViews.js\":\"3d2301060cb8ea6b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/columns.js\":\"8d2fc879510ed60d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/controller.js\":\"97d2fe2fa475d942\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/convert.js\":\"ee0c6ca4c2d8a3ee\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/dataExtension.js\":\"c2b7d430cd0c3df6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/index.js\":\"9f05b02ca7bdedb2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/keys.js\":\"78f04193fd3696f4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/model.js\":\"b25aaaf2c9db9a83\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/QueryText.js\":\"aef1e481e85ce72f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/backfill.js\":\"d14b0a92ddf497ee\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/completion.js\":\"52a249466ce7573d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/format.js\":\"774af80ef1953978\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/parse.js\":\"0226df17d10eff46\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/queryValue.js\":\"73087c24979aee57\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/registrations.js\":\"a1c78283a89c9ef4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/source.js\":\"f0e1f0721ff5ad60\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/registry.js\":\"51ad41924d7b1d0a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/rowGutter.js\":\"a2a0a1572e934868\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/rowVerbs.js\":\"4312787d9b4f876f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/schema.js\":\"6aad5e228e3e7eca\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/sort.js\":\"97dd62c4c28f1c51\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/theme-toggle/effect.js\":\"38b6496ac1d8a179\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/theme-toggle/index.js\":\"1577fc950f95cf89\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/theme-toggle/theme.js\":\"3c3ab3b225f92889\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/todo/actions.js\":\"0165601eb4f14e4c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/todo/dataExtension.js\":\"dd3f9bf28eeb69d9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/todo/index.js\":\"2ae46c8455fb41a8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/todo/schema.js\":\"010c592b1c0629d1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/TouchSelectionLayer.js\":\"5c03ac855cc124e7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/actions.js\":\"83e5736cfd35464c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/defaultItems.js\":\"25da18603110e14f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/facet.js\":\"176eb327e7652c4f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/holdRecognizer.js\":\"ec679b0122e8f8e0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/index.js\":\"26927312046fe71f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/update-indicator/UpdateIndicator.js\":\"399db724649ea9de\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/update-indicator/index.js\":\"00e006f0af80b634\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/update-indicator/loadTimes.js\":\"eeae38f54346a348\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/VideoNotesRenderer.js\":\"fc30c325df22b25d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/VideoPlayerRenderer.js\":\"922083f363cb322b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/VideoTimeStamp.js\":\"a5365aab81dcf9e0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/actions.js\":\"b1f76fa101a739cd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/index.js\":\"e06ebe5b32db23f5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/markdown.js\":\"7cc7e992392da383\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/notes.js\":\"3d0a236348d70d65\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/registry.js\":\"a9345d75d7eb3a07\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/remark-timestamps.js\":\"76259df63f243904\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/view.js\":\"0a8f28f8251d9d54\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-link-hints/LinkHints.js\":\"100933a7a38b3396\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-link-hints/index.js\":\"c28f4c9a6b5a7f88\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-link-hints/model.js\":\"f48e5d88c4c045ff\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-link-hints/settings.js\":\"6baf78b879794e03\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-normal-mode/actions.js\":\"d4d7a032956d5134\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-normal-mode/index.js\":\"ad8795a4e53913d4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-normal-mode/interactions.js\":\"3c76ee2641d7a59f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/workspace-header/index.js\":\"d729d82dcea2426f\",\"/knowledge-medium/pr-preview/pr-1965/src/registerServiceWorker.js\":\"7d660baca99456ae\",\"/knowledge-medium/pr-preview/pr-1965/src/requestPersistentStorage.js\":\"5707b9cb89ea317a\",\"/knowledge-medium/pr-preview/pr-1965/src/services/authRequestDeadline.js\":\"3a34fba48d6bfc9f\",\"/knowledge-medium/pr-preview/pr-1965/src/services/authStorage.js\":\"cabc2a3c0a4c2d09\",\"/knowledge-medium/pr-preview/pr-1965/src/services/powersync.js\":\"b8100ed1148a7e22\",\"/knowledge-medium/pr-preview/pr-1965/src/services/supabase.js\":\"28524e09a2f67a2f\",\"/knowledge-medium/pr-preview/pr-1965/src/services/uploadErrorClassifier.js\":\"e6c00ae175124ba6\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/ActiveContexts.js\":\"a9851b410816bf2b\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/HotkeyReconciler.js\":\"5078a2bf526675df\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/WipeLocalDataDialog.js\":\"0ffbe6835d38cbd6\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/actionDispatch.js\":\"cc85e2f125cfac1a\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/actionKeyHints.js\":\"1b00890f05bfc5c8\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/actionRefItems.js\":\"78fe900f2fe068a6\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/applyKeybindingOverrides.js\":\"7815a1757dc9eae2\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/blockActions.js\":\"99b3e7d899906d44\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/blockMergeGesture.js\":\"473a87783398f6b4\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/canonicalizeChord.js\":\"b2d405f4db9d2271\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/defaultContexts.js\":\"5c35c83b0ce9c328\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/defaultShortcuts.js\":\"04a778acb5ebee3d\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/effectiveActions.js\":\"d28e1c74394b878d\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/formatChord.js\":\"d0c2563041b4fe0a\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/gestureAction.js\":\"b8d05f3b7bce5df1\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/gestureBinding.js\":\"f4f028f1c7e837e2\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/holdRegistry.js\":\"807e6acddbcc0513\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/keybindingConflicts.js\":\"81f4bc80b20df8aa\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/keybindingOverrides.js\":\"98f632e064bd4e72\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/pointerAction.js\":\"90cd370d5a95aeb4\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/resolve.js\":\"944b03e2727aeb03\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/runAction.js\":\"dd2f01aec31f06ff\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/sequenceMatcher.js\":\"0d1d0ed6dd6344e5\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/types.js\":\"bbd366e1e611686b\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/useActionContext.js\":\"8db996aa4d5d774f\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/useActionDiscovery.js\":\"20f6638c2c1cbf39\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/utils.js\":\"32e8f34a2c26447d\",\"/knowledge-medium/pr-preview/pr-1965/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1965/src/sw/bootStore.js\":\"b22670b8daf07c9e\",\"/knowledge-medium/pr-preview/pr-1965/src/sw/previewDatabases.js\":\"7bfde6cea505ffc6\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/byteTransform.js\":\"8546101ea2f4358b\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/attachmentCleaner.js\":\"af05dd668c5fc953\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/attachmentParts.js\":\"e53257dc9f2b8db6\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/bundleParts.js\":\"bda25a62da658673\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/bundleRecord.js\":\"bfe2f82f2d98bb19\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/manifest.js\":\"398a687a8dbf6f0a\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/takeBundle.js\":\"b7cd6090992ab929\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/verifyBundle.js\":\"5d38a82354e9a3c9\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/cleaningStage.js\":\"9ef8282305656f2f\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/conversionKey.js\":\"83286cc02aac8e91\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/conversionServer.js\":\"4463e0e1f1737bb9\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/flip.js\":\"116b227d6d556a54\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/flipAttempts.js\":\"770e44e77d6dff15\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/pages.js\":\"8931295d0efe8a85\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/preflight.js\":\"2510e6da8bebb56c\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/reseal.js\":\"63208fc87a09a63d\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/runConversion.js\":\"a11f168679961435\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/runLock.js\":\"de542fd4aac5228e\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/sealing.js\":\"e0e70773383a3034\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/sealingStage.js\":\"6f970cb76d5776c8\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/stage.js\":\"0b83f62df3382b2d\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/verifyReseal.js\":\"82d574c876d2b89b\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/aad.js\":\"c94c0aedcc3d429c\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/aead.js\":\"08fb86998b678dfd\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/base32.js\":\"05696f7f0fdb7fa2\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/base64url.js\":\"101ec6a7cc0ab15f\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/binaryEnvelope.js\":\"2befa91e41ee9df8\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/byteAead.js\":\"ed9bd4466547be7c\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/canary.js\":\"e094036ee04bc6dc\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/contentHash.js\":\"976c072260a8f409\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/contentKey.js\":\"17c3d13efc740ff2\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/derivedIdNamespace.js\":\"f754d04de421a0a6\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/envelope.js\":\"0087903532be34b3\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/hex.js\":\"9ff420adce15793a\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/sha256Hex.js\":\"406f846013ba78a7\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/workspaceKey.js\":\"57899aab63664287\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/conversionState.js\":\"18b7294aa9d27def\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/flows/createEncryptedWorkspace.js\":\"bf31346eb695185d\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/flows/pastedKey.js\":\"9c9c96bf92d9bba7\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"e712ce443d599175\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/flows/upgradeWorkspacePin.js\":\"de41267f977e8a3f\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/keyStore.js\":\"0340bc4f8046b60c\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/mintWorkspaceKey.js\":\"962ce862c4353ab3\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/modePin.js\":\"12308b912a797a48\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/openWorkspaceKeys.js\":\"0868a0eeb106a254\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/resolveWorkspaceEntry.js\":\"43698e0651bb12d1\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/resolver.js\":\"02a6e9062292a37f\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/workspaceAccess.js\":\"561e0dca6fbbba99\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/transform.js\":\"63167ef62e4b226d\",\"/knowledge-medium/pr-preview/pr-1965/src/themeBootDefaults.js\":\"244f31dd8f2dac69\",\"/knowledge-medium/pr-preview/pr-1965/src/types.js\":\"feb98f48a3be975e\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/ClientLocalSettings.js\":\"a063287a55b29f94\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/abortableSleep.js\":\"b34567242d640ca4\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/array.js\":\"ab16b39dc0d37beb\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/backlinkAutocomplete.js\":\"60c7a6d32f271f4c\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/blockCrumbs.js\":\"f5836e203ba6d2d6\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/blockrefAutocomplete.js\":\"379c7e279a9b84a1\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/cadencedIdleJob.js\":\"3ef3f90ca6358932\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/callbackSet.js\":\"fac6b7f689c02ebb\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/clientId.js\":\"2f058610e521ff07\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/codemirror.js\":\"b2ee982087c79796\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/codemirrorCompletion.js\":\"e8fe42e02d5cca83\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/copy.js\":\"336bcb2ab0e45270\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/dailyPage.js\":\"9cda69f56bbab281\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/dbForensics.js\":\"89f94e2a63235536\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/dbForensicsHooks.js\":\"a5ad0c6e422c97f4\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/deleteBlockThroughUi.js\":\"3a55b37f07a89328\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/dialogs.js\":\"2650c6de17fea5bb\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/dom.js\":\"ec77e4a015446cdb\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/downloadBlob.js\":\"4c2be0fb08e68bf3\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/drawnWalk.js\":\"bd7cc5146fe43105\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/exportSqliteDb.js\":\"76d3b9317f39897c\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/fileSystemAccess.js\":\"b77db3bb4bbcfb13\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/flipSlide.js\":\"31be6ef36d48b7f5\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/fnv1a.js\":\"135b5bc5489ad63d\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/formatBytes.js\":\"1696e0e5f077ea21\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/fuzzyRank.js\":\"497c2638c39d08f7\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/idbKeyedStore.js\":\"529374f36d32601e\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/idleCallbackPolyfill.js\":\"5aa2cd6b34054eee\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/keyboardAwareScroll.js\":\"77c972c29a7bc2ad\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/keyboardViewport.js\":\"79d962fd55b75fe9\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/lastWorkspace.js\":\"0e13fd46d05a75fa\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/layoutColumns.js\":\"f1d89e51ccd99c0e\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/layoutSessionDom.js\":\"7507488b3fb38c61\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/layoutSessionId.js\":\"f505f71e03f5e223\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/linkClickGestures.js\":\"bfa9fc275628fd4a\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/linkTargetAutocomplete.js\":\"1a5d8cb8e78db492\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/localDbCorruption.js\":\"e71fc7319535847c\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/localDbRecovery.js\":\"bdaab0997ca64e23\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/markdownParser.js\":\"a43b5176030c968e\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/memoize.js\":\"870518480e62f36d\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/nameFieldCommit.js\":\"15061ab2d82bd168\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/nameList.js\":\"62b8f2646a8b6611\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/navigation.js\":\"abc73eff4471002c\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/omnilinerNamespace.js\":\"1c0dbcedd8d54bc5\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/opfsPageScan.js\":\"7b78e7fa60c0e17c\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelClearance.js\":\"ecc6da4b01f61b2f\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelHistory.js\":\"0d8101659bebced4\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelLanes.js\":\"3da12ddd70a01baa\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelLayoutProjection.js\":\"12c760e471a602f8\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelScrollAnchor.js\":\"5d00b1124da56138\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelUrlFlags.js\":\"6d083869fc28ace2\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/platform.js\":\"25ed305ee464f331\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/pluralize.js\":\"4093661677db4278\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/propertyCreation.js\":\"f68d6148b2c20378\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/propertyNavigation.js\":\"ba74123fbecb7719\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/propertyValueContext.js\":\"ca747e51dbf9924e\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/react.js\":\"680461d8b0076870\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/relativeDate.js\":\"a1c0e38b20915bbb\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/relativeTime.js\":\"21d6b963c4376407\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/renderScope.js\":\"49a0248006d2889c\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/resolvedThenable.js\":\"7da00a246b6e2206\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/routing.js\":\"27c8cc904f2848a0\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/safeMode.js\":\"4bafe6d852a54159\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/scheduleIdle.js\":\"faf945a4950eb942\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/screenWakeLock.js\":\"bb62ff9a2cccb04d\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/selection.js\":\"9e7c0c859273a295\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/softKeyboardGrab.js\":\"f8ba20fd6f4901f3\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/startupTimeline.js\":\"8603b4457138a437\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/state.js\":\"4ec4e043b2770403\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/string.js\":\"307bc116f59e1e39\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/surfaceZoom.js\":\"70e26aa90b3fd6af\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/time.js\":\"7b5a3fef043aa31c\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/toast.js\":\"15e15d20a7a73e3f\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/toggleStore.js\":\"fc0927a19377d20b\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/untilStopped.js\":\"6b2a4663a33acc07\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/userActivity.js\":\"58c38b10904e9ed2\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/viewTransition.js\":\"110732b430c3b0f7\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/viewport.js\":\"217e25ef822d6774\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/webLock.js\":\"ca1ffa05ce5c4c9b\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/workspaceRecovery.js\":\"c2932afc64ec9c92\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/workspaceSnapshotStore.js\":\"e35a19e59ebd1883\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-compiler-runtime.js\":\"547b37ac166bcd9c\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-client.js\":\"3d49e9eb569630b1\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-server-edge.js\":\"e7d95671eaccd802\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-server.js\":\"59b777c16428ba4c\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-static-edge.js\":\"c4f2c859a89592ed\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-static.js\":\"92f20f6334f0c5ea\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-test-utils.js\":\"40b7cb12512090c0\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom.js\":\"33ad2926c4895957\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-jsx-runtime.js\":\"efb1a5d926607b68\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react.js\":\"e669a8f64e3cc70d\",\"/knowledge-medium/pr-preview/pr-1965/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1965/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1965/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

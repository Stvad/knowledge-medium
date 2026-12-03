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
		buildId: "02778fa9432b-9d0bb768",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1965/\":\"593307254538f832\",\"/knowledge-medium/pr-preview/pr-1965/index.html\":\"593307254538f832\",\"/knowledge-medium/pr-preview/pr-1965/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1965/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1965/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1965/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1965/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1965/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1965/app.css\":\"aecd838431901431\",\"/knowledge-medium/pr-preview/pr-1965/assets/FacadeVFS-BksZFC-a.js\":\"57d2a6c2303ed102\",\"/knowledge-medium/pr-preview/pr-1965/assets/OPFSCoopSyncVFS-BYgkgBT5.js\":\"b8b9940cdbad68a4\",\"/knowledge-medium/pr-preview/pr-1965/assets/OPFSWriteAheadVFS-D1mTB5Jy.js\":\"5089b022bdc92c8a\",\"/knowledge-medium/pr-preview/pr-1965/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1965/assets/wa-sqlite-async-4gmnEMy9.js\":\"0ed00c114b4520b1\",\"/knowledge-medium/pr-preview/pr-1965/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1965/assets/wa-sqlite-xnStmid5.js\":\"a1f4d33c41d12042\",\"/knowledge-medium/pr-preview/pr-1965/assets/worker-DLeWyBw_.js\":\"5f99e720a5093411\",\"/knowledge-medium/pr-preview/pr-1965/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1965/chunks/app-2tidWPXW.js\":\"ee3e348a86025a12\",\"/knowledge-medium/pr-preview/pr-1965/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1965/index.js\":\"f1c7bd521b6344e9\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1965/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1965/assets/AccessHandlePoolVFS-C_9GpEBd.js\":\"4656d4e8890122b7\",\"/knowledge-medium/pr-preview/pr-1965/assets/IDBBatchAtomicVFS-eKuQzBog.js\":\"fad240cd88771574\",\"/knowledge-medium/pr-preview/pr-1965/assets/MemoryVFS-CXQ4Sfjn.js\":\"fa42b7400010788a\",\"/knowledge-medium/pr-preview/pr-1965/assets/SimpleOpfsFileSystem-CeJxIHGM.js\":\"87190ab19abaeaae\",\"/knowledge-medium/pr-preview/pr-1965/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1965/assets/mc-wa-sqlite-DAX58jys.js\":\"de189bf3c998b8fa\",\"/knowledge-medium/pr-preview/pr-1965/assets/mc-wa-sqlite-async-BFy9R9fn.js\":\"5b9a3cb5852a2cdc\",\"/knowledge-medium/pr-preview/pr-1965/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1965/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1965/chunks/AccessHandlePoolVFS-e9ga1oWL.js\":\"7b190111e4250998\",\"/knowledge-medium/pr-preview/pr-1965/chunks/FacadeVFS-CDrT44Yb.js\":\"26328258642b9e73\",\"/knowledge-medium/pr-preview/pr-1965/chunks/IDBBatchAtomicVFS-DWJq3rcg.js\":\"23146da31303c4cf\",\"/knowledge-medium/pr-preview/pr-1965/chunks/MemoryVFS-BCMLv3mK.js\":\"98fd34d0b1011a7d\",\"/knowledge-medium/pr-preview/pr-1965/chunks/OPFSCoopSyncVFS-B1Akng5L.js\":\"1f6c31edb4d08941\",\"/knowledge-medium/pr-preview/pr-1965/chunks/OPFSWriteAheadVFS-Us8D62Sq.js\":\"bc9a120c165ae781\",\"/knowledge-medium/pr-preview/pr-1965/chunks/Preview-Dr80FWGc.js\":\"2a6d6841df758065\",\"/knowledge-medium/pr-preview/pr-1965/chunks/SimpleOpfsFileSystem-BuHBSZCy.js\":\"9db94756b56de627\",\"/knowledge-medium/pr-preview/pr-1965/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1965/chunks/card-9WBOLz-g.js\":\"f1b32807cae53d7a\",\"/knowledge-medium/pr-preview/pr-1965/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1965/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1965/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1965/chunks/dist-D8LchOu1.js\":\"cab443a8c115ad1d\",\"/knowledge-medium/pr-preview/pr-1965/chunks/freezeExtensionImports-CvucHAjB.js\":\"6b7eee456a498380\",\"/knowledge-medium/pr-preview/pr-1965/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1965/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1965/chunks/mc-wa-sqlite-MVnNQ2JO.js\":\"981fdb67c02acc59\",\"/knowledge-medium/pr-preview/pr-1965/chunks/mc-wa-sqlite-async-BNpkoNB7.js\":\"761e9a4e8ed5246f\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-BrQWP8Xj.js\":\"2757d15be844d397\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-BtX3Ldna.js\":\"aefcbceb7e9578d8\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-CfbV-C3C.js\":\"742e644bc768c614\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-CjVn21gn.js\":\"04c0ef50b206c589\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-CkaxiNXM.js\":\"6b190fcf7a2f3f03\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-CrOT-8HC.js\":\"9cf7fa2cddde9ce0\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-CzHlR3pC.js\":\"20b91aa9293865f4\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-DQYfZGsx.js\":\"601f43769f160f71\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-dom-server-legacy.browser.production-BcM5EdeB.js\":\"b6aef2a0e2c8472a\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-dom-server.browser.production-2idIgM6p.js\":\"62b0d4bab8bcf8f3\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-dom-server.edge.production-BwhA4Hr6.js\":\"bbdad1bd238020b7\",\"/knowledge-medium/pr-preview/pr-1965/chunks/server.browser-D4DrK9v3.js\":\"8fd23cf602b640a4\",\"/knowledge-medium/pr-preview/pr-1965/chunks/textarea-BqDPTCa0.js\":\"62cf02337a5499aa\",\"/knowledge-medium/pr-preview/pr-1965/chunks/ui-DyXvxgm_.js\":\"a26377496ce55226\",\"/knowledge-medium/pr-preview/pr-1965/chunks/wa-sqlite-BlBQJsLn.js\":\"442d98ed3f095b55\",\"/knowledge-medium/pr-preview/pr-1965/chunks/wa-sqlite-async-uieluOSS.js\":\"c3dec70bc2930ad2\",\"/knowledge-medium/pr-preview/pr-1965/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1965/extension-utilities.css\":\"be3ad3b7890ad79c\",\"/knowledge-medium/pr-preview/pr-1965/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1965/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1965/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1965/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1965/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1965/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1965/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1965/src/App.js\":\"3ab529e79cbb4508\",\"/knowledge-medium/pr-preview/pr-1965/src/appUpdate.js\":\"c56d152d56433ded\",\"/knowledge-medium/pr-preview/pr-1965/src/appVersion.js\":\"bbad676722d3798b\",\"/knowledge-medium/pr-preview/pr-1965/src/bootstrap/initialLayout.js\":\"522b80d521b8d3ea\",\"/knowledge-medium/pr-preview/pr-1965/src/bootstrap/openWorkspaceData.js\":\"95de7e7e81fa3ae9\",\"/knowledge-medium/pr-preview/pr-1965/src/bootstrap/resolveWorkspace.js\":\"792eacd8421b4851\",\"/knowledge-medium/pr-preview/pr-1965/src/bootstrap/workspaceBootstrap.js\":\"eec9a3a69db6b511\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockComponent.js\":\"d1b7edb92ec8c3f4\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockCrumbs.js\":\"73faa6340d5ee813\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockEditor.js\":\"222bd69dc6ab0345\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockLoadingPlaceholder.js\":\"53cdcfd66f7a5d07\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockProperties.js\":\"836fb5746b09ee79\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockSearchPicker.js\":\"3728a7e99b663143\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ConfirmBulkDeleteDialog.js\":\"39ffd51286381478\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ConsentDialog.js\":\"c97c974f30b8bb89\",\"/knowledge-medium/pr-preview/pr-1965/src/components/DividerHandle.js\":\"6538844d45dcc85f\",\"/knowledge-medium/pr-preview/pr-1965/src/components/DraftEditor.js\":\"7826bcbcb1b612f5\",\"/knowledge-medium/pr-preview/pr-1965/src/components/GutterPill.js\":\"64e47fe0a0e77f14\",\"/knowledge-medium/pr-preview/pr-1965/src/components/Header.js\":\"be12e013113d5df2\",\"/knowledge-medium/pr-preview/pr-1965/src/components/LazyBlockComponent.js\":\"5efea0e6722b3c90\",\"/knowledge-medium/pr-preview/pr-1965/src/components/Login.js\":\"a4e7218b58a65623\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ZoomableSurface.js\":\"a69d1361b2532d91\",\"/knowledge-medium/pr-preview/pr-1965/src/components/editModeKeepalive.js\":\"36abed68f21e74f8\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyDisplay/PropertyDisplayScope.js\":\"89cef35db6a798c6\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"7fb90bd4a7acec7e\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/RefPropertyEditor.js\":\"07de481abd8a6578\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/RefTargetTypePicker.js\":\"be7d192cc0d98893\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/SelectPropertyEditor.js\":\"543ca5566e63e372\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/TypesPropertyEditor.js\":\"2053845cc2fc316b\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/defaults.js\":\"48e6393a77025e4e\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/kernelValuePresets.js\":\"76851f5a0e9601e4\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/selectablePresets.js\":\"002503196f580484\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/typesPropertyUi.js\":\"076b96668351af78\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/AddPropertyForm.js\":\"f89ac232d9b2dbd9\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/PropertyPicker.js\":\"1bf072b8a4b88528\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/PropertyRow.js\":\"d3635b28910483a0\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/Rows.js\":\"3518b8bf708c13e5\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/actions.js\":\"3607e8ebc26574b2\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/declarationOnly.js\":\"6b38a1bc9b6af801\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/layout.js\":\"f465695324176ec8\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/model.js\":\"0b85e77a1df8a07a\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/shapeUi.js\":\"30b29905bb6a6250\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/shapes.js\":\"ae914a2baf3f106c\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/usePropertyEditingActivation.js\":\"95d53bbd2acba70e\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/visibility.js\":\"3efacd813372b201\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanelSections.js\":\"c30354877838d553\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/BlockEmbed.js\":\"ba45dab7408d89dc\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/BlockLink.js\":\"810fff3e675352b9\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/BlockRef.js\":\"e1a334b3d06bda5b\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/CompactReferenceLink.js\":\"5bdab3076a5ac908\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/ReferenceLink.js\":\"51de7b0f15f03697\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/cycleGuard.js\":\"9504abc17dd197d9\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/cycleGuardContext.js\":\"9b04d2bc967739d2\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/linkInteraction.js\":\"be7e286c7467340c\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/referenceLayout.js\":\"95658941f1f7475e\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/useBlockRefAncestors.js\":\"e1703a0203911c1f\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/BlockGutter.js\":\"a9cf379a6a030efe\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/BlockInfoDialog.js\":\"a22a15f34bdbd482\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/BlockReadText.js\":\"3f851db29dd3fe02\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/BlockTypeBlockRenderer.js\":\"7523fe5a9b3fd8e2\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/BulletHoverCard.js\":\"2954719261d83819\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/CodeMirrorContentRenderer.js\":\"19f08ea48c1ac2d0\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"9e24e0a684b3abc9\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/ColumnResizeHandles.js\":\"a86146c1cb83cd65\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"7b3bdfcee8b2763d\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/DefaultBlockRenderer.js\":\"327daaaff91164e4\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/LayoutRenderer.js\":\"5072f85001bc0da8\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/MarkdownContentRenderer.js\":\"1a71f26aebcc297d\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/MissingDataRenderer.js\":\"ad9fc200fc2f0280\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/PanelRenderer.js\":\"855965d23ab3c1a6\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/PropertySchemaBlockRenderer.js\":\"1fcda718834746a3\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/TopLevelRenderer.js\":\"0f4f69c04af09506\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/blockGutterMode.js\":\"ee8df75dbf0659c5\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/blockTitleText.js\":\"7ec7a100104ce476\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/fieldCreationKeydown.js\":\"7e4f2a238b2a3fc9\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/layoutRootContext.js\":\"26f05c381c4a6dfc\",\"/knowledge-medium/pr-preview/pr-1965/src/components/typeChip/TypeChip.js\":\"e97cfc8fb1738a19\",\"/knowledge-medium/pr-preview/pr-1965/src/components/typeChip/chipStyle.js\":\"1fa5a4ccc67eac58\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/anchored-floating.js\":\"6c1789b7b5b2c750\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/button.js\":\"10bdcec184e1d495\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/card.js\":\"5e082c5984c0e8c1\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/checkbox.js\":\"9ea9be6e730c883b\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/collapsible.js\":\"85a61d0d60bb06e3\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/command.js\":\"61de6ed825311da2\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/context-menu.js\":\"8df90fd70304f61e\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/dialog.js\":\"24f49946fe37d621\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/dropdown-menu.js\":\"82f65ee04226b333\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/floating-listbox.js\":\"df6796f8c01214e4\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/index.js\":\"165706a1fe7e03f9\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/input.js\":\"004022727282a251\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/kbd.js\":\"b53061ab1fb80b32\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/label.js\":\"8de60df9a98a6fb6\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/textarea.js\":\"038fc7450c7c8d73\",\"/knowledge-medium/pr-preview/pr-1965/src/components/useEditModeYieldKeepalive.js\":\"ca88e3fa530bf0af\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/BootFallback.js\":\"03e1b378eed258e3\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/FocusedRowLazyMount.js\":\"4703757e59b3af86\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/LazyViewportMount.js\":\"39b4e82dc0e8f7c6\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/LocalDbCorruptionFallback.js\":\"8c82d60702acae0f\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/error.js\":\"7ae41c7ac8f06fbd\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/lazyMountRegistry.js\":\"8149a5e93f944f65\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/suspense.js\":\"3a7867dedded7f58\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/CreateWorkspaceDialog.js\":\"ca207b5e7bab145b\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/PendingInvitations.js\":\"e81878fe3bd23507\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/SyncProgress.js\":\"fa8563f0865e918f\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/UnlockProgress.js\":\"6a0784e082a39c11\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/WorkspaceKeyGate.js\":\"1b70d23608cff076\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/WorkspaceSettingsDialog.js\":\"e9bd588e0c80db44\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/WorkspaceSwitcher.js\":\"a3b691a29434de80\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/WorkspaceSyncGate.js\":\"17fee93f87f7372a\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/ConversionFlow.js\":\"3aa825e67911bfe5\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/ConversionFlowHost.js\":\"4627a1f592a361b7\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/EncryptionSection.js\":\"165fe6c1d4a25242\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/attachmentPrompts.js\":\"239ce40e91728612\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/bundleFolderPrompts.js\":\"2ef4803cb6b9d073\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/conversionFlowDeps.js\":\"7a53bb77a83db4e7\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/conversionFlowStore.js\":\"4c9d53ec019d5d65\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/flowUi.js\":\"acec17a7bf9e2043\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/useConversionRun.js\":\"2c02ef4b9659e473\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/keyUi.js\":\"a995b27fa842aeab\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/useCloseOnKeyLoss.js\":\"95c3ac48a3430d4b\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/useCloseOnServerE2ee.js\":\"e13dcf0c827d090a\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/workspaceUnlocked.js\":\"7ca0b93f57afcb6c\",\"/knowledge-medium/pr-preview/pr-1965/src/context/backgroundSubtree.js\":\"6470d93f1352268c\",\"/knowledge-medium/pr-preview/pr-1965/src/context/block.js\":\"b8f048b5d642c716\",\"/knowledge-medium/pr-preview/pr-1965/src/context/layoutWsContext.js\":\"e6eddb1ebba28942\",\"/knowledge-medium/pr-preview/pr-1965/src/context/propertyDisplay.js\":\"48d2cc59e6c54649\",\"/knowledge-medium/pr-preview/pr-1965/src/context/repo.js\":\"d1042b4f6931f080\",\"/knowledge-medium/pr-preview/pr-1965/src/data/aliasClaim.js\":\"2db87a282569f8be\",\"/knowledge-medium/pr-preview/pr-1965/src/data/aliasSeatNamespace.js\":\"919cd7a64877cc49\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/blockData.js\":\"fc854f79fd22725f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/blockType.js\":\"474f5dedebdfb50c\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/changeScope.js\":\"635f095dfbd13e14\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/codecs.js\":\"75a0242c0c574d8e\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/derivedData.js\":\"f3b61225bdf1fd09\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/errors.js\":\"6e8cda93be7abacd\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/events.js\":\"eb1ad3e13dd41517\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/handle.js\":\"c89677a237ebd306\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/index.js\":\"efd0fa018de101e0\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/mutator.js\":\"296a31b5d6d6c98c\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/processor.js\":\"5760b19898994b7a\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/propertySchema.js\":\"9044cc61bc4fa6d4\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/query.js\":\"ce156ab7e449a66f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/sameTxProcessor.js\":\"f5c178936da629fa\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/schema.js\":\"c89677a237ebd306\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/tx.js\":\"c89677a237ebd306\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/typedBlockQuery.js\":\"7ac9dcb99c7b65d0\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/user.js\":\"6f66cd4708517d7b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/valuePresetCore.js\":\"c9b820ec35a9e2e2\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/valuePresets.js\":\"f286e69c126662a7\",\"/knowledge-medium/pr-preview/pr-1965/src/data/attachmentCleanerIOVerb.js\":\"c80df1b31566d676\",\"/knowledge-medium/pr-preview/pr-1965/src/data/block.js\":\"b10a401d36b03630\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockCache.js\":\"152ff234ecef9c95\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockId.js\":\"98c8b45b9c7e0aae\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockLiveness.js\":\"30ca0980f5de76a5\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockMerge.js\":\"52fa08cbb2fd0d35\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockSchema.js\":\"175fd2abf41af4f7\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockTypeLookup.js\":\"45e901b64a4b3730\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockTypes.js\":\"1b3211f146b73ccf\",\"/knowledge-medium/pr-preview/pr-1965/src/data/childrenView.js\":\"650181112c7c72e6\",\"/knowledge-medium/pr-preview/pr-1965/src/data/clientContext.js\":\"d5f3364509abcc6a\",\"/knowledge-medium/pr-preview/pr-1965/src/data/dbFileSiblings.js\":\"29235fb1cecda6ef\",\"/knowledge-medium/pr-preview/pr-1965/src/data/definitionSeeds.js\":\"485aa108f52b8cc1\",\"/knowledge-medium/pr-preview/pr-1965/src/data/derivedIds.js\":\"10b1523be64db5f2\",\"/knowledge-medium/pr-preview/pr-1965/src/data/drawnSubtree.js\":\"8dab9dfc5c3b23ea\",\"/knowledge-medium/pr-preview/pr-1965/src/data/facetBridge.js\":\"cdd1c1cac30f5d29\",\"/knowledge-medium/pr-preview/pr-1965/src/data/facets.js\":\"5bf2f7ddea62bcd0\",\"/knowledge-medium/pr-preview/pr-1965/src/data/globalState.js\":\"3d158c08637ccd7f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/aliasClaimRederiveProcessor.js\":\"c3df3bf09bfd1dd8\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/ancestorBatch.js\":\"0bc08719952ddd86\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/blockTypeTypeifyProcessor.js\":\"726e1d9d7d3b032f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/clientSchema.js\":\"9d299c5252e67372\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/commitPipeline.js\":\"e63372b5e22b4bda\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/devAssertions.js\":\"5aa3c31d3c27392a\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/firstSync.js\":\"576cb51180bdfda5\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/freshInitialLoad.js\":\"f3b11d790eda5684\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/graphBackfillClaim.js\":\"530013841a508547\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/handleStore.js\":\"187ff1da9d91ea44\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/idleMarkerJobs.js\":\"5dc64236a63d7c28\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/initialDownload.js\":\"8c15b97d1074650e\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/initializeClientDatabase.js\":\"dca494752a7896e8\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/jsonCanonical.js\":\"f36202a330b4a4e8\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/kernelInvalidation.js\":\"629af47437b11fdd\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/kernelProcessors.js\":\"8fcea3178dbfd9ec\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/kernelQueries.js\":\"3a1bf5690f3b3d69\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/mergeTypeMembershipProcessor.js\":\"c0f4afb271f175dc\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/normalizeReferencesProcessor.js\":\"a173113a45ef1e46\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/poolInstrumentation.js\":\"1a17b7d7cd4fed74\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/processorRunner.js\":\"5b4a8de22cef1f13\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyCellBackfill.js\":\"e9cb09fc621a2fd8\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyChildMint.js\":\"6e954e09937215cb\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyChildrenProcessor.js\":\"e472461a02c4064a\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyDefinitionChangeProcessor.js\":\"4b4f7daef6d6dfc4\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyDefinitionSynthesis.js\":\"38692f2d907558f6\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyKeyScan.js\":\"99f51c5a71190a0e\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertySchemaResolution.js\":\"126265a0c6b37295\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyValueEdits.js\":\"871416964d22351b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/raiseProtocol.js\":\"b0043bf1331eddb8\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/readBatch.js\":\"11a8f1badf1384c9\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/readerCatchUp.js\":\"7a246dd6e3806c8a\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/refProjection.js\":\"43d1f38f3236c4eb\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/referenceTargetLookups.js\":\"3c8a86afc0d5dbc8\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/referenceTargetProcessor.js\":\"99e30ae44915e5b2\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/replayMerge.js\":\"638e800daa3eed55\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/sqlBinds.js\":\"eb77e13b23d94c92\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"15cf1049035a9b34\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/arrivalProcessors.js\":\"b686a510739a6bb0\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/invalidate.js\":\"cf0496ed61d393f0\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/materialize.js\":\"f28b67228ac27dcb\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/observer.js\":\"d1d206a64eb16ae4\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/reconcile.js\":\"37d5567901a226cf\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/timingMetrics.js\":\"c9d13f3df73a9875\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/treeQueries.js\":\"24933783dd8b2649\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/txEngine.js\":\"ce8c3018521f6997\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/txSnapshots.js\":\"0a9455890b405bbd\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/typedBlockQuery.js\":\"74e0ff68afb58fa4\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/undoManager.js\":\"695a99afe4ccc0ae\",\"/knowledge-medium/pr-preview/pr-1965/src/data/invalidation.js\":\"81ea582b2198a90f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/kernelDataExtension.js\":\"c51fc24f77fe8082\",\"/knowledge-medium/pr-preview/pr-1965/src/data/kernelPage.js\":\"c465c7e7b8d5acbf\",\"/knowledge-medium/pr-preview/pr-1965/src/data/kernelValuePresetCores.js\":\"8ebaec95ffea4edc\",\"/knowledge-medium/pr-preview/pr-1965/src/data/localDbCorruptionSignal.js\":\"add756626401edac\",\"/knowledge-medium/pr-preview/pr-1965/src/data/localDbStorage.js\":\"d2efbff8be0f2301\",\"/knowledge-medium/pr-preview/pr-1965/src/data/localDbVfs.js\":\"661796f7400c54e1\",\"/knowledge-medium/pr-preview/pr-1965/src/data/localSchema.js\":\"ff10a349b30e8e78\",\"/knowledge-medium/pr-preview/pr-1965/src/data/maintenance.js\":\"c00fe73bb7f775a0\",\"/knowledge-medium/pr-preview/pr-1965/src/data/mergeProperties.js\":\"a5b4ecf354239c1c\",\"/knowledge-medium/pr-preview/pr-1965/src/data/metricsConsoleHook.js\":\"3602f0fa0ead769a\",\"/knowledge-medium/pr-preview/pr-1965/src/data/migrationsPage.js\":\"37114ff3a990fb23\",\"/knowledge-medium/pr-preview/pr-1965/src/data/mutators.js\":\"3bbc9a2697359178\",\"/knowledge-medium/pr-preview/pr-1965/src/data/orderKey.js\":\"c850fdfaf346f8ed\",\"/knowledge-medium/pr-preview/pr-1965/src/data/orderKeyPlacement.js\":\"a5e6fe25f7d9095a\",\"/knowledge-medium/pr-preview/pr-1965/src/data/outlineSurface.js\":\"946048192cba7b1f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/pendingEditorContent.js\":\"ace150f66a286c8f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/pendingUploadsSql.js\":\"1f9a3221fc1ec870\",\"/knowledge-medium/pr-preview/pr-1965/src/data/pluginStateExtensions.js\":\"7d23ee1146bf0e06\",\"/knowledge-medium/pr-preview/pr-1965/src/data/powerSyncLogger.js\":\"94afca6dce012592\",\"/knowledge-medium/pr-preview/pr-1965/src/data/projectorRuntime.js\":\"d5c2d325aef24450\",\"/knowledge-medium/pr-preview/pr-1965/src/data/properties.js\":\"6c2e2292954c299e\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertiesPage.js\":\"cd727f64f70338bc\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyChildren.js\":\"849d753c5049aa05\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyDefinitionFanout.js\":\"a7e4d989b61f8fb1\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyDefinitionMetadata.js\":\"9bf88d94340b581f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyDefinitionRegistry.js\":\"fc1b9c592a0baa34\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyDisplayMode.js\":\"c38f55e3f330418f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyRowCreation.js\":\"1545567ac21b6028\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertySchemaCreation.js\":\"029a3ef2db28b5c3\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertySeeds.js\":\"01fbdebaba2d7b04\",\"/knowledge-medium/pr-preview/pr-1965/src/data/recentsPage.js\":\"603e52218e7e2cb0\",\"/knowledge-medium/pr-preview/pr-1965/src/data/refTargetComparableProperty.js\":\"e46c9713f6be3db0\",\"/knowledge-medium/pr-preview/pr-1965/src/data/referenceBlock.js\":\"32ace6967f5015b1\",\"/knowledge-medium/pr-preview/pr-1965/src/data/rejectedUploads.js\":\"e02a5f9d2051057f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/releasePowerSyncConnection.js\":\"a06e22ac55ccc2ec\",\"/knowledge-medium/pr-preview/pr-1965/src/data/repo.js\":\"d12d03c96accd6e4\",\"/knowledge-medium/pr-preview/pr-1965/src/data/repoProvider.js\":\"99a89ccb0d69419e\",\"/knowledge-medium/pr-preview/pr-1965/src/data/rowProperty.js\":\"c2c7017370165bbe\",\"/knowledge-medium/pr-preview/pr-1965/src/data/searchFilter.js\":\"9a2b8f9aae43216a\",\"/knowledge-medium/pr-preview/pr-1965/src/data/seedIdentityLedger.js\":\"741efd11c18c8c56\",\"/knowledge-medium/pr-preview/pr-1965/src/data/stateBlocks.js\":\"8857ac8ae27ed7e7\",\"/knowledge-medium/pr-preview/pr-1965/src/data/structuralEditPolicy.js\":\"df09e170a24ee9fc\",\"/knowledge-medium/pr-preview/pr-1965/src/data/structuralInsert.js\":\"fa84b925df6a27ef\",\"/knowledge-medium/pr-preview/pr-1965/src/data/subtreeDelete.js\":\"34354ad1f94a934b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/syncStreamLock.js\":\"556a78ec8fddbb05\",\"/knowledge-medium/pr-preview/pr-1965/src/data/syncedTableSqlRecognizer.js\":\"0b9354b6b518c03e\",\"/knowledge-medium/pr-preview/pr-1965/src/data/syncedTableWriteGuard.js\":\"a815663581265499\",\"/knowledge-medium/pr-preview/pr-1965/src/data/targets.js\":\"18c1150776b6704e\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeColors.js\":\"37e5d09102e3b487\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeDefinitionMetadata.js\":\"2968d77751d524dc\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeDefinitionRegistry.js\":\"ef8a92956e7d42dd\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeExtraction.js\":\"ed586fd79e8c0bf3\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeInitialValues.js\":\"96110a796586a7f4\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typePropertyGroups.js\":\"833e434b7212fcb8\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeSeeds.js\":\"32a65f1adfdb2606\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeTagger.js\":\"76b5ff8b8b967de8\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typedRecords.js\":\"6a49fa2003beeb9f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typesPage.js\":\"831762e803f29130\",\"/knowledge-medium/pr-preview/pr-1965/src/data/userPrefs.js\":\"bffd9f8cb85b70ef\",\"/knowledge-medium/pr-preview/pr-1965/src/data/userSchemasService.js\":\"4bd7aeab89d7cf40\",\"/knowledge-medium/pr-preview/pr-1965/src/data/userTypesService.js\":\"fc93720cad0474d7\",\"/knowledge-medium/pr-preview/pr-1965/src/data/valuePresetRegistry.js\":\"00e9ddf3a511bea9\",\"/knowledge-medium/pr-preview/pr-1965/src/data/visibleChildren.js\":\"4db50ed32fffb66c\",\"/knowledge-medium/pr-preview/pr-1965/src/data/workspaceConversion.js\":\"92b37a4264aef272\",\"/knowledge-medium/pr-preview/pr-1965/src/data/workspaceFirstSync.js\":\"1ba0d1205098dacf\",\"/knowledge-medium/pr-preview/pr-1965/src/data/workspaceIdNamespace.js\":\"e45b4dd19fce128d\",\"/knowledge-medium/pr-preview/pr-1965/src/data/workspaceSchema.js\":\"42ee8216f4f87d2f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/workspaces.js\":\"b5bbdee0fbc1c007\",\"/knowledge-medium/pr-preview/pr-1965/src/data/writeAheadLog.js\":\"6cfe877478927e31\",\"/knowledge-medium/pr-preview/pr-1965/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/BlockPasteShellDecorator.js\":\"d2991041ee39f59a\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/atTrigger.js\":\"2c654a19ccbdf96e\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/autocomplete.js\":\"393bdf597e0a3915\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/codeMirrorExtensions.js\":\"a517cded5a463472\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/contentFlush.js\":\"6aa2a2d1da0f8724\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/defaultInteractions.js\":\"43d62e0a15750e36\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/editSettleSignal.js\":\"4ed92e05b70daa4b\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/insertImage.js\":\"fb3fe18fd189cad3\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/referenceCompletionRange.js\":\"682884df74e89bec\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/referenceTargetTypes.js\":\"406f8e845e1c6cb7\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/syntaxContext.js\":\"dfde94d48e9ef201\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/triggerMatch.js\":\"6af5e02d7752a44a\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/AppRuntimeProvider.js\":\"429d6d7e04a6c55d\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/BlockFocusShellDecorator.js\":\"9a739ca01befc694\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/ExtensionRenderBoundary.js\":\"91feda55651dd764\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/PanelContentRecovery.js\":\"b5f3d09b779cf03f\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/apiCatalog.js\":\"e618ef4df15e4c6c\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/appRuntimeController.js\":\"82e7adb8119f992c\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/approveExtensionHere.js\":\"c9a4d4dc2ce44761\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/armedCutAppMount.js\":\"a02fae62b33ca5b5\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/batchableKeyedStore.js\":\"1a4f4f886eb7705a\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/blockInteraction.js\":\"866e5a95453c3b65\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/blockSelectionAction.js\":\"e9faca4ffcc7f6cf\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/buildApprovalRecord.js\":\"51abe6b0d8615aaa\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/compileExtensionModule.js\":\"0139ebbcd89caa62\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/compiledModuleCache.js\":\"ec72da7decd33ed8\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/confirmExtensionApproval.js\":\"f5f14b115dc53ba5\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/continuousGestures.js\":\"939340b028dbe165\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/core.js\":\"a89af57c2766a765\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/defaultRenderers.js\":\"6a84b31c4a822111\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/definitionFanoutAppMount.js\":\"70e63df9ac3d8350\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/dialogAppMount.js\":\"518949fb9e0dba71\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/dynamicExtensionSeeds.js\":\"373491b236ac69fa\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/dynamicExtensions.js\":\"5b5e9a75b58c2cf0\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/exampleExtensions.js\":\"0800b587b5f80f8d\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionApprovalStatus.js\":\"f7d03658e57d2159\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionImportPolicy.js\":\"bb37009d247b19c2\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionLoadErrorToast.js\":\"6fe1c3389c7242ef\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionLoadErrors.js\":\"86f173c22d676629\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionLookup.js\":\"1f3f76ab5a3c6df8\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionToggles.js\":\"daac75ff3abcd916\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionUtilitiesCss.js\":\"20afc90e35855711\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/kernelPageDeletionGuard.js\":\"dd65bf664580055b\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/liveRuntime.js\":\"b84e8396880c2d90\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/normalizeExtensionSource.js\":\"8e5a05e347f9f5aa\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/openExtensionsSettings.js\":\"01f073fbbe4e2c84\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/overridesCache.js\":\"221307e5e92c2197\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/pluginIds.js\":\"21cb630c4597da97\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/processorRejectionToast.js\":\"adf47abf4c551696\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/runtimeActions.js\":\"58e1114d6f60d348\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/runtimeContext.js\":\"8ae73fa1d51ed371\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/staticAppExtensions.js\":\"0b39f1da5ce468db\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/staticDataExtensions.js\":\"08354689a4948a67\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/toastAppMount.js\":\"0c651b9e814d7f94\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/transpileExtension.js\":\"c2d8140f48c4d905\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/useOverrides.js\":\"310c8f4a01a4ce52\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/useShortcutSurfaceActivations.js\":\"dc267cccc1d3e2dd\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/discoverToggleTree.js\":\"afce0ffbeef5bf1b\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/facet.js\":\"c84e664a3540901d\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/resolveAppRuntime.js\":\"a4cf16c48b7a65c8\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/runtimeEvents.js\":\"ae8b692307ccaab0\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/togglable.js\":\"c2a6fe6dcafa3974\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/variantFacet.js\":\"5741a9cbaabd0e3d\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/verbFacet.js\":\"a9f47d69d139175c\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/block.js\":\"26b25ddfba244d0f\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/focusedChild.js\":\"3a6d5f9ff51833c9\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/propertySchemas.js\":\"4d20c4dbdc0fdda9\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/typeRegistry.js\":\"c669497bad8eb9ae\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useAncestorCrumbs.js\":\"1d522c185fb051da\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useAutocompleteListbox.js\":\"f1296d1cdeb95f58\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useDebouncedSearch.js\":\"86ff380c3d2a23f1\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useDebouncedValue.js\":\"57e9dd218a3915d7\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useFacetValue.js\":\"dc75f1b22396dfc3\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useIsFocalRender.js\":\"d5d20da4680b2847\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useIsReadOnly.js\":\"a4b8eae456e48075\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useMaterializeBacklog.js\":\"02e1633bbb5eb1d2\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useMinuteClock.js\":\"21769bd3744beff7\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/usePanelLayoutProjection.js\":\"efc45a4ef56c6209\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/usePendingInvitations.js\":\"d516b91876db3fcb\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useRendererRegistry.js\":\"6a3258727d2bc976\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useRetainedFieldRows.js\":\"fed6bbcc389e7dfc\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useWorkspaces.js\":\"07f0c113532545f8\",\"/knowledge-medium/pr-preview/pr-1965/src/lib/utils.js\":\"8fa5a87851bfcff8\",\"/knowledge-medium/pr-preview/pr-1965/src/main.js\":\"538fec323ae493d2\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/MarkdownImage.js\":\"a3fe7d68fd9c9417\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/blockSeparators.js\":\"ed00e9762dd88336\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/context.js\":\"0e484e459b8a22c8\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/defaultMarkdownExtension.js\":\"45440156c9662c8b\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/extensions.js\":\"2294523a20aa1679\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/renderMarkdownHtml.js\":\"9044a110a2448509\",\"/knowledge-medium/pr-preview/pr-1965/src/minimal-editor.js\":\"c5b0bfe5148c2eb8\",\"/knowledge-medium/pr-preview/pr-1965/src/paste/armedCut.js\":\"fa3cf67b699856cf\",\"/knowledge-medium/pr-preview/pr-1965/src/paste/captureMediaVerb.js\":\"fbf978b5a0776ed7\",\"/knowledge-medium/pr-preview/pr-1965/src/paste/clipboard.js\":\"47780e6a314b9b51\",\"/knowledge-medium/pr-preview/pr-1965/src/paste/decision.js\":\"1a53f594a4c63113\",\"/knowledge-medium/pr-preview/pr-1965/src/paste/operations.js\":\"dc823b04dbbd62cb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/account-header/AccountHeaderItem.js\":\"416c97bb6fc221a6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/account-header/index.js\":\"f7d8e103da1f657f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"542e695700f98b1e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/askAgent.js\":\"812d9a99f73d1c31\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/askedStore.js\":\"2123acc17a2e9c81\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"f92afaf779493261\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/chipState.js\":\"fcd1c565d0a38865\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/dataExtension.js\":\"cc4b002f2674eab0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/index.js\":\"a68721293fbb01a4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"0a635e507a4a8f1a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/retryAgent.js\":\"4a00332228e57ee5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/schema.js\":\"2d35d82e21878fd9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/AgentTokensDialog.js\":\"0f6349c35a076ff1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/BridgePairingDialog.js\":\"467cc2bb063d6903\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/addMedia.js\":\"aa3a3aaa43101013\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/backlinks.js\":\"2eea9293533c3c79\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/block.js\":\"fee073d432b74528\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/context.js\":\"08a18cd930546031\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/displayIds.js\":\"4ee302ab960ad7c9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/index.js\":\"50612f5029f1d24d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/outline.js\":\"dad7c23345ab3a1e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/properties.js\":\"81b813daab1cc2da\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/refs.js\":\"d564ba6ef5ae7788\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"669daa4d9478258d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/search.js\":\"623264d62f20bbb6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/shared.js\":\"b88b93e179ddc53f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"272949e3cb4248bc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/text.js\":\"4818b1ca7695804b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentWrites.js\":\"1732fbedd7d30368\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/authoringCatalog.js\":\"2f1c635f1f61ce6a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/blockRefTargets.js\":\"ba5a6676aeaf3e18\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/bridge.js\":\"43d45c6c54d7a924\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/bridgeLoop.js\":\"23a9622747d80b1f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/changeHistory.js\":\"d4be58082dd9c20f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/commands.js\":\"fae3804c5f8ca750\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/commentsCommands.js\":\"526dafd3d02b2753\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/dataExtension.js\":\"f9bf4480518355d5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/dataModelGuide.js\":\"55dfefd30077ec09\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/dayPropertyInputs.js\":\"3a30f40e261ab904\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/describeRuntime.js\":\"249c3a5e2f28aef2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/extensionLint.js\":\"79f9b41b649bb9bc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/grainAudit.js\":\"1717a8739f3bc87d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/healthCommand.js\":\"e9fa33d4a097c62f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/index.js\":\"658bb96df88cacc8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/presetIdentity.js\":\"4eba32b3dc5170e4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"599ef45759facd6e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/readMedia.js\":\"2125717a518d1ae8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/schema.js\":\"50c0bc5a0d77094d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/serialization.js\":\"6ac66728ede0ae7a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/targets.js\":\"749f117766c53b53\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/tokens.js\":\"3f6967ad69895534\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/watchEvents.js\":\"79d11f1de5f5528b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/workspaceGuard.js\":\"22229778750869eb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/writeCommands.js\":\"37c27dcfe4e4c4ff\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/AliasCollisionToast.js\":\"01a036dbbebb1f87\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/DuplicateNameBanner.js\":\"09245b08d0ba9383\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/collisionMerge.js\":\"de25fa365efcfbad\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/dataExtension.js\":\"534a06c8cf28f374\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/index.js\":\"9f861a6399f572a6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/mergeCollisionAction.js\":\"d0a35115f9ead764\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/pageStyling.js\":\"18d5a8831d342463\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/rejectionToast.js\":\"2bdd2b3fe62ba1dd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/syncProcessor.js\":\"3217b9d1a40686c0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/actions.js\":\"32f2836ddc6d31ff\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/addComment.js\":\"c07f9017bda33905\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/anchor.js\":\"c989a71e94208765\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/anchorState.js\":\"73fefcd09527f00a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/commentCard.js\":\"c1b7f3489b00d34b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/commentLinks.js\":\"7a556e51997a6541\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/commentMoveActions.js\":\"0c33716d6efd5623\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/commentTargetPicker.js\":\"50cadb0ba5c904ef\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/confirmThreadDeletion.js\":\"b9c2b08bfe6852f1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/container.js\":\"7b384f2201431e38\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/dataExtension.js\":\"6988b42b276ae9bb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/deleteComment.js\":\"b80f460468c0c7d7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/highlights.js\":\"0bd8fe16cdaf711a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/index.js\":\"99ea162165b97f6a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/linkedCommentsPill.js\":\"92df855f7d272b7e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/margin.js\":\"47bf48b11e0a1890\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/marginAnchorLinks.js\":\"d7a7e9326ee190ff\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/marginSchema.js\":\"da03b3a9e992aab4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/newComment.js\":\"35612bdd6474a50f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/placement.js\":\"1a8949d7e5c830a8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/queries.js\":\"2ece2fbe3eefea5e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/quotePosition.js\":\"85e522e34d4f9a39\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/quotedIn.js\":\"0f7b6223b92e85b2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/quotedRange.js\":\"16e62b10590fbc4b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/rangeRefs.js\":\"185bca002dea9bcb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/readHighlights.js\":\"ba8ea36b251dfc93\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/readSelection.js\":\"191d0614febfbe67\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/readSelectionUi.js\":\"e697d7c5922378e1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/reanchor.js\":\"5ef3404732cd2dee\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/schema.js\":\"06e00513822e1e4e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/scope.js\":\"8667a4309f3e8d03\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/scopeThreads.js\":\"3b18132a4a83e8d2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/splitRetarget.js\":\"6be5244007e0c11f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/suggestionCard.js\":\"3425fe04087fa83c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/suggestions.js\":\"3146604bf2e7ec61\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/summaries.js\":\"910824b326c7461c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/summaryBatch.js\":\"e9a1a9324bb501c6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/surface.js\":\"db29ff77bc1b0d44\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/threadNavigation.js\":\"829ad2655253cfe9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/threads.js\":\"07f9eb446236b33a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/ui.js\":\"f6ca322dc7cc26c9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/uiStore.js\":\"46f3f0811949d5c3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/app-intents/appIntents.js\":\"d1c69595466adba4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/app-intents/confirmSharedContent.js\":\"f117d11008fa77ea\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/app-intents/index.js\":\"86ced4aa018e8948\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/app-update-prompt/index.js\":\"5001d4ee416331d5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/app-update-prompt/status.js\":\"0de9e7bbd7c49a03\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"fc4f66b535db4b20\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/MediaBlockRenderer.js\":\"775d816756d9a7c7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/MediaDownLaneReplicator.js\":\"fb35a98ffe3758f0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/MediaUploadReconciler.js\":\"7fabd1f3b9e52382\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/assetDownLane.js\":\"c902f45f1f6dbfda\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/assetResolver.js\":\"c61531a4bcabb5f9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/assetUpload.js\":\"2fca341a7711d848\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/attachmentCleanerIO.js\":\"58228cb8bf5bd214\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/supabaseAuditIO.js\":\"af77c30f4c61b0ff\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/blobStore.js\":\"738903fca17c09c5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/browserMedia.js\":\"6238fbde405100b5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/byteStore.js\":\"f9e2084989b54c69\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/cleanerIO.js\":\"54d08003d57bddc8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/cleanupAttachments.js\":\"1a1d62e472737d9f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/dataExtension.js\":\"85cdc564aec77fdf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/downLane.js\":\"9fa5186d4f845b13\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/index.js\":\"0b63b2f6d2b2b53e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/insertImageContribution.js\":\"9950aeb3248b2869\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/laneArming.js\":\"fa480295339c455e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/laneLock.js\":\"b82290718fb3505b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/mediaBlock.js\":\"29b09ee02497fec9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/mediaCapture.js\":\"d7c8c8649656729b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/mediaLanes.js\":\"61ca2769d3193f4d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/mediaViewers.js\":\"be9b6841cd91e6a5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/mediaViewersFacet.js\":\"d506e7842704725e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/pasteCapture.js\":\"7310efb017d9282c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/resolver.js\":\"f0df18cdb36f51e0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/retryUploadsAction.js\":\"8f8ad3644cad7c38\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/storagePaths.js\":\"ef5f288090248532\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/uploadDrain.js\":\"61aec7a8a7b0598d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/uploadLaneStatus.js\":\"5293e20a075de660\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/uploadReconcile.js\":\"6f6a0d12fa664e13\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/uploadRecovery.js\":\"d91ac39ffed08bb6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/uploadStore.js\":\"352018d5edca7d58\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/useAssetObjectUrl.js\":\"3282339c9803bb60\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"af8f5b2016e06d9c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks-view/BacklinksViewSection.js\":\"5b9fffbbd07ae0a5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks-view/facet.js\":\"78d98d97210836bd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks-view/index.js\":\"d15eddb5fe7ef303\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks-view/prop.js\":\"eba204f2e63d0771\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/BacklinkFilters.js\":\"26117c5a75aeedb6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"4923e931e779628d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/BlockEntry.js\":\"a781c9b433cf23a8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/LinkedReferences.js\":\"72abe4d7f2e2981b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"c214d215d47054f8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/dailyNoteDefaults.js\":\"07fdde62061e5fac\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/dataExtension.js\":\"c641688ea6af6f87\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/edgeExclusions.js\":\"8fb3bedb148afba3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/filterProperty.js\":\"d73600804c532e31\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/index.js\":\"a4972c7f53a5ae97\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"84eeca7b1443dbd6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/applies.js\":\"19427ca85a3af203\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/countQuery.js\":\"7287e4b62fcea30d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/expansionStore.js\":\"245036acb3122ced\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/index.js\":\"a3be53283bee988e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"ed71b478c2fb3b06\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/presentationInvalidation.js\":\"6cc14265b72933ea\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/propertyEditorOverride.js\":\"f8c616b66545d516\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/propertyFilter.js\":\"f545132f0c98c318\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/query.js\":\"55a4b65d345e0305\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/resolveFilter.js\":\"2321530002befdb7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/sourceBatch.js\":\"55da15ffefe7163d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/sources.js\":\"dd3289d041fa3dd8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/useBacklinks.js\":\"81cfc9b72885e24f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"6cb103c99ec49276\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/birthday/BirthdayCelebration.js\":\"7089ac764d0ad892\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/birthday/BirthdayOverlay.js\":\"c42a8653884e954a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/birthday/gate.js\":\"4e292f42816f9319\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/birthday/index.js\":\"65d3140a38501484\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/birthday/wolfTheme.js\":\"eec7278c79e9706c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-drag/BlockDragLayer.js\":\"aad93c3989a2ab02\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-drag/dragController.js\":\"2018404c5e743e77\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-drag/dropTarget.js\":\"e5ce5857f9ecd697\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-drag/index.js\":\"27f9d59e9d228958\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-drag/projection.js\":\"41f9dc8444311f61\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-info/BlockMetaCard.js\":\"29443279523c1515\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-info/index.js\":\"aa487954a893cbe6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/AddTagDialog.js\":\"79fda089563badd7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"365ebb1caf642bcb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/TagNameIssueHint.js\":\"c580916f6398059b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/addTagAction.js\":\"1d26f4a4e68ffb49\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/appendTag.js\":\"17da59c4efccaa22\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/config.js\":\"f1ca956c44a06620\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/dataExtension.js\":\"d107f9b3c727f0d4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/index.js\":\"0603f091794692e2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/propertyEditorOverride.js\":\"103b4e1acb2c93b5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/BreadcrumbList.js\":\"5b7505b3b1049dd1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"8d703a7531c86929\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/Breadcrumbs.js\":\"31f2c70c6d4ac8e3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"cc4d04094d277288\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"5dad0db7184f38a3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/index.js\":\"743469384d22348f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"527f2cc026aa4707\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/CharacterCountItem.js\":\"1dd0813592590b12\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/ProfilePropertyEditor.js\":\"85ab2ab457f868ab\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/actions.js\":\"f9084ee93ca6d111\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/blockType.js\":\"b2e3d28d1ef1bf9e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/charCount.js\":\"4658b2c39c56b76c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/dataExtension.js\":\"b3df942aecfaf41b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/index.js\":\"e82d4466d09fa2b3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/profiles.js\":\"2691c84cf1fe50f0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/properties.js\":\"c0e7dfd9153f593a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/subtree.js\":\"327abc52285e5881\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/textCounts.js\":\"15adb942a22bedc6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/colemak-keybindings/index.js\":\"d03d764907b5496b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/CommandPalette.js\":\"6bcb57e2b42c912f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/HeaderItem.js\":\"898439b006401b2f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/context.js\":\"c5e3041b1a542c0a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/index.js\":\"925e72f2600a7251\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/selection.js\":\"c4ed917cb81458f7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/toggleStore.js\":\"e4928043e2b71ac1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/useCommandPaletteActions.js\":\"69227af2bd39904a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/ContributorBadges.js\":\"47eb67895fdaa3b6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/ProfilePicture.js\":\"d6deacb96dbdd374\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/author.js\":\"736c18a82c1c36d5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/codeMirrorExtensions.js\":\"6c0bf23cb7aa8e21\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/dataExtension.js\":\"6228394f080aa101\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/index.js\":\"a270ada6b0b1bb9c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/mentionAutocomplete.js\":\"517226aa2ef0b238\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/processor.js\":\"fd4fe09bfd3c9498\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/profiles.js\":\"7c00e79dad7955f6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/queries.js\":\"b3f6f6c825acdc2e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/schema.js\":\"a36a3a6bb1a096d1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/useCommentAuthor.js\":\"67f30d9dbc8f05af\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"34846ebc716ea60c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/cursor-follows-scroll/followOrigin.js\":\"d2ab7a9106e6f285\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/cursor-follows-scroll/index.js\":\"84dad5a4fd774854\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"0546fb6ad4d6b274\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"35e842d5a90141e7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/CalendarGrid.js\":\"50cf82d8cf2ef3fb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DailyNotePicker.js\":\"376643a54f2476b2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"f7a915173dac40fa\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DateNavDecorator.js\":\"7e1d2800a799ac21\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DateScrubOverlay.js\":\"4b5a342fbe1a2294\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DayPropertyControl.js\":\"f5916d360d8508cc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DayValueReferenceControl.js\":\"cb6eef2a600e5090\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/HeaderItem.js\":\"408c7b3b2ba0a61a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/ReschedulePicker.js\":\"76a40d0d62358d6c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/SpreadDatesDialog.js\":\"3f1184860960359f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/actions.js\":\"aea4ec8f4afdb021\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/blockDateAdapter.js\":\"b59ccbaa15a6e516\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/calendar.js\":\"d401ccdf9bcf4825\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dailyNotes.js\":\"92a92a0795f297a0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dataExtension.js\":\"a888d1a20627fe3c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dateScrubActions.js\":\"72645a0068936f51\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dateScrubGesture.js\":\"48f4e0046f56874f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dateScrubGestureActions.js\":\"cfb485df35f548d4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dateScrubRecognizer.js\":\"3e68a395b451b82a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dayProperty.js\":\"bfd5927f939bae78\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"67cdc6d11976f6de\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/deletionGuard.js\":\"d40a965fb159efac\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dueQuery.js\":\"6624d65c88f6e9bf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/index.js\":\"89de22650426922f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/landing.js\":\"0ff422384af6d42f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/localSchema.js\":\"49f87d73e545a27b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/referenceDateAdapter.js\":\"ff2799ace7507271\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/rescheduleAction.js\":\"0e06e939773045a5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/schema.js\":\"4f0d760523aca773\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/spreadBlockDates.js\":\"1f6bc008a8b7132e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/spreadDatesAction.js\":\"6605bb0795aa39e8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/today.js\":\"a38de8eef177350d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"fa193a03fd8bc8e5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"f1f73609047d665d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/audit.js\":\"971d237397519f58\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/auditAction.js\":\"7388393bc50ed33a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/auditRanges.js\":\"e70b303bb27301b8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/diagnosticsSource.js\":\"2258ee31ff62c99f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/divergenceScan.js\":\"48cd0bebeffcd8b0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/index.js\":\"b1aff2d1ab793c28\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/propertyChildrenChecks.js\":\"6e6fc5b55d2010b3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/referencesMirror.js\":\"97edb82e2c7a80c8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/rowJson.js\":\"36a4673da4f06c08\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/schedule.js\":\"6e815a26fda4b6b7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/store.js\":\"b3dacb2993bfaa06\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-maintenance/action.js\":\"c668f71d47b0535c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-maintenance/index.js\":\"d9ffc2592e0739c6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-maintenance/plugin.js\":\"0e86397266fdc876\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"6f4656c852debd6a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/actions.js\":\"0ef503ebd91e28bd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/changeMarker.js\":\"e64951dffb3e293c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/diagnostics.js\":\"fcb6bb47a160f026\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/fileSystemAccess.js\":\"efb8210b66a93a04\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/filenames.js\":\"6ad6399cda71d00c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/index.js\":\"19ef695af0637f1e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/mirror.js\":\"79d11637728884a2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/runLock.js\":\"7d1ac71a7f20d784\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/runtimeHealth.js\":\"ddeddd2f918018fa\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/schedule.js\":\"fb39f96d7859c02b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/store.js\":\"28143162625fa95e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/default-themes/index.js\":\"a82b5c68b9c7ecdb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/default-themes/themes.js\":\"1e74dd7571b5764d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/diagnostics/facet.js\":\"43315442b7234758\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/diagnostics/useDiagnostics.js\":\"f13465afba6024c3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extension-prompts/dismissals.js\":\"750158f1475b9e0e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extension-prompts/index.js\":\"576ebd931335b419\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extension-prompts/status.js\":\"aa942a2804c15dc5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extension-prompts/store.js\":\"99c2be6b9bf30781\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"92c676ec1fb9d6a2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/ExtensionsSettings.js\":\"c9947b823f91f908\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/actions.js\":\"ecd0ffda1b1539f7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/config.js\":\"f42e1ae32afaf1a2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/dataExtension.js\":\"d5753baf117ef817\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/effect.js\":\"987b220483398569\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/index.js\":\"dbddcf998232af61\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/propertyEditorOverride.js\":\"d0533d0afe846d98\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/useToggleTree.js\":\"f7bdb2471712c2eb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extract-type/ExtractTypeDialog.js\":\"2ebfe740f52b3475\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"5a4ae5a86fee9580\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extract-type/PropertyShapePicker.js\":\"19cf63420aa7b928\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extract-type/action.js\":\"e0192472719e6793\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extract-type/index.js\":\"f03967b73f307fc2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/FindReplaceDialog.js\":\"e77422c1d085aab2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/HeaderItem.js\":\"05c19533c65b7daa\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/dataExtension.js\":\"2fbf7d90add22535\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/index.js\":\"5dd42106d338b2c5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/search.js\":\"41ec1bcd067e042f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/toggleStore.js\":\"f1ad7f64f990f0dd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/LocationPropertyEditor.js\":\"96c21d39b1af6e7f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/MapView.js\":\"adc626304531f481\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/blockTypes.js\":\"3324830723453a3e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/codeMirrorExtensions.js\":\"8f6632ea88059574\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/createOrFindPlace.js\":\"d3dbbb53f3623399\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/currentLocation.js\":\"85d72f9767921fd0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/dataExtension.js\":\"0f18fe5a134044ec\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/geoContentDecorator.js\":\"7b1ec438d481d454\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/googlePlacesClient.js\":\"047d2410305b074e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/index.js\":\"43d249a3bdaeeeeb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/locationsPage.js\":\"bbc5de75c8444f41\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/mapViewport.js\":\"97b18e459b121e8c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/pickCurrentLocation.js\":\"1d4ef3cd74953508\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/placeAutocomplete.js\":\"7bf6e1f5334c0c73\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/placeNameCollision.js\":\"380291437e445e36\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/properties.js\":\"096f187d16ae7d4f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/propertyEditorOverrides.js\":\"162801c5d5eb69d6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/query.js\":\"6c387c8df31d1310\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/usePlaceSearch.js\":\"907d29b2549305c1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"b0a77ce48baef3eb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"d61b08d1673fe8e2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"acbbc32d7fbb5242\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/config.js\":\"5c46f1a934186b91\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/dataExtension.js\":\"710762309aa6a0f1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/facet.js\":\"f4d63abd1823cc15\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/grouping.js\":\"652a34d3e75a4315\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/index.js\":\"becefdfe91c20c82\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"907e6ab37e71d9ad\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/query.js\":\"0021834baaf8d29b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/resolveConfig.js\":\"65b847e15874ab9d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"184917ca0065f489\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"df099f5c3ed7ba6b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/HtmlDocumentContent.js\":\"e49d5a7fa8b831ff\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/HtmlFrame.js\":\"b93e962ec122983b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/actions.js\":\"eb1fabd2a549bd24\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/blockType.js\":\"c7b352e1f81f4cc7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/confirmRunScripts.js\":\"8538aac654c7c531\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/dataExtension.js\":\"e0bfdff49587189e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/frameAnnotations.js\":\"3c4cc64c5d6fc439\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/frameDocument.js\":\"fb48715ad71c2cc3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/frameTheme.js\":\"0c5fe3f9ac342c74\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/index.js\":\"e000b5c4f17c9859\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/scriptConsent.js\":\"e0085b4af617be13\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/sourceMap.js\":\"5374f034457b83a1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/useDocumentScripts.js\":\"36772339aa1c7e42\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/index.js\":\"f148358fcc7dc268\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/record.js\":\"613d5e25918dd13f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/recordStore.js\":\"ea3e96f52e6211cc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/responsiveness.js\":\"8796f210826a20a7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/schedule.js\":\"1147bd8447e3c18f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/sessionContext.js\":\"20d5236515618478\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"b1498708e3a277ae\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"235db58bd6a58e51\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/actions.js\":\"b3663f2608b9b205\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/config.js\":\"cd51902f9d86dd8f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/dataExtension.js\":\"8876d1c950ba0e2b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/effect.js\":\"e535d590c1e8e198\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/index.js\":\"c321df334242206d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/keyCapture.js\":\"30b39a22f65d070d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/overrideStore.js\":\"7f7ae724049a3de8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"16a34e82ce5ca7f4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/HeaderItem.js\":\"891ed7eb0f854848\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/LeftSidebar.js\":\"c3bfcec900931b0f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/actions.js\":\"dadfc1661783e958\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/facet.js\":\"96783ab7553b3d2e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/index.js\":\"ec4b573188157381\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/shortcuts.js\":\"19f9646c7a961338\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/toggleStore.js\":\"a4d0d52db7c3647f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/merge-blocks/MergePicker.js\":\"5e419e791a0fde49\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/merge-blocks/index.js\":\"14c376cb86c82969\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/merge-blocks/mergeAction.js\":\"dad4381c745c1134\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/merge-blocks/strategy.js\":\"8d8641448bbd5a86\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-bottom-nav/Button.js\":\"b2d47e4439cc150c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"2a08d33d30098c1e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-bottom-nav/defaultItems.js\":\"140aa9cbbe4585e3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-bottom-nav/facet.js\":\"1e7ed65f624ab4ca\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-bottom-nav/index.js\":\"e4c7e07f18a86e23\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"0d9ace3e78c2e3d0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-keyboard-toolbar/actions.js\":\"5cdb75d44ac2c93e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"32ca0d1bca4f70f0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-keyboard-toolbar/facet.js\":\"57e09abb3ee52154\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-keyboard-toolbar/index.js\":\"b07f716b8307b340\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/MoveDestinationPicker.js\":\"201c60db6807cfe5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/blockSubtreeMembership.js\":\"3a9bd532f95f85a5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/contextMenuItem.js\":\"0a47f197958357eb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/index.js\":\"dfca7ed0fe78fd80\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/moveAction.js\":\"c363619fa5d2d3e0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/moveBlocks.js\":\"ecfcc2c6da2f44e0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/selectionAfterMove.js\":\"ebbc1e2e58a22115\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/TutorialBanner.js\":\"4813bd39a8ab002f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/action.js\":\"b918b830d0b32219\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/bannerDismissal.js\":\"2c78fe40f537609d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/documents/cheatSheet.js\":\"b9cc1b22fdc363e5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/index.js\":\"367ff87a5be9795c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/keys.js\":\"2a8a90dc3b6456c5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/landing.js\":\"3ffb7f099c1e2eb9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/outline.js\":\"c75c25233d07c6ed\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/seed.js\":\"e855b7c6b0b9cccd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/PerfTrendDialog.js\":\"62fdd98099e6e5af\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/analyze.js\":\"a31d031941b18eec\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/diagnosticsSource.js\":\"b2a60c2478be8120\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/index.js\":\"16ed48d5e44f129d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/load.js\":\"f82ef0e79341aded\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/monitorRun.js\":\"2d8a93729ef3d19c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/schedule.js\":\"d1b900ac60a20af7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/series.js\":\"076bdb55001aed56\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/store.js\":\"dc004f162c688deb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/trendAction.js\":\"5a4e1ad3a4b18e07\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/verdict.js\":\"e45ef99062f4c70f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/plain-outliner/clickToEditAction.js\":\"cfff3b9483a11934\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/plain-outliner/index.js\":\"9dd82e472335f147\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/plain-outliner/interactions.js\":\"ce7fbe2ddbd4103c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"17f795ce200171df\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/MigrationGate.js\":\"5fce4cf0706720f4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/MigrationGateDialog.js\":\"6c69dbff9104e0d8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/action.js\":\"fd91d8971199f71c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/index.js\":\"d00f2a7209c67118\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/localRunMessage.js\":\"1f38862260e5c8ed\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/plugin.js\":\"a85b0aa01307a578\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/progressReport.js\":\"d7e3a2287786c8ed\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/sweepProgress.js\":\"7305c113e3c5df41\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/FieldRowRenderer.js\":\"8d5d7e3c11eb8c2f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/ValueRowRenderer.js\":\"9ffd1ea9b94817fc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/actions.js\":\"779830c3b799e2ba\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/autocomplete.js\":\"0e6133537933d15e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/fieldRow.js\":\"7a61155ba83674f2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/index.js\":\"fe7c35451b9699b0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/referenceWarning.js\":\"200aa59d89f326a6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/valueAutocomplete.js\":\"1605fd94381aa7a3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/valueSchema.js\":\"d79d1456581e1e9c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/HeaderItem.js\":\"4d1a0d99d2126468\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/QuickFind.js\":\"96707d4e9a720a22\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/index.js\":\"2f03656394c718d6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/recents.js\":\"7e94fc28170b97e8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/resultItems.js\":\"77e50e1dbbe5cd00\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/selection.js\":\"d3a6bdf588ef5663\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/toggleStore.js\":\"9a30add81e96aa93\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/recents/HeaderItem.js\":\"41859545302840d5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/recents/RecentsPageBlockRenderer.js\":\"029a8aae773cca25\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/recents/grouping.js\":\"0194d5673f030338\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/recents/index.js\":\"005ca73efafabbb4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/recents/target.js\":\"4e11039d9a4517fd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/codeMirrorExtensions.js\":\"02f485a5ee7a2746\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/contentPrefill.js\":\"e2e0f67762f12fab\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/dataExtension.js\":\"cdbd2bc27bfea4ba\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/index.js\":\"e556e162386c2413\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"f2df7de2885d4b6e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/invalidation.js\":\"e14cb47183dab00b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/localSchema.js\":\"9616f184d3ff15ce\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/blockrefs/index.js\":\"d078e901a88a245b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"c21be1ae00dd5d02\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/index.js\":\"49580cb91bb113e0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/referenceNode.js\":\"489faae837db7247\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/remark-reference-occurrences.js\":\"c3b3e95731f3b277\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"fb17fa05f3680ada\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/wikilinks/index.js\":\"ebb64e598829e75e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"4f7a8e8eb308ce24\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"3cce793ec5a0ec60\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/mergeRetargetProcessor.js\":\"c98d3838240ea055\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/parseFence.js\":\"113fa21544caa2f3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/referenceParser.js\":\"44163cb8278dc1e5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/referenceProjection.js\":\"600d3ce3d368e3af\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/referencesProcessor.js\":\"8df0d4822407660f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/renameProcessor.js\":\"a1af772fbbbd930c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/spanReplacement.js\":\"f4e359797294ab4f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/rich-paste/htmlToOutline.js\":\"5f5c19afa99ce6c2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/rich-paste/index.js\":\"4d824c0398785652\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/rich-paste/normalizeClipboardDom.js\":\"8a3385b3a8c861f7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/rich-paste/pasteDecision.js\":\"efe9e407943cb086\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/action.js\":\"3066d43d7d0baa32\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/blockIds.js\":\"6259d6da6ff1fe5d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/content.js\":\"da3726afdd77bed8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/effect.js\":\"7758f026795a71df\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/ids.js\":\"36538ed9aa171908\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/import.js\":\"fba2478e49a54a26\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/index.js\":\"1d42dd828ad67f86\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/plan.js\":\"a4e6b3efb33cc261\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/plugin.js\":\"8ae528ac0bc61e57\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/promotion.js\":\"25b3630a59b20ee2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/properties.js\":\"170b5055ac1b46d6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/references.js\":\"698a63cc5107669a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/report.js\":\"f8e00ea6de379dbf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/roamMemo.js\":\"6d56ca62f7b9da17\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/runtime.js\":\"b90978833cc6b429\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/schemaReconciliation.js\":\"bab7afb7cc3becab\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/srsMarkers.js\":\"748188c98c84cb6b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/todo.js\":\"282f8b20cfc80af7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/typeCandidates.js\":\"02fed54f5438eb24\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/types.js\":\"c78de62547445ff6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/search-health/index.js\":\"74750187ccfd0930\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/search-health/store.js\":\"1d3332c296777832\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/HeaderItem.js\":\"a855eb5a3970fa7e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"870b55a5c2d71de2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/index.js\":\"1e9d6850fc21d4a5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/model.js\":\"501e5b9159ff7e22\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/toggleStore.js\":\"c3e2bff63ffd445b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/useKeyInspector.js\":\"11c6d52628f19ba7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"b359b1fd4fe9930d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/ShellDecorator.js\":\"eb40923a3b3882be\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/actions.js\":\"fdd08ccde5070622\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/exclusionsFacet.js\":\"86e33c7470634aa5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/index.js\":\"710b0decc1d4ab97\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/shell.js\":\"2855f939f28ebd20\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/surface.js\":\"abee409bc2389da1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/walker.js\":\"cdea826ec0caa01d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/RescheduleToast.js\":\"a7b4c6f8289821d1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/dataExtension.js\":\"5bd10d97ce687f0a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/index.js\":\"a9bddaf7d483acf2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/indicator.js\":\"5012914a2f50c8ee\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/moveSrsState.js\":\"1c903dcb8e4e2099\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"2c4a45a87a700b4d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/scheduler.js\":\"8fcdaa875fe7efaa\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/schema.js\":\"434a883ee6a5d800\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"4e45c16c788991fa\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/srsClipboard.js\":\"5689be514295eebf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"09176884fecc9a23\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/DailyNoteReviewHint.js\":\"d64dbb5a542b0f0e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/DeckPicker.js\":\"110c27437e80cdc1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/ReviewControls.js\":\"267c28713f2eb972\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/ReviewDeckRenderer.js\":\"bd0ecbc5bbde4764\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/ReviewSession.js\":\"d13822f26a3408c1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/actions.js\":\"48866d99b7d70eae\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/archive.js\":\"4e0d8704d922ca68\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/dataExtension.js\":\"9064703a459e37e1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/deck.js\":\"f01c66f01d7c7fed\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/dueQuery.js\":\"793d3fb63cf5faee\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/gradeDecision.js\":\"542c7d310c151ba3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/index.js\":\"e10bb722695f00d4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/keyHints.js\":\"554db18b8c7a671f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/reviewCardLayout.js\":\"3e3a2c63f13412d8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/reviewProgress.js\":\"21fdc4a37f8f3d6b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/schema.js\":\"f881985c44796c7c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/useDueCards.js\":\"c8b1faaa6de4830e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/startup-metrics/index.js\":\"9f587ad17088104a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/startup-metrics/record.js\":\"3a95e92955d10441\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/storage-persistence/index.js\":\"55d60619b7b6206b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/storage-persistence/persistenceStatus.js\":\"631311edac67dce0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/storage-persistence/requestAction.js\":\"47e03d8bbe5a42bc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/supertags/TypeChipsDecorator.js\":\"acab88ce197b8647\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/supertags/codeMirrorExtensions.js\":\"97f09dda9b45e95e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/supertags/index.js\":\"4b2845be488a51dc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/supertags/typeAutocomplete.js\":\"ce1c6189a91d0104\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"d0cfe85589aa4d52\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/actions.js\":\"7f5b3cdf0fe9c77d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/anchor.js\":\"ff1d4e1b08a945a5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/events.js\":\"c6f78e5817afda11\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/gestureActions.js\":\"60779b9c02351225\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/index.js\":\"437836179c5194db\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"5ebfb1f55402717d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/sync-metrics/collect.js\":\"9816983dda6365ff\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/sync-metrics/index.js\":\"4a34621ab69a67c9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/sync-metrics/record.js\":\"1af087cbda6d95a9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/RejectionDialog.js\":\"f816b1aadfcfb852\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/SystemStatusHeaderItem.js\":\"f8cd5e061db7c0ad\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/index.js\":\"2ec8fb6546f63ff3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/model.js\":\"1233c12fe3939d0c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/queueCounts.js\":\"89a551fb4cc3229a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/rejectedHelpers.js\":\"ac02c802b7eb0afc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/rematerializeAction.js\":\"f4169cb0944d25bd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/useHysteresis.js\":\"78a5e483fd16978d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/ColumnHeaders.js\":\"428ad5df77b88bce\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/QueryUi.js\":\"f214c06e32d3bcdf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/TableLayout.js\":\"abc886c29d42c3cb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/actions.js\":\"3aebc5e5a1e656bb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/cellEdits.js\":\"65a56822b0ecb2a8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/childrenViews.js\":\"747db01e2a204b12\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/columns.js\":\"8bdcf9e18634d35e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/controller.js\":\"f4cfb10d6d213986\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/convert.js\":\"3965f8262f4d9222\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/dataExtension.js\":\"57d29c309796aa3a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/index.js\":\"f1c6bb1d7fb33005\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/keys.js\":\"3087b31c39195dc1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/model.js\":\"df9e81f8846d73fa\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/QueryText.js\":\"d814b5387500cd37\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/backfill.js\":\"56da858677774de8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/completion.js\":\"b4c5e90edea4755d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/format.js\":\"269b6c86095564b4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/parse.js\":\"de93c3f980de0172\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/queryValue.js\":\"069cf57ccc43ef19\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/registrations.js\":\"e918158b767fad01\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/source.js\":\"06081ee81d27c0a9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/registry.js\":\"581cf629f26be065\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/rowGutter.js\":\"7c52ead91404da6c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/rowVerbs.js\":\"e1e44c0180f26199\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/schema.js\":\"24bb9af6eca0a841\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/sort.js\":\"3dceafa9e33c4ee5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/theme-toggle/effect.js\":\"9dc99625f4c347cf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/theme-toggle/index.js\":\"5dfbab3c6a7a1e0f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/theme-toggle/theme.js\":\"860d0440c0044776\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/todo/actions.js\":\"1910e4b7166790ca\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/todo/dataExtension.js\":\"5ba4aa3707f69edc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/todo/index.js\":\"fdd3f229d7ad1090\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/todo/schema.js\":\"4f597b6a663ee251\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/TouchSelectionLayer.js\":\"63f09f6335b97648\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/actions.js\":\"ee81b2c7ef97c44f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/defaultItems.js\":\"e2ba22878873aaa3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/facet.js\":\"a01b10578bd63b47\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/holdRecognizer.js\":\"618fd49fbab100ff\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/index.js\":\"b14b489e018249dd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/update-indicator/UpdateIndicator.js\":\"3a1fff536bcf3af4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/update-indicator/index.js\":\"50a6f48b48f7acca\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/update-indicator/loadTimes.js\":\"0609651a3e37cb85\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/VideoNotesRenderer.js\":\"44c9452be536d7ba\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/VideoPlayerRenderer.js\":\"a1d3071f9cff3819\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/VideoTimeStamp.js\":\"7ac97e05749af7b6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/actions.js\":\"d2c8144071cb681c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/index.js\":\"98a308449a986e8d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/markdown.js\":\"ece078984dad2dbf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/notes.js\":\"c8cf8ec722804672\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/registry.js\":\"a38f4b70e9a48382\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/remark-timestamps.js\":\"efbb68cf262c2fd7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/view.js\":\"bd58ffd7753cbd7b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-link-hints/LinkHints.js\":\"57e17d7bbb347278\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-link-hints/index.js\":\"3672078640658ac3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-link-hints/model.js\":\"1074ac4adcc91df5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-link-hints/settings.js\":\"9fddc76d53869f9f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-normal-mode/actions.js\":\"adb766170735fa1a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-normal-mode/index.js\":\"e2126ddb5e104c4e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-normal-mode/interactions.js\":\"a058d4bb4fc55626\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/workspace-header/index.js\":\"1b39940cad5a47f7\",\"/knowledge-medium/pr-preview/pr-1965/src/registerServiceWorker.js\":\"6b23b12dec9cfab8\",\"/knowledge-medium/pr-preview/pr-1965/src/requestPersistentStorage.js\":\"1ce84d997307bf57\",\"/knowledge-medium/pr-preview/pr-1965/src/services/authRequestDeadline.js\":\"935f9c1a5b7853fc\",\"/knowledge-medium/pr-preview/pr-1965/src/services/authStorage.js\":\"802336c5ccf3dc8e\",\"/knowledge-medium/pr-preview/pr-1965/src/services/powersync.js\":\"145aef23a29bd68f\",\"/knowledge-medium/pr-preview/pr-1965/src/services/supabase.js\":\"04adbc4e977663e1\",\"/knowledge-medium/pr-preview/pr-1965/src/services/uploadErrorClassifier.js\":\"99da09c79fc0c7f8\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/ActiveContexts.js\":\"76c57dc41055f608\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/HotkeyReconciler.js\":\"7cf89d2488a2a4e1\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/WipeLocalDataDialog.js\":\"8ddb6196f6c60c3a\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/actionDispatch.js\":\"c4f9c77088d9ef6f\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/actionKeyHints.js\":\"5af70f8f83225b30\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/actionRefItems.js\":\"58b29b9833c222c2\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/applyKeybindingOverrides.js\":\"d0c3dd1162cdfdaf\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/blockActions.js\":\"973eb45c6091ce9c\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/blockMergeGesture.js\":\"33e6dfdceb402d12\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/canonicalizeChord.js\":\"e16a068e81c99738\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/defaultContexts.js\":\"e6cda1779c1453b4\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/defaultShortcuts.js\":\"02aa1a263fcfef56\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/effectiveActions.js\":\"a51f3905ff7d639c\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/formatChord.js\":\"d012548a26055e6a\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/gestureAction.js\":\"db1bd18302a0ec71\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/gestureBinding.js\":\"ddf55fdb756aedf4\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/holdRegistry.js\":\"fec77ff8a44883b6\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/keybindingConflicts.js\":\"29c45477c8908307\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/keybindingOverrides.js\":\"85512f7c52fe2975\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/pointerAction.js\":\"caeb5361cdc3f1ba\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/resolve.js\":\"6b9963eb434c79ed\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/runAction.js\":\"730ac36e88ea0a97\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/sequenceMatcher.js\":\"cc4778976f2aa458\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/types.js\":\"7e1731ff6cd8be06\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/useActionContext.js\":\"ee1ac40342d5e88c\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/useActionDiscovery.js\":\"7ef862e3dc7407aa\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/utils.js\":\"196c1b4f52a996bf\",\"/knowledge-medium/pr-preview/pr-1965/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1965/src/sw/bootStore.js\":\"27295548c86b65dd\",\"/knowledge-medium/pr-preview/pr-1965/src/sw/previewDatabases.js\":\"a48fefd39d3e0282\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/byteTransform.js\":\"c4cab2233465731f\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/attachmentCleaner.js\":\"5d3011184bd6cc9f\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/attachmentParts.js\":\"303bade2938a5a54\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/bundleParts.js\":\"955485b711388d8c\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/bundleRecord.js\":\"83a02b6c29919775\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/manifest.js\":\"6c678a2eddcad4fa\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/takeBundle.js\":\"de63a23c49b8ff3d\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/verifyBundle.js\":\"37eee804f1de25c1\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/cleaningStage.js\":\"69ba4036b05845f1\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/conversionKey.js\":\"99bbb0a4dbea865f\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/conversionServer.js\":\"9c77fd6487e10217\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/flip.js\":\"00f529a1e24c3246\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/flipAttempts.js\":\"499c328123976803\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/pages.js\":\"b50cbd981831a892\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/preflight.js\":\"814fbe5c5cf335e3\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/reseal.js\":\"4b1d46343a6a7251\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/runConversion.js\":\"cb0274cc4ea95b5d\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/runLock.js\":\"2819422bb3d13974\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/sealing.js\":\"3e628bf2188821df\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/sealingStage.js\":\"2a5083daa8352874\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/stage.js\":\"b5c39b721b05ea7b\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/verifyReseal.js\":\"2f7a7edf4c77edcb\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/aad.js\":\"26d0aedae1c7eb41\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/aead.js\":\"aa31d957ce6dd9bc\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/base32.js\":\"3365a47edaf8f204\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/base64url.js\":\"e47a6d1636d0cd86\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/binaryEnvelope.js\":\"d9aac1e38259a030\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/byteAead.js\":\"4cff21a542cb46b4\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/canary.js\":\"d0f52d41f1860761\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/contentHash.js\":\"089e7b3bfd5ab0a4\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/contentKey.js\":\"56163c0009051054\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/derivedIdNamespace.js\":\"a4f55c50196a92d3\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/envelope.js\":\"193997e6491f088e\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/hex.js\":\"3a84861511b350e4\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/sha256Hex.js\":\"3fcd25e0a0d2fbd9\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/workspaceKey.js\":\"c7f7ce343b777cde\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/conversionState.js\":\"d7bba9816c2b952f\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/flows/createEncryptedWorkspace.js\":\"873d16776f490073\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/flows/pastedKey.js\":\"ac734f691df437e1\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"fe64cb5f07fdfc20\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/flows/upgradeWorkspacePin.js\":\"3ff9794f3cef6d5e\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/keyStore.js\":\"f3a27ebc5c91aba9\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/mintWorkspaceKey.js\":\"341a386c5672fd07\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/modePin.js\":\"8e0fede0dfc636fa\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/openWorkspaceKeys.js\":\"5bb21697a2dc56c4\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/resolveWorkspaceEntry.js\":\"f332c8ec584934dc\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/resolver.js\":\"fa2781afa2288ec0\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/workspaceAccess.js\":\"4a6950b4ac0e1ce5\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/transform.js\":\"2f1d30a91dd68222\",\"/knowledge-medium/pr-preview/pr-1965/src/themeBootDefaults.js\":\"1d5807b6d59136fa\",\"/knowledge-medium/pr-preview/pr-1965/src/types.js\":\"a0dceb9e3ca044a5\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/ClientLocalSettings.js\":\"4a4d33b6385258b1\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/abortableSleep.js\":\"6c8b32cb220311ac\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/array.js\":\"e717fd11589f441c\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/backlinkAutocomplete.js\":\"c5a61f76250e4916\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/blockCrumbs.js\":\"06dc06b7174f34ab\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/blockrefAutocomplete.js\":\"e061ddb5a02544ce\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/cadencedIdleJob.js\":\"33d30e402f9f0634\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/callbackSet.js\":\"e6b1b1c9b65bba94\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/clientId.js\":\"9ef3871835b69731\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/codemirror.js\":\"23ba006d3c6f2162\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/codemirrorCompletion.js\":\"0c5ed66d17a01989\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/copy.js\":\"a3216a3ba59b53b2\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/dailyPage.js\":\"c1693e345297ed9c\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/dbForensics.js\":\"80293aa763cd043c\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/dbForensicsHooks.js\":\"dd21733fe71f278c\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/deleteBlockThroughUi.js\":\"66cc8b210a8f6836\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/dialogs.js\":\"8dd9b3dcd276e2c4\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/dom.js\":\"07b856578875d903\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/downloadBlob.js\":\"c377da6b8eb4b7f8\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/drawnWalk.js\":\"1223051acf2c290b\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/exportSqliteDb.js\":\"1cba73c7499973d6\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/fileSystemAccess.js\":\"f1912802058d2c66\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/flipSlide.js\":\"f5715237660a134c\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/fnv1a.js\":\"1b9b493ca3d0fe95\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/formatBytes.js\":\"4b3a5c01f36deccf\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/fuzzyRank.js\":\"96a6f2e4072b4a3a\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/idbKeyedStore.js\":\"b69fdc4563d57218\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/idleCallbackPolyfill.js\":\"a15d5bb54b4ebac5\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/keyboardAwareScroll.js\":\"5533f8c9d279d578\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/keyboardViewport.js\":\"5cee91841b215a35\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/lastWorkspace.js\":\"2c7d2ec66eca33f7\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/layoutColumns.js\":\"d664c0eb05cde30d\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/layoutSessionDom.js\":\"c55083e9abed34d6\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/layoutSessionId.js\":\"7bbe7bcb8116f1d3\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/linkClickGestures.js\":\"325907c74ae4f575\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/linkTargetAutocomplete.js\":\"f3d8595a6430b670\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/localDbCorruption.js\":\"027a0bf9f6b9c37c\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/localDbRecovery.js\":\"2ca957dab3b7981f\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/markdownParser.js\":\"940f6a18b644fc0b\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/memoize.js\":\"7633e084d5a00351\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/nameFieldCommit.js\":\"7b3862b63c0b6cb7\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/nameList.js\":\"894daac555a94fa1\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/navigation.js\":\"af38986460ad85df\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/omnilinerNamespace.js\":\"0d37f46305bc65aa\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/opfsPageScan.js\":\"1ce1cf77d7f05f62\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelClearance.js\":\"175cb471c9ddeef8\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelHistory.js\":\"ae3dbc1fc202ddcf\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelLanes.js\":\"1f778ece3498b32c\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelLayoutProjection.js\":\"39d354624d65dbcf\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelScrollAnchor.js\":\"a53a2d0a71fe3c70\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelUrlFlags.js\":\"fba29916dfd90f6b\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/platform.js\":\"8eaa06123d08b3cd\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/pluralize.js\":\"28d0e340e4cb67d7\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/propertyCreation.js\":\"c4856602a766fa96\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/propertyNavigation.js\":\"eea0909e70f9122d\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/propertyValueContext.js\":\"074094f8a3ca0065\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/react.js\":\"62af6cb6540d3897\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/relativeDate.js\":\"88aff8f161c0df9a\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/relativeTime.js\":\"fb6db262a40cb0c6\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/renderScope.js\":\"f208f9fb7d8e3880\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/resolvedThenable.js\":\"de595a20b94bec14\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/routing.js\":\"2acc797d85556bb4\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/safeMode.js\":\"cfbce577143cbc00\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/scheduleIdle.js\":\"f315058b6c4f2fb3\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/screenWakeLock.js\":\"9e1688af72b565fe\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/selection.js\":\"71e85a0cc8d7bc30\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/softKeyboardGrab.js\":\"8e2796f6d2ba5f22\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/startupTimeline.js\":\"d9b637bc6e9cfc27\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/state.js\":\"d0ab51d261039ebe\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/string.js\":\"83d70f5e77d5e51b\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/surfaceZoom.js\":\"4b04166e63ca2efe\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/time.js\":\"fd948dffe7c5af38\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/toast.js\":\"7db303b0f10f2e3c\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/toggleStore.js\":\"0cb61930958fb473\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/untilStopped.js\":\"a31cb4d88057c1fe\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/userActivity.js\":\"3578819bc55ec56f\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/viewTransition.js\":\"f4426e1d694831ba\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/viewport.js\":\"a0040ff070ffcbc5\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/webLock.js\":\"9fa2c7d279d78b29\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/workspaceRecovery.js\":\"54ff7a03684f3dba\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/workspaceSnapshotStore.js\":\"ee30ddbd6207574f\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-compiler-runtime.js\":\"23abd74fa374619b\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-client.js\":\"911871b83d44247f\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-server-edge.js\":\"f26d3e988aafa38c\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-server.js\":\"de1e9c8bef88633a\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-static-edge.js\":\"d6614e20972f397a\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-static.js\":\"f6eaefbb56328b09\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-test-utils.js\":\"5a3de126f92bb69b\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom.js\":\"b2e46894f27fff7d\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-jsx-runtime.js\":\"5512557e98074b15\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react.js\":\"7aee7e1d7f468dd6\",\"/knowledge-medium/pr-preview/pr-1965/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1965/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1965/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

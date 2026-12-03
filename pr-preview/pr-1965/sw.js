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
		buildId: "c7598f9aa008-25003ac6",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1965/\":\"bb01016ee61ab90d\",\"/knowledge-medium/pr-preview/pr-1965/index.html\":\"bb01016ee61ab90d\",\"/knowledge-medium/pr-preview/pr-1965/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1965/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1965/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1965/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1965/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1965/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1965/app.css\":\"b453e2fe2b4d5e5c\",\"/knowledge-medium/pr-preview/pr-1965/assets/FacadeVFS-BksZFC-a.js\":\"57d2a6c2303ed102\",\"/knowledge-medium/pr-preview/pr-1965/assets/OPFSCoopSyncVFS-BYgkgBT5.js\":\"b8b9940cdbad68a4\",\"/knowledge-medium/pr-preview/pr-1965/assets/OPFSWriteAheadVFS-D1mTB5Jy.js\":\"5089b022bdc92c8a\",\"/knowledge-medium/pr-preview/pr-1965/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1965/assets/wa-sqlite-async-4gmnEMy9.js\":\"0ed00c114b4520b1\",\"/knowledge-medium/pr-preview/pr-1965/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1965/assets/wa-sqlite-xnStmid5.js\":\"a1f4d33c41d12042\",\"/knowledge-medium/pr-preview/pr-1965/assets/worker-DLeWyBw_.js\":\"5f99e720a5093411\",\"/knowledge-medium/pr-preview/pr-1965/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1965/chunks/app-DErZEDer.js\":\"43bb9029f0c44c7e\",\"/knowledge-medium/pr-preview/pr-1965/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1965/index.js\":\"5da1a94e9c474e1e\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1965/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1965/assets/AccessHandlePoolVFS-C_9GpEBd.js\":\"4656d4e8890122b7\",\"/knowledge-medium/pr-preview/pr-1965/assets/IDBBatchAtomicVFS-eKuQzBog.js\":\"fad240cd88771574\",\"/knowledge-medium/pr-preview/pr-1965/assets/MemoryVFS-CXQ4Sfjn.js\":\"fa42b7400010788a\",\"/knowledge-medium/pr-preview/pr-1965/assets/SimpleOpfsFileSystem-CeJxIHGM.js\":\"87190ab19abaeaae\",\"/knowledge-medium/pr-preview/pr-1965/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1965/assets/mc-wa-sqlite-DAX58jys.js\":\"de189bf3c998b8fa\",\"/knowledge-medium/pr-preview/pr-1965/assets/mc-wa-sqlite-async-BFy9R9fn.js\":\"5b9a3cb5852a2cdc\",\"/knowledge-medium/pr-preview/pr-1965/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1965/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1965/chunks/AccessHandlePoolVFS-CiLbY1u4.js\":\"d1c1fbcddca3ebd9\",\"/knowledge-medium/pr-preview/pr-1965/chunks/FacadeVFS-m7z-bNaL.js\":\"62208d937a01bb68\",\"/knowledge-medium/pr-preview/pr-1965/chunks/IDBBatchAtomicVFS-BJ4ni8ZT.js\":\"d2740ad7b553d31d\",\"/knowledge-medium/pr-preview/pr-1965/chunks/MemoryVFS-Sjb3Fr-d.js\":\"fb2b354f585ed429\",\"/knowledge-medium/pr-preview/pr-1965/chunks/OPFSCoopSyncVFS-xi3WMGhj.js\":\"7500dd3813899ff7\",\"/knowledge-medium/pr-preview/pr-1965/chunks/OPFSWriteAheadVFS-BxWRZXC5.js\":\"d6359c2e557615eb\",\"/knowledge-medium/pr-preview/pr-1965/chunks/Preview-DlfPaPif.js\":\"d45f9da39fecf37b\",\"/knowledge-medium/pr-preview/pr-1965/chunks/SimpleOpfsFileSystem-DVJs0TAI.js\":\"4ac802330e80fe70\",\"/knowledge-medium/pr-preview/pr-1965/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1965/chunks/card-BOzBCPuR.js\":\"3038b29be19510d9\",\"/knowledge-medium/pr-preview/pr-1965/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1965/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1965/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1965/chunks/dist-DQF1X43o.js\":\"fc25cd425b4bd607\",\"/knowledge-medium/pr-preview/pr-1965/chunks/freezeExtensionImports-D3yImavT.js\":\"3c4b50277f973be9\",\"/knowledge-medium/pr-preview/pr-1965/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1965/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1965/chunks/mc-wa-sqlite-MVnNQ2JO.js\":\"981fdb67c02acc59\",\"/knowledge-medium/pr-preview/pr-1965/chunks/mc-wa-sqlite-async-BNpkoNB7.js\":\"761e9a4e8ed5246f\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-BN4SwA53.js\":\"b164fc259ff424e0\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-CocDZfJN.js\":\"c3efc27a86ee2c23\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-DJ9nsMot.js\":\"bd7791c1c35ad776\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-Da_la02b.js\":\"357db32f9f7633d6\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-DeBM2x3u.js\":\"7216e5ae90803bdb\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-WIdb-pJY.js\":\"ac6d33922964b070\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-Ysb4QCYi.js\":\"f82caa764b320ed0\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-dom-server-legacy.browser.production-CsyWKSbl.js\":\"e1ee995ad77a7269\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-dom-server.browser.production-CuwAn2Pq.js\":\"7ca2eb7212157b92\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-dom-server.edge.production-DyRBiECG.js\":\"3b98a1eadb497a09\",\"/knowledge-medium/pr-preview/pr-1965/chunks/react-fCMGR1_d.js\":\"7b99b4f2ed804efb\",\"/knowledge-medium/pr-preview/pr-1965/chunks/server.browser-DYvv4zYg.js\":\"8662e25d280ea83b\",\"/knowledge-medium/pr-preview/pr-1965/chunks/textarea-DlV-Oy3V.js\":\"655a8c5aa1308f03\",\"/knowledge-medium/pr-preview/pr-1965/chunks/ui-C0icmVtR.js\":\"58c8988fffee40ff\",\"/knowledge-medium/pr-preview/pr-1965/chunks/wa-sqlite-BlBQJsLn.js\":\"442d98ed3f095b55\",\"/knowledge-medium/pr-preview/pr-1965/chunks/wa-sqlite-async-uieluOSS.js\":\"c3dec70bc2930ad2\",\"/knowledge-medium/pr-preview/pr-1965/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1965/extension-utilities.css\":\"be3ad3b7890ad79c\",\"/knowledge-medium/pr-preview/pr-1965/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1965/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1965/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1965/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1965/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1965/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1965/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1965/src/App.js\":\"7904def00fd7303c\",\"/knowledge-medium/pr-preview/pr-1965/src/appUpdate.js\":\"ffffe14b69b39fb9\",\"/knowledge-medium/pr-preview/pr-1965/src/appVersion.js\":\"7a3b045a1e916e97\",\"/knowledge-medium/pr-preview/pr-1965/src/bootstrap/initialLayout.js\":\"46f28e178df866de\",\"/knowledge-medium/pr-preview/pr-1965/src/bootstrap/openWorkspaceData.js\":\"7b572081ba009ec5\",\"/knowledge-medium/pr-preview/pr-1965/src/bootstrap/resolveWorkspace.js\":\"68026c955a354a24\",\"/knowledge-medium/pr-preview/pr-1965/src/bootstrap/workspaceBootstrap.js\":\"5a748cf11eb26c02\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockComponent.js\":\"19b43fde5aae011c\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockCrumbs.js\":\"9d3f14b5b9d52a0a\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockEditor.js\":\"47a468753b497fb7\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockLoadingPlaceholder.js\":\"7284befc091bbfec\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockProperties.js\":\"80b56c0d1cd56944\",\"/knowledge-medium/pr-preview/pr-1965/src/components/BlockSearchPicker.js\":\"7f49e0d41d20824c\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ConfirmBulkDeleteDialog.js\":\"cdfdb3dd3aad8c6c\",\"/knowledge-medium/pr-preview/pr-1965/src/components/DividerHandle.js\":\"78847de12649aa79\",\"/knowledge-medium/pr-preview/pr-1965/src/components/DraftEditor.js\":\"bf2201811dbf763c\",\"/knowledge-medium/pr-preview/pr-1965/src/components/GutterPill.js\":\"4ee1f777352be36b\",\"/knowledge-medium/pr-preview/pr-1965/src/components/Header.js\":\"7ffa4c239269752b\",\"/knowledge-medium/pr-preview/pr-1965/src/components/LazyBlockComponent.js\":\"321786e8a81d140e\",\"/knowledge-medium/pr-preview/pr-1965/src/components/Login.js\":\"ce44d7f433bef889\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ZoomableSurface.js\":\"b00870df19e36078\",\"/knowledge-medium/pr-preview/pr-1965/src/components/editModeKeepalive.js\":\"d1ef5813827109ea\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyDisplay/PropertyDisplayScope.js\":\"9cf975c67c99e8bc\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"623f1b54e2fec576\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/RefPropertyEditor.js\":\"71cbf23d18a50c55\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/RefTargetTypePicker.js\":\"ad0c8a4ac0683df7\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/SelectPropertyEditor.js\":\"124fdb94bd003b74\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/TypesPropertyEditor.js\":\"57381976abab66e8\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/defaults.js\":\"d1edb6e7ddc9113f\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/kernelValuePresets.js\":\"955ff6afea000e00\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/selectablePresets.js\":\"95874997e8c45f33\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyEditors/typesPropertyUi.js\":\"3e9e675e003b6650\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/AddPropertyForm.js\":\"6abfe2c4923a8ffe\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/PropertyPicker.js\":\"f96cfeb0f8f86e3e\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/PropertyRow.js\":\"157af2337e4f427b\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/Rows.js\":\"1f41b0a3ebb356e0\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/actions.js\":\"a0154024a9c9cfd5\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/declarationOnly.js\":\"38a90e39a27e9960\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/layout.js\":\"ad007e662b942c39\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/model.js\":\"164fd36d9a734731\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/shapeUi.js\":\"e9ef2391084d9389\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/shapes.js\":\"850c194c04847ceb\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/usePropertyEditingActivation.js\":\"64dd0f8da296715f\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanel/visibility.js\":\"33ff2c43760078af\",\"/knowledge-medium/pr-preview/pr-1965/src/components/propertyPanelSections.js\":\"447f2e19835a2b81\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/BlockEmbed.js\":\"d84aa614608bfd50\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/BlockLink.js\":\"b54b72544c9f5e32\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/BlockRef.js\":\"f1458d27416a33a5\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/CompactReferenceLink.js\":\"6cfd7cc00b141245\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/ReferenceLink.js\":\"59ab9eb2508e4d0a\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/cycleGuard.js\":\"03912454cf122741\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/cycleGuardContext.js\":\"1c032205191ebb21\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/linkInteraction.js\":\"e82e4f005ac39e99\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/referenceLayout.js\":\"fe034477eba9427d\",\"/knowledge-medium/pr-preview/pr-1965/src/components/references/useBlockRefAncestors.js\":\"73ad451bcc5706ce\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/BlockGutter.js\":\"51899e673fe257a1\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/BlockInfoDialog.js\":\"b960209a4eb2189e\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/BlockReadText.js\":\"00d228265635d44d\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/BlockTypeBlockRenderer.js\":\"efd759751aea52bb\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/BulletHoverCard.js\":\"f388f04ccad610f8\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/CodeMirrorContentRenderer.js\":\"24b8d8a13e56a4f1\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"3c23527dc5eb0883\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/ColumnResizeHandles.js\":\"4c1d23749e7898ec\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"e14c16c8fb62b7a0\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/DefaultBlockRenderer.js\":\"63723f4a4d8e4e67\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/LayoutRenderer.js\":\"f6a6ae823339cbcc\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/MarkdownContentRenderer.js\":\"d680db161d3cfc4f\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/MissingDataRenderer.js\":\"0133540b8de37ee2\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/PanelRenderer.js\":\"2630466100af8077\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/PropertySchemaBlockRenderer.js\":\"83770f77acec5068\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/TopLevelRenderer.js\":\"ef623c972081a328\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/blockGutterMode.js\":\"b432ef71795a43d0\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/blockTitleText.js\":\"8a5520a641cd4825\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/fieldCreationKeydown.js\":\"67ed31ead97bc736\",\"/knowledge-medium/pr-preview/pr-1965/src/components/renderer/layoutRootContext.js\":\"b21655200a6ef7c6\",\"/knowledge-medium/pr-preview/pr-1965/src/components/typeChip/TypeChip.js\":\"39a19156402ecbec\",\"/knowledge-medium/pr-preview/pr-1965/src/components/typeChip/chipStyle.js\":\"9a4a69f98d2a90ca\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/anchored-floating.js\":\"97c6196ced04af3a\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/button.js\":\"107796e51dc50f43\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/card.js\":\"8b3c43845d4d1a66\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/checkbox.js\":\"c7853cf10253b700\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/collapsible.js\":\"492a04ea9bd714c2\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/command.js\":\"0e049e4e242f4a53\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/context-menu.js\":\"d0152f66ffaad770\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/dialog.js\":\"1a4229648c9e17a4\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/dropdown-menu.js\":\"03607fd1c0d0a90d\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/floating-listbox.js\":\"8ce11618f0230c65\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/index.js\":\"07833db65728a596\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/input.js\":\"19bf605900c65696\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/kbd.js\":\"afeb11b5267668e3\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/label.js\":\"a4a9a64f7d8970b3\",\"/knowledge-medium/pr-preview/pr-1965/src/components/ui/textarea.js\":\"99084f70544a4ae0\",\"/knowledge-medium/pr-preview/pr-1965/src/components/useEditModeYieldKeepalive.js\":\"e307fb2b0dc99b88\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/BootFallback.js\":\"28ccce586150db1d\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/FocusedRowLazyMount.js\":\"9771264f318ef39b\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/LazyViewportMount.js\":\"b5657e78b7ca1aae\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/LocalDbCorruptionFallback.js\":\"6891c2f7d130ce06\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/error.js\":\"60b2791dedda9b61\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/lazyMountRegistry.js\":\"fc11191e16b8593d\",\"/knowledge-medium/pr-preview/pr-1965/src/components/util/suspense.js\":\"50b07669b1875694\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/CreateWorkspaceDialog.js\":\"82ec2678d6aa71e0\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/PendingInvitations.js\":\"9c32ca90a7d7e74f\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/SyncProgress.js\":\"c3669b484f8d572b\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/UnlockProgress.js\":\"e9e98ded3adb4fea\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/WorkspaceKeyGate.js\":\"d2639a21eb54c22e\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/WorkspaceSettingsDialog.js\":\"9ffee28e69e778e6\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/WorkspaceSwitcher.js\":\"4e313218f4c70289\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/WorkspaceSyncGate.js\":\"f683e62c9d212099\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/ConversionFlow.js\":\"acc2265c7d1804ee\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/ConversionFlowHost.js\":\"50ec16e3b7340e1a\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/EncryptionSection.js\":\"a5b321ee05d48270\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/attachmentPrompts.js\":\"c8fd6950726a7b14\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/bundleFolderPrompts.js\":\"70518f09b64442c9\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/conversionFlowDeps.js\":\"d61bedb6db96ad66\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/conversionFlowStore.js\":\"ecc9ab79cd96c570\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/flowUi.js\":\"d1295d4adde031d3\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/conversion/useConversionRun.js\":\"97f7694f078c0d43\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/keyUi.js\":\"03693e907e787ecb\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/useCloseOnKeyLoss.js\":\"7c94ba7fec95b29c\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/useCloseOnServerE2ee.js\":\"89bf80e78509ed2a\",\"/knowledge-medium/pr-preview/pr-1965/src/components/workspace/workspaceUnlocked.js\":\"afd520879a56aead\",\"/knowledge-medium/pr-preview/pr-1965/src/context/backgroundSubtree.js\":\"774232def6263467\",\"/knowledge-medium/pr-preview/pr-1965/src/context/block.js\":\"584ac26e3f60cb2b\",\"/knowledge-medium/pr-preview/pr-1965/src/context/layoutWsContext.js\":\"eed5d4195d4797de\",\"/knowledge-medium/pr-preview/pr-1965/src/context/propertyDisplay.js\":\"3f99adfa6f0108ad\",\"/knowledge-medium/pr-preview/pr-1965/src/context/repo.js\":\"1b363c91bacbf394\",\"/knowledge-medium/pr-preview/pr-1965/src/data/aliasClaim.js\":\"5bfbbc635a1e40e7\",\"/knowledge-medium/pr-preview/pr-1965/src/data/aliasSeatNamespace.js\":\"5e85544434f0b448\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/blockData.js\":\"41d9998d16fdbd20\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/blockType.js\":\"ca964a911644054b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/changeScope.js\":\"4cdfcd489d1edb62\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/codecs.js\":\"1fe571e8d8016fee\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/derivedData.js\":\"6e79ef3187b650ab\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/errors.js\":\"3128842102ea066a\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/events.js\":\"c6b12fb23ad064d5\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/handle.js\":\"5cb28370394fa75e\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/index.js\":\"5daab8f34539de7d\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/mutator.js\":\"aa6be3f34f12224c\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/processor.js\":\"31581e65c1155a3e\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/propertySchema.js\":\"fa932394159731df\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/query.js\":\"034e01efb8028b7a\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/sameTxProcessor.js\":\"c3bf370b25726418\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/schema.js\":\"5cb28370394fa75e\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/tx.js\":\"5cb28370394fa75e\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/typedBlockQuery.js\":\"d2cd8dd30a3cbb5d\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/user.js\":\"f25f968cae7850a9\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/valuePresetCore.js\":\"5fd4ce1193a8a48b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/api/valuePresets.js\":\"2adc60d693fb5621\",\"/knowledge-medium/pr-preview/pr-1965/src/data/attachmentCleanerIOVerb.js\":\"f811fccb337e0eee\",\"/knowledge-medium/pr-preview/pr-1965/src/data/block.js\":\"b637152072e6d5fa\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockCache.js\":\"bc291a17212f33a0\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockId.js\":\"71e5d4ad789fffba\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockLiveness.js\":\"be22def45c53e4b1\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockMerge.js\":\"e98ec7be464603a7\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockSchema.js\":\"815d9ba41e7690c6\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockTypeLookup.js\":\"2f59e4fb13a6a2c9\",\"/knowledge-medium/pr-preview/pr-1965/src/data/blockTypes.js\":\"f249623f6c6250d9\",\"/knowledge-medium/pr-preview/pr-1965/src/data/childrenView.js\":\"1fab13ed07bd63f9\",\"/knowledge-medium/pr-preview/pr-1965/src/data/clientContext.js\":\"74d5ce1233965801\",\"/knowledge-medium/pr-preview/pr-1965/src/data/dbFileSiblings.js\":\"8f421f0f1e9e3b87\",\"/knowledge-medium/pr-preview/pr-1965/src/data/definitionSeeds.js\":\"a8781c0437878504\",\"/knowledge-medium/pr-preview/pr-1965/src/data/derivedIds.js\":\"91d50ebb0bba58c7\",\"/knowledge-medium/pr-preview/pr-1965/src/data/drawnSubtree.js\":\"7e0f83b85dd1f4ef\",\"/knowledge-medium/pr-preview/pr-1965/src/data/facetBridge.js\":\"da1f37a6e799d566\",\"/knowledge-medium/pr-preview/pr-1965/src/data/facets.js\":\"cd0809e744050629\",\"/knowledge-medium/pr-preview/pr-1965/src/data/globalState.js\":\"b1fdddca9e4ac5bc\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/aliasClaimRederiveProcessor.js\":\"b198350d00f7f630\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/ancestorBatch.js\":\"7728b86493e07670\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/blockTypeTypeifyProcessor.js\":\"3d0985a6a41e66a6\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/clientSchema.js\":\"f96a40f5713a336f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/commitPipeline.js\":\"696c9c22c58cd2ab\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/devAssertions.js\":\"96849a1699c6311a\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/firstSync.js\":\"9b7e2e6ece104e17\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/freshInitialLoad.js\":\"38d2b41f0d415fa5\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/graphBackfillClaim.js\":\"3098994b08fed7bb\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/handleStore.js\":\"65ded104104586f6\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/idleMarkerJobs.js\":\"545586c2cb9fda57\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/initialDownload.js\":\"c5286dcdde149bdd\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/initializeClientDatabase.js\":\"c12bf7e9958593a1\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/jsonCanonical.js\":\"4f8eebf0989ecc03\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/kernelInvalidation.js\":\"a51a69e8435b1360\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/kernelProcessors.js\":\"fc8ccd332f634201\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/kernelQueries.js\":\"ee8675bb9250fb0a\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/mergeTypeMembershipProcessor.js\":\"e46887866aab9501\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/normalizeReferencesProcessor.js\":\"c10a8ed3b5f2f9ca\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/poolInstrumentation.js\":\"da31637c50aa495b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/processorRunner.js\":\"2f9925ed29457e19\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyCellBackfill.js\":\"f39b1e659e375b43\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyChildMint.js\":\"0ad0da6f07e045d8\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyChildrenProcessor.js\":\"8bc049f208e242f6\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyDefinitionChangeProcessor.js\":\"3769b567d42d9c81\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyDefinitionSynthesis.js\":\"4e6a93d381ad365c\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyKeyScan.js\":\"1d2b848edec09232\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertySchemaResolution.js\":\"13d2b2a6a79f7cdf\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/propertyValueEdits.js\":\"915416cfd475aca7\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/raiseProtocol.js\":\"5e4063c01a8bd481\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/readBatch.js\":\"5ae08d79c37a8fd5\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/readerCatchUp.js\":\"142f587ec234bceb\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/refProjection.js\":\"bb9af7f70c66f34b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/referenceTargetLookups.js\":\"4249c06c3384a8f7\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/referenceTargetProcessor.js\":\"0a1ab23c4acbc46e\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/replayMerge.js\":\"e537b9930f249b73\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/sqlBinds.js\":\"126b026cb847372f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"728bb5beae101a84\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/arrivalProcessors.js\":\"9b51f9cb4eeb170f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/invalidate.js\":\"5e201495fdec01dd\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/materialize.js\":\"9ea85287acdcd3a3\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/observer.js\":\"c18c03282c605e79\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/syncObserver/reconcile.js\":\"2a3095b7263f15e9\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/timingMetrics.js\":\"48cc3a68147ce40b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/treeQueries.js\":\"d845958ff09dda05\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/txEngine.js\":\"cddb47b1dab699ab\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/txSnapshots.js\":\"b9f29caf858f21f8\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/typedBlockQuery.js\":\"076b239fc60f13e2\",\"/knowledge-medium/pr-preview/pr-1965/src/data/internals/undoManager.js\":\"2e11161a2efc2db8\",\"/knowledge-medium/pr-preview/pr-1965/src/data/invalidation.js\":\"c86fe63169f122c4\",\"/knowledge-medium/pr-preview/pr-1965/src/data/kernelDataExtension.js\":\"41409a55b70792ad\",\"/knowledge-medium/pr-preview/pr-1965/src/data/kernelPage.js\":\"86df4abbd7fe8260\",\"/knowledge-medium/pr-preview/pr-1965/src/data/kernelValuePresetCores.js\":\"d5c5a719114cf532\",\"/knowledge-medium/pr-preview/pr-1965/src/data/localDbCorruptionSignal.js\":\"26b5fb24b8444c6a\",\"/knowledge-medium/pr-preview/pr-1965/src/data/localDbStorage.js\":\"6658a1dced92154d\",\"/knowledge-medium/pr-preview/pr-1965/src/data/localDbVfs.js\":\"7963b29ab9b1f3d8\",\"/knowledge-medium/pr-preview/pr-1965/src/data/localSchema.js\":\"fe97e7fb30d8a7ed\",\"/knowledge-medium/pr-preview/pr-1965/src/data/maintenance.js\":\"87a3407e5825851d\",\"/knowledge-medium/pr-preview/pr-1965/src/data/mergeProperties.js\":\"a7901bdbbb133886\",\"/knowledge-medium/pr-preview/pr-1965/src/data/metricsConsoleHook.js\":\"5954121de8bfd1e6\",\"/knowledge-medium/pr-preview/pr-1965/src/data/migrationsPage.js\":\"bd9bb5b46ae61df6\",\"/knowledge-medium/pr-preview/pr-1965/src/data/mutators.js\":\"6e7adea442dc6c32\",\"/knowledge-medium/pr-preview/pr-1965/src/data/orderKey.js\":\"fc346eeb7c7c6860\",\"/knowledge-medium/pr-preview/pr-1965/src/data/orderKeyPlacement.js\":\"6042f034d3c1b734\",\"/knowledge-medium/pr-preview/pr-1965/src/data/outlineSurface.js\":\"b34d3d8ae6c24596\",\"/knowledge-medium/pr-preview/pr-1965/src/data/pendingEditorContent.js\":\"24150812cc925eb9\",\"/knowledge-medium/pr-preview/pr-1965/src/data/pendingUploadsSql.js\":\"8a8087d9f818f758\",\"/knowledge-medium/pr-preview/pr-1965/src/data/pluginStateExtensions.js\":\"a1c815fcfaf5f2cf\",\"/knowledge-medium/pr-preview/pr-1965/src/data/powerSyncLogger.js\":\"4659b779209a6141\",\"/knowledge-medium/pr-preview/pr-1965/src/data/projectorRuntime.js\":\"c160facc7bdde549\",\"/knowledge-medium/pr-preview/pr-1965/src/data/properties.js\":\"088fbac86760e667\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertiesPage.js\":\"5b8da34e685e7956\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyChildren.js\":\"56174b125497c61c\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyDefinitionFanout.js\":\"ec8cfec05be915e8\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyDefinitionMetadata.js\":\"9c4530edc1c212f2\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyDefinitionRegistry.js\":\"aabab3f4c917f90d\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyDisplayMode.js\":\"da256ef26ad85cc3\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertyRowCreation.js\":\"07dcbe3152145a71\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertySchemaCreation.js\":\"2f8176f082cc0a62\",\"/knowledge-medium/pr-preview/pr-1965/src/data/propertySeeds.js\":\"2c908d1248bcb103\",\"/knowledge-medium/pr-preview/pr-1965/src/data/recentsPage.js\":\"049ac47db3491f39\",\"/knowledge-medium/pr-preview/pr-1965/src/data/refTargetComparableProperty.js\":\"559365552f54eeb0\",\"/knowledge-medium/pr-preview/pr-1965/src/data/referenceBlock.js\":\"91b6e99e80109a6f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/rejectedUploads.js\":\"9317c8400c645b9e\",\"/knowledge-medium/pr-preview/pr-1965/src/data/releasePowerSyncConnection.js\":\"6ae33eacb2ede73d\",\"/knowledge-medium/pr-preview/pr-1965/src/data/repo.js\":\"8adecd08d4b79465\",\"/knowledge-medium/pr-preview/pr-1965/src/data/repoProvider.js\":\"683686c3396e24b8\",\"/knowledge-medium/pr-preview/pr-1965/src/data/rowProperty.js\":\"eab0244d9d1759ae\",\"/knowledge-medium/pr-preview/pr-1965/src/data/searchFilter.js\":\"abca7dd53f1cee8e\",\"/knowledge-medium/pr-preview/pr-1965/src/data/seedIdentityLedger.js\":\"76f5b309526baf78\",\"/knowledge-medium/pr-preview/pr-1965/src/data/stateBlocks.js\":\"221fef1a26c36c68\",\"/knowledge-medium/pr-preview/pr-1965/src/data/structuralEditPolicy.js\":\"5da9e400ca9de530\",\"/knowledge-medium/pr-preview/pr-1965/src/data/structuralInsert.js\":\"f79e018711316df4\",\"/knowledge-medium/pr-preview/pr-1965/src/data/subtreeDelete.js\":\"9d9015f1634323dc\",\"/knowledge-medium/pr-preview/pr-1965/src/data/syncStreamLock.js\":\"cad4785aaf80d549\",\"/knowledge-medium/pr-preview/pr-1965/src/data/syncedTableSqlRecognizer.js\":\"812083694bbd87a4\",\"/knowledge-medium/pr-preview/pr-1965/src/data/syncedTableWriteGuard.js\":\"06b63250e746fd02\",\"/knowledge-medium/pr-preview/pr-1965/src/data/targets.js\":\"2a75ee07c30680d8\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeColors.js\":\"cffd55c9e1cf058d\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeDefinitionMetadata.js\":\"3ac8c043bc4a2d0a\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeDefinitionRegistry.js\":\"949153df214ec40b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeExtraction.js\":\"df6d12855a2a1ad4\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeInitialValues.js\":\"ea06b1db5fb99ca4\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typePropertyGroups.js\":\"729fc257f193e9c0\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeSeeds.js\":\"45d6e418b69b7854\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typeTagger.js\":\"34df5eec732b1a04\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typedRecords.js\":\"2828c4ac05f193f7\",\"/knowledge-medium/pr-preview/pr-1965/src/data/typesPage.js\":\"b8044831b57b0c1f\",\"/knowledge-medium/pr-preview/pr-1965/src/data/userPrefs.js\":\"7388762bd773a152\",\"/knowledge-medium/pr-preview/pr-1965/src/data/userSchemasService.js\":\"33f38178f6620c33\",\"/knowledge-medium/pr-preview/pr-1965/src/data/userTypesService.js\":\"d79f1b0e2eabaea2\",\"/knowledge-medium/pr-preview/pr-1965/src/data/valuePresetRegistry.js\":\"62da972fc94073a4\",\"/knowledge-medium/pr-preview/pr-1965/src/data/visibleChildren.js\":\"afa7677e24c07b8b\",\"/knowledge-medium/pr-preview/pr-1965/src/data/workspaceConversion.js\":\"58855e91beadc071\",\"/knowledge-medium/pr-preview/pr-1965/src/data/workspaceFirstSync.js\":\"dc944f9be1001eb5\",\"/knowledge-medium/pr-preview/pr-1965/src/data/workspaceIdNamespace.js\":\"14a2d9855d572e9e\",\"/knowledge-medium/pr-preview/pr-1965/src/data/workspaceSchema.js\":\"69412741df140720\",\"/knowledge-medium/pr-preview/pr-1965/src/data/workspaces.js\":\"4bfb800f4907e11a\",\"/knowledge-medium/pr-preview/pr-1965/src/data/writeAheadLog.js\":\"dfcc45fc6a77e723\",\"/knowledge-medium/pr-preview/pr-1965/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/BlockPasteShellDecorator.js\":\"2464709e6f701988\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/atTrigger.js\":\"2f6ba8eac1727770\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/autocomplete.js\":\"6ff515c27a708eb9\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/codeMirrorExtensions.js\":\"5d83a0d8e1e34c54\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/contentFlush.js\":\"6dc3396a7dd53fcf\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/defaultInteractions.js\":\"b7c0f274bcbbeaf8\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/editSettleSignal.js\":\"45dd909dd0ab660e\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/insertImage.js\":\"757d2d4fca2c0ea6\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/referenceCompletionRange.js\":\"942b813df23ad0f9\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/referenceTargetTypes.js\":\"ec702b0e0121dba8\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/syntaxContext.js\":\"03d1596c01845b3b\",\"/knowledge-medium/pr-preview/pr-1965/src/editor/triggerMatch.js\":\"0e8943b74ecd7d90\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/AppRuntimeProvider.js\":\"13d21c17ed179763\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/BlockFocusShellDecorator.js\":\"02202f05dfa53174\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/ExtensionRenderBoundary.js\":\"211619a0218bf5f6\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/PanelContentRecovery.js\":\"299de46ae80a1938\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/apiCatalog.js\":\"e5ed3883a2913151\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/appRuntimeController.js\":\"67cb0c6ff6ca36b8\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/approveExtensionHere.js\":\"f11eaa68e6be76d4\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/armedCutAppMount.js\":\"176b307c99a0ab6f\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/batchableKeyedStore.js\":\"2b140b0cb22a4ad8\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/blockInteraction.js\":\"6632bf907fdbaef8\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/blockSelectionAction.js\":\"98f16576f6fbefde\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/buildApprovalRecord.js\":\"9ff0875d203d22f3\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/compileExtensionModule.js\":\"dca0b7893f6a65ae\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/compiledModuleCache.js\":\"f31933d908f7d486\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/confirmExtensionApproval.js\":\"79d58e16b3bb0a66\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/continuousGestures.js\":\"135cb5901280e566\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/core.js\":\"6dd5435b8b7406e0\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/defaultRenderers.js\":\"204683c82b5e4976\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/definitionFanoutAppMount.js\":\"2b050a756c57a8ef\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/dialogAppMount.js\":\"28545e78df699ab8\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/dynamicExtensionSeeds.js\":\"71cc5220897899c1\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/dynamicExtensions.js\":\"67fcf3076155d43f\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/exampleExtensions.js\":\"7465fa98a80286d4\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionApprovalStatus.js\":\"9bd4a494ba9d1b57\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionImportPolicy.js\":\"18f6652757484440\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionLoadErrorToast.js\":\"f77692a7e0a90d8d\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionLoadErrors.js\":\"378a066a93264a4d\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionLookup.js\":\"2ab2c3cb3a3260b2\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionToggles.js\":\"8fb719ae331b04bc\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/extensionUtilitiesCss.js\":\"3d940dbc37a57114\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/kernelPageDeletionGuard.js\":\"bf1d4e645bd05685\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/liveRuntime.js\":\"d9b735d38fc138ec\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/normalizeExtensionSource.js\":\"be2f6be0cf4f1924\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/openExtensionsSettings.js\":\"4aed579dbd475e9e\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/overridesCache.js\":\"19fa74742a543b2f\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/pluginIds.js\":\"ee1c1dcab605f218\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/processorRejectionToast.js\":\"39a1190443c11195\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/runtimeActions.js\":\"aaab32a688099387\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/runtimeContext.js\":\"ea5080a60c16e6ae\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/staticAppExtensions.js\":\"0a58e2474a9e292c\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/staticDataExtensions.js\":\"96851c8fba598b69\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/toastAppMount.js\":\"835d521342237df2\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/transpileExtension.js\":\"7fd60e0bdbb01041\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/useOverrides.js\":\"a9159fa88ee9e5a3\",\"/knowledge-medium/pr-preview/pr-1965/src/extensions/useShortcutSurfaceActivations.js\":\"8ae5ccbfbcf5ce33\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/discoverToggleTree.js\":\"dc9fe1a0f5ba5b6b\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/facet.js\":\"55377da00cbf15f1\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/resolveAppRuntime.js\":\"c6f7867d386a3784\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/runtimeEvents.js\":\"5267ae771aa911a2\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/togglable.js\":\"5a288b8ba629f25b\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/variantFacet.js\":\"b9f3b03713d410bb\",\"/knowledge-medium/pr-preview/pr-1965/src/facets/verbFacet.js\":\"654674f0bd0f94a3\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/block.js\":\"fbf0ed692e8ee40a\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/focusedChild.js\":\"371da12a1983dbf9\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/propertySchemas.js\":\"243605fecaca7b1f\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/typeRegistry.js\":\"c6c63c0ab7f024ef\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useAncestorCrumbs.js\":\"b8da8ba656f4c2b0\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useArmedAfterDelay.js\":\"cd451bce2f88e041\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useAutocompleteListbox.js\":\"8169470a2f2f81bb\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useDebouncedSearch.js\":\"935a883dafc01ef0\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useDebouncedValue.js\":\"072a02eae13f1126\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useFacetValue.js\":\"5540429f231dc50f\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useIsFocalRender.js\":\"7abed73333fcf39e\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useIsReadOnly.js\":\"0934f3e6596ce986\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useMaterializeBacklog.js\":\"68dca10b1eee919c\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useMinuteClock.js\":\"6e24c5386612e1a0\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/usePanelLayoutProjection.js\":\"bd56da843a93c089\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/usePendingInvitations.js\":\"67002405393c70ef\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useRendererRegistry.js\":\"c07ffadae8864b09\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useRetainedFieldRows.js\":\"f2d4f555010017da\",\"/knowledge-medium/pr-preview/pr-1965/src/hooks/useWorkspaces.js\":\"7ebb33237556a0aa\",\"/knowledge-medium/pr-preview/pr-1965/src/lib/utils.js\":\"a84362d4a325cfab\",\"/knowledge-medium/pr-preview/pr-1965/src/main.js\":\"491e6083bd43117a\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/MarkdownImage.js\":\"c6140f75aadd9ade\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/blockSeparators.js\":\"8012bb2d910092e9\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/context.js\":\"87748b27c9b3301a\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/defaultMarkdownExtension.js\":\"141590dc78ba4276\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/extensions.js\":\"c003aae993f05163\",\"/knowledge-medium/pr-preview/pr-1965/src/markdown/renderMarkdownHtml.js\":\"7e7a7be271d27692\",\"/knowledge-medium/pr-preview/pr-1965/src/minimal-editor.js\":\"8588ab4760ca3afa\",\"/knowledge-medium/pr-preview/pr-1965/src/paste/armedCut.js\":\"b1681625a24ca689\",\"/knowledge-medium/pr-preview/pr-1965/src/paste/captureMediaVerb.js\":\"19ca16afe8d167c7\",\"/knowledge-medium/pr-preview/pr-1965/src/paste/clipboard.js\":\"696402193c7e365c\",\"/knowledge-medium/pr-preview/pr-1965/src/paste/decision.js\":\"9a1cf7100c3e52f5\",\"/knowledge-medium/pr-preview/pr-1965/src/paste/operations.js\":\"97a821a9582f6706\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/account-header/AccountHeaderItem.js\":\"5de20b0ba838ede7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/account-header/index.js\":\"6aff72ff2d9fc001\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"3cee86557f6d14b9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/askAgent.js\":\"80c3f46e28bb8f5c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/askedStore.js\":\"fbcfc67fe40f6c53\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"90f8df0c7b65e88f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/chipState.js\":\"c37b5772716e128d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/dataExtension.js\":\"4f2751c31e2e91e1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/index.js\":\"c3f1ebd8e44870b1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"046b5b063c617def\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/retryAgent.js\":\"040f578dab73421a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-dispatch-companion/schema.js\":\"7177b2222bb1aaff\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/AgentTokensDialog.js\":\"4397f799a8d9211f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/BridgePairingDialog.js\":\"c3ee658738983623\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/addMedia.js\":\"68ad3a25465bae4b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/backlinks.js\":\"6888965c5d52c8df\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/block.js\":\"9de549e4dc92d77e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/context.js\":\"a2b9aaffe40768fc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/displayIds.js\":\"367c1361a76b3911\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/index.js\":\"7081495a602fdec9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/outline.js\":\"a090b10a5253124f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/properties.js\":\"6f632bd2a7ac4d20\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/refs.js\":\"54e4d3976fccc6c7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"dbf65bd16f569b70\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/search.js\":\"a42b95a6654b036d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/shared.js\":\"7767ed66d5d3e522\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"092eec4726cc0e1c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentViews/text.js\":\"18e53827efea7597\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/agentWrites.js\":\"6c1943bd2caca1d8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/authoringCatalog.js\":\"dcf1a227b09d30dd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/blockRefTargets.js\":\"bc17fd6984b13244\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/bridge.js\":\"7a438961c36c2b02\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/bridgeLoop.js\":\"4f372ec163a470b4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/changeHistory.js\":\"5d8d54193f9e0899\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/commands.js\":\"401f0f561cc56b20\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/commentsCommands.js\":\"2f5fc5b3b6716e6f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/dataExtension.js\":\"73103df16d59c1e5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/dataModelGuide.js\":\"ab9d66a7a1af3301\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/dayPropertyInputs.js\":\"213640bc0cde77f0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/describeRuntime.js\":\"f200398301f759cc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/extensionLint.js\":\"70257ab081854a0d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/grainAudit.js\":\"04e0f08d44b8cf1b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/healthCommand.js\":\"38758eb495c3714e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/index.js\":\"8f5458d4a9938f13\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/presetIdentity.js\":\"0c61a63343f25795\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"ea7bbe38ddf05239\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/readMedia.js\":\"66f734e1ce300398\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/schema.js\":\"9c86924d2a1172c2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/serialization.js\":\"4b12ecaa44461529\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/targets.js\":\"0622c67116cb5b77\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/tokens.js\":\"4002d0415e1ee90f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/watchEvents.js\":\"436f3464e3791ab6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/workspaceGuard.js\":\"b65662045b36c87d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/agent-runtime/writeCommands.js\":\"290f15c95d80a4f6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/AliasCollisionToast.js\":\"e3cd2bcad0e16e8b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/DuplicateNameBanner.js\":\"035141f2355a3a73\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/collisionMerge.js\":\"28b7b12067b20484\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/dataExtension.js\":\"b7af1b3a357749c1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/index.js\":\"414a48df02b239fe\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/mergeCollisionAction.js\":\"a2d24ecfcbde6b2a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/pageStyling.js\":\"1bfc9933fcda6eea\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/rejectionToast.js\":\"77eda83f5757e7f2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/alias/syncProcessor.js\":\"c38531c37014c771\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/actions.js\":\"598be7acfec7992c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/addComment.js\":\"1908289dad5b59d7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/anchor.js\":\"176bedddd25915c7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/anchorState.js\":\"d920f17f90813f7f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/commentCard.js\":\"9f47f4c2288c780e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/commentLinks.js\":\"fe208923dde404af\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/commentMoveActions.js\":\"ec809c81cde59298\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/commentTargetPicker.js\":\"bf521eabfae2a865\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/confirmThreadDeletion.js\":\"63b92b449f7f123f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/container.js\":\"52700ccfae773609\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/dataExtension.js\":\"2f37462c06027d9b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/deleteComment.js\":\"1b4814b9dc69331c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/highlights.js\":\"4b869511c6763546\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/index.js\":\"518389adf893770a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/linkedCommentsPill.js\":\"719dbba3b70a7e81\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/margin.js\":\"bfbed1b931125101\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/marginAnchorLinks.js\":\"a6ad337bc58ef5c9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/marginSchema.js\":\"8eab5eb1dff4b0b9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/newComment.js\":\"a3697c5a765b940f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/placement.js\":\"fe8debcd5750bbb2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/queries.js\":\"30bfb40898031c9f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/quotePosition.js\":\"7f626658af4ad228\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/quotedIn.js\":\"514a209a3b96bf1e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/quotedRange.js\":\"7c30334f44a1d026\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/rangeRefs.js\":\"d8c147b93cae730f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/readHighlights.js\":\"05821567d0477cec\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/readSelection.js\":\"632e23d0bd31228d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/readSelectionUi.js\":\"c9b1053bdddab0be\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/reanchor.js\":\"8b97f0512fbacde1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/schema.js\":\"e6aac39ac38d186a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/scope.js\":\"d7b6963e02946732\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/scopeThreads.js\":\"8770693584807674\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/splitRetarget.js\":\"2ed1e214c4313fc6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/suggestionCard.js\":\"a1b01db3bde3b80a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/suggestions.js\":\"728eb10238e3635e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/summaries.js\":\"f8e217659d8cdf7e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/summaryBatch.js\":\"c2973ec74907e277\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/surface.js\":\"600b69db1f5d398f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/threadNavigation.js\":\"9cc0a314632e0d2c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/threads.js\":\"de3f1460e0001116\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/ui.js\":\"acd5ae162641e81e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/annotations/uiStore.js\":\"d9fae54093ff124f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/app-intents/appIntents.js\":\"fdcb523510a2926a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/app-intents/confirmSharedContent.js\":\"10bac33244478e3a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/app-intents/index.js\":\"803828b87b3fb6ec\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/app-update-prompt/index.js\":\"725bba1e02cdf118\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/app-update-prompt/status.js\":\"0f440ba4b1c83822\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"851d15ab08f807af\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/MediaBlockRenderer.js\":\"a1196ffd679d6720\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/MediaDownLaneReplicator.js\":\"5d26ebb6bc08733f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/MediaUploadReconciler.js\":\"bd631ca6b78a3dc6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/assetDownLane.js\":\"1f73e60b92185f93\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/assetResolver.js\":\"d9213ab97ee2f372\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/assetUpload.js\":\"7a075935cd4cb1ff\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/attachmentCleanerIO.js\":\"5c91d6d8890c8cbf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/supabaseAuditIO.js\":\"1b25fb9cf048b4e9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/blobStore.js\":\"887a948daa1afcf1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/browserMedia.js\":\"42f1a877facf1087\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/byteStore.js\":\"0253646bc9516996\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/cleanerIO.js\":\"71485376798f9d41\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/cleanupAttachments.js\":\"7662ad3e440fc6ff\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/dataExtension.js\":\"917f3d343d0d4e3f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/downLane.js\":\"fd5236c5a12f4da4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/index.js\":\"a777a0f4771b2cc1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/insertImageContribution.js\":\"3c56728afa53d3b2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/laneArming.js\":\"5f9a0205c6cc67e6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/laneLock.js\":\"5e4808d0aee61c8c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/mediaBlock.js\":\"d1f32de79f36cfa9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/mediaCapture.js\":\"82b5b14be51b1447\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/mediaLanes.js\":\"da505a34c01ef444\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/mediaViewers.js\":\"0e7bd1b01ab8a531\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/mediaViewersFacet.js\":\"410a989efaa3afb9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/pasteCapture.js\":\"04024236e1c23577\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/resolver.js\":\"43d5c9c60b6a23d2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/retryUploadsAction.js\":\"4c83918afc292b15\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/storagePaths.js\":\"7b685ba94f5c730a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/uploadDrain.js\":\"85f8a6742ef974d8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/uploadLaneStatus.js\":\"915edf09cc1948c8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/uploadReconcile.js\":\"2a6ee937b987e61c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/uploadRecovery.js\":\"c8dbb418b8cc65b6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/uploadStore.js\":\"3317a8e38a33e345\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/attachments/useAssetObjectUrl.js\":\"86c88c49a35e63fa\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"c346f5556bd1bbff\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks-view/BacklinksViewSection.js\":\"f15e05b345fb8891\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks-view/facet.js\":\"a9403fdf46a6c186\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks-view/index.js\":\"cfb6bb9c465e0f5b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks-view/prop.js\":\"b04cf5e6db70b776\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/BacklinkFilters.js\":\"ff4d1b8c2a9ad02d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"c77815a41c49faee\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/BlockEntry.js\":\"6198eb0975cea707\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/LinkedReferences.js\":\"2cd1a3a298fd1a64\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"3c386cb92bfcddc0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/dailyNoteDefaults.js\":\"a8d0dc41c642ef53\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/dataExtension.js\":\"1f84915cc1780b61\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/edgeExclusions.js\":\"e90e40ea9e4164f7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/filterProperty.js\":\"19d5dbd7079c071c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/index.js\":\"5a8fa214e5167aa0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"e8808ad0688141e0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/applies.js\":\"1c32288c7dd87f67\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/countQuery.js\":\"d0017ad300cf61a7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/expansionStore.js\":\"c8f831a8f794808c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/index.js\":\"9f3ca3b9233ce83e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"28acd6745077d0c5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/presentationInvalidation.js\":\"e104ae0369b1bea2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/propertyEditorOverride.js\":\"c8c86b8b5dc123c7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/propertyFilter.js\":\"98872fa4f6333554\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/query.js\":\"68f7b7789bf60695\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/resolveFilter.js\":\"c16e32017a340a5c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/sourceBatch.js\":\"ee7668da395a6063\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/sources.js\":\"917547f2d0ad8914\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/useBacklinks.js\":\"a121cd6d0b3eda5c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"355a6be09785db25\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/birthday/BirthdayCelebration.js\":\"a860908b810f9b22\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/birthday/BirthdayOverlay.js\":\"5d36c2f27520d9da\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/birthday/gate.js\":\"8bc9f3e52eeb0d48\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/birthday/index.js\":\"c2d36822c77f88dc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/birthday/wolfTheme.js\":\"a0ae24dd9c314134\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-drag/BlockDragLayer.js\":\"39021dea154d9c7b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-drag/dragController.js\":\"e3eb1e675629c079\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-drag/dropTarget.js\":\"4621bed8af7234fb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-drag/index.js\":\"3117ce2f8c9c17c8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-drag/projection.js\":\"67f74008f8491167\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-info/BlockMetaCard.js\":\"563a2fca37f55f3d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-info/index.js\":\"ced24518c4122eda\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/AddTagDialog.js\":\"ffe3c5b7e3591c32\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"bef66bbbc9076e38\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/TagNameIssueHint.js\":\"0f8f3d42cf2048bd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/addTagAction.js\":\"8edbbb1fc99ebf41\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/appendTag.js\":\"f12260e76ea0e2c3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/config.js\":\"b7390846af55d3e3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/dataExtension.js\":\"56a13481eb22f370\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/index.js\":\"58ae3c9314729831\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/block-tagging/propertyEditorOverride.js\":\"f2e800f3f660cda3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/BreadcrumbList.js\":\"f83dbe8a0e8aebf9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"f2cedaf7c2813936\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/Breadcrumbs.js\":\"0ab183169acf31fa\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"86b1dfecb0e131fb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"c8c9d620dcbf4b96\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/index.js\":\"62a0ade475bad09b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"4b5086dec867f230\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/CharacterCountItem.js\":\"4b1cef6c56b7e98a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/ProfilePropertyEditor.js\":\"624d1d10d157caa2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/actions.js\":\"2132d4e1f3171186\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/blockType.js\":\"7d91be6fb0b349af\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/charCount.js\":\"0559877f05c54808\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/dataExtension.js\":\"bf9c48c85a5f947e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/index.js\":\"f62e581dd3ce9d59\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/profiles.js\":\"8ab496e0e3561fcf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/properties.js\":\"cb4636a466b4655b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/subtree.js\":\"2ece55052af78d4f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/character-counter/textCounts.js\":\"10de866f3598b080\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/colemak-keybindings/index.js\":\"db77e65aaf23e73a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/CommandPalette.js\":\"08ed29d857a5d1f2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/HeaderItem.js\":\"35f00beab5736043\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/context.js\":\"389d49fcaf46db12\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/index.js\":\"585f2dda955e02d6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/selection.js\":\"affde2f5e72a576d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/toggleStore.js\":\"bb1b7a2b7d72d549\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/command-palette/useCommandPaletteActions.js\":\"f804d95a6e6f34ef\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/ContributorBadges.js\":\"ae917a6f393f1da0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/ProfilePicture.js\":\"5ae2eac9222f8661\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/author.js\":\"b781d8626aa4bc36\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/codeMirrorExtensions.js\":\"0f2def5879159380\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/dataExtension.js\":\"73cfaca22e83dae1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/index.js\":\"6b216d154783b7eb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/mentionAutocomplete.js\":\"9f54df966201ace4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/processor.js\":\"072fc03cb6810dfe\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/profiles.js\":\"fd036efcfcce96bf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/queries.js\":\"a398591b6c898ba1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/schema.js\":\"bc93df454e11f7a7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/contributors/useCommentAuthor.js\":\"7d907774d32d7ddf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"45fd8b9ecaf3c924\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/cursor-follows-scroll/followOrigin.js\":\"f578102ebbd9fa60\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/cursor-follows-scroll/index.js\":\"16f84c8eb510cf19\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"ae0687c4dd7b8086\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"8ae3dfadd1f71f5d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/CalendarGrid.js\":\"d122afc5cfdb179e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DailyNotePicker.js\":\"313cc49e0b364be4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"8441e1425942bfe3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DateNavDecorator.js\":\"4cd71d9abdd0803c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DateScrubOverlay.js\":\"fce6e40262d8e858\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DayPropertyControl.js\":\"f2be206f25cc187d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/DayValueReferenceControl.js\":\"9042245f2ea8cede\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/HeaderItem.js\":\"bcdfcd061d4a492a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/ReschedulePicker.js\":\"b71fc69d5f8cf248\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/SpreadDatesDialog.js\":\"36bb1022730c096b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/actions.js\":\"6f7ce4d3847723ae\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/blockDateAdapter.js\":\"edb1882bbd3c5628\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/calendar.js\":\"38a0a72a991ddced\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dailyNotes.js\":\"7043cf973e832f18\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dataExtension.js\":\"2a17245c75002223\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dateScrubActions.js\":\"df433e5bc970f8c5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dateScrubGesture.js\":\"1608a566cf04f814\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dateScrubGestureActions.js\":\"f003341dfacf0a9f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dateScrubRecognizer.js\":\"aedd85195090938b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dayProperty.js\":\"27f37a951da79340\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"ca2ade0e81dc3fb1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/deletionGuard.js\":\"a15cb953f881e835\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/dueQuery.js\":\"62c40a29cd187aa4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/index.js\":\"d12b6d3f60998ede\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/landing.js\":\"116d794fb978b42f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/localSchema.js\":\"6298d9928f5dbbff\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/referenceDateAdapter.js\":\"321109eca6481388\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/rescheduleAction.js\":\"d315a3dda6438efe\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/schema.js\":\"275434f4c7682561\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/spreadBlockDates.js\":\"63349e178a9222fb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/spreadDatesAction.js\":\"6d0a9a48b14dfa40\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/today.js\":\"93b461294b71c82c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"35b8ec84985a3a59\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"1536bb111d15a26b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/audit.js\":\"0d7bf72330897186\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/auditAction.js\":\"f409f6d150f9cf94\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/auditRanges.js\":\"c6b9ec3c4a586828\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/diagnosticsSource.js\":\"ebfc440011bbde56\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/divergenceScan.js\":\"ff13c9ec0a115beb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/index.js\":\"1790738961f90db5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/propertyChildrenChecks.js\":\"a34b3b712a411b2a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/referencesMirror.js\":\"ebb161d9dc970119\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/rowJson.js\":\"0deaf14143cd202c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/schedule.js\":\"fc897276e8e0dd31\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/data-integrity/store.js\":\"fbc39960854303eb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-maintenance/action.js\":\"19611ade939e27a4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-maintenance/index.js\":\"f9d4249898f325da\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-maintenance/plugin.js\":\"61c5bfa6d64ce9c5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"64e702a2a88b5b0b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/actions.js\":\"63b130ab2f5fda16\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/changeMarker.js\":\"276706c147720641\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/diagnostics.js\":\"c5b261b1ff961b82\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/fileSystemAccess.js\":\"004920b03a60989d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/filenames.js\":\"c3d49161e5c1ad3b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/index.js\":\"7fc85505f4fd4795\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/mirror.js\":\"6086d34e6ee20b3a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/runLock.js\":\"d82367d8a343d0b0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/runtimeHealth.js\":\"2bb9f3634f1e90d0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/schedule.js\":\"6405f66cca643b7f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/db-mirror/store.js\":\"2571f64852dc2296\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/default-themes/index.js\":\"57a3bc27f53d3c13\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/default-themes/themes.js\":\"f886c002bf73886a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/diagnostics/facet.js\":\"e2d7420d4c3c9c26\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/diagnostics/useDiagnostics.js\":\"d2808ca186a202ef\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extension-prompts/dismissals.js\":\"8e57a189cd5b4a51\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extension-prompts/index.js\":\"15bc1ccfd42e58fd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extension-prompts/status.js\":\"a60922976e9df2d0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extension-prompts/store.js\":\"a3a766204548a75c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"936ebb353cc99064\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/ExtensionsSettings.js\":\"eea969efd7b61e81\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/actions.js\":\"c3e438466adb9130\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/config.js\":\"9a87b9818075214b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/dataExtension.js\":\"97fb85cf8fa7606f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/effect.js\":\"75b5a480fc2245b1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/index.js\":\"c3e58ea2a3c3fa8c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/propertyEditorOverride.js\":\"4a7acae54472e1c4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extensions-settings/useToggleTree.js\":\"8fcd4252030471cc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extract-type/ExtractTypeDialog.js\":\"f368a4c4556c274a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"021dac052f7b8795\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extract-type/PropertyShapePicker.js\":\"e7019bb7f4fd8ad7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extract-type/action.js\":\"38edaf6a052394fc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/extract-type/index.js\":\"6b38636aa88b1cc1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/FindReplaceDialog.js\":\"d3a4db5b035dd8fc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/HeaderItem.js\":\"9689557a2600ce8c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/dataExtension.js\":\"09f7df13f6d51dfa\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/index.js\":\"e49303220f75a550\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/search.js\":\"b7ddde0dfdaa74cd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/toggleStore.js\":\"ac703325b3964e18\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/LocationPropertyEditor.js\":\"b3b2bdd8536756a5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/MapView.js\":\"0729a4b6f93a8670\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/blockTypes.js\":\"bc29e53d5cb1ff48\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/codeMirrorExtensions.js\":\"6567a2d0e5a6896c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/createOrFindPlace.js\":\"4f15c50409750efe\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/currentLocation.js\":\"ae0cb48d9e63f3a0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/dataExtension.js\":\"7ef41ee557677697\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/geoContentDecorator.js\":\"2e8e0d77b8f4efd2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/googlePlacesClient.js\":\"16621fb2e13ddce3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/index.js\":\"d89547fbe73bf14a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/locationsPage.js\":\"fca20eb073eed749\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/mapViewport.js\":\"d3bcc656ced25681\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/pickCurrentLocation.js\":\"2569a2ef37a36387\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/placeAutocomplete.js\":\"e53b18be6cbdb6dd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/placeNameCollision.js\":\"fd45d3793cbe3007\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/properties.js\":\"f9578229afdae0ee\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/propertyEditorOverrides.js\":\"cb7f19995953e8ab\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/query.js\":\"98efad4156298f7e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/geo/usePlaceSearch.js\":\"a193b6140a46d543\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"e32acd78439699b0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"798c44f10f384da7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"5368fc8fe4002e73\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/config.js\":\"b3d0f71475a87abc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/dataExtension.js\":\"3ce1bec5fbec3031\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/facet.js\":\"80e74eacb9250498\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/grouping.js\":\"2d7b64f1587fef57\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/index.js\":\"abfbd423e2f36506\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"4e49bffc65615a61\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/query.js\":\"6ea334a665f94e28\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/resolveConfig.js\":\"35199bb0e7d3b75f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"1cf4debfd11627bf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"8896961c7df1065d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/HtmlDocumentContent.js\":\"2fd8c252d24be5e9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/HtmlFrame.js\":\"8f74009f60dcfea2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/actions.js\":\"20c6538b6ae8d5ef\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/blockType.js\":\"c48d98b5041d3c56\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/confirmRunScripts.js\":\"9e7fcd339c80976a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/dataExtension.js\":\"93db42c067f5c407\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/frameAnnotations.js\":\"946515ca551dda79\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/frameDocument.js\":\"cea94295b96ea33c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/frameTheme.js\":\"dd6dc73fb2007485\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/index.js\":\"7c390a3e34280fcc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/scriptConsent.js\":\"83408ed8b4e3c406\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/sourceMap.js\":\"c1adf949635c40c5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/html-document/useDocumentScripts.js\":\"61bd1a1c3854fda2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/index.js\":\"c24af3a37b34ffde\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/record.js\":\"0d43ca83d3d8ed73\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/recordStore.js\":\"0ce21615290807a7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/responsiveness.js\":\"763721363dc73b02\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/schedule.js\":\"ec6e7c92c9c911a5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/interaction-metrics/sessionContext.js\":\"75db20b5f8e238e3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"df5b5403a96b6ac9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"75c8f81ce9d22428\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/actions.js\":\"f65e41cea0b7db6f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/config.js\":\"8cde2c986f3d3cb8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/dataExtension.js\":\"ef80a69b3f15fed2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/effect.js\":\"5ae14d1d9011da10\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/index.js\":\"b9f931b11e10ce86\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/keyCapture.js\":\"2c7d32bd493ca3c6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/overrideStore.js\":\"4075c0ab75194aa9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"62679d8ca09c534a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/HeaderItem.js\":\"7ef1ef2808505377\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/LeftSidebar.js\":\"a3e2d37a1237270b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/actions.js\":\"8d2bd90cd0c65556\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/facet.js\":\"848133c2330b24ca\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/index.js\":\"2c36216bdf203ee1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/shortcuts.js\":\"9b8c4b4978eaaa01\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/left-sidebar/toggleStore.js\":\"e4cc197c4e00b51e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/merge-blocks/MergePicker.js\":\"f9525509695ccd5c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/merge-blocks/index.js\":\"becd06d4994d760a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/merge-blocks/mergeAction.js\":\"19b914ce92c80ef5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/merge-blocks/strategy.js\":\"842c7b2329f7ecac\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-bottom-nav/Button.js\":\"203c8a60f1e61004\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"65c1980dc9ae4fcc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-bottom-nav/defaultItems.js\":\"de1a3fd4e4baa011\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-bottom-nav/facet.js\":\"809a594c1f1d747d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-bottom-nav/index.js\":\"415320672f10e6c2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"41926a7aa5e4db60\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-keyboard-toolbar/actions.js\":\"fa13ed0916b2df72\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"9bba00a07f754885\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-keyboard-toolbar/facet.js\":\"830fae3b11e4bb8c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/mobile-keyboard-toolbar/index.js\":\"d7ec11dc33e3d46c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/MoveDestinationPicker.js\":\"e8672122d3e262ce\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/blockSubtreeMembership.js\":\"a62a084a5e6f8d6b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/contextMenuItem.js\":\"f162919f19220c1d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/index.js\":\"1c05296aa48a304d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/moveAction.js\":\"f74975c4f1f4ba26\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/moveBlocks.js\":\"47ff902c65a1a498\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/move-blocks/selectionAfterMove.js\":\"fd6c3002d8acc11b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/TutorialBanner.js\":\"a86bb34619acb69d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/action.js\":\"a76ee1bd01d2b473\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/bannerDismissal.js\":\"8ca7e5390c8051e8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/documents/cheatSheet.js\":\"5cca616efb54c780\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/index.js\":\"d0d60d23e870f423\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/keys.js\":\"fb8eb3d63f8aaa20\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/landing.js\":\"ca31f2884918c4e2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/outline.js\":\"e7f4f6ef79976d97\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/onboarding/seed.js\":\"ee09ee18516c8232\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/PerfTrendDialog.js\":\"441de8e0ddcad894\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/analyze.js\":\"8b4c90ef40770901\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/diagnosticsSource.js\":\"33e1cb0f97f057c1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/index.js\":\"c13abf7b4e7c00ed\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/load.js\":\"65396f4501a44abe\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/monitorRun.js\":\"aba29d2d0578947c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/schedule.js\":\"2b022d33b2040b01\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/series.js\":\"7c7e406cccb13f98\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/store.js\":\"6850747ebacab03a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/trendAction.js\":\"7c6784f2f6fb6a5b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/perf-monitor/verdict.js\":\"ece2c5e146242be5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/plain-outliner/clickToEditAction.js\":\"df956476a63c57e0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/plain-outliner/index.js\":\"bbfca5a890a8568e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/plain-outliner/interactions.js\":\"a5e981fab84f0fc7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"0aff9ff1ec5aa8d5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/MigrationGate.js\":\"facd3af75b557c68\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/MigrationGateDialog.js\":\"f5393dbb1332860b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/action.js\":\"af0e61880f09da94\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/index.js\":\"95da79a3931fb520\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/localRunMessage.js\":\"3d6c977b965a9466\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/plugin.js\":\"d515ca7d00d16d5a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/progressReport.js\":\"e93b02a3e0c1f161\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/properties-migration/sweepProgress.js\":\"1dbf095b79c50b57\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/FieldRowRenderer.js\":\"caf9d01dc506814b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/ValueRowRenderer.js\":\"7afc501435403575\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/actions.js\":\"fce45ae7ce17d72c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/autocomplete.js\":\"b403542015dff02e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/fieldRow.js\":\"1a1ae09012d16d41\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/index.js\":\"e2b0fa5edaa217e0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/referenceWarning.js\":\"eacb873353358b3e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/valueAutocomplete.js\":\"34a3b3da51dbe9a4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/property-rows/valueSchema.js\":\"0f9471b4808bba1d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/HeaderItem.js\":\"e5e6d4afe635d643\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/QuickFind.js\":\"a8bb876e8fcfdb2a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/index.js\":\"fa74cac757385235\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/recents.js\":\"37b9f51cd3dca956\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/resultItems.js\":\"cec76d4fecee86b8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/selection.js\":\"641fa125e29185bb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/quick-find/toggleStore.js\":\"f2900acb0f9200b9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/recents/HeaderItem.js\":\"a817183fedbf53dc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/recents/RecentsPageBlockRenderer.js\":\"0a8b5136a0d3f405\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/recents/grouping.js\":\"76bf3455bf5f7f70\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/recents/index.js\":\"b644b9736ecb057f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/recents/target.js\":\"07c4bcccaea0fa95\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/codeMirrorExtensions.js\":\"5f03a1890f3d9f8b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/contentPrefill.js\":\"415c68cabff7583e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/dataExtension.js\":\"7b33a01211fe1a61\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/index.js\":\"91cc7272b309f9bc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"9520f99cdf80d6d1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/invalidation.js\":\"1e440f3e1ce796df\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/localSchema.js\":\"192dab179aa2512c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/blockrefs/index.js\":\"4fc2108c0a97f491\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"3ee3b7ca8aaec21b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/index.js\":\"7bbcff9dcf57bc7a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/referenceNode.js\":\"327c6201ec1de575\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/remark-reference-occurrences.js\":\"66f223dd581466e9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"4dce2d508c795c19\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/wikilinks/index.js\":\"c8212cdfd0776b83\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"36c6422774ec9902\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"4f0c872f2305011a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/mergeRetargetProcessor.js\":\"087a657a0bf04584\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/parseFence.js\":\"5e6d2e213cb189c6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/referenceParser.js\":\"154bdaa5ea73a9ad\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/referenceProjection.js\":\"2f4307d95d771002\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/referencesProcessor.js\":\"34cc519eae1df1f6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/renameProcessor.js\":\"2fa994a1e0d51ff0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/references/spanReplacement.js\":\"c3c8030a1cc44595\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/rich-paste/htmlToOutline.js\":\"05117661feea4b4d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/rich-paste/index.js\":\"576ce02454a92b44\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/rich-paste/normalizeClipboardDom.js\":\"ff8d9321e58b2ad6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/rich-paste/pasteDecision.js\":\"ee484e1649a2a231\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/action.js\":\"12460b3c942a2941\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/blockIds.js\":\"43067c3017593f14\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/content.js\":\"c71af29b84793534\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/effect.js\":\"4d2df98006cd7d71\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/ids.js\":\"9f8c4b240574ef77\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/import.js\":\"38a78c7f9e49654e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/index.js\":\"0d290957882bf20d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/plan.js\":\"9864d82052dc8a9a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/plugin.js\":\"3e0ad7e4fe2b4ad8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/promotion.js\":\"510f9423e07f204d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/properties.js\":\"2c87341917d6d82f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/references.js\":\"31cb6d6c8b5c8f04\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/report.js\":\"0f5e43932c8ae1c7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/roamMemo.js\":\"66c35ac52ecf37d9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/runtime.js\":\"852cd2ce5a480b5e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/schemaReconciliation.js\":\"ff433d901bfa8e2c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/srsMarkers.js\":\"a02252b91e0b7ba8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/todo.js\":\"7875948f37b3b48f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/typeCandidates.js\":\"ce0ef57643be6a23\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/roam-import/types.js\":\"8cc4994483c2c7bd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/search-health/index.js\":\"f8ccec7684131c14\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/search-health/store.js\":\"21629842e4d11920\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/HeaderItem.js\":\"bd3658d422ad70af\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"0976c07436125b5c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/index.js\":\"f3beb742930f2019\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/model.js\":\"487d0aac2c719841\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/toggleStore.js\":\"8acd920e967cd3bd\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/shortcut-help/useKeyInspector.js\":\"76ef98de85a01495\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"b2dbd8babe3aaaef\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/ShellDecorator.js\":\"c2392504ae76db4e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/actions.js\":\"c83930230352c7be\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/exclusionsFacet.js\":\"634b4e0567195ed4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/index.js\":\"d3d396c50ac6b6d8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/shell.js\":\"38b09822f0f1d89a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/surface.js\":\"81f4b41c6b54018c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/spatial-navigation/walker.js\":\"8f78d1b44a4fef7e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/RescheduleToast.js\":\"792acf9615a22bc0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/dataExtension.js\":\"ea290836abc20304\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/index.js\":\"ccbd3e89120d518e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/indicator.js\":\"f033ac535d6d4a4a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/moveSrsState.js\":\"bea467e4a3101847\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"5530bbbeb62fd7e4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/scheduler.js\":\"95b4147ad4871e9b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/schema.js\":\"136bb3688974e4e1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"af7357c551e61bc2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/srsClipboard.js\":\"4213464eaecafdae\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"f10927ec506e9f21\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/DailyNoteReviewHint.js\":\"4ec4ba67616671ff\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/DeckPicker.js\":\"7c36cc6e32e4dd8e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/ReviewControls.js\":\"bf79849f72f8479f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/ReviewDeckRenderer.js\":\"d9c65869bc09f105\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/ReviewSession.js\":\"73c71bd6ee9030b3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/actions.js\":\"71ec9caf5a28d966\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/archive.js\":\"567177be6798c667\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/dataExtension.js\":\"bd4ce8be3020ab00\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/deck.js\":\"418b90b5084b41f0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/dueQuery.js\":\"46c71f0aba43d30d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/gradeDecision.js\":\"0ec4cc34de443f86\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/index.js\":\"5613a72048aaa9b3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/keyHints.js\":\"5b31c3beab16a443\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/reviewCardLayout.js\":\"dedc1c71bb3139b3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/reviewProgress.js\":\"7d3a2d013a43eb1f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/schema.js\":\"da6e9dc66ed5fb73\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/srs-review/useDueCards.js\":\"96487b5c7c4cbdc7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/startup-metrics/index.js\":\"7a2e78e043080596\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/startup-metrics/record.js\":\"b8c2721d0f24d68e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/storage-persistence/index.js\":\"fca063d71c3377b8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/storage-persistence/persistenceStatus.js\":\"83ecb254aabdc626\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/storage-persistence/requestAction.js\":\"ee239b571b6d2e53\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/supertags/TypeChipsDecorator.js\":\"4fcdd62eb1e27dfc\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/supertags/codeMirrorExtensions.js\":\"15ade66dc6cc9187\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/supertags/index.js\":\"e598f6095bd0f59e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/supertags/typeAutocomplete.js\":\"d8aa0166954349c3\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"dbf6e7d83387c0b2\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/actions.js\":\"3f9e48bb3319873a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/anchor.js\":\"ac52862f0a34cf97\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/events.js\":\"058cf416ffcf2f6c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/gestureActions.js\":\"18b65770517ec6b6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/index.js\":\"943ed584bfccc7d9\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"e6ba3e089b34351a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/sync-metrics/collect.js\":\"0f69858c2bd2e6de\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/sync-metrics/index.js\":\"59d28afe14fc2cd4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/sync-metrics/record.js\":\"a0572c84e1937590\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/RejectionDialog.js\":\"f451200c4b475305\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/SystemStatusHeaderItem.js\":\"01e8f48b3c220207\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/index.js\":\"c15a7b1dc90b83c8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/model.js\":\"5d39a62112b2969f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/queueCounts.js\":\"ba0f1bb4e697c936\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/rejectedHelpers.js\":\"1258438d699404cb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/rematerializeAction.js\":\"58cd4e2a7fc72a22\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/system-status/useHysteresis.js\":\"d6c90044bafd3a67\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/ColumnHeaders.js\":\"62a496b9760c2619\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/QueryUi.js\":\"a5765f3be8b4b9ad\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/TableLayout.js\":\"aebedf6b267e3117\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/actions.js\":\"096037f4b2a16c1e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/cellEdits.js\":\"a11897556adec6ad\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/childrenViews.js\":\"9463bd7d3db36ace\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/columns.js\":\"2d2db7d5a87f2988\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/controller.js\":\"4dcd4f95c19bd94b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/convert.js\":\"ca5d6acbc3b58ac5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/dataExtension.js\":\"345cb70fd761a878\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/index.js\":\"c0e89cc3c2298128\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/keys.js\":\"e6b85dd2c6915f28\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/model.js\":\"397d1a7345113f2f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/QueryText.js\":\"73529ef016fff4d6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/backfill.js\":\"6a77058f6c263be0\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/completion.js\":\"36b7ead01079ebbe\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/format.js\":\"4a32feceead6d4e8\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/parse.js\":\"20ffd47f1531a18f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/queryValue.js\":\"63e0b548193e27d7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/registrations.js\":\"3a353801953091ba\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/query/source.js\":\"b3c3760ac98ffd3c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/registry.js\":\"c8ed2e500dc149ea\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/rowGutter.js\":\"3324a6ab7158e77c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/rowVerbs.js\":\"3e110b4602570bf1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/schema.js\":\"202d3b9749b1d154\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/tables/sort.js\":\"360fa6568818ea89\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/theme-toggle/effect.js\":\"85802ba55e9e3210\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/theme-toggle/index.js\":\"ea2f66aee6f74d47\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/theme-toggle/theme.js\":\"3ce660ad2ed20f8b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/todo/actions.js\":\"eb63959aa2f60c32\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/todo/dataExtension.js\":\"7b9f05b113c34d02\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/todo/index.js\":\"8d84e393832fa897\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/todo/schema.js\":\"a27a6901cdb3406c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/TouchSelectionLayer.js\":\"90cde12a6ec37aec\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/actions.js\":\"359f2739cab20917\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/defaultItems.js\":\"bde4d433b5d91142\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/facet.js\":\"05c42d15289a1525\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/holdRecognizer.js\":\"358eafe7197a74b5\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/touch-selection/index.js\":\"dcc766e4667d3c58\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/update-indicator/UpdateIndicator.js\":\"5c9ab418d1e18403\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/update-indicator/index.js\":\"8188f46dcf79b13e\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/update-indicator/loadTimes.js\":\"390c6ef978ddde5d\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/VideoNotesRenderer.js\":\"06e97ecff6837d2a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/VideoPlayerRenderer.js\":\"e9e2eebdbbf2fbd4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/VideoTimeStamp.js\":\"624ac788ae800146\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/actions.js\":\"524e7a00bd0e40f1\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/index.js\":\"bc1a54682b2f2cb7\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/markdown.js\":\"50d88eb5247c0b4c\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/notes.js\":\"6aa6ab1fcd272dca\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/registry.js\":\"1e34c2e52a7599a6\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/remark-timestamps.js\":\"7b460f059a7df44a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/video-player/view.js\":\"9d80fd60d85c9b9a\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-link-hints/LinkHints.js\":\"806c0bda55ce8eaf\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-link-hints/index.js\":\"4b1a2a8cff326746\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-link-hints/model.js\":\"cf20644b95474a56\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-link-hints/settings.js\":\"4670f1087cf98fcb\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-normal-mode/actions.js\":\"0f7d46898e2dd8b4\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-normal-mode/index.js\":\"c992fe3968c6ea2b\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/vim-normal-mode/interactions.js\":\"53461dcecb9e6b8f\",\"/knowledge-medium/pr-preview/pr-1965/src/plugins/workspace-header/index.js\":\"dc01eaf49d43650c\",\"/knowledge-medium/pr-preview/pr-1965/src/registerServiceWorker.js\":\"7577a2a6d317dccc\",\"/knowledge-medium/pr-preview/pr-1965/src/requestPersistentStorage.js\":\"957acb39de9d7cd8\",\"/knowledge-medium/pr-preview/pr-1965/src/services/authRequestDeadline.js\":\"07974ca7265fb2fd\",\"/knowledge-medium/pr-preview/pr-1965/src/services/authStorage.js\":\"3b7ca9e1dd9b56d3\",\"/knowledge-medium/pr-preview/pr-1965/src/services/powersync.js\":\"600888090ad64bce\",\"/knowledge-medium/pr-preview/pr-1965/src/services/supabase.js\":\"15f6a5140156b600\",\"/knowledge-medium/pr-preview/pr-1965/src/services/uploadErrorClassifier.js\":\"d29ea57eb3e4f64c\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/ActiveContexts.js\":\"81231b33e42ec65e\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/HotkeyReconciler.js\":\"2aa9ed8a5f872363\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/WipeLocalDataDialog.js\":\"05c700c5e93b05eb\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/actionDispatch.js\":\"66ca0aa0ed8958ed\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/actionKeyHints.js\":\"dd51157a521c8c13\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/actionRefItems.js\":\"43d3d0577d0b2615\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/applyKeybindingOverrides.js\":\"77536ee853cf97b0\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/blockActions.js\":\"8623cbd7fcd37bca\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/blockMergeGesture.js\":\"e1db11dc2ae30fd9\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/canonicalizeChord.js\":\"41fdb3fd3d721609\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/defaultContexts.js\":\"69f29b08ee6ba5aa\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/defaultShortcuts.js\":\"c6c9a33fc8880518\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/effectiveActions.js\":\"eaa83e48020b4118\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/formatChord.js\":\"e896ce486eb6a457\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/gestureAction.js\":\"cb532a01ac68791b\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/gestureBinding.js\":\"672080f398cab05c\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/holdRegistry.js\":\"fbc3d4bbdb3774f2\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/keybindingConflicts.js\":\"8c85e8850959a0ca\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/keybindingOverrides.js\":\"e4077e9d47057c1a\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/pointerAction.js\":\"206d48d96eb2f442\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/resolve.js\":\"ae5c6bc2588e06c9\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/runAction.js\":\"9ed0f55310665703\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/sequenceMatcher.js\":\"98944c0723b7f776\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/types.js\":\"c7f5f62011a0d7e9\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/useActionContext.js\":\"84dba7314e0ff57a\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/useActionDiscovery.js\":\"88d08318f9058ada\",\"/knowledge-medium/pr-preview/pr-1965/src/shortcuts/utils.js\":\"a503a781343091ab\",\"/knowledge-medium/pr-preview/pr-1965/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1965/src/sw/bootStore.js\":\"07a6240ba7184ae9\",\"/knowledge-medium/pr-preview/pr-1965/src/sw/previewDatabases.js\":\"c6734f5155c6091b\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/byteTransform.js\":\"9a6fe4c0390ac147\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/attachmentCleaner.js\":\"3bae3b97ce066112\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/attachmentParts.js\":\"c1f89ae286a6bcaa\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/bundleParts.js\":\"4aff26fdcd3ba897\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/bundleRecord.js\":\"34e4045802c2b1e1\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/manifest.js\":\"5e7d840f348e033f\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/takeBundle.js\":\"19c752d8cedc2c05\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/bundle/verifyBundle.js\":\"e691e869810849fd\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/cleaningStage.js\":\"f0570254544dee8a\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/conversionKey.js\":\"f528657c366c5d95\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/conversionServer.js\":\"10fd222c24c84283\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/flip.js\":\"d9e687bcb9dff1a6\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/flipAttempts.js\":\"1d22473d894ae8f8\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/pages.js\":\"5be25e9a212501e4\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/preflight.js\":\"15d5699775c4b374\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/reseal.js\":\"b67bea1fcddf9eb6\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/runConversion.js\":\"4cf8e6ce1acd2e10\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/runLock.js\":\"e13e72988faaaf41\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/sealing.js\":\"68e0b4155e288382\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/sealingStage.js\":\"932f145b9d38ba2f\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/stage.js\":\"73ff89cbac40b314\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/conversion/verifyReseal.js\":\"8729c28498f9b8a6\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/aad.js\":\"37e3a1925a4ae83c\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/aead.js\":\"dad21e9787aada9b\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/base32.js\":\"da4fb325b68a0436\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/base64url.js\":\"5cf7dd16dfa32df1\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/binaryEnvelope.js\":\"b100d9694cd4f5e0\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/byteAead.js\":\"7b0b87fa59465230\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/canary.js\":\"ad30cf9d0583d505\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/contentHash.js\":\"f2d3f361f22cb76f\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/contentKey.js\":\"329d88f974ca3227\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/derivedIdNamespace.js\":\"a1f0b230abeae11b\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/envelope.js\":\"b3e6b6b424e32352\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/hex.js\":\"653a98b936243caa\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/sha256Hex.js\":\"478ffdf158871df0\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/crypto/workspaceKey.js\":\"791d9905966e4902\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/conversionState.js\":\"135e4021903c8848\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/flows/createEncryptedWorkspace.js\":\"0080b3418f466670\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/flows/pastedKey.js\":\"3541fed4c638c657\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"50c5b114f060f50d\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/flows/upgradeWorkspacePin.js\":\"770b1a0c19388fb5\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/keyStore.js\":\"e43256aa3ab41b23\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/mintWorkspaceKey.js\":\"08f6fc8c758dbc23\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/modePin.js\":\"8b61610f0d914393\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/openWorkspaceKeys.js\":\"871012d4fe64fa15\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/resolveWorkspaceEntry.js\":\"62688f75edf5805f\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/resolver.js\":\"21b02e924f5b45f0\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/keys/workspaceAccess.js\":\"d749a060bd6ae035\",\"/knowledge-medium/pr-preview/pr-1965/src/sync/transform.js\":\"bacb4e1f65c000e3\",\"/knowledge-medium/pr-preview/pr-1965/src/themeBootDefaults.js\":\"7220d6ed70ef3c75\",\"/knowledge-medium/pr-preview/pr-1965/src/types.js\":\"a659391a864cc704\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/ClientLocalSettings.js\":\"4c88722481e16667\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/abortableSleep.js\":\"8c00b5258d305b66\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/array.js\":\"f35c509356bf47b9\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/backlinkAutocomplete.js\":\"db0b56aad8e0e090\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/blockCrumbs.js\":\"dec894470d7fc300\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/blockrefAutocomplete.js\":\"93415af616a15623\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/cadencedIdleJob.js\":\"7298e0a79fe417e1\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/callbackSet.js\":\"a3d0addfb4046c0e\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/clientId.js\":\"bf44bc1c0cd3f5ea\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/codemirror.js\":\"f753656bb11ba00f\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/codemirrorCompletion.js\":\"ba1c886d88ceffc1\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/copy.js\":\"9169b2b00b431cd1\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/dailyPage.js\":\"f3bcfe526000c11a\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/dbForensics.js\":\"e51df9e82f5802d4\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/dbForensicsHooks.js\":\"33d236410260a446\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/deleteBlockThroughUi.js\":\"daf90f0db492a21a\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/dialogs.js\":\"be05dffbb544909e\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/dom.js\":\"cc16941834ccc47c\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/downloadBlob.js\":\"99c70e6b687baf5e\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/drawnWalk.js\":\"3e226673494df1bb\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/exportSqliteDb.js\":\"ebc58697dfc58ff5\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/fileSystemAccess.js\":\"1de818a343ea13d8\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/flipSlide.js\":\"c1b0f9cb9bdccfd7\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/fnv1a.js\":\"a200735907e7bf01\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/formatBytes.js\":\"c1adcc80b61be7ed\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/fuzzyRank.js\":\"c7b07d1ce4f041f7\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/idbKeyedStore.js\":\"6a5828af02488dd2\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/idleCallbackPolyfill.js\":\"11ee61612057b578\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/keyboardAwareScroll.js\":\"149ba0e330bc4a8f\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/keyboardViewport.js\":\"d2b2a14f42c2bc0c\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/lastWorkspace.js\":\"44720521366930bc\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/layoutColumns.js\":\"887d85b9ea2be849\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/layoutSessionDom.js\":\"9281d42b6bb6b594\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/layoutSessionId.js\":\"5ff5be0cb5e46512\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/linkClickGestures.js\":\"31bdc1e48fc08bb6\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/linkTargetAutocomplete.js\":\"c1b69eb8cb6918ab\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/localDbCorruption.js\":\"13cdfbee35bc9d88\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/localDbRecovery.js\":\"1b4879085e0e2f0c\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/markdownParser.js\":\"675efb2d99725f8f\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/memoize.js\":\"c3389dbc7291f1e6\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/nameFieldCommit.js\":\"3f1e888cf42b8c95\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/nameList.js\":\"55d371aa0e301a96\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/navigation.js\":\"977f659ec5987631\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/omnilinerNamespace.js\":\"91519de7ab029a0b\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/opfsPageScan.js\":\"d3e7c4014d755c22\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelClearance.js\":\"238e00576ede14cb\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelHistory.js\":\"fe52197423680999\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelLanes.js\":\"e6456bafb61cd04d\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelLayoutProjection.js\":\"004d746b6b77ca8a\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelScrollAnchor.js\":\"c3838ad5e5b05b94\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/panelUrlFlags.js\":\"711e0e6eefadeff7\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/platform.js\":\"b69eeb3a72ee017b\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/pluralize.js\":\"d22e0876d55aba94\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/propertyCreation.js\":\"523d4bf4c763d921\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/propertyNavigation.js\":\"9e807f4087b983ce\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/propertyValueContext.js\":\"b6975a3c5d539d14\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/react.js\":\"e3be144b7651cda5\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/relativeDate.js\":\"023cb159a4ee21a8\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/relativeTime.js\":\"431c24f13f5bf478\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/renderScope.js\":\"2d771f2543a86742\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/resolvedThenable.js\":\"6c7228b1f8579ea3\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/routing.js\":\"0c347d21343e21bc\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/safeMode.js\":\"efc7e511d4d1f2b4\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/scheduleIdle.js\":\"d6061fd90a146d74\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/screenWakeLock.js\":\"b67ce194c0ee8f45\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/selection.js\":\"ccb12d087783f393\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/softKeyboardGrab.js\":\"1335d31580008b72\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/startupTimeline.js\":\"844780fdfd3145c9\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/state.js\":\"9fc21c979660ba1d\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/string.js\":\"12f87a9294f93304\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/surfaceZoom.js\":\"c7e05fc24b527597\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/time.js\":\"a629e7012a79c447\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/toast.js\":\"e773d83574704d1b\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/toggleStore.js\":\"4d4eb54017c78f19\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/untilStopped.js\":\"7b9ccb7f8ccb9c09\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/userActivity.js\":\"354fc639b626960e\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/viewTransition.js\":\"96d3870142e1c224\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/viewport.js\":\"f5ce3d8a0504da4c\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/webLock.js\":\"743d83c4dfd7d713\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/workspaceRecovery.js\":\"74bdfd172e84c485\",\"/knowledge-medium/pr-preview/pr-1965/src/utils/workspaceSnapshotStore.js\":\"5cfa553b5fdf2a35\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-compiler-runtime.js\":\"2558e8397cdb1f70\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-client.js\":\"93ab3380ecc35c80\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-server-edge.js\":\"d038d97a0e0ffa0b\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-server.js\":\"a182112b5569a36c\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-static-edge.js\":\"4d9d05a96198d50c\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-static.js\":\"38668278a3af5626\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom-test-utils.js\":\"1f6ce9a31d0e6374\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-dom.js\":\"b24b48369fc607aa\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react-jsx-runtime.js\":\"97a17b90d079f226\",\"/knowledge-medium/pr-preview/pr-1965/src/vendor/react.js\":\"e42fa9e3e15b8729\",\"/knowledge-medium/pr-preview/pr-1965/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1965/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1965/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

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
		buildId: "5a67a4ce51cc-57b2959b",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1981/\":\"443a31a7e5abb31a\",\"/knowledge-medium/pr-preview/pr-1981/index.html\":\"443a31a7e5abb31a\",\"/knowledge-medium/pr-preview/pr-1981/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1981/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1981/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1981/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1981/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1981/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1981/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/pr-preview/pr-1981/assets/FacadeVFS-DPtsm8jP.js\":\"e5ce955bc1db4188\",\"/knowledge-medium/pr-preview/pr-1981/assets/OPFSCoopSyncVFS-C2bCAt52.js\":\"f860857c7dbe4956\",\"/knowledge-medium/pr-preview/pr-1981/assets/OPFSWriteAheadVFS-Ujupk8Ta.js\":\"46c3a7310377276f\",\"/knowledge-medium/pr-preview/pr-1981/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1981/assets/wa-sqlite-HPIsfqDJ.js\":\"818c5844b66b1d56\",\"/knowledge-medium/pr-preview/pr-1981/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1981/assets/wa-sqlite-async-CeUa2WPc.js\":\"0e1c752a12ced9bd\",\"/knowledge-medium/pr-preview/pr-1981/assets/worker-Ggatrv-l.js\":\"2828c5af3e9720ff\",\"/knowledge-medium/pr-preview/pr-1981/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1981/chunks/app-Ddw_qjgi.js\":\"344cb45d564801e3\",\"/knowledge-medium/pr-preview/pr-1981/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1981/index.js\":\"bcf74d23fd53af3f\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1981/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1981/assets/AccessHandlePoolVFS-zVTTs53f.js\":\"c7ee62d988ed41fb\",\"/knowledge-medium/pr-preview/pr-1981/assets/IDBBatchAtomicVFS-DCns1w3S.js\":\"f60332709b635a47\",\"/knowledge-medium/pr-preview/pr-1981/assets/MemoryVFS-4qh7qZok.js\":\"d908ebbf5829e9bd\",\"/knowledge-medium/pr-preview/pr-1981/assets/SimpleOpfsFileSystem-COuPqbyv.js\":\"a3b05fd1d8a3f6ac\",\"/knowledge-medium/pr-preview/pr-1981/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1981/assets/mc-wa-sqlite-Nw0RcTFx.js\":\"e9c0cc26abab1abd\",\"/knowledge-medium/pr-preview/pr-1981/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1981/assets/mc-wa-sqlite-async-m71SPOix.js\":\"41d884d73856353b\",\"/knowledge-medium/pr-preview/pr-1981/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1981/chunks/AccessHandlePoolVFS-ziKn-Fdx.js\":\"58bce4db96ef0c05\",\"/knowledge-medium/pr-preview/pr-1981/chunks/FacadeVFS-PX3K3PnR.js\":\"c589dd2e51d7f137\",\"/knowledge-medium/pr-preview/pr-1981/chunks/IDBBatchAtomicVFS-DsK4zPXn.js\":\"d34b481ca0a301f2\",\"/knowledge-medium/pr-preview/pr-1981/chunks/MemoryVFS-DCIBUdX4.js\":\"c1412bb7c1725e19\",\"/knowledge-medium/pr-preview/pr-1981/chunks/OPFSCoopSyncVFS-CukOoOdz.js\":\"7455f0a0c64a4ea2\",\"/knowledge-medium/pr-preview/pr-1981/chunks/OPFSWriteAheadVFS-HEI11A2_.js\":\"1facdea7e64cfef6\",\"/knowledge-medium/pr-preview/pr-1981/chunks/Preview-HY9iSfbC.js\":\"b341339c24185aae\",\"/knowledge-medium/pr-preview/pr-1981/chunks/SimpleOpfsFileSystem-BBINXO_7.js\":\"46b01cb8ddbfcda2\",\"/knowledge-medium/pr-preview/pr-1981/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1981/chunks/card-BNGjnHxT.js\":\"4f3ca128c369fad9\",\"/knowledge-medium/pr-preview/pr-1981/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1981/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1981/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1981/chunks/dist-Cu5dz0gW.js\":\"d2847e15f1691ca3\",\"/knowledge-medium/pr-preview/pr-1981/chunks/freezeExtensionImports-Dyia3VN5.js\":\"3eb635bf853cedbe\",\"/knowledge-medium/pr-preview/pr-1981/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1981/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1981/chunks/mc-wa-sqlite-B-tnkUvM.js\":\"8a2f289a63c851dd\",\"/knowledge-medium/pr-preview/pr-1981/chunks/mc-wa-sqlite-async-D3AnCOju.js\":\"eb598623e7ec2e3c\",\"/knowledge-medium/pr-preview/pr-1981/chunks/react-B7mRJWwx.js\":\"45c2c11d47ad274e\",\"/knowledge-medium/pr-preview/pr-1981/chunks/react-BSVFn2gh.js\":\"e077b869b179cf59\",\"/knowledge-medium/pr-preview/pr-1981/chunks/react-CPh-h73a.js\":\"edbd5dd5e6e35e08\",\"/knowledge-medium/pr-preview/pr-1981/chunks/react-CoIWAv8l.js\":\"62f3e8394d0f151f\",\"/knowledge-medium/pr-preview/pr-1981/chunks/react-DNT8ZgEK.js\":\"6b2d8c09d90473e5\",\"/knowledge-medium/pr-preview/pr-1981/chunks/react-Dm-Yhz3D.js\":\"ebc4dae4f185c13d\",\"/knowledge-medium/pr-preview/pr-1981/chunks/react-UZ-bmEXB.js\":\"4f2c8bb5605cae97\",\"/knowledge-medium/pr-preview/pr-1981/chunks/react-dom-server-legacy.browser.production-DD-hDLP3.js\":\"29dfd0374f66cc30\",\"/knowledge-medium/pr-preview/pr-1981/chunks/react-dom-server.browser.production-BLsa4tcX.js\":\"1fc636a93afc467d\",\"/knowledge-medium/pr-preview/pr-1981/chunks/react-dom-server.edge.production-vZqIp7HD.js\":\"2d329dc05bdee7c2\",\"/knowledge-medium/pr-preview/pr-1981/chunks/react-gLH8CA3-.js\":\"cb85170f541eea02\",\"/knowledge-medium/pr-preview/pr-1981/chunks/server.browser-TFBf_QqP.js\":\"98578f56a6385305\",\"/knowledge-medium/pr-preview/pr-1981/chunks/textarea-D_vvXOZ0.js\":\"25ee5c055c750f3f\",\"/knowledge-medium/pr-preview/pr-1981/chunks/ui-BIzjck0o.js\":\"cebe657b3718c03d\",\"/knowledge-medium/pr-preview/pr-1981/chunks/wa-sqlite-async-DQlw_tZs.js\":\"23221f67bf563f55\",\"/knowledge-medium/pr-preview/pr-1981/chunks/wa-sqlite-hJ5PMQeb.js\":\"d342c591995e23a6\",\"/knowledge-medium/pr-preview/pr-1981/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1981/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-1981/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1981/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1981/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1981/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1981/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1981/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1981/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1981/src/App.js\":\"72d243b4eb6420f6\",\"/knowledge-medium/pr-preview/pr-1981/src/appUpdate.js\":\"34ad45d25f7d9267\",\"/knowledge-medium/pr-preview/pr-1981/src/appVersion.js\":\"1e20997965161cdf\",\"/knowledge-medium/pr-preview/pr-1981/src/bootstrap/initialLayout.js\":\"57e570d89bbd6e3b\",\"/knowledge-medium/pr-preview/pr-1981/src/bootstrap/openWorkspaceData.js\":\"64e3d32f51e8a8e1\",\"/knowledge-medium/pr-preview/pr-1981/src/bootstrap/resolveWorkspace.js\":\"fcdc8d67beee6cda\",\"/knowledge-medium/pr-preview/pr-1981/src/bootstrap/workspaceBootstrap.js\":\"d0c84f37324bffe4\",\"/knowledge-medium/pr-preview/pr-1981/src/components/BlockComponent.js\":\"5c9a5c0cd37cd752\",\"/knowledge-medium/pr-preview/pr-1981/src/components/BlockCrumbs.js\":\"c7aa177c53aebed0\",\"/knowledge-medium/pr-preview/pr-1981/src/components/BlockEditor.js\":\"35f2e7597b7defe8\",\"/knowledge-medium/pr-preview/pr-1981/src/components/BlockLoadingPlaceholder.js\":\"e32c08911445a87c\",\"/knowledge-medium/pr-preview/pr-1981/src/components/BlockProperties.js\":\"fb59c6a3d88b7a24\",\"/knowledge-medium/pr-preview/pr-1981/src/components/BlockSearchPicker.js\":\"e0e28c4fba1bac64\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ConfirmBulkDeleteDialog.js\":\"2286de4dd19e1b98\",\"/knowledge-medium/pr-preview/pr-1981/src/components/DividerHandle.js\":\"8e213693d8d40d42\",\"/knowledge-medium/pr-preview/pr-1981/src/components/DraftEditor.js\":\"3b8d5698fe64b1a5\",\"/knowledge-medium/pr-preview/pr-1981/src/components/GutterPill.js\":\"7b5a9a528e92eac3\",\"/knowledge-medium/pr-preview/pr-1981/src/components/Header.js\":\"4ea157be344b22ae\",\"/knowledge-medium/pr-preview/pr-1981/src/components/LazyBlockComponent.js\":\"41c351ef07dc92d4\",\"/knowledge-medium/pr-preview/pr-1981/src/components/Login.js\":\"069e033214f51220\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ZoomableSurface.js\":\"9a1574171af6c1c3\",\"/knowledge-medium/pr-preview/pr-1981/src/components/editModeKeepalive.js\":\"5f3f06301b4f9ff7\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyDisplay/PropertyDisplayScope.js\":\"eff2fa5150371254\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"158c2bb1167ce04d\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyEditors/RefPropertyEditor.js\":\"55674acf222fba5f\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyEditors/RefTargetTypePicker.js\":\"93cebd0b61926609\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyEditors/SelectPropertyEditor.js\":\"d2995260ba89186a\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyEditors/TypesPropertyEditor.js\":\"5a98fecaf1dcd555\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyEditors/defaults.js\":\"1e619ebe794e1559\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyEditors/kernelValuePresets.js\":\"d9b872541525fcc1\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyEditors/selectablePresets.js\":\"112173505c5a8005\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyEditors/typesPropertyUi.js\":\"365b5ddc195e628f\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyPanel/AddPropertyForm.js\":\"38c397a795a4244e\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyPanel/PropertyPicker.js\":\"02dc5078c1fb3c43\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyPanel/PropertyRow.js\":\"56be6acf2a4a01dd\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyPanel/Rows.js\":\"c84cc81ed8ba46bc\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyPanel/actions.js\":\"5f8709972ef6490e\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyPanel/declarationOnly.js\":\"cbd22c690756c8f8\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyPanel/layout.js\":\"1606a6b24f05162b\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyPanel/model.js\":\"7a4b0b502c3e47ae\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyPanel/shapeUi.js\":\"ebda25eb52592a62\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyPanel/shapes.js\":\"db54842ead8b4a15\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyPanel/usePropertyEditingActivation.js\":\"86f3302dcd4a1bdc\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyPanel/visibility.js\":\"7d00d1ee501476c7\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyPanelSections.js\":\"5740dba905596177\",\"/knowledge-medium/pr-preview/pr-1981/src/components/references/BlockEmbed.js\":\"2a073d6ac17c2655\",\"/knowledge-medium/pr-preview/pr-1981/src/components/references/BlockLink.js\":\"a9a119c890fff823\",\"/knowledge-medium/pr-preview/pr-1981/src/components/references/BlockRef.js\":\"5bdeaa655197c4fe\",\"/knowledge-medium/pr-preview/pr-1981/src/components/references/CompactReferenceLink.js\":\"0a58b8ee3b1f56c4\",\"/knowledge-medium/pr-preview/pr-1981/src/components/references/ReferenceLink.js\":\"7a3874c73d935d39\",\"/knowledge-medium/pr-preview/pr-1981/src/components/references/cycleGuard.js\":\"906e51beeaf9528e\",\"/knowledge-medium/pr-preview/pr-1981/src/components/references/cycleGuardContext.js\":\"6bd0f0641e5335c8\",\"/knowledge-medium/pr-preview/pr-1981/src/components/references/linkInteraction.js\":\"e9a9ff78cfbecae4\",\"/knowledge-medium/pr-preview/pr-1981/src/components/references/referenceLayout.js\":\"baae1191f232bf36\",\"/knowledge-medium/pr-preview/pr-1981/src/components/references/useBlockRefAncestors.js\":\"e222cf534e475e15\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/BlockGutter.js\":\"53339ce7d183c271\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/BlockInfoDialog.js\":\"ecf86438786fa762\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/BlockReadText.js\":\"17ccf4d8c134950a\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/BlockTypeBlockRenderer.js\":\"faec8d613c716c9a\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/BulletHoverCard.js\":\"b5ed560c9f4d3ff9\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/CodeMirrorContentRenderer.js\":\"c353a11b235e3e06\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"3907bbaf9e30930f\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/ColumnResizeHandles.js\":\"64542f9e530cf0a9\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"5959b52df128d1e3\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/DefaultBlockRenderer.js\":\"f58b6b9dbb6607ef\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/LayoutRenderer.js\":\"34dae05ff8a6355c\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/MarkdownContentRenderer.js\":\"e80f02dbee4e3959\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/MissingDataRenderer.js\":\"78911890716f1c22\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/PanelRenderer.js\":\"91b90677401c7aae\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/PropertySchemaBlockRenderer.js\":\"27def30692108099\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/TopLevelRenderer.js\":\"6ea110b2eda345c1\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/blockGutterMode.js\":\"29d4620f1284609a\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/blockTitleText.js\":\"27dc91d0ab0a843e\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/fieldCreationKeydown.js\":\"edb40657c3eeb870\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/layoutRootContext.js\":\"5873a67a0eb1d147\",\"/knowledge-medium/pr-preview/pr-1981/src/components/typeChip/TypeChip.js\":\"b78d1b038f907303\",\"/knowledge-medium/pr-preview/pr-1981/src/components/typeChip/chipStyle.js\":\"b302c37b870886a6\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/anchored-floating.js\":\"b9f6a0912ff1fd45\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/button.js\":\"bca5a1dda4bb113a\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/card.js\":\"18d6075b1898dfd1\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/checkbox.js\":\"11659f7818c958a3\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/collapsible.js\":\"839b3229962e8770\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/command.js\":\"b436f76eab29ba86\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/context-menu.js\":\"3e5389dd4f1b99f3\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/dialog.js\":\"62bab5a3028df11d\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/dropdown-menu.js\":\"ce033e00796623e8\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/floating-listbox.js\":\"be113a8a87584630\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/index.js\":\"086260d18fce1d75\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/input.js\":\"b2484cbc78b2eed7\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/kbd.js\":\"1c1f2d3c3a24a395\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/label.js\":\"06903413609924cf\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/textarea.js\":\"792036067c3c3406\",\"/knowledge-medium/pr-preview/pr-1981/src/components/useEditModeYieldKeepalive.js\":\"1c3f44fdfa93187d\",\"/knowledge-medium/pr-preview/pr-1981/src/components/util/BootFallback.js\":\"487bccebdec57272\",\"/knowledge-medium/pr-preview/pr-1981/src/components/util/FocusedRowLazyMount.js\":\"39c025651156cb2f\",\"/knowledge-medium/pr-preview/pr-1981/src/components/util/LazyViewportMount.js\":\"6049c0312083d503\",\"/knowledge-medium/pr-preview/pr-1981/src/components/util/LocalDbCorruptionFallback.js\":\"3c36b915675dd5f6\",\"/knowledge-medium/pr-preview/pr-1981/src/components/util/error.js\":\"13811848d7b6926b\",\"/knowledge-medium/pr-preview/pr-1981/src/components/util/lazyMountRegistry.js\":\"80cecfe2a4275fbb\",\"/knowledge-medium/pr-preview/pr-1981/src/components/util/suspense.js\":\"91d4730b7a9b923b\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/CreateWorkspaceDialog.js\":\"85b66ac9c95d3f76\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/PendingInvitations.js\":\"292e758602a22b39\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/SyncProgress.js\":\"2d1ff31fe7c9a30b\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/UnlockProgress.js\":\"7bc1c4ce318ba2ea\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/WorkspaceKeyGate.js\":\"d67310fbcd6fd911\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/WorkspaceSettingsDialog.js\":\"5f2d71d42e11d2a1\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/WorkspaceSwitcher.js\":\"5bed9d52cdb5e139\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/WorkspaceSyncGate.js\":\"c1832e052f8ef472\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/conversion/ConversionFlow.js\":\"a7d418f5139d256c\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/conversion/ConversionFlowHost.js\":\"2a0e84333f93e39e\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/conversion/EncryptionSection.js\":\"511c2136a7cec7e6\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/conversion/attachmentPrompts.js\":\"4758772c3486470e\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/conversion/bundleFolderPrompts.js\":\"1ba24a7111066037\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/conversion/conversionFlowDeps.js\":\"d0ce0500b0ec2790\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/conversion/conversionFlowStore.js\":\"ed00041d9994ccee\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/conversion/flowUi.js\":\"c8effba59d48dd99\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/conversion/useConversionRun.js\":\"33058f62bf11940e\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/keyUi.js\":\"f902d92a7be37e7d\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/useCloseOnKeyLoss.js\":\"d0f7f34bfe7216ff\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/useCloseOnServerE2ee.js\":\"ff8f4b0c8bbc5c0c\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/workspaceUnlocked.js\":\"08a9dbc2b535fc41\",\"/knowledge-medium/pr-preview/pr-1981/src/context/backgroundSubtree.js\":\"5accb74d4dd774a8\",\"/knowledge-medium/pr-preview/pr-1981/src/context/block.js\":\"0eb180a647075d55\",\"/knowledge-medium/pr-preview/pr-1981/src/context/layoutWsContext.js\":\"798f1739cc030e13\",\"/knowledge-medium/pr-preview/pr-1981/src/context/propertyDisplay.js\":\"1d6a579636b51b81\",\"/knowledge-medium/pr-preview/pr-1981/src/context/repo.js\":\"4e604617e1982f10\",\"/knowledge-medium/pr-preview/pr-1981/src/data/aliasClaim.js\":\"2b535b20558eca67\",\"/knowledge-medium/pr-preview/pr-1981/src/data/aliasSeatNamespace.js\":\"319dee90f17b0e3f\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/blockData.js\":\"3dbf73440294dba7\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/blockType.js\":\"a892fdcc7e2e605f\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/changeScope.js\":\"698d73b9ef0b25ec\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/codecs.js\":\"35b281abe187e6c3\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/derivedData.js\":\"95c307c7511e9b2a\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/errors.js\":\"cc40e12265384616\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/events.js\":\"a5d9493532581ec1\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/handle.js\":\"983913cd8ec182dd\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/index.js\":\"02a47feacd7944e0\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/mutator.js\":\"e10dcc20f5747eb1\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/processor.js\":\"24db8a4d9a1df169\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/propertySchema.js\":\"fce9ee6195424fa7\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/query.js\":\"f2d9c82680e56cc2\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/sameTxProcessor.js\":\"46974581b26100da\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/schema.js\":\"983913cd8ec182dd\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/tx.js\":\"983913cd8ec182dd\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/typedBlockQuery.js\":\"11f0db09d800cb9e\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/user.js\":\"2119ca851a9f49db\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/valuePresetCore.js\":\"6198496a80d63e1a\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/valuePresets.js\":\"34d2e608340914c8\",\"/knowledge-medium/pr-preview/pr-1981/src/data/attachmentCleanerIOVerb.js\":\"9d8a8dc93f719f59\",\"/knowledge-medium/pr-preview/pr-1981/src/data/block.js\":\"e82bba13a5281506\",\"/knowledge-medium/pr-preview/pr-1981/src/data/blockCache.js\":\"15f1f6ef3c95ab48\",\"/knowledge-medium/pr-preview/pr-1981/src/data/blockId.js\":\"84515503d0bc2c21\",\"/knowledge-medium/pr-preview/pr-1981/src/data/blockLiveness.js\":\"0a53549f03b235ac\",\"/knowledge-medium/pr-preview/pr-1981/src/data/blockMerge.js\":\"4bd673a54dcca96b\",\"/knowledge-medium/pr-preview/pr-1981/src/data/blockSchema.js\":\"f51ffbf5c43228e2\",\"/knowledge-medium/pr-preview/pr-1981/src/data/blockTypeLookup.js\":\"211dd6cb5117bdbb\",\"/knowledge-medium/pr-preview/pr-1981/src/data/blockTypes.js\":\"aee1ce2a4df37f8f\",\"/knowledge-medium/pr-preview/pr-1981/src/data/childrenView.js\":\"a349f92087119561\",\"/knowledge-medium/pr-preview/pr-1981/src/data/clientContext.js\":\"2535630eabb82aef\",\"/knowledge-medium/pr-preview/pr-1981/src/data/dbFileSiblings.js\":\"63adfa6704ddb855\",\"/knowledge-medium/pr-preview/pr-1981/src/data/definitionSeeds.js\":\"eb34b870018e6ea8\",\"/knowledge-medium/pr-preview/pr-1981/src/data/derivedIds.js\":\"3f23bfe7bd5cde5a\",\"/knowledge-medium/pr-preview/pr-1981/src/data/drawnSubtree.js\":\"645513be0d6d8af0\",\"/knowledge-medium/pr-preview/pr-1981/src/data/facetBridge.js\":\"08b2c0a8b7513b07\",\"/knowledge-medium/pr-preview/pr-1981/src/data/facets.js\":\"fbf099cc60f40e83\",\"/knowledge-medium/pr-preview/pr-1981/src/data/globalState.js\":\"0c7c5cf69cf96bf3\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/aliasClaimRederiveProcessor.js\":\"c481555497129958\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/ancestorBatch.js\":\"2f24a1032ee6fc50\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/blockTypeTypeifyProcessor.js\":\"d9938790b6e0bb7d\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/clientSchema.js\":\"0d1e2be93b7bf440\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/commitPipeline.js\":\"836a12948ad8fc06\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/devAssertions.js\":\"1fa1ffc465e52afa\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/firstSync.js\":\"81618615155dd6ce\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/freshInitialLoad.js\":\"e8b30740971452ea\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/graphBackfillClaim.js\":\"66f30307fdf96762\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/handleStore.js\":\"e60cf4cdf20bb48d\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/idleMarkerJobs.js\":\"eb8c1cc034657542\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/initialDownload.js\":\"2fb44fb26c6ad00d\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/initializeClientDatabase.js\":\"b98ab96971dda641\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/jsonCanonical.js\":\"8c4effc635104079\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/kernelInvalidation.js\":\"93aa6818a8b8c81b\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/kernelProcessors.js\":\"9bb0bb97a10b7a9a\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/kernelQueries.js\":\"9bc1cb534dfebfc6\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/mergeTypeMembershipProcessor.js\":\"45d7d4c5df97128e\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/normalizeReferencesProcessor.js\":\"74196997dc3f24b2\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/poolInstrumentation.js\":\"3b5c0dd2359cc2dd\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/processorRunner.js\":\"1543986299e1364b\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/propertyCellBackfill.js\":\"3c32004ef23eeac8\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/propertyChildMint.js\":\"32d992556b9e7941\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/propertyChildrenProcessor.js\":\"e31b94d8a763b3a4\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/propertyDefinitionChangeProcessor.js\":\"51c51db8ca5e0164\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/propertyDefinitionSynthesis.js\":\"7df409343fc96bd0\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/propertyKeyScan.js\":\"72ba882bf3eaa646\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/propertySchemaResolution.js\":\"e4b4556904274f3e\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/propertyValueEdits.js\":\"8763d009c2e07706\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/raiseProtocol.js\":\"3f72c29b5802772a\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/readBatch.js\":\"511daf449a464a3c\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/readerCatchUp.js\":\"f69e68ae37546fa3\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/refProjection.js\":\"b8e0450bd7bdf1ba\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/referenceTargetLookups.js\":\"789c71614ad049d8\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/referenceTargetProcessor.js\":\"dd5ccb40b4fc0aaf\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/replayMerge.js\":\"9357be5e39ff57f4\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/sqlBinds.js\":\"4f44bbecc82c0f12\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"0cce86c55b06385f\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/syncObserver/arrivalProcessors.js\":\"5289477058c118fe\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/syncObserver/invalidate.js\":\"4fe17fb93b1a9032\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/syncObserver/materialize.js\":\"a2a541ba7551fcee\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/syncObserver/observer.js\":\"cd1d868a6e313acc\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/syncObserver/reconcile.js\":\"571c45b8698ed41a\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/timingMetrics.js\":\"6f368b0c67583c7f\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/treeQueries.js\":\"5592448c60c4db5a\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/txEngine.js\":\"fdf3ef86efa6db85\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/txSnapshots.js\":\"c29df0617990b57c\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/typedBlockQuery.js\":\"59d1b5b8f6baa745\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/undoManager.js\":\"ef23ca8cd2ec0bbd\",\"/knowledge-medium/pr-preview/pr-1981/src/data/invalidation.js\":\"ae11cb014c30776d\",\"/knowledge-medium/pr-preview/pr-1981/src/data/kernelDataExtension.js\":\"3e488d4c0180622e\",\"/knowledge-medium/pr-preview/pr-1981/src/data/kernelPage.js\":\"f8cd8b719a611c2b\",\"/knowledge-medium/pr-preview/pr-1981/src/data/kernelValuePresetCores.js\":\"462d7c5ea9a380d5\",\"/knowledge-medium/pr-preview/pr-1981/src/data/localDbCorruptionSignal.js\":\"cd35a8d552ab7390\",\"/knowledge-medium/pr-preview/pr-1981/src/data/localDbStorage.js\":\"2e8dabbefc6a7b72\",\"/knowledge-medium/pr-preview/pr-1981/src/data/localDbVfs.js\":\"f33285d9d5b343fa\",\"/knowledge-medium/pr-preview/pr-1981/src/data/localSchema.js\":\"c124df2e5ed425e5\",\"/knowledge-medium/pr-preview/pr-1981/src/data/maintenance.js\":\"fa93f79312a9b446\",\"/knowledge-medium/pr-preview/pr-1981/src/data/mergeProperties.js\":\"6a818a8d2dda41d0\",\"/knowledge-medium/pr-preview/pr-1981/src/data/metricsConsoleHook.js\":\"d34e1739acfcdce1\",\"/knowledge-medium/pr-preview/pr-1981/src/data/migrationsPage.js\":\"7520b6e4fb964537\",\"/knowledge-medium/pr-preview/pr-1981/src/data/mutators.js\":\"b85ec688ad453155\",\"/knowledge-medium/pr-preview/pr-1981/src/data/orderKey.js\":\"466ba610443d7be9\",\"/knowledge-medium/pr-preview/pr-1981/src/data/orderKeyPlacement.js\":\"a8aaaa3b3bb74c49\",\"/knowledge-medium/pr-preview/pr-1981/src/data/outlineSurface.js\":\"966f6596db833e8f\",\"/knowledge-medium/pr-preview/pr-1981/src/data/pendingEditorContent.js\":\"a73ea82ad174c001\",\"/knowledge-medium/pr-preview/pr-1981/src/data/pendingUploadsSql.js\":\"09e624869100b147\",\"/knowledge-medium/pr-preview/pr-1981/src/data/pluginStateExtensions.js\":\"bb27c1b173ee8edf\",\"/knowledge-medium/pr-preview/pr-1981/src/data/powerSyncLogger.js\":\"c134ef43665af7db\",\"/knowledge-medium/pr-preview/pr-1981/src/data/projectorRuntime.js\":\"4755608e78735181\",\"/knowledge-medium/pr-preview/pr-1981/src/data/properties.js\":\"695e69632856764e\",\"/knowledge-medium/pr-preview/pr-1981/src/data/propertiesPage.js\":\"3036c8bb0fabf479\",\"/knowledge-medium/pr-preview/pr-1981/src/data/propertyChildren.js\":\"15b05907f952908d\",\"/knowledge-medium/pr-preview/pr-1981/src/data/propertyDefinitionFanout.js\":\"d010098849c8690d\",\"/knowledge-medium/pr-preview/pr-1981/src/data/propertyDefinitionMetadata.js\":\"15b6c4be11d18e2a\",\"/knowledge-medium/pr-preview/pr-1981/src/data/propertyDefinitionRegistry.js\":\"5298dd49b6f5e3b3\",\"/knowledge-medium/pr-preview/pr-1981/src/data/propertyDisplayMode.js\":\"781327576ccf5dd6\",\"/knowledge-medium/pr-preview/pr-1981/src/data/propertyRowCreation.js\":\"52689c3466b5eff9\",\"/knowledge-medium/pr-preview/pr-1981/src/data/propertySchemaCreation.js\":\"5802b3648352e000\",\"/knowledge-medium/pr-preview/pr-1981/src/data/propertySeeds.js\":\"23b630b263c2efd2\",\"/knowledge-medium/pr-preview/pr-1981/src/data/recentsPage.js\":\"9f1f31b0537cf121\",\"/knowledge-medium/pr-preview/pr-1981/src/data/refTargetComparableProperty.js\":\"7a5f44311ac34090\",\"/knowledge-medium/pr-preview/pr-1981/src/data/referenceBlock.js\":\"cb81f12f41bc82e0\",\"/knowledge-medium/pr-preview/pr-1981/src/data/rejectedUploads.js\":\"1d7f8adb8b477db5\",\"/knowledge-medium/pr-preview/pr-1981/src/data/releasePowerSyncConnection.js\":\"18be31be32bb41b9\",\"/knowledge-medium/pr-preview/pr-1981/src/data/repo.js\":\"edf7f9e8a9ac939d\",\"/knowledge-medium/pr-preview/pr-1981/src/data/repoProvider.js\":\"754054f927f44b1c\",\"/knowledge-medium/pr-preview/pr-1981/src/data/rowProperty.js\":\"6c79ccd1f2a36556\",\"/knowledge-medium/pr-preview/pr-1981/src/data/searchFilter.js\":\"e87e705c5f3bf4b6\",\"/knowledge-medium/pr-preview/pr-1981/src/data/seedIdentityLedger.js\":\"a1dcd238147be17e\",\"/knowledge-medium/pr-preview/pr-1981/src/data/stateBlocks.js\":\"e8288d87e2831f02\",\"/knowledge-medium/pr-preview/pr-1981/src/data/structuralEditPolicy.js\":\"70a7d5a0270ce354\",\"/knowledge-medium/pr-preview/pr-1981/src/data/structuralInsert.js\":\"5007addf14351c54\",\"/knowledge-medium/pr-preview/pr-1981/src/data/subtreeDelete.js\":\"1c3272e0a32b3d89\",\"/knowledge-medium/pr-preview/pr-1981/src/data/syncStreamLock.js\":\"cb0158c3232b3a2f\",\"/knowledge-medium/pr-preview/pr-1981/src/data/syncedTableSqlRecognizer.js\":\"38cc410d2fd84fbb\",\"/knowledge-medium/pr-preview/pr-1981/src/data/syncedTableWriteGuard.js\":\"cc691283f2122f03\",\"/knowledge-medium/pr-preview/pr-1981/src/data/targets.js\":\"ae8ca91dc4956962\",\"/knowledge-medium/pr-preview/pr-1981/src/data/typeColors.js\":\"47861b0477de2c7c\",\"/knowledge-medium/pr-preview/pr-1981/src/data/typeDefinitionMetadata.js\":\"ded09754af00f367\",\"/knowledge-medium/pr-preview/pr-1981/src/data/typeDefinitionRegistry.js\":\"a0ffdf0056e11454\",\"/knowledge-medium/pr-preview/pr-1981/src/data/typeExtraction.js\":\"d263211bfe2e927a\",\"/knowledge-medium/pr-preview/pr-1981/src/data/typeInitialValues.js\":\"3cd443c1ead51c3b\",\"/knowledge-medium/pr-preview/pr-1981/src/data/typePropertyGroups.js\":\"6fa1a4ede3240ba7\",\"/knowledge-medium/pr-preview/pr-1981/src/data/typeSeeds.js\":\"eda0835546cd5cbc\",\"/knowledge-medium/pr-preview/pr-1981/src/data/typeTagger.js\":\"5b639d23b7d4279d\",\"/knowledge-medium/pr-preview/pr-1981/src/data/typedRecords.js\":\"de6298d0c53f26a9\",\"/knowledge-medium/pr-preview/pr-1981/src/data/typesPage.js\":\"71405fb64bd329be\",\"/knowledge-medium/pr-preview/pr-1981/src/data/userPrefs.js\":\"6c965df0c7332c70\",\"/knowledge-medium/pr-preview/pr-1981/src/data/userSchemasService.js\":\"39ce0f0a76741475\",\"/knowledge-medium/pr-preview/pr-1981/src/data/userTypesService.js\":\"52a2056b46321c4d\",\"/knowledge-medium/pr-preview/pr-1981/src/data/valuePresetRegistry.js\":\"2aa2b7185a432d6a\",\"/knowledge-medium/pr-preview/pr-1981/src/data/visibleChildren.js\":\"41ec4e7913ee45b5\",\"/knowledge-medium/pr-preview/pr-1981/src/data/workspaceConversion.js\":\"fbf80bde002e42e7\",\"/knowledge-medium/pr-preview/pr-1981/src/data/workspaceFirstSync.js\":\"f420be68cffbc94b\",\"/knowledge-medium/pr-preview/pr-1981/src/data/workspaceIdNamespace.js\":\"d8368b48310a0b77\",\"/knowledge-medium/pr-preview/pr-1981/src/data/workspaceSchema.js\":\"d0a08df2e4cc621e\",\"/knowledge-medium/pr-preview/pr-1981/src/data/workspaces.js\":\"47c7be7b085ee596\",\"/knowledge-medium/pr-preview/pr-1981/src/data/writeAheadLog.js\":\"b02a0257db6ec6dd\",\"/knowledge-medium/pr-preview/pr-1981/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1981/src/editor/BlockPasteShellDecorator.js\":\"a3f6635c5699d015\",\"/knowledge-medium/pr-preview/pr-1981/src/editor/atTrigger.js\":\"fe503e469f4c2e81\",\"/knowledge-medium/pr-preview/pr-1981/src/editor/autocomplete.js\":\"6172bc2276b14154\",\"/knowledge-medium/pr-preview/pr-1981/src/editor/codeMirrorExtensions.js\":\"f2aa02972af29e67\",\"/knowledge-medium/pr-preview/pr-1981/src/editor/contentFlush.js\":\"e44a23d97433af11\",\"/knowledge-medium/pr-preview/pr-1981/src/editor/defaultInteractions.js\":\"5e256f5f714c6e1f\",\"/knowledge-medium/pr-preview/pr-1981/src/editor/editSettleSignal.js\":\"111504f5bc605750\",\"/knowledge-medium/pr-preview/pr-1981/src/editor/insertImage.js\":\"cb2765a2cd7ce4bb\",\"/knowledge-medium/pr-preview/pr-1981/src/editor/referenceCompletionRange.js\":\"56f5329a7c1a293e\",\"/knowledge-medium/pr-preview/pr-1981/src/editor/referenceTargetTypes.js\":\"c8013c39e8561317\",\"/knowledge-medium/pr-preview/pr-1981/src/editor/syntaxContext.js\":\"b672a1f82fa1d44d\",\"/knowledge-medium/pr-preview/pr-1981/src/editor/triggerMatch.js\":\"099c1aa6a9e391af\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/AppRuntimeProvider.js\":\"ce4bba4abe8b60ea\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/BlockFocusShellDecorator.js\":\"0871bcec1d892143\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/ExtensionRenderBoundary.js\":\"6154fae930720485\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/PanelContentRecovery.js\":\"fe3861080ce7b1c3\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/apiCatalog.js\":\"93fa63766939d00b\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/appRuntimeController.js\":\"01a96783b772a080\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/approveExtensionHere.js\":\"17183ecd54fed43d\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/armedCutAppMount.js\":\"0302c5aa9964a81c\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/batchableKeyedStore.js\":\"862d8c09edd199a1\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/blockInteraction.js\":\"14bab04b4c0bf52d\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/blockSelectionAction.js\":\"405357822fe0dee3\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/buildApprovalRecord.js\":\"2480475e2b8cdb66\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/compileExtensionModule.js\":\"833c64000938279d\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/compiledModuleCache.js\":\"53238b9c9128e35e\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/continuousGestures.js\":\"42618df23f84c33c\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/core.js\":\"2ed5389d43cda4b6\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/defaultRenderers.js\":\"ccba09993288a802\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/definitionFanoutAppMount.js\":\"18fc0a2e7f189a3b\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/dialogAppMount.js\":\"cc0a2f10df3dc590\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/dynamicExtensionSeeds.js\":\"ee28c66e3be9c3af\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/dynamicExtensions.js\":\"bea7efecd5545f97\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/exampleExtensions.js\":\"7809bf3c67759387\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/extensionApprovalStatus.js\":\"c3995e081ad8472a\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/extensionImportPolicy.js\":\"8b3893f8a4df1d96\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/extensionLoadErrorToast.js\":\"a5c6f9a6805bcb78\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/extensionLoadErrors.js\":\"c7cf86f1db28b63a\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/extensionLookup.js\":\"c03a6ac86b6755d9\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/extensionToggles.js\":\"e2561bd0ba2b5fec\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/extensionUtilitiesCss.js\":\"5707d683d7fd4563\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/kernelPageDeletionGuard.js\":\"1ed814dd32776270\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/liveRuntime.js\":\"da5cda9aa13891de\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/normalizeExtensionSource.js\":\"f8e6e63a43e3fbe6\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/openExtensionsSettings.js\":\"2af0aaec462f39b4\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/overridesCache.js\":\"4b9b599e08e08917\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/pluginIds.js\":\"46aa7b7037d92677\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/processorRejectionToast.js\":\"9a487a4223ed43f5\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/runtimeActions.js\":\"57c33aa9221a9639\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/runtimeContext.js\":\"59d84d8c0e898bbf\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/staticAppExtensions.js\":\"74df73af9709782e\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/staticDataExtensions.js\":\"3418fb04cd05d686\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/toastAppMount.js\":\"1be419695d4d322f\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/transpileExtension.js\":\"3fc59d0444d5ad3d\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/useOverrides.js\":\"f772fb48bb767e12\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/useShortcutSurfaceActivations.js\":\"637e158970f0454a\",\"/knowledge-medium/pr-preview/pr-1981/src/facets/discoverToggleTree.js\":\"962f8853b9781d9b\",\"/knowledge-medium/pr-preview/pr-1981/src/facets/facet.js\":\"9270369d901c26ae\",\"/knowledge-medium/pr-preview/pr-1981/src/facets/resolveAppRuntime.js\":\"c5a3be4aec74b670\",\"/knowledge-medium/pr-preview/pr-1981/src/facets/runtimeEvents.js\":\"d735ac50fa69d6e2\",\"/knowledge-medium/pr-preview/pr-1981/src/facets/togglable.js\":\"0b546f5d34e2543b\",\"/knowledge-medium/pr-preview/pr-1981/src/facets/variantFacet.js\":\"49053fedc994efb8\",\"/knowledge-medium/pr-preview/pr-1981/src/facets/verbFacet.js\":\"3ebacb3bf7880475\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/block.js\":\"63ceb4928524acee\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/focusedChild.js\":\"b84a36bb5460d7c7\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/propertySchemas.js\":\"6f57f926342a0141\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/typeRegistry.js\":\"f8627dc61da5626a\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/useAncestorCrumbs.js\":\"0675057d336bd4f9\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/useAutocompleteListbox.js\":\"9f4d4bb77959382a\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/useDebouncedSearch.js\":\"7a3072773c74f8c8\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/useDebouncedValue.js\":\"f1b7cbd16c0f73a8\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/useFacetValue.js\":\"3985161e6bb010f5\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/useIsFocalRender.js\":\"bed8939b64c46075\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/useIsReadOnly.js\":\"ee6600102ad75d31\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/useMaterializeBacklog.js\":\"9e882024d830cf51\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/useMinuteClock.js\":\"73792e82477d4441\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/usePanelLayoutProjection.js\":\"82392376cee4f452\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/usePendingInvitations.js\":\"b1ca1cf5e2c3b037\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/useRendererRegistry.js\":\"6d9b7f628e885c99\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/useRetainedFieldRows.js\":\"3ec074ef31fc518d\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/useWorkspaces.js\":\"752e0a6589e7d0f4\",\"/knowledge-medium/pr-preview/pr-1981/src/lib/utils.js\":\"12580cceacf6d37b\",\"/knowledge-medium/pr-preview/pr-1981/src/main.js\":\"6b36322097b1dc0d\",\"/knowledge-medium/pr-preview/pr-1981/src/markdown/MarkdownImage.js\":\"3d0bd6749d389097\",\"/knowledge-medium/pr-preview/pr-1981/src/markdown/blockSeparators.js\":\"ecc1c558d0488fc2\",\"/knowledge-medium/pr-preview/pr-1981/src/markdown/context.js\":\"30f3a11b4d175794\",\"/knowledge-medium/pr-preview/pr-1981/src/markdown/defaultMarkdownExtension.js\":\"3b34fc22d8ea9b23\",\"/knowledge-medium/pr-preview/pr-1981/src/markdown/extensions.js\":\"0fc4728ff10e00e1\",\"/knowledge-medium/pr-preview/pr-1981/src/markdown/renderMarkdownHtml.js\":\"334f4646971123da\",\"/knowledge-medium/pr-preview/pr-1981/src/minimal-editor.js\":\"b7d6e41c2f915dff\",\"/knowledge-medium/pr-preview/pr-1981/src/paste/armedCut.js\":\"895ae0bd8d14e569\",\"/knowledge-medium/pr-preview/pr-1981/src/paste/captureMediaVerb.js\":\"d6ecbea5fb0733c9\",\"/knowledge-medium/pr-preview/pr-1981/src/paste/clipboard.js\":\"5f7df85ce47142cb\",\"/knowledge-medium/pr-preview/pr-1981/src/paste/decision.js\":\"bf9f44fb016d5b4b\",\"/knowledge-medium/pr-preview/pr-1981/src/paste/operations.js\":\"0ea2ed9b0001c26e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/account-header/AccountHeaderItem.js\":\"a9fced1cda2d3bcb\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/account-header/index.js\":\"9bc6c056f4fab1f4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"4f3a58d74de72788\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-dispatch-companion/askAgent.js\":\"da188905a5fb350b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-dispatch-companion/askedStore.js\":\"c540560af779d099\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"7c55e6b63f91953a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-dispatch-companion/chipState.js\":\"9c49e31c1dc74242\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-dispatch-companion/dataExtension.js\":\"87b8ab507e756164\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-dispatch-companion/index.js\":\"d73e9f3176f8e0c2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"ec42d1ba07f77ce7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-dispatch-companion/retryAgent.js\":\"127c3520517d5d16\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-dispatch-companion/schema.js\":\"3c344ae0d8a8fd05\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/AgentTokensDialog.js\":\"d8bc6492d3ad064d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/BridgePairingDialog.js\":\"828968cb26584ceb\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/addMedia.js\":\"05d046edef7d65a5\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/agentViews/backlinks.js\":\"fc8c5c26750fb849\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/agentViews/block.js\":\"2c69815baef33134\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/agentViews/context.js\":\"586990bace466656\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/agentViews/displayIds.js\":\"50fc989f6bba2183\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/agentViews/index.js\":\"fda7e02b3448a5e8\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/agentViews/outline.js\":\"8fd5f3ec694a40a0\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/agentViews/properties.js\":\"c9e455384df339c3\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/agentViews/refs.js\":\"9b28aa2667dc0d99\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"1244a539337c90f9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/agentViews/search.js\":\"a4f2e0ef3c2fa4cf\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/agentViews/shared.js\":\"8c5506ce4bc4ec12\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"4309abd227261e32\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/agentViews/text.js\":\"649dbd37f1cfa0b2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/agentWrites.js\":\"0633c71af572734c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/authoringCatalog.js\":\"78a413a133ad72a3\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/blockRefTargets.js\":\"d1cbaa9d199e6691\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/bridge.js\":\"14379a9089a4b963\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/bridgeLoop.js\":\"bafbfd06806a6a8c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/changeHistory.js\":\"025c1494511312ef\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/commands.js\":\"d804255d513ed3b2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/commentsCommands.js\":\"908f9b6fc9b742ac\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/dataExtension.js\":\"ed737e22e7019921\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/dataModelGuide.js\":\"48bc7cd5638f5915\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/dayPropertyInputs.js\":\"6b131e1074d33280\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/describeRuntime.js\":\"15c07a6481d06b7f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/extensionLint.js\":\"86a6f3d130a80533\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/grainAudit.js\":\"7f0cbb13682a2226\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/healthCommand.js\":\"18849f0767ed61cf\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/index.js\":\"47a52bd784dd18a1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/presetIdentity.js\":\"fb58e617d8c44e62\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"820721cc2763d910\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/readMedia.js\":\"aec6367f0177c03a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/schema.js\":\"7d678dcc507f4bf0\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/serialization.js\":\"b75ca4c323afa9cc\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/targets.js\":\"1b5731747e92f4e1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/tokens.js\":\"6e3cc35271f91a0e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/watchEvents.js\":\"f0113b39e40f53d0\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/workspaceGuard.js\":\"3a572a07d6060aa4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/writeCommands.js\":\"dbe7924798702ced\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/alias/AliasCollisionToast.js\":\"11eebf919b5740ae\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/alias/DuplicateNameBanner.js\":\"414ed68d88d24c0b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/alias/collisionMerge.js\":\"b0f7e1f1c18afe4a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/alias/dataExtension.js\":\"ae74be21fab4639e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/alias/index.js\":\"a59db2579d870caf\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/alias/mergeCollisionAction.js\":\"f8910b27b14fdc33\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/alias/pageStyling.js\":\"27c493e722aef74c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/alias/rejectionToast.js\":\"c5c73774bda3894c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/alias/syncProcessor.js\":\"15f7b1ae58db7598\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/actions.js\":\"2b39179a5f81f0be\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/addComment.js\":\"0c5579a8f66c20f9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/anchor.js\":\"acb52c71870738d2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/anchorState.js\":\"4d946e87b87e406d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/commentCard.js\":\"a989f5cecbafad8c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/commentLinks.js\":\"bf621ad842228970\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/commentMoveActions.js\":\"7c2ccaceae401b33\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/commentTargetPicker.js\":\"848cad4e22a55c44\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/confirmThreadDeletion.js\":\"e641756671b2b9c8\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/container.js\":\"9dafc5f2dbca0f59\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/dataExtension.js\":\"b1a72e0029f1fcc6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/deleteComment.js\":\"cd318df532edd0e9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/highlights.js\":\"10fe61095d61960a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/index.js\":\"25a2004ab67237e1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/linkedCommentsPill.js\":\"cc09aad9499ecf7b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/margin.js\":\"17c4060820e7aa76\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/marginAnchorLinks.js\":\"6093e1b300e6bc12\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/marginSchema.js\":\"7dd4a62bbb853dfa\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/newComment.js\":\"975bc91b1403733d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/placement.js\":\"d718c35f20431c78\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/queries.js\":\"d7aa9c83bca951ad\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/quotePosition.js\":\"db37e4b60200eabd\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/quotedIn.js\":\"39d03c5be2c9df4c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/quotedRange.js\":\"b0aca6d8fc762f7f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/rangeRefs.js\":\"72008e159b275926\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/readHighlights.js\":\"3756750b228368d3\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/readSelection.js\":\"5933dd3f7a18fdd2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/readSelectionUi.js\":\"973ea72cc8566227\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/reanchor.js\":\"8df557d2b4d8f7f2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/schema.js\":\"10dd1e5dac8ebd86\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/scope.js\":\"d882f2089b9ebe5c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/scopeThreads.js\":\"83d7bd616fddf9f4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/splitRetarget.js\":\"97c1c41545cb80de\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/suggestionCard.js\":\"e5299d7b5a649992\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/suggestions.js\":\"b92a3fd05fe6797f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/summaries.js\":\"fedfb1aa91f46354\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/summaryBatch.js\":\"ccc6bcf2d4addb88\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/surface.js\":\"b5d3fa4da0470a26\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/threadNavigation.js\":\"7552614c0dfeb843\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/threads.js\":\"3327b2915fa9a18d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/ui.js\":\"9f17a580da367dfa\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/uiStore.js\":\"fe679bd5ca6cc61d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/app-intents/appIntents.js\":\"3391090b8d4b05c8\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/app-intents/index.js\":\"64b6256cd85c62cc\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/app-update-prompt/index.js\":\"9a3865dc81eef08b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/app-update-prompt/status.js\":\"7898ea7d9b8813c9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"573b9157564b5205\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/MediaBlockRenderer.js\":\"f27cd6c31f173bab\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/MediaDownLaneReplicator.js\":\"4938456274df7175\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/MediaUploadReconciler.js\":\"9cb5cba85d8ad7be\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/assetDownLane.js\":\"47449ae3e9f70f4d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/assetResolver.js\":\"c5b64571a90d367f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/assetUpload.js\":\"fc9d7f66867496c6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/attachmentCleanerIO.js\":\"6141f773285d7b2f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/audit/supabaseAuditIO.js\":\"8fe0ef779f72adde\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/blobStore.js\":\"21461da2c08453fe\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/browserMedia.js\":\"0c19e7950c325f33\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/byteStore.js\":\"4f26fbec34866628\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/cleanerIO.js\":\"3b8665bdb9774d9e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/cleanupAttachments.js\":\"c1fb96ba77c72453\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/dataExtension.js\":\"df11eca4b897899c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/downLane.js\":\"7344a9a37057893a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/index.js\":\"db0322b69328b29e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/insertImageContribution.js\":\"d5f1fe26fffadd04\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/laneArming.js\":\"2532d134605d888e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/laneLock.js\":\"c779881bba6d7050\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/mediaBlock.js\":\"54f668c315aa9f48\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/mediaCapture.js\":\"9d324ed644716079\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/mediaLanes.js\":\"678a498168e17b77\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/mediaViewers.js\":\"8e604b6132266d95\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/mediaViewersFacet.js\":\"f6511cebeaeb0fd4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/pasteCapture.js\":\"5761198584e77d24\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/resolver.js\":\"4c7a4f51e760350c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/retryUploadsAction.js\":\"bb5e15bba274b8df\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/storagePaths.js\":\"76a954ae4a0d9a1a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/uploadDrain.js\":\"8795b7445d93f043\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/uploadLaneStatus.js\":\"fba7ab16201610fc\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/uploadReconcile.js\":\"080b2ca40ef4a968\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/uploadRecovery.js\":\"8cb95c3b720f8f0c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/uploadStore.js\":\"f248f35c6a2772bd\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/useAssetObjectUrl.js\":\"28275be3807d2f80\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"f2cb9e601aca5d32\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks-view/BacklinksViewSection.js\":\"d7690937e57ff544\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks-view/facet.js\":\"f611aeb4ed06fa1f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks-view/index.js\":\"8336da71e592ea6b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks-view/prop.js\":\"d811e0002ad9edf7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/BacklinkFilters.js\":\"e6ee0620bbe7dd7c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"190c64c4f8445cda\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/BlockEntry.js\":\"45f0b66550059a78\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/LinkedReferences.js\":\"da1e21bc72d2a357\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"28262e44c4dd108f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/dailyNoteDefaults.js\":\"6078a501f6c5df3c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/dataExtension.js\":\"0710a1a84bf8aa24\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/edgeExclusions.js\":\"03f0f4d664d811e9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/filterProperty.js\":\"2731d5352f857381\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/index.js\":\"5319ef5a21ae6b12\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"2d28deb331bf9db9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/inline-counts/applies.js\":\"73d8c36f5c5c418b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/inline-counts/countQuery.js\":\"de24ec881373b012\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/inline-counts/expansionStore.js\":\"84f3c6603c714367\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/inline-counts/index.js\":\"7a7491d409c23358\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"f32d88d412bf83ad\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/presentationInvalidation.js\":\"e3d91d1672d27787\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/propertyEditorOverride.js\":\"b04f4adf8182caf2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/propertyFilter.js\":\"ec19ccb218310c34\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/query.js\":\"0bcaea001f9e54ca\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/resolveFilter.js\":\"d08cc7ae21008361\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/sourceBatch.js\":\"af0fa08d55d28efc\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/sources.js\":\"683134759519c4e1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/useBacklinks.js\":\"b77a67722ee0ea86\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"6ec7219f654c174b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/birthday/BirthdayCelebration.js\":\"cfaadcd104cd4869\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/birthday/BirthdayOverlay.js\":\"8afb75d87c510c61\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/birthday/gate.js\":\"cd3ab3b9d684ec13\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/birthday/index.js\":\"b2e39a1f6f96ba9c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/birthday/wolfTheme.js\":\"eada1c63871c0199\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-drag/BlockDragLayer.js\":\"bbf47e6c79b9cef1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-drag/dragController.js\":\"4191ff297c945e97\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-drag/dropTarget.js\":\"1f19259aebf22881\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-drag/index.js\":\"f7dbf370f5a0d10b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-drag/projection.js\":\"d17ee01513639bfe\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-info/BlockMetaCard.js\":\"cf22c101c6393b02\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-info/index.js\":\"f6290f0a4292d2d0\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-tagging/AddTagDialog.js\":\"03f71ed04533c3a6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"84a613764844891b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-tagging/TagNameIssueHint.js\":\"ebf6650b85decb3f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-tagging/addTagAction.js\":\"8b5ad0bbe76484ca\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-tagging/appendTag.js\":\"49ad37decbba245e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-tagging/config.js\":\"173e585a5791a84f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-tagging/dataExtension.js\":\"a1bcab095ae3833b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-tagging/index.js\":\"b0c399888a6a93db\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-tagging/propertyEditorOverride.js\":\"2e80e1b722355c41\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/breadcrumbs/BreadcrumbList.js\":\"ca49c007806c23de\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"b9f520443e4d894e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/breadcrumbs/Breadcrumbs.js\":\"81264287bdab605f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"e4f4f9aa3e8ce81e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"034a79fa82439799\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/breadcrumbs/index.js\":\"3a873fc7441b5ad5\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"8aab709d2b139e70\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/character-counter/CharacterCountItem.js\":\"e91c5f4f7b62ee5b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/character-counter/ProfilePropertyEditor.js\":\"908c96405afc72bb\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/character-counter/actions.js\":\"b65f01b6d127c6b6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/character-counter/blockType.js\":\"d32c63e81d821134\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/character-counter/charCount.js\":\"757f6900af55e1d9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/character-counter/dataExtension.js\":\"c4629668bca77d3f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/character-counter/index.js\":\"9845f57bed1a71b4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/character-counter/profiles.js\":\"21e7dae3f4d1e6c6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/character-counter/properties.js\":\"3b2099473fc203fa\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/character-counter/subtree.js\":\"72ce95bbf19d2049\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/character-counter/textCounts.js\":\"1b15ff723037e228\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/colemak-keybindings/index.js\":\"a2b159f9295ad190\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/command-palette/CommandPalette.js\":\"a21fa01ef0175f35\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/command-palette/HeaderItem.js\":\"087f173028adbfd2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/command-palette/context.js\":\"6e1b5b25ff8bf02c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/command-palette/index.js\":\"b06d66b17b3239bf\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/command-palette/selection.js\":\"9c6229f9431015ae\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/command-palette/toggleStore.js\":\"21dd657bf27a9a96\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/command-palette/useCommandPaletteActions.js\":\"a0e70d7530353b94\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/contributors/ContributorBadges.js\":\"e0eb74d69b25d112\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/contributors/ProfilePicture.js\":\"adaa537d38fdae67\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/contributors/author.js\":\"b79153874ff203b4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/contributors/codeMirrorExtensions.js\":\"7e06332989048134\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/contributors/dataExtension.js\":\"32646b2d516632d0\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/contributors/index.js\":\"e992ef9e4a953ed7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/contributors/mentionAutocomplete.js\":\"73ecb1ac122813c7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/contributors/processor.js\":\"7ef4d053d1705519\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/contributors/profiles.js\":\"465872cd20468e7f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/contributors/queries.js\":\"dea9a14567fad054\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/contributors/schema.js\":\"62aecbd2a6ad86a0\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/contributors/useCommentAuthor.js\":\"7503e3d7c60e968c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"96225dd40741282a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/cursor-follows-scroll/followOrigin.js\":\"c250e625b225ecf1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/cursor-follows-scroll/index.js\":\"54d45fef85c97184\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"0e499a58b8ea331a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"af91785331287beb\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/CalendarGrid.js\":\"8f92687aaa55b010\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/DailyNotePicker.js\":\"673a3c26a6946497\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"f5aa27d938447c23\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/DateNavDecorator.js\":\"aaf7fedb03efc308\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/DateScrubOverlay.js\":\"119e7f4600366665\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/DayPropertyControl.js\":\"a6883548eee147d4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/DayValueReferenceControl.js\":\"ee259f743eaf341c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/HeaderItem.js\":\"3f01afc49d6f8e25\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/ReschedulePicker.js\":\"629703d5e421e76e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/SpreadDatesDialog.js\":\"7003dbad4576d491\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/actions.js\":\"29c6a377480fce4d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/blockDateAdapter.js\":\"fe66229d41acc458\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/calendar.js\":\"9825f57fa95cc2c2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/dailyNotes.js\":\"63569ae757630851\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/dataExtension.js\":\"069a1d0323d53f0d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/dateScrubActions.js\":\"0c13d3e0bcb0d8b5\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/dateScrubGesture.js\":\"3557301ef177cc2f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/dateScrubGestureActions.js\":\"8bd95f8df0821a11\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/dateScrubRecognizer.js\":\"d6eb2ebf79e33aec\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/dayProperty.js\":\"5291b15c6f03a359\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"f598c3eb1c91ce4d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/deletionGuard.js\":\"fb3f82862d4beb49\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/dueQuery.js\":\"cd01bd0237f623e0\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/index.js\":\"9e180f951a071fd1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/landing.js\":\"b99a613dcd12b832\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/localSchema.js\":\"a224e94d91d2f684\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/referenceDateAdapter.js\":\"863ec85a50a4c5a2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/rescheduleAction.js\":\"0305c069f98b787b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/schema.js\":\"ec30c9b120eaf7b1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/spreadBlockDates.js\":\"3af8cb022f37e84b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/spreadDatesAction.js\":\"666c64a8dcd5fa5f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/today.js\":\"11b33a0985516e20\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"a403dbf7db676dca\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"9ec48b38840584f3\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/data-integrity/audit.js\":\"9446c61661746883\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/data-integrity/auditAction.js\":\"398bc795db5b0544\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/data-integrity/auditRanges.js\":\"ea7a3d1c4b87b225\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/data-integrity/diagnosticsSource.js\":\"cca71ee6d30b6572\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/data-integrity/divergenceScan.js\":\"e6ec851b2c84606c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/data-integrity/index.js\":\"da0b653f5f22835a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/data-integrity/propertyChildrenChecks.js\":\"281614c61faae632\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/data-integrity/referencesMirror.js\":\"4d12f0a09a4d9f4d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/data-integrity/rowJson.js\":\"3fc52b0635ad7bbd\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/data-integrity/schedule.js\":\"fcf45c2d598a1a37\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/data-integrity/store.js\":\"dfd6a2e0735b924a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-maintenance/action.js\":\"a877b79156318e80\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-maintenance/index.js\":\"6930fcda63a02a91\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-maintenance/plugin.js\":\"73734f46becb84a0\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"bcb5087f4af74d77\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-mirror/actions.js\":\"622ba8d0370364c9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-mirror/changeMarker.js\":\"20f1fa063cb09ead\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-mirror/diagnostics.js\":\"305852981e5b3bf1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-mirror/fileSystemAccess.js\":\"6fae618fd3eab627\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-mirror/filenames.js\":\"55d423e645d10762\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-mirror/index.js\":\"66dc0b08b3113b0f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-mirror/mirror.js\":\"3effe0ef0012aebb\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-mirror/runLock.js\":\"0cfde2bd1d8dbb46\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-mirror/runtimeHealth.js\":\"a9196e3f276a2e65\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-mirror/schedule.js\":\"f126d01114ce5971\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-mirror/store.js\":\"8b494614ecb4c13d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/default-themes/index.js\":\"2c162899f7352f88\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/default-themes/themes.js\":\"e668d2ed862e2966\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/diagnostics/facet.js\":\"d02746b7e1d69754\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/diagnostics/useDiagnostics.js\":\"81a62a2dd8f56864\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extension-prompts/dismissals.js\":\"59ebdf4f474e6984\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extension-prompts/index.js\":\"b9a0dd3221693717\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extension-prompts/status.js\":\"ec01a0e2edc22f8d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extension-prompts/store.js\":\"7c6239915e24cfef\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"cd42b775272a51f2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extensions-settings/ExtensionsSettings.js\":\"daa83ae7e17bc2db\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extensions-settings/actions.js\":\"33203e93c88f2de6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extensions-settings/config.js\":\"84a630d26e6bc6bc\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extensions-settings/dataExtension.js\":\"d43afd3c6a098121\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extensions-settings/effect.js\":\"d182c8f94adad7eb\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extensions-settings/index.js\":\"3370dc96229c2e2a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extensions-settings/propertyEditorOverride.js\":\"e2deed7551012aa4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extensions-settings/useToggleTree.js\":\"eb5e4a07b811ba67\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extract-type/ExtractTypeDialog.js\":\"63f675f66abf23d1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"847b5a285dca48e0\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extract-type/PropertyShapePicker.js\":\"922466c7556e2c4d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extract-type/action.js\":\"47e202bc1c915ff2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extract-type/index.js\":\"e28b2a3afd209286\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/find-replace/FindReplaceDialog.js\":\"522897be9c2afe24\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/find-replace/HeaderItem.js\":\"c9eeb388a636dc91\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/find-replace/dataExtension.js\":\"f848fec5eede6e6f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/find-replace/index.js\":\"aa6488847da57fae\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/find-replace/search.js\":\"86523fa27b2d92fa\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/find-replace/toggleStore.js\":\"0a0ddfa2bbcdb00c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/LocationPropertyEditor.js\":\"dc28bce31ebe58c6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/MapView.js\":\"5c765e4bdbe10756\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/blockTypes.js\":\"94c10e6f2bde83a4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/codeMirrorExtensions.js\":\"8866318c87c08c2a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/createOrFindPlace.js\":\"0eadb2a06b5f01ce\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/currentLocation.js\":\"79f60cc8e6356006\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/dataExtension.js\":\"fbf882e54973d4b4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/geoContentDecorator.js\":\"15f3009fd73e8a9c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/googlePlacesClient.js\":\"4b30bf892019c867\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/index.js\":\"17e9405938b71804\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/locationsPage.js\":\"d5bea4f92cd2a2d4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/mapViewport.js\":\"519522894e773d2a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/pickCurrentLocation.js\":\"1fdbac2f30ecaad9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/placeAutocomplete.js\":\"5b6e4f8dc96bf5ef\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/placeNameCollision.js\":\"b18fb00fcb7cea09\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/properties.js\":\"91149f8f43154c00\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/propertyEditorOverrides.js\":\"9bd3f81f57d4202e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/query.js\":\"c7134371b19d628c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/usePlaceSearch.js\":\"901bdab2176f43be\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"fb23d904efe02ce2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"d1382adeb6dd98ae\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"ae10f649e6de6e9b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/grouped-backlinks/config.js\":\"58f84fc01af24267\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/grouped-backlinks/dataExtension.js\":\"64cfbee4b50b2079\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/grouped-backlinks/facet.js\":\"1576038e3d7100f6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/grouped-backlinks/grouping.js\":\"2942749b16cd8fc8\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/grouped-backlinks/index.js\":\"d2859a81a13f1db4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"508a5f90e985799d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/grouped-backlinks/query.js\":\"ae206c4675db14cd\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/grouped-backlinks/resolveConfig.js\":\"5b8c56eedf033575\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"6f4e4677e709167b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"8bc574143c7cf63d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/html-document/HtmlDocumentContent.js\":\"902f5b46085992fd\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/html-document/HtmlFrame.js\":\"1177eef68bb0ee5c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/html-document/actions.js\":\"2335e73a3827354a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/html-document/blockType.js\":\"9ecddc8b7333afa3\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/html-document/confirmRunScripts.js\":\"89c379090bdd3074\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/html-document/dataExtension.js\":\"24b85bd799f75aa8\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/html-document/frameAnnotations.js\":\"656eb503f8aff2af\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/html-document/frameDocument.js\":\"19cfd40fb915fb2f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/html-document/frameTheme.js\":\"41a7e7ffb046f696\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/html-document/index.js\":\"d40cf5274afee7df\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/html-document/scriptConsent.js\":\"1637cb5ff59a8fed\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/html-document/sourceMap.js\":\"cfd76a9799a061b7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/html-document/useDocumentScripts.js\":\"8a0648c87f9dc2e0\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/interaction-metrics/index.js\":\"afeb92a4b9d1e080\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/interaction-metrics/record.js\":\"9b16958421ec6e0d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/interaction-metrics/recordStore.js\":\"f7dfe81c3b29536a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/interaction-metrics/responsiveness.js\":\"724dc5eceedf3bc6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/interaction-metrics/schedule.js\":\"c060ab945e3e8106\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/interaction-metrics/sessionContext.js\":\"282e23d3d101f729\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"2809483ece2a0b32\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"63e1a35bbf92eee1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/keybindings-settings/actions.js\":\"6727e3b4603f8f76\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/keybindings-settings/config.js\":\"400b4ebbbbbdb084\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/keybindings-settings/dataExtension.js\":\"2d72376897e7129b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/keybindings-settings/effect.js\":\"84bf40bace7539d9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/keybindings-settings/index.js\":\"afc7408dbd28a366\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/keybindings-settings/keyCapture.js\":\"c72aafe522479900\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/keybindings-settings/overrideStore.js\":\"0cab93d96481ab8a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"be17c9b22ba308e3\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/left-sidebar/HeaderItem.js\":\"b2474615edb48f99\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/left-sidebar/LeftSidebar.js\":\"4348a589365341f2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/left-sidebar/actions.js\":\"682ed9c06e961e88\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/left-sidebar/facet.js\":\"f0c854c59eb8b92d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/left-sidebar/index.js\":\"c913fbaa62809f6c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/left-sidebar/shortcuts.js\":\"9b7cf9e5bb04a630\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/left-sidebar/toggleStore.js\":\"a948be34e3b35d60\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/merge-blocks/MergePicker.js\":\"2eacd43d1b75dd48\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/merge-blocks/index.js\":\"618bd19f35444dba\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/merge-blocks/mergeAction.js\":\"d1e87407bb86d595\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/merge-blocks/strategy.js\":\"f89b6624da55d35e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/mobile-bottom-nav/Button.js\":\"ad7ff3dca82352cd\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"399eedb7288b87b4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/mobile-bottom-nav/defaultItems.js\":\"c428b4b350dd1120\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/mobile-bottom-nav/facet.js\":\"3e452f91619dbe95\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/mobile-bottom-nav/index.js\":\"f99864da752d2c68\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"aa9ac594d991f128\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/mobile-keyboard-toolbar/actions.js\":\"e94259e9a6a9c59a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"3f8f031292d0c1f0\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/mobile-keyboard-toolbar/facet.js\":\"51d6dab5f92d4acb\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/mobile-keyboard-toolbar/index.js\":\"78a594f644dd8d4f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/move-blocks/MoveDestinationPicker.js\":\"c9687072080c1b85\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/move-blocks/blockSubtreeMembership.js\":\"8b4e0e09daad6843\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/move-blocks/contextMenuItem.js\":\"2f8c556d0529409b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/move-blocks/index.js\":\"051b530c465f1f36\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/move-blocks/moveAction.js\":\"17d7f4677d95932f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/move-blocks/moveBlocks.js\":\"a5e45a37fb0611bf\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/move-blocks/selectionAfterMove.js\":\"43470d2473281d89\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/onboarding/TutorialBanner.js\":\"a87b9b68ac504a4c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/onboarding/action.js\":\"22e976735612909d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/onboarding/bannerDismissal.js\":\"0e30585bd8a587ba\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/onboarding/documents/cheatSheet.js\":\"3fe351c32e2dae9b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/onboarding/index.js\":\"60393ebf2dea2eca\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/onboarding/keys.js\":\"0b24ad98cbf5cc75\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/onboarding/landing.js\":\"2376f90bd9bbfef1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/onboarding/outline.js\":\"44d0b3a1c7200aba\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/onboarding/seed.js\":\"1b25dc633cd3c254\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/perf-monitor/PerfTrendDialog.js\":\"d7c98845f9eb0de7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/perf-monitor/analyze.js\":\"eb06cbfb07fec8d9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/perf-monitor/diagnosticsSource.js\":\"e5f517b57bedbb2d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/perf-monitor/index.js\":\"5c7b145fe01efacd\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/perf-monitor/load.js\":\"3c5198d076a49ecb\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/perf-monitor/monitorRun.js\":\"ddcd45d23f18f506\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/perf-monitor/schedule.js\":\"0bd17a54d7550de4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/perf-monitor/series.js\":\"e99889c9c54b4ba0\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/perf-monitor/store.js\":\"73c67f511da3ae83\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/perf-monitor/trendAction.js\":\"569f7e35b3852877\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/perf-monitor/verdict.js\":\"6e4f1ed55fa428d7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/plain-outliner/clickToEditAction.js\":\"b117eea60c422b58\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/plain-outliner/index.js\":\"15be1f48d82358a3\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/plain-outliner/interactions.js\":\"a122d4ae7e994564\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"788a307cf2ff1b24\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/properties-migration/MigrationGate.js\":\"4ed050dd8585b972\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/properties-migration/MigrationGateDialog.js\":\"8d762eb2b82c1e41\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/properties-migration/action.js\":\"775ada8c6a0f6ae2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/properties-migration/index.js\":\"fda47eadad08cefd\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/properties-migration/localRunMessage.js\":\"c591ce9632197ff8\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/properties-migration/plugin.js\":\"5090847fc713b707\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/properties-migration/progressReport.js\":\"5df77767361abbbb\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/properties-migration/sweepProgress.js\":\"491ff21a8b26f744\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/property-rows/FieldRowRenderer.js\":\"9c793c28b2cff210\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/property-rows/ValueRowRenderer.js\":\"a5a38bf1896c063a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/property-rows/actions.js\":\"5945585347be128a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/property-rows/autocomplete.js\":\"85d01da00b9a8c5f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/property-rows/fieldRow.js\":\"81276c8c9304073c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/property-rows/index.js\":\"367084fa5da0e618\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/property-rows/referenceWarning.js\":\"db94f16ed8c26ffa\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/property-rows/valueAutocomplete.js\":\"5631f58a920d47fc\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/property-rows/valueSchema.js\":\"f244d9821da9ee2e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/quick-find/HeaderItem.js\":\"70fb5935b4485b90\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/quick-find/QuickFind.js\":\"4b2defbd93899846\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/quick-find/index.js\":\"fd18ac3dfdfd4fd8\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/quick-find/recents.js\":\"f68e606f939fc44e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/quick-find/resultItems.js\":\"133132e8e1425ceb\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/quick-find/selection.js\":\"745c93dcd9ff7c8b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/quick-find/toggleStore.js\":\"721e1bb36ad4080e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/recents/HeaderItem.js\":\"872cfce1271343fa\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/recents/RecentsPageBlockRenderer.js\":\"6601c0909eeee963\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/recents/grouping.js\":\"93dcde4216a567dd\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/recents/index.js\":\"34b47548250b35ab\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/recents/target.js\":\"702943091b761ef7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/codeMirrorExtensions.js\":\"88f0507106ab4259\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/contentPrefill.js\":\"330c9f084ea16e77\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/dataExtension.js\":\"cd3cd3bab25cd321\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/index.js\":\"4b33181b5cd737e6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"95ec1e58d34b34b6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/invalidation.js\":\"6e63e6173de105bb\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/localSchema.js\":\"c7ca9e8ef9219969\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/markdown/blockrefs/index.js\":\"6e16f136cfc34b7f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"cc7b53a21e788a6e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/markdown/index.js\":\"71ff7a854f7265dd\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/markdown/referenceNode.js\":\"cfaeac3aa0dab81e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/markdown/remark-reference-occurrences.js\":\"697b3dca25ca7e14\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"6967ea80b20a84d6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/markdown/wikilinks/index.js\":\"ba200c1d550aab5a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"3ebf8af193cad284\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"43c4a0d8a8235f9f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/mergeRetargetProcessor.js\":\"f8dfde2b2a0ce34c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/parseFence.js\":\"c9e86e53846cbe34\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/referenceParser.js\":\"e2a2e4aa2cd0117e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/referenceProjection.js\":\"26454d0105d14674\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/referencesProcessor.js\":\"dfdf5202a6f80092\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/renameProcessor.js\":\"7092980de828cb89\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/spanReplacement.js\":\"5d61c920888b6aa2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/rich-paste/htmlToOutline.js\":\"42ceabd2b8e03a2a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/rich-paste/index.js\":\"b2d627c3a48c9de0\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/rich-paste/normalizeClipboardDom.js\":\"d08a32740b6a50d7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/rich-paste/pasteDecision.js\":\"82ec82cbdddabc67\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/action.js\":\"8d88b056abdb7d90\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/blockIds.js\":\"0744c9c21cdc9317\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/content.js\":\"784800d87c6ab5f2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/effect.js\":\"708ed39e42603ea0\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/ids.js\":\"257acd8fa19486ca\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/import.js\":\"ac503c4bccd9e624\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/index.js\":\"4c154f454cfd4a57\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/plan.js\":\"01ed2450441c5e46\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/plugin.js\":\"65544a40986c4406\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/promotion.js\":\"1400861b8d921320\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/properties.js\":\"a000123a905b8d10\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/references.js\":\"52e84fa2925834a6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/report.js\":\"52716a930a58ceb4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/roamMemo.js\":\"6b5f2fb6f1d8d21d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/runtime.js\":\"3c63e5c86f0d3232\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/schemaReconciliation.js\":\"c7bfd3137c4dde3b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/srsMarkers.js\":\"990d0082f1553b6d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/todo.js\":\"bbfceb62129838f0\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/typeCandidates.js\":\"a84bcfce6062d5d4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/types.js\":\"a770bacfa8ecdbe5\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/search-health/index.js\":\"609eefc159caa862\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/search-health/store.js\":\"ca8adbf41267a71c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/shortcut-help/HeaderItem.js\":\"76a8955cc8f01627\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"229a70971bae6c26\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/shortcut-help/index.js\":\"bf6726c9e77cfe71\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/shortcut-help/model.js\":\"419159d507038d02\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/shortcut-help/toggleStore.js\":\"5cb7452ea2ec07a9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/shortcut-help/useKeyInspector.js\":\"63c417ad120353e6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"dbbd17a4ec42ad8f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/spatial-navigation/ShellDecorator.js\":\"26a497bd0240105a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/spatial-navigation/actions.js\":\"d51ee01e36cb5c5d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/spatial-navigation/exclusionsFacet.js\":\"18ce4bbe33e1b2ee\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/spatial-navigation/index.js\":\"4f98a49086212c9e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/spatial-navigation/shell.js\":\"a42f36a2b16a3ea1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/spatial-navigation/surface.js\":\"a4b5dacae9b7a584\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/spatial-navigation/walker.js\":\"f6f04f6df310ca80\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-rescheduling/RescheduleToast.js\":\"9b8450f9b2c5702d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-rescheduling/dataExtension.js\":\"2d18a5f109b3afc4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-rescheduling/index.js\":\"b47c91a268a0968e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-rescheduling/indicator.js\":\"132911d2cc6147ce\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-rescheduling/moveSrsState.js\":\"7dd2c51153454d3b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"35dccd11d69b3f6f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-rescheduling/scheduler.js\":\"e2f2c5e8f546d654\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-rescheduling/schema.js\":\"8e8ad4e272309fa2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"9e3a9598f7dfd8d5\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-rescheduling/srsClipboard.js\":\"c99e924aa5ef721c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"2ee454d3e25801f9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/DailyNoteReviewHint.js\":\"7ac3e704fb8c2193\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/DeckPicker.js\":\"058533f9f89c11da\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/ReviewControls.js\":\"029c5cc2ca45f3f7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/ReviewDeckRenderer.js\":\"5fe32630343de7cf\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/ReviewSession.js\":\"904d2728d814828a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/actions.js\":\"c6d02b2c40d956f3\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/archive.js\":\"f09f3673e50d3d95\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/dataExtension.js\":\"9a5ceccbb2d60fb4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/deck.js\":\"986d662fb32c5e2e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/dueQuery.js\":\"189778e7ae79a35a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/gradeDecision.js\":\"8c68a10f52f32f7f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/index.js\":\"625855797646ab0e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/keyHints.js\":\"30c92e98bd98f83e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/reviewCardLayout.js\":\"aa46a5dccdf21782\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/reviewProgress.js\":\"4aef0675ac3b5235\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/schema.js\":\"12d4328a856a5639\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/useDueCards.js\":\"45fb21c585ebd094\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/startup-metrics/index.js\":\"3f1aa4d49f21fee5\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/startup-metrics/record.js\":\"f0fd6fc092b224ab\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/storage-persistence/index.js\":\"ecd4846ac5eff80b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/storage-persistence/persistenceStatus.js\":\"7f972745918c09fe\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/storage-persistence/requestAction.js\":\"a3d93497d356d571\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/supertags/TypeChipsDecorator.js\":\"c876b91d1d03fc78\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/supertags/codeMirrorExtensions.js\":\"aa01a52441e30eeb\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/supertags/index.js\":\"416a012a0ab90e11\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/supertags/typeAutocomplete.js\":\"9c58b8c8e31d3ca2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"9390100d38196edf\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/swipe-quick-actions/actions.js\":\"343c5334b8a27cd1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/swipe-quick-actions/anchor.js\":\"b47e791c2ba7f9eb\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/swipe-quick-actions/events.js\":\"b7401932197f56f4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/swipe-quick-actions/gestureActions.js\":\"8cb565354ca1c306\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/swipe-quick-actions/index.js\":\"692666bcca5543ad\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"014badf5655fed32\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/sync-metrics/collect.js\":\"a4c43a2765cf4ce9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/sync-metrics/index.js\":\"16da5a7f72bbe81e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/sync-metrics/record.js\":\"a1066d8f49c4ac24\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/system-status/RejectionDialog.js\":\"4c13db71d5bb426b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/system-status/SystemStatusHeaderItem.js\":\"b34da4c64f5a84f1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/system-status/index.js\":\"cf8dfb88d07617b7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/system-status/model.js\":\"c8a9c96e5452120e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/system-status/queueCounts.js\":\"d8191ef4ddbd331b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/system-status/rejectedHelpers.js\":\"a8fcdc329bae263a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/system-status/rematerializeAction.js\":\"963c4f13823e0cfc\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/system-status/useHysteresis.js\":\"0058b9fb199ce661\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/ColumnHeaders.js\":\"953a9cde2b78172f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/QueryUi.js\":\"467cefc9fa09d8a8\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/TableLayout.js\":\"e7aa31e9721e7812\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/actions.js\":\"2369e6f324b06478\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/cellEdits.js\":\"c6cb14194b01264a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/childrenViews.js\":\"d39b83ab0f6f7880\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/columns.js\":\"1b88b43fd848f8f7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/controller.js\":\"2881526127a79f15\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/convert.js\":\"a9793f4997f95664\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/dataExtension.js\":\"5b0821ba659db303\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/index.js\":\"a03c12b3044f4b8d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/keys.js\":\"d07e9d90ace13364\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/model.js\":\"32cd573b09fadfa5\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/query/QueryText.js\":\"626040fd322c0fd2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/query/backfill.js\":\"760e57ec3c033562\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/query/completion.js\":\"8ef9d1b5328beb7e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/query/format.js\":\"0ed8bcffb1b260cf\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/query/parse.js\":\"5ef18120dc3094e7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/query/queryValue.js\":\"9207d807d36e1eaa\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/query/registrations.js\":\"4150aba89dc44779\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/query/source.js\":\"7f0787ba3f7db84f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/registry.js\":\"f3eacff4157f3bf6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/rowGutter.js\":\"15be2d860bf8cc18\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/rowVerbs.js\":\"7c07c2854d96caf1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/schema.js\":\"b5d62dbb02e01bf3\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/sort.js\":\"54484b6f20475b6d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/theme-toggle/effect.js\":\"20afac60e6e9cc55\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/theme-toggle/index.js\":\"ec2d5baab3ad2935\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/theme-toggle/theme.js\":\"c806220a55eb2082\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/todo/actions.js\":\"3533c2f05da5ee25\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/todo/dataExtension.js\":\"319e5e08be1f4e15\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/todo/index.js\":\"695fe6235ff17853\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/todo/schema.js\":\"b48cdadf3a45503f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/touch-selection/TouchSelectionLayer.js\":\"c2d5a4de4a961cf7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/touch-selection/actions.js\":\"8aad0feb2354aaa9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/touch-selection/defaultItems.js\":\"6de63b83bd888590\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/touch-selection/facet.js\":\"4a1017a7fac8541b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/touch-selection/holdRecognizer.js\":\"2311fa26b30a8e74\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/touch-selection/index.js\":\"a34498759306a0c2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/update-indicator/UpdateIndicator.js\":\"887362b5d2967ba0\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/update-indicator/index.js\":\"58617719d30a2663\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/update-indicator/loadTimes.js\":\"0adc6c8def8601a7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/video-player/VideoNotesRenderer.js\":\"093d249f647692c8\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/video-player/VideoPlayerRenderer.js\":\"afbdb42c1047e83a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/video-player/VideoTimeStamp.js\":\"b2a548582634e12f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/video-player/actions.js\":\"f14f82803458a06a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/video-player/index.js\":\"66ea266bb080df81\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/video-player/markdown.js\":\"32a9b4b8ccb4ff80\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/video-player/notes.js\":\"9a4d76927e175b25\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/video-player/registry.js\":\"213309f640a54b6e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/video-player/remark-timestamps.js\":\"754ca7c1552960fa\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/video-player/view.js\":\"735e21aa3278f257\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/vim-link-hints/LinkHints.js\":\"b446ff633e5d7aa3\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/vim-link-hints/index.js\":\"97b622744a5c490c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/vim-link-hints/model.js\":\"73f290d791f66a1e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/vim-link-hints/settings.js\":\"65aa8d94227c1cda\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/vim-normal-mode/actions.js\":\"dc4effd8906d9a6f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/vim-normal-mode/index.js\":\"fbe639d6ade15b0e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/vim-normal-mode/interactions.js\":\"28bbaefc155564c9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/workspace-header/index.js\":\"909e795cbe13fe69\",\"/knowledge-medium/pr-preview/pr-1981/src/registerServiceWorker.js\":\"1497db8d842039b0\",\"/knowledge-medium/pr-preview/pr-1981/src/requestPersistentStorage.js\":\"dbd195335b1cd8e3\",\"/knowledge-medium/pr-preview/pr-1981/src/services/authRequestDeadline.js\":\"e7ca9b382ead2c0d\",\"/knowledge-medium/pr-preview/pr-1981/src/services/authStorage.js\":\"00bcb12d6e949a76\",\"/knowledge-medium/pr-preview/pr-1981/src/services/powersync.js\":\"7b0a960fdf1ada47\",\"/knowledge-medium/pr-preview/pr-1981/src/services/supabase.js\":\"7a8975878e1fe410\",\"/knowledge-medium/pr-preview/pr-1981/src/services/uploadErrorClassifier.js\":\"0d8a7269f6e2b5cc\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/ActiveContexts.js\":\"45fe7a5d76c69d15\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/HotkeyReconciler.js\":\"8db3eb5c89c67cf7\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/WipeLocalDataDialog.js\":\"f8c6a487e9d68f9a\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/actionDispatch.js\":\"c1cc95c204220012\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/actionKeyHints.js\":\"5bac141e96664624\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/actionRefItems.js\":\"c9562aef8ad93305\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/applyKeybindingOverrides.js\":\"abfd33b6654d5a90\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/blockActions.js\":\"9dc129878afc0780\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/blockMergeGesture.js\":\"ccebbea5204b6965\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/canonicalizeChord.js\":\"23ef318c86702c78\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/defaultContexts.js\":\"f21bb0ebf5f30201\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/defaultShortcuts.js\":\"f221b73cdce61aba\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/effectiveActions.js\":\"28529ac62609ae73\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/formatChord.js\":\"53f13ac88854b835\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/gestureAction.js\":\"e14f89319870aada\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/gestureBinding.js\":\"a8f99563e7b3c359\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/holdRegistry.js\":\"0e5e2cb4e75433a6\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/keybindingConflicts.js\":\"a47116b6a32f594c\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/keybindingOverrides.js\":\"0b48bf2c529a3afc\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/pointerAction.js\":\"edb33926f1f6d253\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/resolve.js\":\"f6606306c3037b19\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/runAction.js\":\"6ab3836678f7e4dd\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/sequenceMatcher.js\":\"0a13ef5ede6ccfdc\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/types.js\":\"722e4fc9db84a568\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/useActionContext.js\":\"4cd8841c8b215483\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/useActionDiscovery.js\":\"5a87492a93f11666\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/utils.js\":\"9da3c889dd202e68\",\"/knowledge-medium/pr-preview/pr-1981/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1981/src/sw/bootStore.js\":\"eb108a26d9c6e782\",\"/knowledge-medium/pr-preview/pr-1981/src/sw/previewDatabases.js\":\"9a274899ec305778\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/byteTransform.js\":\"9cfc63881c948971\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/attachmentCleaner.js\":\"9ad6b10cd70fc7c0\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/bundle/attachmentParts.js\":\"9f1364dc48d3f3aa\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/bundle/bundleParts.js\":\"fcbc715868838210\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/bundle/bundleRecord.js\":\"358b6b9db2ac6fa3\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/bundle/manifest.js\":\"d4908386e85c273d\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/bundle/takeBundle.js\":\"108255fadcbc7c4c\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/bundle/verifyBundle.js\":\"2f56dcabd46a0454\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/cleaningStage.js\":\"6e993ac650b53b02\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/conversionKey.js\":\"7a936950c582334c\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/conversionServer.js\":\"ca47f6ee57a59334\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/flip.js\":\"7cb792892daaa967\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/flipAttempts.js\":\"0bc401eb76b1ccf0\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/pages.js\":\"f87dcb5ffdcd8ed3\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/preflight.js\":\"dc16553f1a362d22\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/reseal.js\":\"0bea4e1ca5109dac\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/runConversion.js\":\"223cf010c2c23aac\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/runLock.js\":\"a8f9c3cf249f8645\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/sealing.js\":\"b075c213de8f7cfe\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/sealingStage.js\":\"3451f0ec72a91543\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/stage.js\":\"c92839279ebab1fe\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/verifyReseal.js\":\"4c2cc4634a91b3fd\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/crypto/aad.js\":\"00498c5eaae37940\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/crypto/aead.js\":\"edd95ec9465947ce\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/crypto/base32.js\":\"490b8e949f715ece\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/crypto/base64url.js\":\"194a5858f315d443\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/crypto/binaryEnvelope.js\":\"95afcb78455dcf0c\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/crypto/byteAead.js\":\"24fab26e43196527\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/crypto/canary.js\":\"39800fe7c85e8849\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/crypto/contentHash.js\":\"5ee78bcbf609caff\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/crypto/contentKey.js\":\"9a1d65a8c5419189\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/crypto/derivedIdNamespace.js\":\"182282611926e410\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/crypto/envelope.js\":\"cf383c7ce6b91521\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/crypto/hex.js\":\"c3f0010ba7eb5e09\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/crypto/sha256Hex.js\":\"bda4c609a4cdf4b3\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/crypto/workspaceKey.js\":\"21003012c7f763e2\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/keys/conversionState.js\":\"3b7ca3386411728d\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/keys/flows/createEncryptedWorkspace.js\":\"871dc60d2471b417\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/keys/flows/pastedKey.js\":\"19fceb8302fc2603\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"414b215ed4bd591b\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/keys/flows/upgradeWorkspacePin.js\":\"1d2a3d515e4099c4\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/keys/keyStore.js\":\"dc5ada10e2a12bcd\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/keys/mintWorkspaceKey.js\":\"8e2e08012d95a5fb\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/keys/modePin.js\":\"a17f4154949b0dbc\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/keys/openWorkspaceKeys.js\":\"707ae253a5993295\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/keys/resolveWorkspaceEntry.js\":\"79a3ac416847b2be\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/keys/resolver.js\":\"99a5e5a9bafdaa3c\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/keys/workspaceAccess.js\":\"e26947be1fd70ac0\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/transform.js\":\"873c470d85f18ce7\",\"/knowledge-medium/pr-preview/pr-1981/src/themeBootDefaults.js\":\"c75b66d609847811\",\"/knowledge-medium/pr-preview/pr-1981/src/types.js\":\"a36af3ccaa91809d\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/ClientLocalSettings.js\":\"3cdf4898ee2ee56c\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/abortableSleep.js\":\"cbe78b13441b5226\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/array.js\":\"edafef5993011133\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/backlinkAutocomplete.js\":\"55a5856ed1a7f9c1\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/blockCrumbs.js\":\"e3ee79ec0a7d649a\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/blockrefAutocomplete.js\":\"5d0c8890d78dc2ca\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/cadencedIdleJob.js\":\"52baacbeb9760255\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/callbackSet.js\":\"23f04e2b79998e94\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/clientId.js\":\"5ced932a18959cf5\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/codemirror.js\":\"bc37f23dd7eb9ef8\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/codemirrorCompletion.js\":\"1ae7cc50fa56c55d\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/copy.js\":\"dd3f0be73e967047\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/dailyPage.js\":\"d33b4df2cda7de02\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/dbForensics.js\":\"93b94ba551dd877d\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/dbForensicsHooks.js\":\"91545e78fdae7e01\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/deleteBlockThroughUi.js\":\"6f0ce21671ebd73c\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/dialogs.js\":\"322dd064b140c39e\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/dom.js\":\"da2ce8af939b8bcc\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/downloadBlob.js\":\"cf57bf8ac3c90fcd\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/drawnWalk.js\":\"ad59e1f6e9e0dee0\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/exportSqliteDb.js\":\"8882aadbff5530df\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/fileSystemAccess.js\":\"388dfe00dc7f6f55\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/flipSlide.js\":\"84d90d8fc4d2b4c9\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/fnv1a.js\":\"9e4fb074ebfa6177\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/formatBytes.js\":\"d755bfc385804b87\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/fuzzyRank.js\":\"931f1427daed0ff7\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/idbKeyedStore.js\":\"79b35955c9bbb680\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/idleCallbackPolyfill.js\":\"b7c36e25c944ca83\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/keyboardAwareScroll.js\":\"b342524d0863b76b\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/keyboardViewport.js\":\"50cbe466a8a75c35\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/lastWorkspace.js\":\"deed916beaf9a3a4\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/layoutColumns.js\":\"e32dd816a110285d\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/layoutSessionDom.js\":\"fd2cb870753c206a\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/layoutSessionId.js\":\"030043fa1b903990\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/linkClickGestures.js\":\"f99955914dbba55e\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/linkTargetAutocomplete.js\":\"7d41b436c5816b57\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/localDbCorruption.js\":\"315e22e02f2851ce\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/localDbRecovery.js\":\"707dda5e64b7f31a\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/markdownParser.js\":\"f48a2ac1562962a1\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/memoize.js\":\"2c8bba260a851132\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/nameFieldCommit.js\":\"04842dae016ff2e7\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/nameList.js\":\"9c315a963234b2a0\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/navigation.js\":\"3f1f5bbab8a6cabf\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/omnilinerNamespace.js\":\"983af13f702d2457\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/opfsPageScan.js\":\"f5edaf99eb9d1bee\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/panelClearance.js\":\"ddac6ea998f84d32\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/panelHistory.js\":\"ed530677be972c5f\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/panelLanes.js\":\"a0e784449eb22a1c\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/panelLayoutProjection.js\":\"4ca08f4608d0ae93\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/panelScrollAnchor.js\":\"78f810a458778a11\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/panelUrlFlags.js\":\"3f3b0f86d6a71723\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/platform.js\":\"5ed0c14a9a2cc8cb\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/pluralize.js\":\"1b93f1969bbe17f5\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/propertyCreation.js\":\"7064582ff7e7b6ae\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/propertyNavigation.js\":\"35bfb95925a02e94\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/propertyValueContext.js\":\"61e5f95f8adb106b\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/react.js\":\"8028f76396e6cab6\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/relativeDate.js\":\"4ff2afeebdc8d114\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/relativeTime.js\":\"0bd2e061b9a71867\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/renderScope.js\":\"c13b8fc988a1d0c1\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/resolvedThenable.js\":\"dc335c555c3e91d7\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/routing.js\":\"a79d3616515b5411\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/safeMode.js\":\"dc9f1874e00091f5\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/scheduleIdle.js\":\"86aa549fc7ca1262\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/screenWakeLock.js\":\"04a9020912514b8c\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/selection.js\":\"275ebb17bc418ab6\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/softKeyboardGrab.js\":\"b39d0f745e57f3c3\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/startupTimeline.js\":\"caa27a4a631cbaa9\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/state.js\":\"c3bfb784cd82458b\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/string.js\":\"8a6a440bea2b303b\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/surfaceZoom.js\":\"5ce7cee05562132d\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/time.js\":\"2b2ee4c1612aadb2\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/toast.js\":\"dee73d5248dfac4a\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/toggleStore.js\":\"6aa944b7970298b7\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/untilStopped.js\":\"a99baa7bcfdb8ee1\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/userActivity.js\":\"844d7984acb953d0\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/viewTransition.js\":\"a2f9c3695d302dbd\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/viewport.js\":\"aad9e375d70ffdc9\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/webLock.js\":\"1484eb3df5442e0b\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/workspaceRecovery.js\":\"4e34847664f185fd\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/workspaceSnapshotStore.js\":\"01726583acf85e38\",\"/knowledge-medium/pr-preview/pr-1981/src/vendor/react-compiler-runtime.js\":\"87c550e33c4f607b\",\"/knowledge-medium/pr-preview/pr-1981/src/vendor/react-dom-client.js\":\"30b9b73f4b1d04c2\",\"/knowledge-medium/pr-preview/pr-1981/src/vendor/react-dom-server-edge.js\":\"9b0575ccca458276\",\"/knowledge-medium/pr-preview/pr-1981/src/vendor/react-dom-server.js\":\"288ec4bee4bdc9dd\",\"/knowledge-medium/pr-preview/pr-1981/src/vendor/react-dom-static-edge.js\":\"3f1eb329a04e75fc\",\"/knowledge-medium/pr-preview/pr-1981/src/vendor/react-dom-static.js\":\"6df249181be20ec8\",\"/knowledge-medium/pr-preview/pr-1981/src/vendor/react-dom-test-utils.js\":\"83a4fc584cda7a51\",\"/knowledge-medium/pr-preview/pr-1981/src/vendor/react-dom.js\":\"626ab1b8ea4f8b3f\",\"/knowledge-medium/pr-preview/pr-1981/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1981/src/vendor/react-jsx-runtime.js\":\"dbb22244ae80d43e\",\"/knowledge-medium/pr-preview/pr-1981/src/vendor/react.js\":\"1be4ca10a122979f\",\"/knowledge-medium/pr-preview/pr-1981/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1981/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1981/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

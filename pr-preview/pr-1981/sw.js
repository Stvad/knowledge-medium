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
		buildId: "7981684ff2aa-3a3b2846",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1981/\":\"00be7c1671df2da7\",\"/knowledge-medium/pr-preview/pr-1981/index.html\":\"00be7c1671df2da7\",\"/knowledge-medium/pr-preview/pr-1981/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1981/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1981/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1981/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1981/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1981/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1981/app.css\":\"aecd838431901431\",\"/knowledge-medium/pr-preview/pr-1981/assets/FacadeVFS-DPtsm8jP.js\":\"e5ce955bc1db4188\",\"/knowledge-medium/pr-preview/pr-1981/assets/OPFSCoopSyncVFS-C2bCAt52.js\":\"f860857c7dbe4956\",\"/knowledge-medium/pr-preview/pr-1981/assets/OPFSWriteAheadVFS-Ujupk8Ta.js\":\"46c3a7310377276f\",\"/knowledge-medium/pr-preview/pr-1981/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1981/assets/wa-sqlite-HPIsfqDJ.js\":\"818c5844b66b1d56\",\"/knowledge-medium/pr-preview/pr-1981/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1981/assets/wa-sqlite-async-CeUa2WPc.js\":\"0e1c752a12ced9bd\",\"/knowledge-medium/pr-preview/pr-1981/assets/worker-Ggatrv-l.js\":\"2828c5af3e9720ff\",\"/knowledge-medium/pr-preview/pr-1981/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1981/chunks/app-DZfYIZPR.js\":\"599f608ffdda0410\",\"/knowledge-medium/pr-preview/pr-1981/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1981/index.js\":\"3dff1e84fa9049c6\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1981/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1981/assets/AccessHandlePoolVFS-zVTTs53f.js\":\"c7ee62d988ed41fb\",\"/knowledge-medium/pr-preview/pr-1981/assets/IDBBatchAtomicVFS-DCns1w3S.js\":\"f60332709b635a47\",\"/knowledge-medium/pr-preview/pr-1981/assets/MemoryVFS-4qh7qZok.js\":\"d908ebbf5829e9bd\",\"/knowledge-medium/pr-preview/pr-1981/assets/SimpleOpfsFileSystem-COuPqbyv.js\":\"a3b05fd1d8a3f6ac\",\"/knowledge-medium/pr-preview/pr-1981/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1981/assets/mc-wa-sqlite-Nw0RcTFx.js\":\"e9c0cc26abab1abd\",\"/knowledge-medium/pr-preview/pr-1981/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1981/assets/mc-wa-sqlite-async-m71SPOix.js\":\"41d884d73856353b\",\"/knowledge-medium/pr-preview/pr-1981/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1981/chunks/AccessHandlePoolVFS-CFZBu8hj.js\":\"ec3d429273a35b26\",\"/knowledge-medium/pr-preview/pr-1981/chunks/FacadeVFS-CFWG4vVe.js\":\"fbee3bf71029a367\",\"/knowledge-medium/pr-preview/pr-1981/chunks/IDBBatchAtomicVFS-Ch07jahf.js\":\"217cc8840ff337bb\",\"/knowledge-medium/pr-preview/pr-1981/chunks/MemoryVFS-D0pz3h0i.js\":\"9bafe31034da8157\",\"/knowledge-medium/pr-preview/pr-1981/chunks/OPFSCoopSyncVFS-Cjdsl1H_.js\":\"605fc789831f51b6\",\"/knowledge-medium/pr-preview/pr-1981/chunks/OPFSWriteAheadVFS-BIL8J0qb.js\":\"a4073baee0316bae\",\"/knowledge-medium/pr-preview/pr-1981/chunks/Preview-_TCdcyO8.js\":\"c44626e76a4f2ca0\",\"/knowledge-medium/pr-preview/pr-1981/chunks/SimpleOpfsFileSystem-ChTnKjAt.js\":\"52a4d04632f34c2c\",\"/knowledge-medium/pr-preview/pr-1981/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1981/chunks/card-DvWKXaJ4.js\":\"0bc424d64433306c\",\"/knowledge-medium/pr-preview/pr-1981/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1981/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1981/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1981/chunks/dist-Dppdd8a-.js\":\"08c9696d7865d79f\",\"/knowledge-medium/pr-preview/pr-1981/chunks/freezeExtensionImports-CUjLW-0n.js\":\"f6bf6e18a616152b\",\"/knowledge-medium/pr-preview/pr-1981/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1981/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1981/chunks/mc-wa-sqlite-B-tnkUvM.js\":\"8a2f289a63c851dd\",\"/knowledge-medium/pr-preview/pr-1981/chunks/mc-wa-sqlite-async-D3AnCOju.js\":\"eb598623e7ec2e3c\",\"/knowledge-medium/pr-preview/pr-1981/chunks/react-B5MaYFOF.js\":\"58463775616ba551\",\"/knowledge-medium/pr-preview/pr-1981/chunks/react-BSQwNruZ.js\":\"043d66e90014f905\",\"/knowledge-medium/pr-preview/pr-1981/chunks/react-BhH_6TXR.js\":\"67c0e510df4558be\",\"/knowledge-medium/pr-preview/pr-1981/chunks/react-CRO1rBRl.js\":\"dc450caca5a1adb2\",\"/knowledge-medium/pr-preview/pr-1981/chunks/react-CXXHALKS.js\":\"ac919c438c4c0f38\",\"/knowledge-medium/pr-preview/pr-1981/chunks/react-CjECcrpy.js\":\"d37075ad95dd2a66\",\"/knowledge-medium/pr-preview/pr-1981/chunks/react-DPC3XuxY.js\":\"9f6512281ca331ba\",\"/knowledge-medium/pr-preview/pr-1981/chunks/react-dom-server-legacy.browser.production-D55nap0x.js\":\"bc98e918a5641409\",\"/knowledge-medium/pr-preview/pr-1981/chunks/react-dom-server.browser.production-D5ZAQZJl.js\":\"17bc0d53b7c754a5\",\"/knowledge-medium/pr-preview/pr-1981/chunks/react-dom-server.edge.production-CZRARqHD.js\":\"be8a15af16a46d2c\",\"/knowledge-medium/pr-preview/pr-1981/chunks/react-qPQKtwJC.js\":\"9204da4cb338a901\",\"/knowledge-medium/pr-preview/pr-1981/chunks/server.browser-BkL-6x-o.js\":\"fe9597765eafb277\",\"/knowledge-medium/pr-preview/pr-1981/chunks/textarea-CqWg55lm.js\":\"779ef92320b6e166\",\"/knowledge-medium/pr-preview/pr-1981/chunks/ui-CZDvKFTf.js\":\"5e9459eb1e7ef2e0\",\"/knowledge-medium/pr-preview/pr-1981/chunks/wa-sqlite-async-DQlw_tZs.js\":\"23221f67bf563f55\",\"/knowledge-medium/pr-preview/pr-1981/chunks/wa-sqlite-hJ5PMQeb.js\":\"d342c591995e23a6\",\"/knowledge-medium/pr-preview/pr-1981/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1981/extension-utilities.css\":\"be3ad3b7890ad79c\",\"/knowledge-medium/pr-preview/pr-1981/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1981/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1981/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1981/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1981/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1981/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1981/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1981/src/App.js\":\"356c1233652cdf04\",\"/knowledge-medium/pr-preview/pr-1981/src/appUpdate.js\":\"a40237bbdb4a348a\",\"/knowledge-medium/pr-preview/pr-1981/src/appVersion.js\":\"4b17fefaabe74fb5\",\"/knowledge-medium/pr-preview/pr-1981/src/bootstrap/initialLayout.js\":\"656a73639e68f95d\",\"/knowledge-medium/pr-preview/pr-1981/src/bootstrap/openWorkspaceData.js\":\"f7d0d94d415296f6\",\"/knowledge-medium/pr-preview/pr-1981/src/bootstrap/resolveWorkspace.js\":\"9a3a9ecb17c0f2b8\",\"/knowledge-medium/pr-preview/pr-1981/src/bootstrap/workspaceBootstrap.js\":\"0e70da57e8480fb0\",\"/knowledge-medium/pr-preview/pr-1981/src/components/BlockComponent.js\":\"0e474e6380d4e2b3\",\"/knowledge-medium/pr-preview/pr-1981/src/components/BlockCrumbs.js\":\"46e6ab993dd5cd95\",\"/knowledge-medium/pr-preview/pr-1981/src/components/BlockEditor.js\":\"30c713f053ffa8ad\",\"/knowledge-medium/pr-preview/pr-1981/src/components/BlockLoadingPlaceholder.js\":\"b86771cb991dcb50\",\"/knowledge-medium/pr-preview/pr-1981/src/components/BlockProperties.js\":\"244cea9fa810b040\",\"/knowledge-medium/pr-preview/pr-1981/src/components/BlockSearchPicker.js\":\"045734764bd609a7\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ConfirmBulkDeleteDialog.js\":\"5d286127bfc52a08\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ConsentDialog.js\":\"df988f78e9b63588\",\"/knowledge-medium/pr-preview/pr-1981/src/components/DividerHandle.js\":\"b16e2dbc4a514f40\",\"/knowledge-medium/pr-preview/pr-1981/src/components/DraftEditor.js\":\"747db73e606bcb8b\",\"/knowledge-medium/pr-preview/pr-1981/src/components/GutterPill.js\":\"4baab8135514a910\",\"/knowledge-medium/pr-preview/pr-1981/src/components/Header.js\":\"59207b034d92bb10\",\"/knowledge-medium/pr-preview/pr-1981/src/components/LazyBlockComponent.js\":\"23473a7bf79ab670\",\"/knowledge-medium/pr-preview/pr-1981/src/components/Login.js\":\"e04a658adc34949a\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ZoomableSurface.js\":\"5a19b63765ebe771\",\"/knowledge-medium/pr-preview/pr-1981/src/components/editModeKeepalive.js\":\"a9648e8c938cbd3c\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyDisplay/PropertyDisplayScope.js\":\"dc9440cec964b5a5\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"6b2099c2efb8a0d0\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyEditors/RefPropertyEditor.js\":\"f7fa6b13537cbe26\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyEditors/RefTargetTypePicker.js\":\"3f99f74d53b4ce50\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyEditors/SelectPropertyEditor.js\":\"4d8675d5247aaf81\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyEditors/TypesPropertyEditor.js\":\"d598456b6f6dc51f\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyEditors/defaults.js\":\"f273d2bd624b517b\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyEditors/kernelValuePresets.js\":\"75c843814f2ec875\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyEditors/selectablePresets.js\":\"2209f28588c63dd4\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyEditors/typesPropertyUi.js\":\"caa973014c86cad4\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyPanel/AddPropertyForm.js\":\"2576fab24cd8409b\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyPanel/PropertyPicker.js\":\"5e826c277f2575e1\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyPanel/PropertyRow.js\":\"adac45586f03ee9d\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyPanel/Rows.js\":\"6f7014957996c822\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyPanel/actions.js\":\"4a992da0ff64b502\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyPanel/declarationOnly.js\":\"f52094657059d216\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyPanel/layout.js\":\"d02c6f6e7efb37df\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyPanel/model.js\":\"d3a0ab43ad542fa8\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyPanel/shapeUi.js\":\"78f267f75faafc7f\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyPanel/shapes.js\":\"14dbed7f384aaada\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyPanel/usePropertyEditingActivation.js\":\"53f1c99daaf349e5\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyPanel/visibility.js\":\"d778e9f0560f46f1\",\"/knowledge-medium/pr-preview/pr-1981/src/components/propertyPanelSections.js\":\"7341b05c05c099bb\",\"/knowledge-medium/pr-preview/pr-1981/src/components/references/BlockEmbed.js\":\"bb5cc92046cfd26e\",\"/knowledge-medium/pr-preview/pr-1981/src/components/references/BlockLink.js\":\"2aad5a33119a01e9\",\"/knowledge-medium/pr-preview/pr-1981/src/components/references/BlockRef.js\":\"abcf04ec4a52c89d\",\"/knowledge-medium/pr-preview/pr-1981/src/components/references/CompactReferenceLink.js\":\"3c2b18fd9a3f1557\",\"/knowledge-medium/pr-preview/pr-1981/src/components/references/ReferenceLink.js\":\"1fc699f9fc0188b8\",\"/knowledge-medium/pr-preview/pr-1981/src/components/references/cycleGuard.js\":\"0d7c67170c142350\",\"/knowledge-medium/pr-preview/pr-1981/src/components/references/cycleGuardContext.js\":\"7f14b972126790bc\",\"/knowledge-medium/pr-preview/pr-1981/src/components/references/linkInteraction.js\":\"d10ae0d14511e344\",\"/knowledge-medium/pr-preview/pr-1981/src/components/references/referenceLayout.js\":\"879bb6368e05f106\",\"/knowledge-medium/pr-preview/pr-1981/src/components/references/useBlockRefAncestors.js\":\"94bdadb948a1dfb9\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/BlockGutter.js\":\"27bb8b88a9dbae78\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/BlockInfoDialog.js\":\"049dde95dd74ffc6\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/BlockReadText.js\":\"5676cdce83e85edd\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/BlockTypeBlockRenderer.js\":\"24c42cc6b25dd770\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/BulletHoverCard.js\":\"d45299d43c5e09c3\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/CodeMirrorContentRenderer.js\":\"32c2607b0628e336\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"8192bfd8fad6cc09\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/ColumnResizeHandles.js\":\"2df700f80a4d2997\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"f3cf97a207c68700\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/DefaultBlockRenderer.js\":\"4f058a4bab7ca8ff\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/LayoutRenderer.js\":\"9ba4d8488268d0ba\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/MarkdownContentRenderer.js\":\"0bef795ec888d51e\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/MissingDataRenderer.js\":\"25e2120eb197cc15\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/PanelRenderer.js\":\"47ba5785fec09884\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/PropertySchemaBlockRenderer.js\":\"0f8b0920f946f90d\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/TopLevelRenderer.js\":\"4914fbdcaa2e01da\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/blockGutterMode.js\":\"9014ed9e64eaa1dc\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/blockTitleText.js\":\"543850b260ef8e96\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/fieldCreationKeydown.js\":\"3607db5d542da804\",\"/knowledge-medium/pr-preview/pr-1981/src/components/renderer/layoutRootContext.js\":\"3225986105b3bdf4\",\"/knowledge-medium/pr-preview/pr-1981/src/components/typeChip/TypeChip.js\":\"79457f4aaaff5213\",\"/knowledge-medium/pr-preview/pr-1981/src/components/typeChip/chipStyle.js\":\"29519a4c6ce7396e\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/anchored-floating.js\":\"3561652cf6a6e8c6\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/button.js\":\"46f5ecc0b2429e4e\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/card.js\":\"61cc52d287afb73f\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/checkbox.js\":\"68e3252e0269175c\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/collapsible.js\":\"6edf0f0c822a1522\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/command.js\":\"06720939fe3ce4dc\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/context-menu.js\":\"d429774fc84f7eae\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/dialog.js\":\"50e646a0296fa4c8\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/dropdown-menu.js\":\"d32fd01f4480c191\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/floating-listbox.js\":\"5612e879aa47acd6\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/index.js\":\"644a275fb9b4973b\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/input.js\":\"053b4889d10505cd\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/kbd.js\":\"75057a0906584bdd\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/label.js\":\"941600cc2eb33750\",\"/knowledge-medium/pr-preview/pr-1981/src/components/ui/textarea.js\":\"db73ecaa251a3f45\",\"/knowledge-medium/pr-preview/pr-1981/src/components/useEditModeYieldKeepalive.js\":\"54db6b2ef85a7243\",\"/knowledge-medium/pr-preview/pr-1981/src/components/util/BootFallback.js\":\"41e9f441d7743262\",\"/knowledge-medium/pr-preview/pr-1981/src/components/util/FocusedRowLazyMount.js\":\"b3e54be2fee84690\",\"/knowledge-medium/pr-preview/pr-1981/src/components/util/LazyViewportMount.js\":\"a74b938ee4742ee8\",\"/knowledge-medium/pr-preview/pr-1981/src/components/util/LocalDbCorruptionFallback.js\":\"24dca90f92d115b1\",\"/knowledge-medium/pr-preview/pr-1981/src/components/util/error.js\":\"1624c036d0ebbeac\",\"/knowledge-medium/pr-preview/pr-1981/src/components/util/lazyMountRegistry.js\":\"c80662094dba8e4e\",\"/knowledge-medium/pr-preview/pr-1981/src/components/util/suspense.js\":\"e894fcb94d2efcea\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/CreateWorkspaceDialog.js\":\"72687e156c694bde\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/PendingInvitations.js\":\"1c017730a1bb4974\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/SyncProgress.js\":\"8cd346a38d41f147\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/UnlockProgress.js\":\"6e641a1b599e4b07\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/WorkspaceKeyGate.js\":\"a095ce3103cbb610\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/WorkspaceSettingsDialog.js\":\"6d67548c3d9408eb\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/WorkspaceSwitcher.js\":\"12c7f975da215125\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/WorkspaceSyncGate.js\":\"7d6c4539c3a9121b\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/conversion/ConversionFlow.js\":\"826d02ea9434e52d\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/conversion/ConversionFlowHost.js\":\"38fe6b5d87fadae3\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/conversion/EncryptionSection.js\":\"adce949adbc85c9a\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/conversion/attachmentPrompts.js\":\"12e0128459ea1b54\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/conversion/bundleFolderPrompts.js\":\"6e68a30301ada78e\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/conversion/conversionFlowDeps.js\":\"be42d01a6c185e8e\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/conversion/conversionFlowStore.js\":\"647de226486257a0\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/conversion/flowUi.js\":\"d9915922211606c9\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/conversion/useConversionRun.js\":\"49f8df3bbda91d0b\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/keyUi.js\":\"8b6554b43a836a4f\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/useCloseOnKeyLoss.js\":\"8347318a3c2179a7\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/useCloseOnServerE2ee.js\":\"3da6b1754bc48f20\",\"/knowledge-medium/pr-preview/pr-1981/src/components/workspace/workspaceUnlocked.js\":\"73e255798dbc938a\",\"/knowledge-medium/pr-preview/pr-1981/src/context/backgroundSubtree.js\":\"78c05b905971b1b6\",\"/knowledge-medium/pr-preview/pr-1981/src/context/block.js\":\"4d323db783c94ea3\",\"/knowledge-medium/pr-preview/pr-1981/src/context/layoutWsContext.js\":\"70d1f99393972367\",\"/knowledge-medium/pr-preview/pr-1981/src/context/propertyDisplay.js\":\"4b8e90070dd55c58\",\"/knowledge-medium/pr-preview/pr-1981/src/context/repo.js\":\"5ca980c1caceb599\",\"/knowledge-medium/pr-preview/pr-1981/src/data/aliasClaim.js\":\"9eedca2de0c1f6f2\",\"/knowledge-medium/pr-preview/pr-1981/src/data/aliasSeatNamespace.js\":\"7bc774128243522a\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/blockData.js\":\"1e4b52e47e2b3aee\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/blockType.js\":\"a431590521221eee\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/changeScope.js\":\"d9f103bf7e46e0c3\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/codecs.js\":\"635de63cb3a52c6a\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/derivedData.js\":\"3302cfb850ca89d6\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/errors.js\":\"8977e34d7aabbbe9\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/events.js\":\"fb27817d3583404b\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/handle.js\":\"e0965f305797ae2d\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/index.js\":\"b5d91885bb21d8ad\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/mutator.js\":\"b05544cf23d0f2fe\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/processor.js\":\"34e5830da167057c\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/propertySchema.js\":\"8dc6cd8329e5581b\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/query.js\":\"33926decf8fa56e4\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/sameTxProcessor.js\":\"99fe598b09cefc54\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/schema.js\":\"e0965f305797ae2d\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/tx.js\":\"e0965f305797ae2d\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/typedBlockQuery.js\":\"c34416e60f6600f1\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/user.js\":\"58dd9cb67746eed4\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/valuePresetCore.js\":\"5f23ccb522640d81\",\"/knowledge-medium/pr-preview/pr-1981/src/data/api/valuePresets.js\":\"71fff9f04861533a\",\"/knowledge-medium/pr-preview/pr-1981/src/data/attachmentCleanerIOVerb.js\":\"ce0ee2f8b6af17f6\",\"/knowledge-medium/pr-preview/pr-1981/src/data/block.js\":\"422dc3bc9d34bf3b\",\"/knowledge-medium/pr-preview/pr-1981/src/data/blockCache.js\":\"9883d268c0ca1bec\",\"/knowledge-medium/pr-preview/pr-1981/src/data/blockId.js\":\"cf3e806c32625ee4\",\"/knowledge-medium/pr-preview/pr-1981/src/data/blockLiveness.js\":\"d43a1b888bbd5d5c\",\"/knowledge-medium/pr-preview/pr-1981/src/data/blockMerge.js\":\"69a6e9f190fe0f16\",\"/knowledge-medium/pr-preview/pr-1981/src/data/blockSchema.js\":\"e39c083d51ebb78d\",\"/knowledge-medium/pr-preview/pr-1981/src/data/blockTypeLookup.js\":\"d22547a264bba99e\",\"/knowledge-medium/pr-preview/pr-1981/src/data/blockTypes.js\":\"dc2d30ccef249e48\",\"/knowledge-medium/pr-preview/pr-1981/src/data/childrenView.js\":\"fc3336765b12a9e2\",\"/knowledge-medium/pr-preview/pr-1981/src/data/clientContext.js\":\"ffb9867a07f02d4b\",\"/knowledge-medium/pr-preview/pr-1981/src/data/dbFileSiblings.js\":\"c821dbac45c507d6\",\"/knowledge-medium/pr-preview/pr-1981/src/data/definitionSeeds.js\":\"13d472aed56f85f0\",\"/knowledge-medium/pr-preview/pr-1981/src/data/derivedIds.js\":\"971cc541ea9977c3\",\"/knowledge-medium/pr-preview/pr-1981/src/data/drawnSubtree.js\":\"495ca0f762198b47\",\"/knowledge-medium/pr-preview/pr-1981/src/data/facetBridge.js\":\"ad3c73de124702a5\",\"/knowledge-medium/pr-preview/pr-1981/src/data/facets.js\":\"ef48fd8fb7172874\",\"/knowledge-medium/pr-preview/pr-1981/src/data/globalState.js\":\"0672019bbeb3368b\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/aliasClaimRederiveProcessor.js\":\"bcb4ef2601ccb0da\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/ancestorBatch.js\":\"bdf500f1c99d6456\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/blockTypeTypeifyProcessor.js\":\"759d7d669c469470\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/clientSchema.js\":\"348bac6efb7f2e21\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/commitPipeline.js\":\"6f7669953219f7e0\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/devAssertions.js\":\"85cff0d0102fc859\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/firstSync.js\":\"781119d811b263d6\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/freshInitialLoad.js\":\"aae2d98169de8148\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/graphBackfillClaim.js\":\"3930f38f7c3ff388\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/handleStore.js\":\"1b00a4c45f022312\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/idleMarkerJobs.js\":\"f4da706117fa2886\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/initialDownload.js\":\"1e1c8eb00f35bf0a\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/initializeClientDatabase.js\":\"5d9c883d44952fe0\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/jsonCanonical.js\":\"aded2b1fee4af55d\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/kernelInvalidation.js\":\"cab4e789410f295f\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/kernelProcessors.js\":\"a4ca103129af8368\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/kernelQueries.js\":\"68ea8a7341b490d4\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/mergeTypeMembershipProcessor.js\":\"7f6751452b92264c\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/normalizeReferencesProcessor.js\":\"93930ba873c97fed\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/poolInstrumentation.js\":\"129503023511a0ae\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/processorRunner.js\":\"06b35ad208d96ecd\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/propertyCellBackfill.js\":\"a914ee3e76f48f7d\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/propertyChildMint.js\":\"2911e5f897e96345\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/propertyChildrenProcessor.js\":\"8c190b8c034923c8\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/propertyDefinitionChangeProcessor.js\":\"b5d30a116475deb2\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/propertyDefinitionSynthesis.js\":\"7ffe81d40f85b33e\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/propertyKeyScan.js\":\"50e1be02d419b044\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/propertySchemaResolution.js\":\"c3e296ae4a36bbc6\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/propertyValueEdits.js\":\"1156ea10cf477cbc\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/raiseProtocol.js\":\"a7b17fdf79a4cf4e\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/readBatch.js\":\"492ef9d10d986c71\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/readerCatchUp.js\":\"b995f338f0cc8f1d\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/refProjection.js\":\"fca4d4c2d406ce53\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/referenceTargetLookups.js\":\"102dd7f3fa12efc8\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/referenceTargetProcessor.js\":\"1cdc6621fe9c3bb2\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/replayMerge.js\":\"2a79da05b6372275\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/sqlBinds.js\":\"70af097b54f899b3\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"ae76f91f3d019e35\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/syncObserver/arrivalProcessors.js\":\"eb2e2e172e0c968f\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/syncObserver/invalidate.js\":\"dea4e7e406850e5a\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/syncObserver/materialize.js\":\"81506c2a2f6cd5b2\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/syncObserver/observer.js\":\"e8639411b6a7b45b\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/syncObserver/reconcile.js\":\"4c4e7237b93e8a5a\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/timingMetrics.js\":\"313d553ca5793a05\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/treeQueries.js\":\"17714bc8606ada60\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/txEngine.js\":\"197a758ba8ac38bf\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/txSnapshots.js\":\"ae185f01867ea72c\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/typedBlockQuery.js\":\"0ce7b2a9b9d79367\",\"/knowledge-medium/pr-preview/pr-1981/src/data/internals/undoManager.js\":\"ee334c3a3ab3d8a4\",\"/knowledge-medium/pr-preview/pr-1981/src/data/invalidation.js\":\"022c863ce1baebf9\",\"/knowledge-medium/pr-preview/pr-1981/src/data/kernelDataExtension.js\":\"462b3323181b3281\",\"/knowledge-medium/pr-preview/pr-1981/src/data/kernelPage.js\":\"21ddc2308770cd48\",\"/knowledge-medium/pr-preview/pr-1981/src/data/kernelValuePresetCores.js\":\"42b7594df69282c3\",\"/knowledge-medium/pr-preview/pr-1981/src/data/localDbCorruptionSignal.js\":\"df31b2a755445176\",\"/knowledge-medium/pr-preview/pr-1981/src/data/localDbStorage.js\":\"ab65451dc57f26b7\",\"/knowledge-medium/pr-preview/pr-1981/src/data/localDbVfs.js\":\"1b58b9d5bb5bb0e7\",\"/knowledge-medium/pr-preview/pr-1981/src/data/localSchema.js\":\"316b76143a801d22\",\"/knowledge-medium/pr-preview/pr-1981/src/data/maintenance.js\":\"4bff4dbc16ebc9d9\",\"/knowledge-medium/pr-preview/pr-1981/src/data/mergeProperties.js\":\"88ea4607b3ec6f3e\",\"/knowledge-medium/pr-preview/pr-1981/src/data/metricsConsoleHook.js\":\"d65abebe9479af81\",\"/knowledge-medium/pr-preview/pr-1981/src/data/migrationsPage.js\":\"0010d6d98bcc5273\",\"/knowledge-medium/pr-preview/pr-1981/src/data/mutators.js\":\"c060ad93bcf6bf1f\",\"/knowledge-medium/pr-preview/pr-1981/src/data/orderKey.js\":\"8d489224492f2e3d\",\"/knowledge-medium/pr-preview/pr-1981/src/data/orderKeyPlacement.js\":\"8657e849f1d02612\",\"/knowledge-medium/pr-preview/pr-1981/src/data/outlineSurface.js\":\"358a0d663fe1cbff\",\"/knowledge-medium/pr-preview/pr-1981/src/data/pendingEditorContent.js\":\"731596ee0da7ceca\",\"/knowledge-medium/pr-preview/pr-1981/src/data/pendingUploadsSql.js\":\"e7fe3edce6ec19f4\",\"/knowledge-medium/pr-preview/pr-1981/src/data/pluginStateExtensions.js\":\"e731242c6e7ff907\",\"/knowledge-medium/pr-preview/pr-1981/src/data/powerSyncLogger.js\":\"e818932a0cfeaafc\",\"/knowledge-medium/pr-preview/pr-1981/src/data/projectorRuntime.js\":\"38a22935cea450ea\",\"/knowledge-medium/pr-preview/pr-1981/src/data/properties.js\":\"40f0233157c74784\",\"/knowledge-medium/pr-preview/pr-1981/src/data/propertiesPage.js\":\"ccd3a63927c29d4b\",\"/knowledge-medium/pr-preview/pr-1981/src/data/propertyChildren.js\":\"61ae0213b4ca568a\",\"/knowledge-medium/pr-preview/pr-1981/src/data/propertyDefinitionFanout.js\":\"a0b2f93ce73aad8d\",\"/knowledge-medium/pr-preview/pr-1981/src/data/propertyDefinitionMetadata.js\":\"2a5a7e630a4b6fd1\",\"/knowledge-medium/pr-preview/pr-1981/src/data/propertyDefinitionRegistry.js\":\"36d9e4fc7ae94dbd\",\"/knowledge-medium/pr-preview/pr-1981/src/data/propertyDisplayMode.js\":\"2f6df628ed12eddb\",\"/knowledge-medium/pr-preview/pr-1981/src/data/propertyRowCreation.js\":\"bbce80e67f8e098d\",\"/knowledge-medium/pr-preview/pr-1981/src/data/propertySchemaCreation.js\":\"58faf20f1f6b1c18\",\"/knowledge-medium/pr-preview/pr-1981/src/data/propertySeeds.js\":\"ca01c22cd07fb6a9\",\"/knowledge-medium/pr-preview/pr-1981/src/data/recentsPage.js\":\"485da349cbb919a8\",\"/knowledge-medium/pr-preview/pr-1981/src/data/refTargetComparableProperty.js\":\"9ba3473b993099f6\",\"/knowledge-medium/pr-preview/pr-1981/src/data/referenceBlock.js\":\"9067d3e7ea50a5c1\",\"/knowledge-medium/pr-preview/pr-1981/src/data/rejectedUploads.js\":\"7b42c554a129e7a3\",\"/knowledge-medium/pr-preview/pr-1981/src/data/releasePowerSyncConnection.js\":\"a4e5c4fe5bfb1b3b\",\"/knowledge-medium/pr-preview/pr-1981/src/data/repo.js\":\"f66ec2577f9b8f81\",\"/knowledge-medium/pr-preview/pr-1981/src/data/repoProvider.js\":\"e9baec52820a68e8\",\"/knowledge-medium/pr-preview/pr-1981/src/data/rowProperty.js\":\"7485ffc96512074a\",\"/knowledge-medium/pr-preview/pr-1981/src/data/searchFilter.js\":\"98e1755c414ef857\",\"/knowledge-medium/pr-preview/pr-1981/src/data/seedIdentityLedger.js\":\"37fca876df686dd7\",\"/knowledge-medium/pr-preview/pr-1981/src/data/stateBlocks.js\":\"8ad9f519a0247eb4\",\"/knowledge-medium/pr-preview/pr-1981/src/data/structuralEditPolicy.js\":\"99ab8d753cea6b26\",\"/knowledge-medium/pr-preview/pr-1981/src/data/structuralInsert.js\":\"d36be66eeae8cb4d\",\"/knowledge-medium/pr-preview/pr-1981/src/data/subtreeDelete.js\":\"92a3499d34935876\",\"/knowledge-medium/pr-preview/pr-1981/src/data/syncStreamLock.js\":\"e9d14b8a029862d2\",\"/knowledge-medium/pr-preview/pr-1981/src/data/syncedTableSqlRecognizer.js\":\"6a0dd283d79a039f\",\"/knowledge-medium/pr-preview/pr-1981/src/data/syncedTableWriteGuard.js\":\"4b1eebf3f66aa489\",\"/knowledge-medium/pr-preview/pr-1981/src/data/targets.js\":\"7eb8f1c3adcf5e06\",\"/knowledge-medium/pr-preview/pr-1981/src/data/typeColors.js\":\"49ff1d40e73fac86\",\"/knowledge-medium/pr-preview/pr-1981/src/data/typeDefinitionMetadata.js\":\"ddce62e6f4f44bae\",\"/knowledge-medium/pr-preview/pr-1981/src/data/typeDefinitionRegistry.js\":\"d7b012d898386320\",\"/knowledge-medium/pr-preview/pr-1981/src/data/typeExtraction.js\":\"76dc49022b01ddd6\",\"/knowledge-medium/pr-preview/pr-1981/src/data/typeInitialValues.js\":\"d45a3fe0b8de7b2b\",\"/knowledge-medium/pr-preview/pr-1981/src/data/typePropertyGroups.js\":\"173ec627685d700f\",\"/knowledge-medium/pr-preview/pr-1981/src/data/typeSeeds.js\":\"bf8638c48d8f75bd\",\"/knowledge-medium/pr-preview/pr-1981/src/data/typeTagger.js\":\"3bd2d4705652b952\",\"/knowledge-medium/pr-preview/pr-1981/src/data/typedRecords.js\":\"369bbf390c3a93ee\",\"/knowledge-medium/pr-preview/pr-1981/src/data/typesPage.js\":\"80bef3037c0ac045\",\"/knowledge-medium/pr-preview/pr-1981/src/data/userPrefs.js\":\"adc3f2a1950567d5\",\"/knowledge-medium/pr-preview/pr-1981/src/data/userSchemasService.js\":\"52b3f18b3a95a496\",\"/knowledge-medium/pr-preview/pr-1981/src/data/userTypesService.js\":\"6ae07753f9b58862\",\"/knowledge-medium/pr-preview/pr-1981/src/data/valuePresetRegistry.js\":\"e34b3df7266517db\",\"/knowledge-medium/pr-preview/pr-1981/src/data/visibleChildren.js\":\"fe692c8cd21ef18c\",\"/knowledge-medium/pr-preview/pr-1981/src/data/workspaceConversion.js\":\"a99e5d6972ddb50e\",\"/knowledge-medium/pr-preview/pr-1981/src/data/workspaceFirstSync.js\":\"9bab4df7cb0a316a\",\"/knowledge-medium/pr-preview/pr-1981/src/data/workspaceIdNamespace.js\":\"9d30fee9161896f5\",\"/knowledge-medium/pr-preview/pr-1981/src/data/workspaceSchema.js\":\"45ec3eb50fef406b\",\"/knowledge-medium/pr-preview/pr-1981/src/data/workspaces.js\":\"db24666af979ea2a\",\"/knowledge-medium/pr-preview/pr-1981/src/data/writeAheadLog.js\":\"1a6c546c4c22f202\",\"/knowledge-medium/pr-preview/pr-1981/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1981/src/editor/BlockPasteShellDecorator.js\":\"ba457aa6e6485136\",\"/knowledge-medium/pr-preview/pr-1981/src/editor/atTrigger.js\":\"89566b05400ded50\",\"/knowledge-medium/pr-preview/pr-1981/src/editor/autocomplete.js\":\"93b052d0c35f542a\",\"/knowledge-medium/pr-preview/pr-1981/src/editor/codeMirrorExtensions.js\":\"f7ca108d872f3258\",\"/knowledge-medium/pr-preview/pr-1981/src/editor/contentFlush.js\":\"f2f4db8591ec2edb\",\"/knowledge-medium/pr-preview/pr-1981/src/editor/defaultInteractions.js\":\"1d803236180fb9d7\",\"/knowledge-medium/pr-preview/pr-1981/src/editor/editSettleSignal.js\":\"18a35bde2d33fdf2\",\"/knowledge-medium/pr-preview/pr-1981/src/editor/insertImage.js\":\"6fca985a40dd1583\",\"/knowledge-medium/pr-preview/pr-1981/src/editor/referenceCompletionRange.js\":\"aab757e266d4b466\",\"/knowledge-medium/pr-preview/pr-1981/src/editor/referenceTargetTypes.js\":\"5b67181af31e7e21\",\"/knowledge-medium/pr-preview/pr-1981/src/editor/syntaxContext.js\":\"881053b5cd361ff4\",\"/knowledge-medium/pr-preview/pr-1981/src/editor/triggerMatch.js\":\"243df6cfc88bade1\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/AppRuntimeProvider.js\":\"1dbda4f92b6eb691\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/BlockFocusShellDecorator.js\":\"496963aec1a73823\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/ExtensionRenderBoundary.js\":\"961afb1f8329a5fd\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/PanelContentRecovery.js\":\"c64049280b0c18de\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/apiCatalog.js\":\"7dca4bffb1ff3ff4\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/appRuntimeController.js\":\"627f65228c19611e\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/approveExtensionHere.js\":\"075188b534ea4639\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/armedCutAppMount.js\":\"074f4133d488cfac\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/batchableKeyedStore.js\":\"8c3f99028f3e83e1\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/blockInteraction.js\":\"fd4ee1a132a83e61\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/blockSelectionAction.js\":\"5a28aed4b0b445f2\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/buildApprovalRecord.js\":\"1c97a49fd6656353\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/compileExtensionModule.js\":\"3e0144aa42948def\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/compiledModuleCache.js\":\"dc5e9d98eac16875\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/confirmExtensionApproval.js\":\"530a92d766c87c3d\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/continuousGestures.js\":\"8a94a8d21f3d1a96\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/core.js\":\"09d3039b04acb47f\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/defaultRenderers.js\":\"fef4a6a1fd10dfea\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/definitionFanoutAppMount.js\":\"9af73a35f5eca5b3\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/dialogAppMount.js\":\"757e6e28299b358c\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/dynamicExtensionSeeds.js\":\"c468befdc08ba1c6\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/dynamicExtensions.js\":\"c520e92467f81870\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/exampleExtensions.js\":\"5ca19d7ee625226a\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/extensionApprovalStatus.js\":\"a0be53df4ec720ef\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/extensionImportPolicy.js\":\"0b5f6349a1694ecb\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/extensionLoadErrorToast.js\":\"06a142689f1bf94c\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/extensionLoadErrors.js\":\"11a7dedf05e2b8a2\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/extensionLookup.js\":\"bbd73276db86b38a\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/extensionToggles.js\":\"c9eb5ea3915d8fca\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/extensionUtilitiesCss.js\":\"39ae7d5732573db5\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/kernelPageDeletionGuard.js\":\"1f6f93e006efe01b\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/liveRuntime.js\":\"7aadb396354bd20d\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/normalizeExtensionSource.js\":\"61733affbbcf6844\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/openExtensionsSettings.js\":\"fc6fd285b0658af6\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/overridesCache.js\":\"bb13dbd2fa23535d\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/pluginIds.js\":\"e3bd04bb036da06f\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/processorRejectionToast.js\":\"67991f6daeddec4f\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/runtimeActions.js\":\"737f4e7ce43903bf\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/runtimeContext.js\":\"67d7c834d1106960\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/staticAppExtensions.js\":\"53de20ec04420e4a\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/staticDataExtensions.js\":\"03df6a32e0238faa\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/toastAppMount.js\":\"50dc5eda6e3d2080\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/transpileExtension.js\":\"5d410685d36ca32b\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/useOverrides.js\":\"f5baaa1bcbc1e766\",\"/knowledge-medium/pr-preview/pr-1981/src/extensions/useShortcutSurfaceActivations.js\":\"ae5d2ea89bf8dd2e\",\"/knowledge-medium/pr-preview/pr-1981/src/facets/discoverToggleTree.js\":\"11bbeb08e4d90ba9\",\"/knowledge-medium/pr-preview/pr-1981/src/facets/facet.js\":\"df50eee127ceba50\",\"/knowledge-medium/pr-preview/pr-1981/src/facets/resolveAppRuntime.js\":\"916c99b4f1021c36\",\"/knowledge-medium/pr-preview/pr-1981/src/facets/runtimeEvents.js\":\"6fc47238bd7a540d\",\"/knowledge-medium/pr-preview/pr-1981/src/facets/togglable.js\":\"dc7e57b8d60acb2a\",\"/knowledge-medium/pr-preview/pr-1981/src/facets/variantFacet.js\":\"4487ba11d6b262e3\",\"/knowledge-medium/pr-preview/pr-1981/src/facets/verbFacet.js\":\"2397b630f2ef721d\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/block.js\":\"4e353102cf64b467\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/focusedChild.js\":\"0609b163f419b010\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/propertySchemas.js\":\"1134ccf5dbec799e\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/typeRegistry.js\":\"2c0527d249cf96d9\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/useAncestorCrumbs.js\":\"9e784b3f99b56e7e\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/useAutocompleteListbox.js\":\"863da30ccda98886\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/useDebouncedSearch.js\":\"9b309a9d3be1369c\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/useDebouncedValue.js\":\"6c27a50a6a4acd3d\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/useFacetValue.js\":\"3fa7d009cea08196\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/useIsFocalRender.js\":\"46df33ab5b4d04b1\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/useIsReadOnly.js\":\"4e0848d68ce5b78c\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/useMaterializeBacklog.js\":\"241ddf7e09eacbff\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/useMinuteClock.js\":\"27e49dfd0de409e4\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/usePanelLayoutProjection.js\":\"33bd93b0ae191d3e\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/usePendingInvitations.js\":\"70af2306ce4ef13f\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/useRendererRegistry.js\":\"f495700703a06449\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/useRetainedFieldRows.js\":\"e0e57408b37ca58f\",\"/knowledge-medium/pr-preview/pr-1981/src/hooks/useWorkspaces.js\":\"8417c3ec949ae5b7\",\"/knowledge-medium/pr-preview/pr-1981/src/lib/utils.js\":\"9d480367b5e3eccd\",\"/knowledge-medium/pr-preview/pr-1981/src/main.js\":\"9963fcfeba064527\",\"/knowledge-medium/pr-preview/pr-1981/src/markdown/MarkdownImage.js\":\"08a828dda666548f\",\"/knowledge-medium/pr-preview/pr-1981/src/markdown/blockSeparators.js\":\"4bf2f3d2111be7ca\",\"/knowledge-medium/pr-preview/pr-1981/src/markdown/context.js\":\"4e8c7e0a31e08557\",\"/knowledge-medium/pr-preview/pr-1981/src/markdown/defaultMarkdownExtension.js\":\"afee9d4949cbcdb7\",\"/knowledge-medium/pr-preview/pr-1981/src/markdown/extensions.js\":\"b26dcc100bcc255e\",\"/knowledge-medium/pr-preview/pr-1981/src/markdown/renderMarkdownHtml.js\":\"6ba2693884478024\",\"/knowledge-medium/pr-preview/pr-1981/src/minimal-editor.js\":\"69380e8e7025cabb\",\"/knowledge-medium/pr-preview/pr-1981/src/paste/armedCut.js\":\"c50f73dcf1793094\",\"/knowledge-medium/pr-preview/pr-1981/src/paste/captureMediaVerb.js\":\"76472719f65bb692\",\"/knowledge-medium/pr-preview/pr-1981/src/paste/clipboard.js\":\"530c11c5372a7193\",\"/knowledge-medium/pr-preview/pr-1981/src/paste/decision.js\":\"d7ace0626f91722f\",\"/knowledge-medium/pr-preview/pr-1981/src/paste/operations.js\":\"2017832fbce2b80c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/account-header/AccountHeaderItem.js\":\"dcc69ce25fda3461\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/account-header/index.js\":\"4e16dc8a0a430629\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"6857b08ebd00d834\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-dispatch-companion/askAgent.js\":\"3f5bc750851b7498\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-dispatch-companion/askedStore.js\":\"21f284ede15c9f85\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"6af4439557bcdf98\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-dispatch-companion/chipState.js\":\"1910c166c47a1608\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-dispatch-companion/dataExtension.js\":\"78ff8b28667c4e22\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-dispatch-companion/index.js\":\"77b2f68e799b00f6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"ed8fb2c3a9db2819\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-dispatch-companion/retryAgent.js\":\"81d0ff72c537d2ce\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-dispatch-companion/schema.js\":\"f969c66099856a36\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/AgentTokensDialog.js\":\"160490f803c4c8ea\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/BridgePairingDialog.js\":\"8221384f1e49593f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/addMedia.js\":\"bfa43698e60155bc\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/agentViews/backlinks.js\":\"649456c85633e7d7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/agentViews/block.js\":\"c820609cfd51f10e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/agentViews/context.js\":\"b236676afb7790e6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/agentViews/displayIds.js\":\"f80fc278c6b6dc8d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/agentViews/index.js\":\"59062363cfe2880b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/agentViews/outline.js\":\"5315cbe73f061f84\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/agentViews/properties.js\":\"f10e4c79a0b9d818\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/agentViews/refs.js\":\"6f458c1cd04ba884\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"279b84952b2bb268\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/agentViews/search.js\":\"fad1e80cf9877e6f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/agentViews/shared.js\":\"de68cdc095da23d2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"d74572ff07b42d2b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/agentViews/text.js\":\"4c74396bfa067e79\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/agentWrites.js\":\"026301a1cc724a25\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/authoringCatalog.js\":\"99ee99e4255d7dfe\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/blockRefTargets.js\":\"dca80eeb47622adc\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/bridge.js\":\"9bd13c9a38c66110\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/bridgeLoop.js\":\"fac550cef7b9aeec\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/changeHistory.js\":\"d551abc58d578442\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/commands.js\":\"9babada8a02471ec\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/commentsCommands.js\":\"5afbb70eb46eb640\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/dataExtension.js\":\"a1e94e4293b56a44\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/dataModelGuide.js\":\"9fac8a5c01a71b5f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/dayPropertyInputs.js\":\"2e97a5e1ee77f5fc\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/describeRuntime.js\":\"0b433bb1351c3f93\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/extensionLint.js\":\"8f8d56651ffd9c98\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/grainAudit.js\":\"fbb37392c69870bc\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/healthCommand.js\":\"9cf84659e6bfc316\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/index.js\":\"f2f6db693aae5df1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/presetIdentity.js\":\"4bb7153aa2869dbf\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"b24896b7246190f8\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/readMedia.js\":\"8346a0467da845f9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/schema.js\":\"8babffdb9d8f9003\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/serialization.js\":\"a895537b2a241c28\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/targets.js\":\"b86acb5434cb849a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/tokens.js\":\"a1929c897b620847\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/watchEvents.js\":\"c1ee1b19a601d396\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/workspaceGuard.js\":\"5a0e08a69107199d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/agent-runtime/writeCommands.js\":\"8f824b4ce8b58ca6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/alias/AliasCollisionToast.js\":\"d96c8570dd0dce00\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/alias/DuplicateNameBanner.js\":\"c9e37521d2ad7a5f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/alias/collisionMerge.js\":\"7498b2a21659bcbf\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/alias/dataExtension.js\":\"3c7e323c0b468dd9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/alias/index.js\":\"e1c2f4d7300e35a7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/alias/mergeCollisionAction.js\":\"625d82d75675ba9b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/alias/pageStyling.js\":\"8a5d4bd412aa4f5c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/alias/rejectionToast.js\":\"623f887b1ff16d98\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/alias/syncProcessor.js\":\"979a52a653012d4b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/actions.js\":\"854fc64cad4e70d1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/addComment.js\":\"dffb59d0f074e74f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/anchor.js\":\"af2c0d4123006db5\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/anchorState.js\":\"3e4237f21f8b7503\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/commentCard.js\":\"a8aead029c69b73f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/commentLinks.js\":\"f96d6fe419b09c93\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/commentMoveActions.js\":\"f12abb65bbd331f7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/commentTargetPicker.js\":\"1542ed399764f932\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/confirmThreadDeletion.js\":\"754591b1319695dc\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/container.js\":\"18b2f02ff070b836\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/dataExtension.js\":\"fd7f7d7c12ff38bf\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/deleteComment.js\":\"74520fb3cfa3d288\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/highlights.js\":\"273411eb998e89b9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/index.js\":\"1493d8a18c2a9200\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/linkedCommentsPill.js\":\"f9b2f6f453b4dbda\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/margin.js\":\"d3452dcbc94d3d95\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/marginAnchorLinks.js\":\"8bd2b60b34adf97b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/marginSchema.js\":\"80223d12b31b977c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/newComment.js\":\"56d00d6148ca6b26\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/placement.js\":\"6e2be8a53efdbeb1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/queries.js\":\"23dc83b2394a6bae\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/quotePosition.js\":\"eabcc6cb5724e80f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/quotedIn.js\":\"8112bfdcedbbcf0f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/quotedRange.js\":\"b2d9f532ce7927a0\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/rangeRefs.js\":\"6a7714a76357ac9a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/readHighlights.js\":\"e3ae0681304a62f7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/readSelection.js\":\"9092f9dbb365182a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/readSelectionUi.js\":\"10556ac632114b25\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/reanchor.js\":\"a8b9bcbf597e210d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/schema.js\":\"89c99b0d687cc792\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/scope.js\":\"42a51465f357285d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/scopeThreads.js\":\"5d8a6740cb37a140\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/splitRetarget.js\":\"c4625bbdd4be63cf\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/suggestionCard.js\":\"76d27e5a13a4757e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/suggestions.js\":\"3aa729dc2efde679\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/summaries.js\":\"ce770b536fb410e5\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/summaryBatch.js\":\"895ec286456b7d60\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/surface.js\":\"175468a9c272f2b4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/threadNavigation.js\":\"f9c10ac345449deb\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/threads.js\":\"9e3e1c0a674878b8\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/ui.js\":\"fcca5c67f09a37d4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/annotations/uiStore.js\":\"82026078e9b3fa34\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/app-intents/appIntents.js\":\"a6a984a26614bd69\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/app-intents/confirmSharedContent.js\":\"a5b587077f3eb777\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/app-intents/index.js\":\"0b746200f6463155\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/app-update-prompt/index.js\":\"c5a7e3a0e2a0a823\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/app-update-prompt/status.js\":\"e5ff739eb66dfeac\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"d8cde967cf567ce3\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/MediaBlockRenderer.js\":\"b1e8c616e2ef1c1b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/MediaDownLaneReplicator.js\":\"ee24eaba37fe0d3d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/MediaUploadReconciler.js\":\"5ecd89143c078236\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/assetDownLane.js\":\"adbda648719da93e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/assetResolver.js\":\"53113b58d0b60673\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/assetUpload.js\":\"15d6233fcefd6261\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/attachmentCleanerIO.js\":\"1a0c7de336b54738\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/audit/supabaseAuditIO.js\":\"ece6125670c6ff16\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/blobStore.js\":\"f01bc1a3ecfa71fd\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/browserMedia.js\":\"829116999a35f5eb\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/byteStore.js\":\"1d64a3efcc577c55\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/cleanerIO.js\":\"6bc52bfd61eb41e5\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/cleanupAttachments.js\":\"cc06e341df391170\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/dataExtension.js\":\"a554e7fa566ce905\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/downLane.js\":\"2612ce0970b7ad7a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/index.js\":\"c385c3e2557adcff\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/insertImageContribution.js\":\"f3df7546ddb9c75d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/laneArming.js\":\"0aa03ff1631a2ea2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/laneLock.js\":\"53f9e8a5e5e9bec0\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/mediaBlock.js\":\"c93c9e055ca4684e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/mediaCapture.js\":\"ebaed369a6c4b13c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/mediaLanes.js\":\"c290d35495ba454c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/mediaViewers.js\":\"2fd57d7ee2e43c24\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/mediaViewersFacet.js\":\"624906ecb804e901\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/pasteCapture.js\":\"0c868b006bd6fe7e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/resolver.js\":\"a2d117e200f16381\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/retryUploadsAction.js\":\"e94303290f990af9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/storagePaths.js\":\"2a05155fdbb933d9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/uploadDrain.js\":\"c9f3bb002a7c8cc6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/uploadLaneStatus.js\":\"47f5c7372b3e3876\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/uploadReconcile.js\":\"26435b317458cc11\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/uploadRecovery.js\":\"af79f5fede5ae59d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/uploadStore.js\":\"e36b0bdccc5397b2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/attachments/useAssetObjectUrl.js\":\"372b9cb31fe14823\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"0d53520457ee33b8\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks-view/BacklinksViewSection.js\":\"fb490da016e2090c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks-view/facet.js\":\"eb4ece42f09d68f5\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks-view/index.js\":\"b5db4cfd3051f8af\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks-view/prop.js\":\"e12e68b9cedda605\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/BacklinkFilters.js\":\"323f8595c2d8ccbb\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"79f709e185a919e0\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/BlockEntry.js\":\"230268120ea5e03a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/LinkedReferences.js\":\"7ef3826248a432f0\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"dabc38d48951e01f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/dailyNoteDefaults.js\":\"6339d2b40d4755db\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/dataExtension.js\":\"a4e1c631ab02c5d8\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/edgeExclusions.js\":\"38a5ba8ff28a34b7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/filterProperty.js\":\"1092a66592ae5efd\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/index.js\":\"c55492f46f374e6f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"9dcbbb70b8e72bca\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/inline-counts/applies.js\":\"7eab98ba9487c7ad\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/inline-counts/countQuery.js\":\"e5785f97894e51f9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/inline-counts/expansionStore.js\":\"2ab1fc28e6a32ee2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/inline-counts/index.js\":\"df2fe69d9f580564\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"f4e34a4a50af91fa\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/presentationInvalidation.js\":\"acad0d19dadcf0cf\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/propertyEditorOverride.js\":\"7a2e2b63bb2b560c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/propertyFilter.js\":\"cd172703202b80b5\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/query.js\":\"6e90adb144c17f06\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/resolveFilter.js\":\"d593d99d98df4833\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/sourceBatch.js\":\"89c2c78994226ca0\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/sources.js\":\"02aec35f55376e84\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/useBacklinks.js\":\"d9ef8f4a5d86d2d6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"60b91deb80bf51ab\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/birthday/BirthdayCelebration.js\":\"f39b6696d9a80408\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/birthday/BirthdayOverlay.js\":\"3aee2b845fef8bd1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/birthday/gate.js\":\"a9ed9e4c0d3a4656\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/birthday/index.js\":\"7395eddc91081c4d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/birthday/wolfTheme.js\":\"32288cf899f64dd7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-drag/BlockDragLayer.js\":\"525ea5421d587877\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-drag/dragController.js\":\"dc6aa06f6ec420c7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-drag/dropTarget.js\":\"77bd118bcc2a24ca\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-drag/index.js\":\"12691e6a57af1186\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-drag/projection.js\":\"ff468ec49acc09f4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-info/BlockMetaCard.js\":\"d7074624d0edf35b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-info/index.js\":\"d71db3cfa91b3671\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-tagging/AddTagDialog.js\":\"37bcdc3272e85cdb\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"2300d65616d72576\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-tagging/TagNameIssueHint.js\":\"9c51b961379876f9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-tagging/addTagAction.js\":\"9c84597f0febb42e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-tagging/appendTag.js\":\"09e12e17f9d70aee\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-tagging/config.js\":\"e76d2556dc8f8e87\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-tagging/dataExtension.js\":\"8eea238da25e078a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-tagging/index.js\":\"552a356c22ec3279\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/block-tagging/propertyEditorOverride.js\":\"f3c742e27e87839a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/breadcrumbs/BreadcrumbList.js\":\"8d0d3bc977bd9827\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"c76278ce987f6038\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/breadcrumbs/Breadcrumbs.js\":\"bc763e5f4aa3e479\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"51b2378794361cb7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"97c09dabe750eaea\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/breadcrumbs/index.js\":\"bb3bb471d940fbe1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"433bbb2eb8a0ad78\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/character-counter/CharacterCountItem.js\":\"3a10e35dee06e780\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/character-counter/ProfilePropertyEditor.js\":\"4a9ca7516f382e29\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/character-counter/actions.js\":\"99b832fd060448ad\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/character-counter/blockType.js\":\"e9b4e526122abc8e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/character-counter/charCount.js\":\"6ed71a3e1d82d93f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/character-counter/dataExtension.js\":\"4bca84d03f58cfe7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/character-counter/index.js\":\"a866b858e198199b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/character-counter/profiles.js\":\"15a479eb8133c65b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/character-counter/properties.js\":\"77967acfc0edeb59\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/character-counter/subtree.js\":\"6ac3fb784bf2387b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/character-counter/textCounts.js\":\"420d42964f9ee6e6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/colemak-keybindings/index.js\":\"fbea7177d5a01f42\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/command-palette/CommandPalette.js\":\"589af79e7858abe0\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/command-palette/HeaderItem.js\":\"cf85623a59c330ae\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/command-palette/context.js\":\"cac6a6e317bbb1a0\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/command-palette/index.js\":\"aaff4a0c5d81e09f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/command-palette/selection.js\":\"cd2e0aa84519f61d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/command-palette/toggleStore.js\":\"83d56c01ff2e0f15\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/command-palette/useCommandPaletteActions.js\":\"f3858e8a1c87dd40\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/contributors/ContributorBadges.js\":\"352bd815cba4dee7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/contributors/ProfilePicture.js\":\"1f3818bfe2288c4d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/contributors/author.js\":\"f470854a47d3b2fd\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/contributors/codeMirrorExtensions.js\":\"338b46d361ed19d2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/contributors/dataExtension.js\":\"ae972cf0ec3c17bb\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/contributors/index.js\":\"49a73b5b631525c1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/contributors/mentionAutocomplete.js\":\"2b69488f2ad0eaed\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/contributors/processor.js\":\"e87da87ebb019eb6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/contributors/profiles.js\":\"6aeeea374c139b14\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/contributors/queries.js\":\"181c6964eaa3fe63\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/contributors/schema.js\":\"c42bdbb9a45f9435\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/contributors/useCommentAuthor.js\":\"5731d148752eda88\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"23911be9f434ca9e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/cursor-follows-scroll/followOrigin.js\":\"a2e6be1b47b84589\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/cursor-follows-scroll/index.js\":\"398a43301c57e9bd\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"b74eb29bca85e973\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"c56c019733bbd96a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/CalendarGrid.js\":\"08302e70b8263a90\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/DailyNotePicker.js\":\"b8d17a3ea48ad7bc\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"545415899176c12c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/DateNavDecorator.js\":\"11d22dd6c5df0b9f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/DateScrubOverlay.js\":\"985c58b0b3514253\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/DayPropertyControl.js\":\"1df67831eed3da38\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/DayValueReferenceControl.js\":\"868707d90715bbe8\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/HeaderItem.js\":\"06aa1bd7f2a4578f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/ReschedulePicker.js\":\"eec46b4bd848f0e7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/SpreadDatesDialog.js\":\"5c3e0bc7b6a621c2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/actions.js\":\"b70b6132409ed738\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/blockDateAdapter.js\":\"f6b8f160ce21846f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/calendar.js\":\"240dbff89c53901e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/dailyNotes.js\":\"47eff895cee44073\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/dataExtension.js\":\"162abdcb4c99a73b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/dateScrubActions.js\":\"a24acd96af421e4a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/dateScrubGesture.js\":\"a4b2b76f6a7ab853\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/dateScrubGestureActions.js\":\"852b25e42de784c4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/dateScrubRecognizer.js\":\"8928f34af033e727\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/dayProperty.js\":\"14e36f482b4ab24b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"a8b96c2036913b57\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/deletionGuard.js\":\"3341323feb5b8343\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/dueQuery.js\":\"2ce2f2e9370ec8d7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/index.js\":\"a281e6f3f3cd6bcd\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/landing.js\":\"7d7b85ec232e0526\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/localSchema.js\":\"8b513865337e1ee6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/referenceDateAdapter.js\":\"c56bf5df9a00960c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/rescheduleAction.js\":\"dc56f3506bbbdacf\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/schema.js\":\"41b7afa941179de9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/spreadBlockDates.js\":\"fa9558bcd05dc6b1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/spreadDatesAction.js\":\"2f7ebcaf2848a7fd\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/today.js\":\"01fcbf5ef701debf\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"5d4541838283e2fc\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"93cbfa82064be440\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/data-integrity/audit.js\":\"96107815f1d6bc24\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/data-integrity/auditAction.js\":\"7acab3cd0dec4c3e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/data-integrity/auditRanges.js\":\"c6112cbff7447863\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/data-integrity/diagnosticsSource.js\":\"265d089a8f662a9b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/data-integrity/divergenceScan.js\":\"ea1a21540f7b3038\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/data-integrity/index.js\":\"0ba743f94681dd97\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/data-integrity/propertyChildrenChecks.js\":\"e7772d7cce7d419d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/data-integrity/referencesMirror.js\":\"73bb12968a319206\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/data-integrity/rowJson.js\":\"ce7e7f07d0bd1409\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/data-integrity/schedule.js\":\"9b34104f08c20baa\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/data-integrity/store.js\":\"c680136bb1651836\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-maintenance/action.js\":\"8cadaa497c7f9290\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-maintenance/index.js\":\"03a640080796b2c7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-maintenance/plugin.js\":\"520e051454cebfd5\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"58ccf6acd083f79f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-mirror/actions.js\":\"e4da4d9798b5ee66\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-mirror/changeMarker.js\":\"157b13c857e05ced\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-mirror/diagnostics.js\":\"e1738fb756db0f38\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-mirror/fileSystemAccess.js\":\"e4accf37e9afd01d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-mirror/filenames.js\":\"1c8bfde4315431e3\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-mirror/index.js\":\"584e891aea1d43e6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-mirror/mirror.js\":\"8e14464f87ff2e62\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-mirror/runLock.js\":\"4816743af241386d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-mirror/runtimeHealth.js\":\"893ed3494679e9c4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-mirror/schedule.js\":\"35d9a53899fd0949\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/db-mirror/store.js\":\"06e627d244ba6007\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/default-themes/index.js\":\"53a3aacfa7a4c0ed\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/default-themes/themes.js\":\"df177ccde73e4767\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/diagnostics/facet.js\":\"07ea07b9f9b1746c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/diagnostics/useDiagnostics.js\":\"dac5b1e63da1311a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extension-prompts/dismissals.js\":\"4493bf0b42e8f461\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extension-prompts/index.js\":\"c29faebde21bf8c4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extension-prompts/status.js\":\"14481d9696525a8c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extension-prompts/store.js\":\"b81902cb167d1a90\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"1266b2dcb13632f9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extensions-settings/ExtensionsSettings.js\":\"b97306da7ff83fee\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extensions-settings/actions.js\":\"2c0deb7d769e223a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extensions-settings/config.js\":\"0be8037f45ccf30d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extensions-settings/dataExtension.js\":\"93771dcd2a560e76\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extensions-settings/effect.js\":\"0022f4e5a393f799\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extensions-settings/index.js\":\"0aef528970470f67\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extensions-settings/propertyEditorOverride.js\":\"75c42cae4ee0626a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extensions-settings/useToggleTree.js\":\"d892b27d2eecb440\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extract-type/ExtractTypeDialog.js\":\"cb554647b837aa94\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"91e8417810c8821f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extract-type/PropertyShapePicker.js\":\"fe034e922f6b4ddb\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extract-type/action.js\":\"7214612e3020000d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/extract-type/index.js\":\"5c6342f1dc01f7d6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/find-replace/FindReplaceDialog.js\":\"2f4e9f16ed7fa793\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/find-replace/HeaderItem.js\":\"51a52aad39705a58\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/find-replace/dataExtension.js\":\"c0fda95827222850\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/find-replace/index.js\":\"ad3340f092053501\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/find-replace/search.js\":\"28bba86385411f62\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/find-replace/toggleStore.js\":\"d2286bc8ffb20fd0\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/LocationPropertyEditor.js\":\"094a9e397ac2c7f1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/MapView.js\":\"434350e7b8cc1d62\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/blockTypes.js\":\"7f5b0785551e7352\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/codeMirrorExtensions.js\":\"dd59d6d638695ea7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/createOrFindPlace.js\":\"b0fedab5490b9924\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/currentLocation.js\":\"c2f5703e31042f0f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/dataExtension.js\":\"9239e00b93e1759b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/geoContentDecorator.js\":\"c8a6bb9a198ca6b3\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/googlePlacesClient.js\":\"1ad0ea3eb723a981\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/index.js\":\"74235ecd7cbd02ee\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/locationsPage.js\":\"c7828dc363778b84\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/mapViewport.js\":\"c93a4c03d869f3d9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/pickCurrentLocation.js\":\"865108a0bfdaac0d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/placeAutocomplete.js\":\"590d7464dae0c7e2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/placeNameCollision.js\":\"c6c043c53320ae48\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/properties.js\":\"89f9aa89ed6282ea\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/propertyEditorOverrides.js\":\"699a5837502cb60b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/query.js\":\"81fd8dd4b0e374e7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/geo/usePlaceSearch.js\":\"502fbe4337199bd7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"e16ee318dc5b3994\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"6c4da7c5047a7990\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"a4ad752746e9e2e9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/grouped-backlinks/config.js\":\"b67a3fff1bb37aba\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/grouped-backlinks/dataExtension.js\":\"21d5ca468521b7e6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/grouped-backlinks/facet.js\":\"795466631219dea8\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/grouped-backlinks/grouping.js\":\"10cf4cda94299683\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/grouped-backlinks/index.js\":\"6acbf6bbaf29be28\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"83270c518be74132\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/grouped-backlinks/query.js\":\"9737773f82abde71\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/grouped-backlinks/resolveConfig.js\":\"7721594552eb1c97\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"8732ad816ce0c812\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"b04374b9018be658\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/html-document/HtmlDocumentContent.js\":\"372ed7d275bb2f9e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/html-document/HtmlFrame.js\":\"7a1bfea24cad70b5\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/html-document/actions.js\":\"f0952ac45315fbb9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/html-document/blockType.js\":\"a16325834f5edf8a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/html-document/confirmRunScripts.js\":\"6d02ef47f74639c9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/html-document/dataExtension.js\":\"4b9f066c7cdfb996\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/html-document/frameAnnotations.js\":\"4e91c087af31ab71\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/html-document/frameDocument.js\":\"9c67dceb15a46363\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/html-document/frameTheme.js\":\"913dd92bdf020652\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/html-document/index.js\":\"8edc3060e7b4ce48\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/html-document/scriptConsent.js\":\"22236051798514e2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/html-document/sourceMap.js\":\"f84a16cf8a85366e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/html-document/useDocumentScripts.js\":\"0393676abd522547\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/interaction-metrics/index.js\":\"aa2f5af719746215\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/interaction-metrics/record.js\":\"3f95c3d65d0a8c31\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/interaction-metrics/recordStore.js\":\"e0796551c99b5059\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/interaction-metrics/responsiveness.js\":\"f8af9b5a87bd8c32\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/interaction-metrics/schedule.js\":\"7c405d552716c969\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/interaction-metrics/sessionContext.js\":\"9b1eea0db8c95070\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"b052352b44f2c515\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"c8ed7f44f2832b94\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/keybindings-settings/actions.js\":\"b65c119757c080c5\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/keybindings-settings/config.js\":\"fd993edd0a830557\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/keybindings-settings/dataExtension.js\":\"cbf9429682fb6a07\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/keybindings-settings/effect.js\":\"f02f8daa3faa1d55\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/keybindings-settings/index.js\":\"90f4364f106aeaa9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/keybindings-settings/keyCapture.js\":\"9308534d7631daf3\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/keybindings-settings/overrideStore.js\":\"bc986affb16b59b7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"4870c1d06ed1f46a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/left-sidebar/HeaderItem.js\":\"e5f2641ac74d6889\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/left-sidebar/LeftSidebar.js\":\"3be30166cb499ead\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/left-sidebar/actions.js\":\"d786d74889dfe537\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/left-sidebar/facet.js\":\"3f195d07a0c72041\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/left-sidebar/index.js\":\"3947046979f7fd1b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/left-sidebar/shortcuts.js\":\"32c0af8077cb7c49\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/left-sidebar/toggleStore.js\":\"2ae9af036a4275c9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/merge-blocks/MergePicker.js\":\"088e5db1a55f9916\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/merge-blocks/index.js\":\"28de08531938cd3b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/merge-blocks/mergeAction.js\":\"9df0baa5ff5a610d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/merge-blocks/strategy.js\":\"a9d808723f240627\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/mobile-bottom-nav/Button.js\":\"b16cb8bbcf06e597\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"f3dfbc67e2f9c2d9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/mobile-bottom-nav/defaultItems.js\":\"876dd82108c9574b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/mobile-bottom-nav/facet.js\":\"7152e06c897e858c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/mobile-bottom-nav/index.js\":\"63cc841c6a4a7517\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"4ab4c408024acf50\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/mobile-keyboard-toolbar/actions.js\":\"873b4f77de987e68\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"d2ebc65079d85194\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/mobile-keyboard-toolbar/facet.js\":\"2f3d4bbd2da2180a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/mobile-keyboard-toolbar/index.js\":\"f0106e40d097c32a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/move-blocks/MoveDestinationPicker.js\":\"fb016d222f3ad0c6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/move-blocks/blockSubtreeMembership.js\":\"4453b1c204d049e2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/move-blocks/contextMenuItem.js\":\"617fe49a4bf05cb3\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/move-blocks/index.js\":\"15af603b31be93d4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/move-blocks/moveAction.js\":\"dc41143560e48a84\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/move-blocks/moveBlocks.js\":\"3168f6361b33a489\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/move-blocks/selectionAfterMove.js\":\"ff16e4e7c9368ef5\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/onboarding/TutorialBanner.js\":\"4d7452e0bde8f781\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/onboarding/action.js\":\"4f8b492d87f57c27\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/onboarding/bannerDismissal.js\":\"dd5c0fb7c2a42abd\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/onboarding/documents/cheatSheet.js\":\"3628daf2b06992af\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/onboarding/index.js\":\"caac8198516a25c2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/onboarding/keys.js\":\"2ad67748c127d0fb\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/onboarding/landing.js\":\"750b69713718435a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/onboarding/outline.js\":\"35a2eed232505e19\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/onboarding/seed.js\":\"fb754d2ae33062c1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/perf-monitor/PerfTrendDialog.js\":\"7473129e535d5b6a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/perf-monitor/analyze.js\":\"8af78a8b7f449f65\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/perf-monitor/diagnosticsSource.js\":\"46fe23f13e6837cb\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/perf-monitor/index.js\":\"7f56f88636b3a1e1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/perf-monitor/load.js\":\"6053404579a75eff\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/perf-monitor/monitorRun.js\":\"d43dd1110dcacf01\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/perf-monitor/schedule.js\":\"72db551351cec33e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/perf-monitor/series.js\":\"e81258b82b314431\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/perf-monitor/store.js\":\"704292c7684b6096\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/perf-monitor/trendAction.js\":\"ab578e077e594bc2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/perf-monitor/verdict.js\":\"5f3a4d88116af650\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/plain-outliner/clickToEditAction.js\":\"43b35f23e697a6d1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/plain-outliner/index.js\":\"bdc034c1cb72ecf2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/plain-outliner/interactions.js\":\"c643f30f3f35dd7f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"654fe11dcaf36749\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/properties-migration/MigrationGate.js\":\"c31d7a46fc5d672d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/properties-migration/MigrationGateDialog.js\":\"8a5e6412416f45dc\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/properties-migration/action.js\":\"0459688fd0db35dc\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/properties-migration/index.js\":\"72895bf7f963975e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/properties-migration/localRunMessage.js\":\"29b21c101024c071\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/properties-migration/plugin.js\":\"88483bee72e4807c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/properties-migration/progressReport.js\":\"ca370c68f64e590e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/properties-migration/sweepProgress.js\":\"75d11d550f0f3a5d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/property-rows/FieldRowRenderer.js\":\"e6b7f93f842e4538\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/property-rows/ValueRowRenderer.js\":\"89d1ead10a9449f7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/property-rows/actions.js\":\"d6c2aab4bb2f8e7c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/property-rows/autocomplete.js\":\"5a800e4b504066e1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/property-rows/fieldRow.js\":\"4dd9676b8389dd31\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/property-rows/index.js\":\"cdedcdffbc0920c4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/property-rows/referenceWarning.js\":\"f6681bab4c6a1567\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/property-rows/valueAutocomplete.js\":\"4ba531e45019ba19\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/property-rows/valueSchema.js\":\"1f1fc84370e37f40\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/quick-find/HeaderItem.js\":\"0ae49b3916dbeebb\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/quick-find/QuickFind.js\":\"8cd71331ebb17903\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/quick-find/index.js\":\"ec7139b71078c00f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/quick-find/recents.js\":\"dfe38e2bdf70d787\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/quick-find/resultItems.js\":\"1f992020ee411ed8\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/quick-find/selection.js\":\"b9c456a8a1bcdd27\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/quick-find/toggleStore.js\":\"fd1b8b0e543c3bf8\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/recents/HeaderItem.js\":\"30aa76cc88a6bdcb\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/recents/RecentsPageBlockRenderer.js\":\"7fdcab18e2a001b1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/recents/grouping.js\":\"0e8f96290a8a4bcf\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/recents/index.js\":\"182ca6f787f35df2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/recents/target.js\":\"2bc85231d1a51e1c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/codeMirrorExtensions.js\":\"c993b0407e249828\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/contentPrefill.js\":\"ec400f5f71627d3a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/dataExtension.js\":\"0b642311dd97c889\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/index.js\":\"d17eaac97df9c61d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"edf124c6ab8b8ffe\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/invalidation.js\":\"ed67f0951f631b05\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/localSchema.js\":\"848e1c0342c7f65b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/markdown/blockrefs/index.js\":\"0ae27044fc7111ac\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"7d23482a8ce7c796\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/markdown/index.js\":\"8c1a18b19828dd15\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/markdown/referenceNode.js\":\"e303782e01908c8f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/markdown/remark-reference-occurrences.js\":\"c7eef5d5f308890b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"f5802fe94148e251\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/markdown/wikilinks/index.js\":\"0bdd2dfd53f55106\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"e6191c226b526da4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"eeb49ad61b298fb5\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/mergeRetargetProcessor.js\":\"e8903c0dc365eac7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/parseFence.js\":\"1e567404fd3194e6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/referenceParser.js\":\"aa39701f630c28cc\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/referenceProjection.js\":\"167263d01e08e04d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/referencesProcessor.js\":\"9768f6ba081c667c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/renameProcessor.js\":\"23a3ee9fe5ba0c1d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/references/spanReplacement.js\":\"321acae1a98916a8\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/rich-paste/htmlToOutline.js\":\"a799c26b00df58aa\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/rich-paste/index.js\":\"6573d6894be266e6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/rich-paste/normalizeClipboardDom.js\":\"a30e310e4be92000\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/rich-paste/pasteDecision.js\":\"1ceb0b47993ae8cb\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/action.js\":\"7891b02fd9b11d57\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/blockIds.js\":\"4cc1b9d8c5b55386\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/content.js\":\"1c81e438bcf0669b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/effect.js\":\"3283ad43a6ef038a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/ids.js\":\"1ef822341b89e2fe\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/import.js\":\"2013c1d316df1536\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/index.js\":\"74be42234ab00762\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/plan.js\":\"3f72a580e5a0ac3a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/plugin.js\":\"73b0e2ca2070d61e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/promotion.js\":\"07e2c189b9521b5f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/properties.js\":\"a5db3d95f0984773\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/references.js\":\"a02036fddd2133dc\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/report.js\":\"cb96ad1a8fcd7b26\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/roamMemo.js\":\"89bbe4b2e104980e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/runtime.js\":\"eae94447c91518e9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/schemaReconciliation.js\":\"8554e63b810bbad8\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/srsMarkers.js\":\"009127acf69d9f77\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/todo.js\":\"d047da6307579696\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/typeCandidates.js\":\"1342326f20f84dfa\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/roam-import/types.js\":\"e1e761e4c2c7a3e8\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/search-health/index.js\":\"7723e460c90e05b4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/search-health/store.js\":\"ab31613248b7944e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/shortcut-help/HeaderItem.js\":\"c30c38fe3928bbe8\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"e49458e8d59a1b76\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/shortcut-help/index.js\":\"ae32dd108482bc85\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/shortcut-help/model.js\":\"9209227dc9973cf9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/shortcut-help/toggleStore.js\":\"599e2e76e0a9fd68\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/shortcut-help/useKeyInspector.js\":\"9df36cd151af3472\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"e9635c9fac4e3dd5\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/spatial-navigation/ShellDecorator.js\":\"ceea64b2c12aec17\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/spatial-navigation/actions.js\":\"f3c0eca0fb5e9a6c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/spatial-navigation/exclusionsFacet.js\":\"974d66fd782dd8a0\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/spatial-navigation/index.js\":\"d01369a389786d5f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/spatial-navigation/shell.js\":\"b7967f1f742b6de6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/spatial-navigation/surface.js\":\"ed3b931db082d78d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/spatial-navigation/walker.js\":\"3f9a2e17c42c87df\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-rescheduling/RescheduleToast.js\":\"3d796ce0c1e97f3f\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-rescheduling/dataExtension.js\":\"1921a9efd81d3bf4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-rescheduling/index.js\":\"2e38cc6f1a438d06\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-rescheduling/indicator.js\":\"e7ea29f0e3905de7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-rescheduling/moveSrsState.js\":\"acdb986b47034fa1\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"03b8ba583e583f11\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-rescheduling/scheduler.js\":\"eb50978d1b2fecef\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-rescheduling/schema.js\":\"f711090ca06ef85e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"0b2f0b0775684883\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-rescheduling/srsClipboard.js\":\"303fab387fbb08f4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"54311a66ca711939\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/DailyNoteReviewHint.js\":\"e5363d1d68855617\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/DeckPicker.js\":\"5ab33098ace06e21\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/ReviewControls.js\":\"a8b6f59c23929aba\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/ReviewDeckRenderer.js\":\"f60862c9d2f45fc3\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/ReviewSession.js\":\"df3ecde591de4225\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/actions.js\":\"8f4371c6b69bfd71\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/archive.js\":\"65926f295f51de9a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/dataExtension.js\":\"8c9d5c436c9f589a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/deck.js\":\"422807b36b83afa0\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/dueQuery.js\":\"0a38e0708393765b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/gradeDecision.js\":\"1a751c7154bdf7ec\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/index.js\":\"3e27ccf260f33e79\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/keyHints.js\":\"3c923077c9f2f6ae\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/reviewCardLayout.js\":\"fe0e97fcfa5a490b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/reviewProgress.js\":\"aad810f89e69f015\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/schema.js\":\"953862b5596074cf\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/srs-review/useDueCards.js\":\"b239f34cb057e280\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/startup-metrics/index.js\":\"ea28e95f50f0b117\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/startup-metrics/record.js\":\"15cc897fd0ec8fbc\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/storage-persistence/index.js\":\"02c7d18f3823e2f2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/storage-persistence/persistenceStatus.js\":\"5c45ab19e9140967\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/storage-persistence/requestAction.js\":\"c9289fa6c3605d67\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/supertags/TypeChipsDecorator.js\":\"95e26e9a68fde3db\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/supertags/codeMirrorExtensions.js\":\"958a2a91636c6cb9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/supertags/index.js\":\"d5d0897e357dc6ba\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/supertags/typeAutocomplete.js\":\"b98eddc274711190\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"72d4be3e3a1e4929\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/swipe-quick-actions/actions.js\":\"36232e5d7309a5d0\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/swipe-quick-actions/anchor.js\":\"018f2dc0fa819333\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/swipe-quick-actions/events.js\":\"c65c341c60f81978\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/swipe-quick-actions/gestureActions.js\":\"0d2100669692cbac\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/swipe-quick-actions/index.js\":\"180fab8c82ac2b24\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"d587e7de17af6cfe\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/sync-metrics/collect.js\":\"0d57160f479bb154\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/sync-metrics/index.js\":\"f266e9de31f535e2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/sync-metrics/record.js\":\"477a405dfe7bdc42\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/system-status/RejectionDialog.js\":\"462b7b8a234401d6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/system-status/SystemStatusHeaderItem.js\":\"4e9bad6fc5fd42e9\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/system-status/index.js\":\"f8afe7090b341ba6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/system-status/model.js\":\"d73e82bec35733d7\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/system-status/queueCounts.js\":\"f836f2a2b5d77671\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/system-status/rejectedHelpers.js\":\"d84ca80c0bc8743d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/system-status/rematerializeAction.js\":\"d027d9cb427cadad\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/system-status/useHysteresis.js\":\"a14f9f782a061127\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/ColumnHeaders.js\":\"359f0a08f629f916\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/QueryUi.js\":\"0719357bb0352cc4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/TableLayout.js\":\"bcc37f06bbc50acf\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/actions.js\":\"35495f0fd5a5baed\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/cellEdits.js\":\"653d40bb474f8e02\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/childrenViews.js\":\"3c5ddd31d6c4366e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/columns.js\":\"c0a596dffbd56244\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/controller.js\":\"381c6fd72fdbf93e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/convert.js\":\"ea2074d91de54bdd\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/dataExtension.js\":\"2c1ca0c5eb5a9e3b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/index.js\":\"5b57689a7648b0c4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/keys.js\":\"6b8f4591acdd5142\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/model.js\":\"a093518859ae4766\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/query/QueryText.js\":\"7cd913e368418f7e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/query/backfill.js\":\"100e215282b34fb4\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/query/completion.js\":\"fb9aa2e1e28ec122\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/query/format.js\":\"2bc0c9e224e5ccf2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/query/parse.js\":\"330997a2383cf2fb\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/query/queryValue.js\":\"6a67b72dd95ef99d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/query/registrations.js\":\"9900062982a5002a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/query/source.js\":\"d6a6d58f10e2bc6a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/registry.js\":\"c827acfeb5bbb218\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/rowGutter.js\":\"45df914a4dc1508b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/rowVerbs.js\":\"6e5adf4f3e95b333\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/schema.js\":\"c67bf7ac6e69eacb\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/tables/sort.js\":\"92597c4ba3f87eeb\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/theme-toggle/effect.js\":\"08278cf703b9815c\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/theme-toggle/index.js\":\"8a150d0b05fbdfbd\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/theme-toggle/theme.js\":\"e3f90dc4d9ec5984\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/todo/actions.js\":\"e6ca9a1ecfd2cb1b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/todo/dataExtension.js\":\"b84aab7f21154e6d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/todo/index.js\":\"923dbef4b0d74f7e\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/todo/schema.js\":\"2c85bee067a24119\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/touch-selection/TouchSelectionLayer.js\":\"dbd624255c785c31\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/touch-selection/actions.js\":\"4989244fe8f6765a\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/touch-selection/defaultItems.js\":\"694159be1e327ba8\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/touch-selection/facet.js\":\"8f865403deda1677\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/touch-selection/holdRecognizer.js\":\"530be9f8468c44e0\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/touch-selection/index.js\":\"c05c71aa38178786\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/update-indicator/UpdateIndicator.js\":\"60dd7c43012ab7f2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/update-indicator/index.js\":\"1ec3abce6745a309\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/update-indicator/loadTimes.js\":\"4fad0ecdfeb30af8\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/video-player/VideoNotesRenderer.js\":\"fb7c79472da6ef60\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/video-player/VideoPlayerRenderer.js\":\"58c2d06defadacf8\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/video-player/VideoTimeStamp.js\":\"666c2e0f028bd72d\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/video-player/actions.js\":\"856ea4acba2f5ff3\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/video-player/index.js\":\"9315b5b33ac2f1cd\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/video-player/markdown.js\":\"c4b1876d336f2ab2\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/video-player/notes.js\":\"37b11b75cef79aba\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/video-player/registry.js\":\"d5e9c1f5bb416a84\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/video-player/remark-timestamps.js\":\"3d90b97b1b5a4620\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/video-player/view.js\":\"613e7e0b16e4d2ab\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/vim-link-hints/LinkHints.js\":\"b692e61cf0810a72\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/vim-link-hints/index.js\":\"16ce60a67eb05068\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/vim-link-hints/model.js\":\"d1db3f76a67bd1fe\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/vim-link-hints/settings.js\":\"0039552b4479ed27\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/vim-normal-mode/actions.js\":\"aa0d40f3c747d0b6\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/vim-normal-mode/index.js\":\"eeb51a9f72d18154\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/vim-normal-mode/interactions.js\":\"1e898c4d597e614b\",\"/knowledge-medium/pr-preview/pr-1981/src/plugins/workspace-header/index.js\":\"4ae00ab76785b1c9\",\"/knowledge-medium/pr-preview/pr-1981/src/registerServiceWorker.js\":\"0f71356768f4a189\",\"/knowledge-medium/pr-preview/pr-1981/src/requestPersistentStorage.js\":\"c873dc52fcaf42fe\",\"/knowledge-medium/pr-preview/pr-1981/src/services/authRequestDeadline.js\":\"d71a926b6af6de2f\",\"/knowledge-medium/pr-preview/pr-1981/src/services/authStorage.js\":\"cb4b2caf29465799\",\"/knowledge-medium/pr-preview/pr-1981/src/services/powersync.js\":\"9b1dae2901040a13\",\"/knowledge-medium/pr-preview/pr-1981/src/services/supabase.js\":\"10a586d2855a322b\",\"/knowledge-medium/pr-preview/pr-1981/src/services/uploadErrorClassifier.js\":\"8cfa7f46abf797e8\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/ActiveContexts.js\":\"d18b261cf53805e4\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/HotkeyReconciler.js\":\"4ff78bac3735cbf9\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/WipeLocalDataDialog.js\":\"9285048fdec47508\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/actionDispatch.js\":\"a82e964fb2b19195\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/actionKeyHints.js\":\"21500bde6de78c92\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/actionRefItems.js\":\"5eb055ee1c6d1fab\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/applyKeybindingOverrides.js\":\"b3877a4abf1a3ca4\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/blockActions.js\":\"d41734d3ea925eb0\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/blockMergeGesture.js\":\"e3fc4d9663388774\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/canonicalizeChord.js\":\"c9fae08556d1cf4b\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/defaultContexts.js\":\"178b6936d4341f9d\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/defaultShortcuts.js\":\"070625739cec351f\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/effectiveActions.js\":\"dc14ae7314a36019\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/formatChord.js\":\"dd182949a2ad3c80\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/gestureAction.js\":\"fff3ba4cfe16a985\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/gestureBinding.js\":\"b4d2151915c7371f\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/holdRegistry.js\":\"c5e7bd538a9d8222\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/keybindingConflicts.js\":\"f9eb953fd92e64e7\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/keybindingOverrides.js\":\"3d5707d35a433ef6\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/pointerAction.js\":\"ad9d5cd7b67e5553\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/resolve.js\":\"fe3a26f4b584ea15\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/runAction.js\":\"45f5a5c5c72e17d6\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/sequenceMatcher.js\":\"7f6dc2dd4ec5b113\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/types.js\":\"7643d9fd4633ccfb\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/useActionContext.js\":\"2a2901356cc757f5\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/useActionDiscovery.js\":\"47dc6389dfb62ede\",\"/knowledge-medium/pr-preview/pr-1981/src/shortcuts/utils.js\":\"f6d742490ca01712\",\"/knowledge-medium/pr-preview/pr-1981/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1981/src/sw/bootStore.js\":\"521353c7a3db0cc1\",\"/knowledge-medium/pr-preview/pr-1981/src/sw/previewDatabases.js\":\"3245622c0c20c82a\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/byteTransform.js\":\"21c900822139de1d\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/attachmentCleaner.js\":\"4f81ee179f38cd4d\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/bundle/attachmentParts.js\":\"fade5756f462ecc0\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/bundle/bundleParts.js\":\"91438ad9af424c48\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/bundle/bundleRecord.js\":\"1d48f2b8e4d1a118\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/bundle/manifest.js\":\"355d4e055f87592d\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/bundle/takeBundle.js\":\"a5a9ae059b8aaa11\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/bundle/verifyBundle.js\":\"01a17d9a4aa217ba\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/cleaningStage.js\":\"ecd62e281cf21af3\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/conversionKey.js\":\"966c663b910b05cd\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/conversionServer.js\":\"51c9609dab042335\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/flip.js\":\"8a541b15667ef36c\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/flipAttempts.js\":\"15a68b9a30df6033\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/pages.js\":\"cb3860104cbedeb1\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/preflight.js\":\"c39844f3106d7194\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/reseal.js\":\"b117f03710d492ff\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/runConversion.js\":\"d86dee1642d9a8e2\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/runLock.js\":\"0a475379e683d477\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/sealing.js\":\"634a013de255c679\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/sealingStage.js\":\"eeab445913cb70ed\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/stage.js\":\"86b9fa8f4b4904eb\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/conversion/verifyReseal.js\":\"b1f97b4b376e363a\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/crypto/aad.js\":\"243572e20d8fed1f\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/crypto/aead.js\":\"d2570651e28b337c\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/crypto/base32.js\":\"da260d5856873688\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/crypto/base64url.js\":\"6bf74086d6c81ab8\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/crypto/binaryEnvelope.js\":\"0da68330c7a3601c\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/crypto/byteAead.js\":\"3f5373ea4b6502d5\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/crypto/canary.js\":\"49cec9b037bea89e\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/crypto/contentHash.js\":\"49cd3cc1cc61aa26\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/crypto/contentKey.js\":\"efe92452ebc63311\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/crypto/derivedIdNamespace.js\":\"70cc36b22f03385c\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/crypto/envelope.js\":\"63798cf4b21f4c78\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/crypto/hex.js\":\"e5b6aa030cf2e645\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/crypto/sha256Hex.js\":\"53d6ad80606d3747\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/crypto/workspaceKey.js\":\"e2719c32622f9c67\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/keys/conversionState.js\":\"8c2c0f9a1b460796\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/keys/flows/createEncryptedWorkspace.js\":\"a74d5f2664ef3d86\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/keys/flows/pastedKey.js\":\"8e41532ba1370b84\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"37a8f0813e337fb7\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/keys/flows/upgradeWorkspacePin.js\":\"d6039074855bb56b\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/keys/keyStore.js\":\"a03349f30ea6d5d8\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/keys/mintWorkspaceKey.js\":\"a4f505ae59bf2d04\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/keys/modePin.js\":\"d2a158544b760413\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/keys/openWorkspaceKeys.js\":\"e806bd239719db9a\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/keys/resolveWorkspaceEntry.js\":\"2e400b508a074d46\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/keys/resolver.js\":\"e3cd2115aecf89d3\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/keys/workspaceAccess.js\":\"eff9b53d434a3913\",\"/knowledge-medium/pr-preview/pr-1981/src/sync/transform.js\":\"4bcb717c0aa94b53\",\"/knowledge-medium/pr-preview/pr-1981/src/themeBootDefaults.js\":\"a286302bd713edd7\",\"/knowledge-medium/pr-preview/pr-1981/src/types.js\":\"092ad4ab522cc153\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/ClientLocalSettings.js\":\"63c51d0f11086b94\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/abortableSleep.js\":\"87b54e16f2c344ab\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/array.js\":\"73605996dd5e943a\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/backlinkAutocomplete.js\":\"14ffde5c5f74ceb9\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/blockCrumbs.js\":\"5670ca22c5fbd02a\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/blockrefAutocomplete.js\":\"5db783a0672abf7c\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/cadencedIdleJob.js\":\"08004bc171c92c20\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/callbackSet.js\":\"fc5983234abe4195\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/clientId.js\":\"8a120cd5cbd9da7a\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/codemirror.js\":\"0b9537e30f6d2535\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/codemirrorCompletion.js\":\"cb1bdde9bc239b6d\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/copy.js\":\"53eed3cee53760a0\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/dailyPage.js\":\"1662b2c60ee1657f\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/dbForensics.js\":\"418c2cb865e4caee\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/dbForensicsHooks.js\":\"25694ecc2e0ac18c\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/deleteBlockThroughUi.js\":\"9addf5177997f551\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/dialogs.js\":\"fe1974af7a1f9804\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/dom.js\":\"bb29cec423a257c8\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/downloadBlob.js\":\"edf097eddb0f35fc\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/drawnWalk.js\":\"8fb0e20d6756a22e\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/exportSqliteDb.js\":\"88bd7d5d5119cfc7\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/fileSystemAccess.js\":\"72e9ed22ab4af983\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/flipSlide.js\":\"77f99068cc28c592\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/fnv1a.js\":\"add55ab28d996597\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/formatBytes.js\":\"b762729204ebe225\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/fuzzyRank.js\":\"8421760600c5d9b6\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/idbKeyedStore.js\":\"7d241d8647a1cf2e\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/idleCallbackPolyfill.js\":\"34e435d05fe1a29c\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/keyboardAwareScroll.js\":\"8330ef8cf3a488d1\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/keyboardViewport.js\":\"812d95aaf33742b7\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/lastWorkspace.js\":\"14c64fa90f69c986\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/layoutColumns.js\":\"d8afaa305f50f62e\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/layoutSessionDom.js\":\"8b74b109e648e007\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/layoutSessionId.js\":\"f7eea9098bc8181b\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/linkClickGestures.js\":\"9c51700e10b11ad4\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/linkTargetAutocomplete.js\":\"99b6d72cbea59baf\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/localDbCorruption.js\":\"00f988edc67f0b1e\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/localDbRecovery.js\":\"d1b2a3fd88450588\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/markdownParser.js\":\"8f3b6d586a84c63f\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/memoize.js\":\"69536b4bab792046\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/nameFieldCommit.js\":\"359786059e1b8d54\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/nameList.js\":\"c8cc5600c047227c\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/navigation.js\":\"3edd51ebfe874a09\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/omnilinerNamespace.js\":\"e06173711bab6971\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/opfsPageScan.js\":\"16623ab6fe515abb\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/panelClearance.js\":\"ac76128d9b2ecfe6\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/panelHistory.js\":\"87c6f4d3802641bb\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/panelLanes.js\":\"635f8b1abb2bc50a\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/panelLayoutProjection.js\":\"99044d06c6b7bf97\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/panelScrollAnchor.js\":\"4728c291e2baa532\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/panelUrlFlags.js\":\"9e46c2a6521670c4\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/platform.js\":\"161663fed0cb3013\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/pluralize.js\":\"55e9cf77abfc85b9\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/propertyCreation.js\":\"639ef62b882bd446\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/propertyNavigation.js\":\"f6da7dfbd1e90942\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/propertyValueContext.js\":\"cf5d311e1cbc6d41\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/react.js\":\"4302474ee398412e\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/relativeDate.js\":\"86802650b714d9d9\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/relativeTime.js\":\"c8f8452c65e27674\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/renderScope.js\":\"575a21d0ac86af94\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/resolvedThenable.js\":\"ebea99c482502721\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/routing.js\":\"37ad3e6843a24fbc\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/safeMode.js\":\"89736d393d427c59\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/scheduleIdle.js\":\"7722ba1cf67ae604\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/screenWakeLock.js\":\"d63a6f6c1e3f21e6\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/selection.js\":\"6d8d4d13aafe8504\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/softKeyboardGrab.js\":\"77afe7fad3c4e1fc\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/startupTimeline.js\":\"854975b02e475a9a\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/state.js\":\"4768baca2620e623\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/string.js\":\"0e7084ee62ad9e13\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/surfaceZoom.js\":\"353497bbd1bdfbde\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/time.js\":\"14254ea4f65a70e1\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/toast.js\":\"e8e7b496e036c58f\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/toggleStore.js\":\"970cf648627bd964\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/untilStopped.js\":\"16d4618d379a071c\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/userActivity.js\":\"1ee48de200a3baf7\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/viewTransition.js\":\"36b55a73501b8ae8\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/viewport.js\":\"5ae49d5022055a5b\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/webLock.js\":\"9e8a7afea96557be\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/workspaceRecovery.js\":\"3c5b22a3a38e76c4\",\"/knowledge-medium/pr-preview/pr-1981/src/utils/workspaceSnapshotStore.js\":\"1fc55ee274eefc7f\",\"/knowledge-medium/pr-preview/pr-1981/src/vendor/react-compiler-runtime.js\":\"be269f68431615e5\",\"/knowledge-medium/pr-preview/pr-1981/src/vendor/react-dom-client.js\":\"d0b3b4ae42cc915f\",\"/knowledge-medium/pr-preview/pr-1981/src/vendor/react-dom-server-edge.js\":\"3e21f4fda9706067\",\"/knowledge-medium/pr-preview/pr-1981/src/vendor/react-dom-server.js\":\"4f89e5eb4de78d43\",\"/knowledge-medium/pr-preview/pr-1981/src/vendor/react-dom-static-edge.js\":\"6644c89be447a306\",\"/knowledge-medium/pr-preview/pr-1981/src/vendor/react-dom-static.js\":\"9c8dd85665319200\",\"/knowledge-medium/pr-preview/pr-1981/src/vendor/react-dom-test-utils.js\":\"3de05e57bc852c85\",\"/knowledge-medium/pr-preview/pr-1981/src/vendor/react-dom.js\":\"a54d000836e802d9\",\"/knowledge-medium/pr-preview/pr-1981/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1981/src/vendor/react-jsx-runtime.js\":\"946dccbd44f0185f\",\"/knowledge-medium/pr-preview/pr-1981/src/vendor/react.js\":\"d5edeea5baf1d514\",\"/knowledge-medium/pr-preview/pr-1981/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1981/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1981/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

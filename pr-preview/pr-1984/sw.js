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
		buildId: "3e827b782de0-9570286a",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1984/\":\"feaa56e245578d26\",\"/knowledge-medium/pr-preview/pr-1984/index.html\":\"feaa56e245578d26\",\"/knowledge-medium/pr-preview/pr-1984/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1984/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1984/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1984/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1984/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1984/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1984/app.css\":\"aecd838431901431\",\"/knowledge-medium/pr-preview/pr-1984/assets/FacadeVFS-BXTLY1zX.js\":\"b7149fa85e55bfbf\",\"/knowledge-medium/pr-preview/pr-1984/assets/OPFSCoopSyncVFS-DTew1ePR.js\":\"b8c4e7b8442b191d\",\"/knowledge-medium/pr-preview/pr-1984/assets/OPFSWriteAheadVFS-D0nOnCWz.js\":\"09ba34cc798c170e\",\"/knowledge-medium/pr-preview/pr-1984/assets/wa-sqlite-B1yHMWE7.js\":\"c4b738a6a3589614\",\"/knowledge-medium/pr-preview/pr-1984/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1984/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1984/assets/wa-sqlite-async-DWOdf58v.js\":\"9a3b1fee3bc0b1cc\",\"/knowledge-medium/pr-preview/pr-1984/assets/worker-CmiWUJY6.js\":\"0bc9da451c832332\",\"/knowledge-medium/pr-preview/pr-1984/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1984/chunks/app-YrbkeA1r.js\":\"8648bc3961009dc1\",\"/knowledge-medium/pr-preview/pr-1984/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1984/index.js\":\"8324f11fcfaf7737\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1984/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1984/assets/AccessHandlePoolVFS--gYm_Pm5.js\":\"27bbbfffbb305491\",\"/knowledge-medium/pr-preview/pr-1984/assets/IDBBatchAtomicVFS-DQqyCF_0.js\":\"50110707e6544550\",\"/knowledge-medium/pr-preview/pr-1984/assets/MemoryVFS-DCdA7D0c.js\":\"709d7518e7d5a420\",\"/knowledge-medium/pr-preview/pr-1984/assets/SimpleOpfsFileSystem-DUEsuY04.js\":\"d1791ab8bcb4393a\",\"/knowledge-medium/pr-preview/pr-1984/assets/mc-wa-sqlite-BESin8zf.js\":\"cf3c29717a3f156b\",\"/knowledge-medium/pr-preview/pr-1984/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1984/assets/mc-wa-sqlite-async-BlDiSlqV.js\":\"1fbeff30d1325d71\",\"/knowledge-medium/pr-preview/pr-1984/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1984/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1984/chunks/AccessHandlePoolVFS-5eQ0Ydep.js\":\"04054ea3236b8a70\",\"/knowledge-medium/pr-preview/pr-1984/chunks/FacadeVFS-BDeY6reM.js\":\"a0dba5b10c0bdb54\",\"/knowledge-medium/pr-preview/pr-1984/chunks/IDBBatchAtomicVFS-C2Uu75mm.js\":\"b8fd83b98b9fa879\",\"/knowledge-medium/pr-preview/pr-1984/chunks/MemoryVFS-DLClGqUB.js\":\"a9df9474586e0b64\",\"/knowledge-medium/pr-preview/pr-1984/chunks/OPFSCoopSyncVFS-C-chtFxh.js\":\"931b37f706ba7b19\",\"/knowledge-medium/pr-preview/pr-1984/chunks/OPFSWriteAheadVFS-BydH_XfQ.js\":\"4ae08bb7b8864538\",\"/knowledge-medium/pr-preview/pr-1984/chunks/Preview-BMyrIuKy.js\":\"1df0f7aaa57a5ffb\",\"/knowledge-medium/pr-preview/pr-1984/chunks/SimpleOpfsFileSystem-Bc4l-AAg.js\":\"072a506f820d3329\",\"/knowledge-medium/pr-preview/pr-1984/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1984/chunks/card-0a8zTAId.js\":\"5bd41106e95f363b\",\"/knowledge-medium/pr-preview/pr-1984/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1984/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1984/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1984/chunks/dist-D8aKxrnn.js\":\"920d00633f5e8aea\",\"/knowledge-medium/pr-preview/pr-1984/chunks/freezeExtensionImports-C7d4YqoZ.js\":\"77fe9bf657a93f16\",\"/knowledge-medium/pr-preview/pr-1984/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1984/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1984/chunks/mc-wa-sqlite-CsqO3aBk.js\":\"8132168bb74cdef2\",\"/knowledge-medium/pr-preview/pr-1984/chunks/mc-wa-sqlite-async-H7EB5cpI.js\":\"57f258adb86e60a0\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-B0Yck_qe.js\":\"57de43b4e997102c\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-BB_sOBpH.js\":\"ecae6c2486bdefbd\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-BWYupIn5.js\":\"33dddefe67a35561\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-BxkBvGnh.js\":\"632cef423e35d604\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-C-yYqYfe.js\":\"38c5b17a29685ec9\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-DSXMHStu.js\":\"704af27e5fbf3de5\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-dom-server-legacy.browser.production-Baq3uOXb.js\":\"2165307d2a6c833e\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-dom-server.browser.production-CraLJ-0l.js\":\"f81322c537691899\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-dom-server.edge.production-BzTwfwNm.js\":\"e642a14fc6bb6916\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-vcyy4SGD.js\":\"92c1bc1fa5c25da7\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-wBPYjtst.js\":\"8eee3e130eed3068\",\"/knowledge-medium/pr-preview/pr-1984/chunks/server.browser-C2c77ImO.js\":\"c7fb012d6a1fd471\",\"/knowledge-medium/pr-preview/pr-1984/chunks/textarea-CmiEyapK.js\":\"53f1355d87373442\",\"/knowledge-medium/pr-preview/pr-1984/chunks/ui-CY9syjH1.js\":\"bdf325fa26fa4a9f\",\"/knowledge-medium/pr-preview/pr-1984/chunks/wa-sqlite-CmXYIEfW.js\":\"17f26f01ac29cae7\",\"/knowledge-medium/pr-preview/pr-1984/chunks/wa-sqlite-async-BHXXkQlj.js\":\"e62777e33856cd47\",\"/knowledge-medium/pr-preview/pr-1984/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1984/extension-utilities.css\":\"be3ad3b7890ad79c\",\"/knowledge-medium/pr-preview/pr-1984/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1984/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1984/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1984/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1984/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1984/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1984/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1984/src/App.js\":\"1f2eb59fca7dce2d\",\"/knowledge-medium/pr-preview/pr-1984/src/appUpdate.js\":\"d3c46df9f4cb714e\",\"/knowledge-medium/pr-preview/pr-1984/src/appVersion.js\":\"5713bc4f51d8a1fd\",\"/knowledge-medium/pr-preview/pr-1984/src/bootstrap/initialLayout.js\":\"d6520c96f8977e8a\",\"/knowledge-medium/pr-preview/pr-1984/src/bootstrap/openWorkspaceData.js\":\"2f9f49a41f127783\",\"/knowledge-medium/pr-preview/pr-1984/src/bootstrap/resolveWorkspace.js\":\"140115f673bc04f1\",\"/knowledge-medium/pr-preview/pr-1984/src/bootstrap/workspaceBootstrap.js\":\"da55d0306ccbb364\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockComponent.js\":\"50e5f93342a70478\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockCrumbs.js\":\"fa0a298dd412c6b7\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockEditor.js\":\"3b73c16bb1bbb333\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockLoadingPlaceholder.js\":\"f8cf2804457febde\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockProperties.js\":\"558a4da9f6d54f7b\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockSearchPicker.js\":\"08c6094290cc59a2\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ConfirmBulkDeleteDialog.js\":\"1b328ca825a7d279\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ConsentDialog.js\":\"cb238856723d039d\",\"/knowledge-medium/pr-preview/pr-1984/src/components/DividerHandle.js\":\"69c6c9e388bc3dae\",\"/knowledge-medium/pr-preview/pr-1984/src/components/DraftEditor.js\":\"5d93d2c1add383e7\",\"/knowledge-medium/pr-preview/pr-1984/src/components/GutterPill.js\":\"fe58b1212912d180\",\"/knowledge-medium/pr-preview/pr-1984/src/components/Header.js\":\"9c2fc2541454ec64\",\"/knowledge-medium/pr-preview/pr-1984/src/components/LazyBlockComponent.js\":\"c5a720882237f4bd\",\"/knowledge-medium/pr-preview/pr-1984/src/components/Login.js\":\"313b5da1ca0c5e43\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ZoomableSurface.js\":\"d588b46f67dd60c3\",\"/knowledge-medium/pr-preview/pr-1984/src/components/editModeKeepalive.js\":\"d3e733b6ec137271\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyDisplay/PropertyDisplayScope.js\":\"223d06991d413c12\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"2001d5e421f0554e\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/RefPropertyEditor.js\":\"6f54c8f551b593e2\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/RefTargetTypePicker.js\":\"3a3a802f3f39173b\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/SelectPropertyEditor.js\":\"fd04df4abc3215b7\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/TypesPropertyEditor.js\":\"ae4b164f11e2ac95\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/defaults.js\":\"766371ba7526b512\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/kernelValuePresets.js\":\"a8fcd47ae533ee52\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/selectablePresets.js\":\"9cf243bd3b4eb1d9\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/typesPropertyUi.js\":\"0979bae61b5f3a1b\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/AddPropertyForm.js\":\"a3b7fca50af583f8\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/PropertyPicker.js\":\"8ad3e90e62c8b955\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/PropertyRow.js\":\"067a7a3009e69e52\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/Rows.js\":\"f57fe0cf050d57ed\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/actions.js\":\"ffc0ee29c9383059\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/declarationOnly.js\":\"5cec631a03ee1541\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/layout.js\":\"3d0da2190da6d533\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/model.js\":\"cd6cf09a17913a44\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/shapeUi.js\":\"982ce3a6602d8583\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/shapes.js\":\"6a96aaa3533f15d0\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/usePropertyEditingActivation.js\":\"9d0e054a86d81dae\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/visibility.js\":\"0a9adad859122970\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanelSections.js\":\"e47d73dc360c87c1\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/BlockEmbed.js\":\"5d5beb3ab5310bf1\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/BlockLink.js\":\"ad92cad8e12fff97\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/BlockRef.js\":\"551ea8a172e2bdb4\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/CompactReferenceLink.js\":\"7e829aa10a577434\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/ReferenceLink.js\":\"d2c328e01f4c20a9\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/cycleGuard.js\":\"fbb069768460e438\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/cycleGuardContext.js\":\"0a7e697aceba83a5\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/linkInteraction.js\":\"72e4820eeeec7196\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/referenceLayout.js\":\"440b6b262fdf2517\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/useBlockRefAncestors.js\":\"ff712d8aa70e2bae\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/BlockGutter.js\":\"f7315f21869d7288\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/BlockInfoDialog.js\":\"a3c92bf20e962ca6\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/BlockReadText.js\":\"ca5610694e6b3c53\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/BlockTypeBlockRenderer.js\":\"94132ed34ad88216\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/BulletHoverCard.js\":\"3dc5003052e8aa8d\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/CodeMirrorContentRenderer.js\":\"331389f552b3f428\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"b63917b3b49729cc\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/ColumnResizeHandles.js\":\"189f0c188600f395\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"7e3f8f8c172e2e29\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/DefaultBlockRenderer.js\":\"87972692f8d51c09\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/LayoutRenderer.js\":\"cb8f0734920982b1\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/MarkdownContentRenderer.js\":\"0e9163124cecc129\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/MissingDataRenderer.js\":\"5c8a4c004a7a97b5\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/PanelRenderer.js\":\"ccbdb3fbb570a195\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/PropertySchemaBlockRenderer.js\":\"84af939bfd843466\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/TopLevelRenderer.js\":\"1d8a154f01c63970\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/blockGutterMode.js\":\"c983d08b814cbc2e\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/blockTitleText.js\":\"feadceabd9ef4eeb\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/layoutRootContext.js\":\"3c1bb829c80d1a68\",\"/knowledge-medium/pr-preview/pr-1984/src/components/typeChip/TypeChip.js\":\"24a2cbd35e958d95\",\"/knowledge-medium/pr-preview/pr-1984/src/components/typeChip/chipStyle.js\":\"4e9e7fe3890f9cd5\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/anchored-floating.js\":\"c8fc81fcd20846ad\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/button.js\":\"152372f8a310c242\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/card.js\":\"100843bad7d780e9\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/checkbox.js\":\"a5d1572fe41406b6\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/collapsible.js\":\"b65dfec2e3e6205c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/command.js\":\"547dfa54da62f167\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/context-menu.js\":\"4ad47b25c05e054c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/dialog.js\":\"05b26c76b732bfe8\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/dropdown-menu.js\":\"88682b7289383635\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/floating-listbox.js\":\"edab51409da2e98c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/index.js\":\"b3b63e0ea405fa74\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/input.js\":\"015154aca80c0201\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/kbd.js\":\"4fe59a1e9edff8a1\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/label.js\":\"8f1b2d256104e1a4\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/textarea.js\":\"23077f7f6867d0b6\",\"/knowledge-medium/pr-preview/pr-1984/src/components/useEditModeYieldKeepalive.js\":\"a6949eb479e1c10b\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/BootFallback.js\":\"32c00041e4b0e8b9\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/FocusedRowLazyMount.js\":\"cfe4911d4266253e\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/LazyViewportMount.js\":\"ca68fa75736e047f\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/LocalDbCorruptionFallback.js\":\"32ee3ce90d23eb28\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/error.js\":\"ecbf6a904d843ecf\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/lazyMountRegistry.js\":\"36bee01a854a9d48\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/suspense.js\":\"88984a724a6bbb7b\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/CreateWorkspaceDialog.js\":\"3aa075a113a5e38b\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/PendingInvitations.js\":\"0fcc6319d8e9eb54\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/SyncProgress.js\":\"bc42f0f1afbcfdcd\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/UnlockProgress.js\":\"6e6d4d873a3ee7aa\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/WorkspaceKeyGate.js\":\"7e0b0d1306f6257f\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/WorkspaceSettingsDialog.js\":\"650b15eb389d2462\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/WorkspaceSwitcher.js\":\"d96a04c956d0a8d8\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/WorkspaceSyncGate.js\":\"409b90d19d3ce0fc\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/ConversionFlow.js\":\"25b9d1e94c16ead5\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/ConversionFlowHost.js\":\"ccef2365e015a910\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/EncryptionSection.js\":\"1c76689036961130\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/attachmentPrompts.js\":\"263fd9fcc1813133\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/bundleFolderPrompts.js\":\"9b55cbae1b10050a\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/conversionFlowDeps.js\":\"cf8a4120bdacd121\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/conversionFlowStore.js\":\"a7c1a9bdf5da98c7\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/flowUi.js\":\"413ee2824909824c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/useConversionRun.js\":\"6771732d11ebfa6e\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/keyUi.js\":\"ae16a5eb3e474646\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/useCloseOnKeyLoss.js\":\"8d71e604f466098c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/useCloseOnServerE2ee.js\":\"07e9c5f3707e19d9\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/workspaceUnlocked.js\":\"c4110c34982b6855\",\"/knowledge-medium/pr-preview/pr-1984/src/context/backgroundSubtree.js\":\"ea99fe838f1e3071\",\"/knowledge-medium/pr-preview/pr-1984/src/context/block.js\":\"28ee98420f136145\",\"/knowledge-medium/pr-preview/pr-1984/src/context/layoutWsContext.js\":\"9a7934e909adc324\",\"/knowledge-medium/pr-preview/pr-1984/src/context/propertyDisplay.js\":\"a22d269b4adbb9b5\",\"/knowledge-medium/pr-preview/pr-1984/src/context/repo.js\":\"475e878bd8255779\",\"/knowledge-medium/pr-preview/pr-1984/src/data/aliasClaim.js\":\"e63b40f818ba1d5b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/aliasSeatNamespace.js\":\"a636f491d09a6a12\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/blockData.js\":\"d911ec1edd660f9a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/blockType.js\":\"50ae52dd4852986e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/changeScope.js\":\"cb974406ab1f27b9\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/codecs.js\":\"ca3a269b1406f0a9\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/derivedData.js\":\"37425ec97f038569\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/errors.js\":\"4ab894f5119af1d8\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/events.js\":\"3b717ebfca44e61f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/handle.js\":\"a47b351630921c04\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/index.js\":\"e0985eb361fcc4b9\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/mutator.js\":\"56e0371b90ebf73d\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/processor.js\":\"1262571428688c6b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/propertySchema.js\":\"c4f28c157f322223\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/query.js\":\"32277134ddf0dce6\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/sameTxProcessor.js\":\"97803fda9dfd7564\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/schema.js\":\"a47b351630921c04\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/tx.js\":\"a47b351630921c04\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/typedBlockQuery.js\":\"de6891170140b910\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/user.js\":\"9e1d50b863493d27\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/valuePresetCore.js\":\"f860857363c28504\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/valuePresets.js\":\"9376f5cc60d961e1\",\"/knowledge-medium/pr-preview/pr-1984/src/data/attachmentCleanerIOVerb.js\":\"7087ef75298f6d77\",\"/knowledge-medium/pr-preview/pr-1984/src/data/block.js\":\"bb8cb57dd0b4dfae\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockCache.js\":\"1ab7aa166c8077d1\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockId.js\":\"ba92f698532ce09d\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockLiveness.js\":\"166df44387551c26\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockMerge.js\":\"01c88a1a157426dd\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockSchema.js\":\"d9733c3c4d7984b3\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockTypeLookup.js\":\"ae495cd901fb5b7e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockTypes.js\":\"f01a87cac345d985\",\"/knowledge-medium/pr-preview/pr-1984/src/data/childrenView.js\":\"e8d7cd383e618f55\",\"/knowledge-medium/pr-preview/pr-1984/src/data/clientContext.js\":\"8f20a16feb6948f5\",\"/knowledge-medium/pr-preview/pr-1984/src/data/dbFileSiblings.js\":\"1f42014b9acd1f2c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/definitionSeeds.js\":\"800b1efd85ffce94\",\"/knowledge-medium/pr-preview/pr-1984/src/data/derivedIds.js\":\"55c538aefc74ed14\",\"/knowledge-medium/pr-preview/pr-1984/src/data/drawnSubtree.js\":\"b7d6fff30b9ee21e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/facetBridge.js\":\"9a08df337c3ba674\",\"/knowledge-medium/pr-preview/pr-1984/src/data/facets.js\":\"e77bc691ed0635ab\",\"/knowledge-medium/pr-preview/pr-1984/src/data/globalState.js\":\"2bda411fcd8780e6\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/aliasClaimRederiveProcessor.js\":\"94003be017832eef\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/ancestorBatch.js\":\"10e0a7600f562af4\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/blockTypeTypeifyProcessor.js\":\"04c1e71808aa4234\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/clientSchema.js\":\"fb6e3fa4bd023563\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/commitPipeline.js\":\"449a6dbacbee09ec\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/devAssertions.js\":\"a59777979f957eec\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/firstSync.js\":\"74a13b09d21bcc15\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/freshInitialLoad.js\":\"d4d79a74e899eb7f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/graphBackfillClaim.js\":\"c10d5a815a1f4e17\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/handleStore.js\":\"d8903a87eb8469b6\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/idleMarkerJobs.js\":\"9f047044bf945207\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/initialDownload.js\":\"cf7204a4b0e70654\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/initializeClientDatabase.js\":\"dbf182ab2059d84f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/jsonCanonical.js\":\"d698eb598040591f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/kernelInvalidation.js\":\"c2b0ef74b2546fed\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/kernelProcessors.js\":\"3b1e328a49386943\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/kernelQueries.js\":\"4cfcae13831ab28e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/mergeTypeMembershipProcessor.js\":\"5d3e31336dd0302d\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/normalizeReferencesProcessor.js\":\"faa88d28c82ae7a8\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/poolInstrumentation.js\":\"6fe9dfb542b3a5be\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/processorRunner.js\":\"d376c430c3927433\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyCellBackfill.js\":\"85a18467640a59e6\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyChildMint.js\":\"f49a7f6f4ad5eff3\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyChildrenProcessor.js\":\"a93515d1d4b4aaf1\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyDefinitionChangeProcessor.js\":\"fde59200d2ae71ac\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyDefinitionSynthesis.js\":\"29963aa7443aebdd\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyKeyScan.js\":\"0f73e43c7ad5b126\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertySchemaResolution.js\":\"b0822ceb303bb13a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyValueEdits.js\":\"47daf963b4f6ee0f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/raiseProtocol.js\":\"9d4e4f7c91cea57e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/readBatch.js\":\"88cfa9b8a8d3f3cc\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/readerCatchUp.js\":\"283157fc2a2ca276\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/refProjection.js\":\"38e641cd2b5ee382\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/referenceTargetLookups.js\":\"4cb77822ad39d3cc\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/referenceTargetProcessor.js\":\"0dfe5c35d4f40614\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/replayMerge.js\":\"e41c77a06c07a4ba\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/sqlBinds.js\":\"66894ba3b4f8cdc2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"08f51c2e99bad547\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/arrivalProcessors.js\":\"56db93ef4dcf6ba3\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/invalidate.js\":\"eb04ca18e2708560\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/materialize.js\":\"d0f88d0566bc5500\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/observer.js\":\"1fcf7d0d539738f9\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/reconcile.js\":\"ca56e257426f0a2e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/timingMetrics.js\":\"da9cccfbb5a77ede\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/treeQueries.js\":\"39462161c094fb8c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/txEngine.js\":\"2f5b6f198b8654a8\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/txSnapshots.js\":\"38b57abc2d84c696\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/typedBlockQuery.js\":\"2631b46ec21520a2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/undoManager.js\":\"6c3e0d47f0592b31\",\"/knowledge-medium/pr-preview/pr-1984/src/data/invalidation.js\":\"185018644c7e4190\",\"/knowledge-medium/pr-preview/pr-1984/src/data/kernelDataExtension.js\":\"9d41518cfd6c0114\",\"/knowledge-medium/pr-preview/pr-1984/src/data/kernelPage.js\":\"1371bd36298ea165\",\"/knowledge-medium/pr-preview/pr-1984/src/data/kernelValuePresetCores.js\":\"ba7abe3b1b20b760\",\"/knowledge-medium/pr-preview/pr-1984/src/data/localDbCorruptionSignal.js\":\"98ff207553f50ab7\",\"/knowledge-medium/pr-preview/pr-1984/src/data/localDbStorage.js\":\"a27abd1d71fcaab7\",\"/knowledge-medium/pr-preview/pr-1984/src/data/localDbVfs.js\":\"f29f8eda1fabcce9\",\"/knowledge-medium/pr-preview/pr-1984/src/data/localSchema.js\":\"024fa583dc00cbaa\",\"/knowledge-medium/pr-preview/pr-1984/src/data/maintenance.js\":\"a2fef7c8ac560586\",\"/knowledge-medium/pr-preview/pr-1984/src/data/mergeProperties.js\":\"cf786804853cc338\",\"/knowledge-medium/pr-preview/pr-1984/src/data/metricsConsoleHook.js\":\"a2610152d66bda74\",\"/knowledge-medium/pr-preview/pr-1984/src/data/migrationsPage.js\":\"a5f612329f0a55ad\",\"/knowledge-medium/pr-preview/pr-1984/src/data/mutators.js\":\"e639922a0fd69db2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/orderKey.js\":\"cb0d5c04ea4e43f7\",\"/knowledge-medium/pr-preview/pr-1984/src/data/orderKeyPlacement.js\":\"f44e71ff4ca8492a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/outlineSurface.js\":\"368606b1099b4c12\",\"/knowledge-medium/pr-preview/pr-1984/src/data/pendingEditorContent.js\":\"4c011f72d8838117\",\"/knowledge-medium/pr-preview/pr-1984/src/data/pendingUploadsSql.js\":\"f3c9b45197e3f1fd\",\"/knowledge-medium/pr-preview/pr-1984/src/data/pluginStateExtensions.js\":\"9e361a08611b4ced\",\"/knowledge-medium/pr-preview/pr-1984/src/data/powerSyncLogger.js\":\"b6a0629ac9eaaf1f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/projectorRuntime.js\":\"e545ea7894feab72\",\"/knowledge-medium/pr-preview/pr-1984/src/data/properties.js\":\"4e8431e7e904b23d\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertiesPage.js\":\"a0d1c79d9b291643\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyChildren.js\":\"0a40d3f038c83ce8\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyDefinitionFanout.js\":\"f68b621f59350c04\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyDefinitionMetadata.js\":\"064b8c1226162535\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyDefinitionRegistry.js\":\"928aba73a8933bc9\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyDisplayMode.js\":\"10cd57741f743668\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyRowCreation.js\":\"38faa4791089136f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertySchemaCreation.js\":\"c95bace40ea02511\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertySeeds.js\":\"0cc3cab1093e90fb\",\"/knowledge-medium/pr-preview/pr-1984/src/data/recentsPage.js\":\"01acc3c3073c6c96\",\"/knowledge-medium/pr-preview/pr-1984/src/data/refTargetComparableProperty.js\":\"39064026ae0a28ec\",\"/knowledge-medium/pr-preview/pr-1984/src/data/referenceBlock.js\":\"ee07078568b80699\",\"/knowledge-medium/pr-preview/pr-1984/src/data/rejectedUploads.js\":\"23495dc90adfeb71\",\"/knowledge-medium/pr-preview/pr-1984/src/data/releasePowerSyncConnection.js\":\"d2a85f4f124a820b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/repo.js\":\"eb8fe13ae3f0e8d0\",\"/knowledge-medium/pr-preview/pr-1984/src/data/repoProvider.js\":\"27d0c6a212b8eb8b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/rowProperty.js\":\"95f3c666db36195a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/searchFilter.js\":\"506f02dbd64dd9cd\",\"/knowledge-medium/pr-preview/pr-1984/src/data/seedIdentityLedger.js\":\"7cd182490c231851\",\"/knowledge-medium/pr-preview/pr-1984/src/data/stateBlocks.js\":\"999284658846a7e0\",\"/knowledge-medium/pr-preview/pr-1984/src/data/structuralEditPolicy.js\":\"8f37581276361a71\",\"/knowledge-medium/pr-preview/pr-1984/src/data/structuralInsert.js\":\"ee4f98f96365d401\",\"/knowledge-medium/pr-preview/pr-1984/src/data/subtreeDelete.js\":\"c159985913d7d818\",\"/knowledge-medium/pr-preview/pr-1984/src/data/syncStreamLock.js\":\"832f718be72a821e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/syncedTableSqlRecognizer.js\":\"3f400dbed9b1665a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/syncedTableWriteGuard.js\":\"0601b39cb43c5ebe\",\"/knowledge-medium/pr-preview/pr-1984/src/data/targets.js\":\"51763f5ae13afc74\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeColors.js\":\"984757aed8e2ac15\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeDefinitionMetadata.js\":\"4786ce98e731ec9b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeDefinitionRegistry.js\":\"9e644f77342ad0b9\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeExtraction.js\":\"d788662ee009150b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeInitialValues.js\":\"663a7f328afba904\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typePropertyGroups.js\":\"4136bb15a14cde3c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeSeeds.js\":\"8e22b6f186e73236\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeTagger.js\":\"93a1fb85bb124dfd\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typedRecords.js\":\"96456caed695dd93\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typesPage.js\":\"337be13df9306484\",\"/knowledge-medium/pr-preview/pr-1984/src/data/userPrefs.js\":\"48d36390bc016153\",\"/knowledge-medium/pr-preview/pr-1984/src/data/userSchemasService.js\":\"a722a45596c99055\",\"/knowledge-medium/pr-preview/pr-1984/src/data/userTypesService.js\":\"145f3f8fc5ab1ca1\",\"/knowledge-medium/pr-preview/pr-1984/src/data/valuePresetRegistry.js\":\"8f5ceddef7d06330\",\"/knowledge-medium/pr-preview/pr-1984/src/data/visibleChildren.js\":\"8e8d28928a01c1e7\",\"/knowledge-medium/pr-preview/pr-1984/src/data/workspaceConversion.js\":\"49162667f95e1336\",\"/knowledge-medium/pr-preview/pr-1984/src/data/workspaceFirstSync.js\":\"ee25b3b4b9244f97\",\"/knowledge-medium/pr-preview/pr-1984/src/data/workspaceIdNamespace.js\":\"e0f078874d0475da\",\"/knowledge-medium/pr-preview/pr-1984/src/data/workspaceSchema.js\":\"30c4177f81f800a6\",\"/knowledge-medium/pr-preview/pr-1984/src/data/workspaces.js\":\"d727ccf7983bdbfd\",\"/knowledge-medium/pr-preview/pr-1984/src/data/writeAheadLog.js\":\"c4def1a6ccd75f9b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/BlockPasteShellDecorator.js\":\"4e07b13ce8e844d1\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/atTrigger.js\":\"3204b3540dd8b923\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/autocomplete.js\":\"0ed9550b27bd4e14\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/codeMirrorExtensions.js\":\"d63b067c03639de9\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/contentFlush.js\":\"1d7f9d57a783e0ca\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/defaultInteractions.js\":\"65e816358564a5e2\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/editSettleSignal.js\":\"55ee887214be8ddf\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/insertImage.js\":\"b47c0982569921c2\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/referenceCompletionRange.js\":\"92998d42e0695f30\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/referenceTargetTypes.js\":\"33da5591d654bf7e\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/syntaxContext.js\":\"8566085d1824cfe8\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/triggerMatch.js\":\"1d4683b35e049c0e\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/AppRuntimeProvider.js\":\"9acb2200be5e0145\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/BlockFocusShellDecorator.js\":\"03a81434c8247b98\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/ExtensionRenderBoundary.js\":\"68f3a60c92e24616\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/PanelContentRecovery.js\":\"5c44cb4c25739023\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/apiCatalog.js\":\"37ddeb9236418522\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/appRuntimeController.js\":\"575e9d97409fffd1\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/approveExtensionHere.js\":\"118ef948d10f77c6\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/armedCutAppMount.js\":\"bd87b45ffb1e37de\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/batchableKeyedStore.js\":\"3c15c27e89a6c715\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/blockInteraction.js\":\"3fa151539eb377a0\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/blockSelectionAction.js\":\"7cf985ba103f3597\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/buildApprovalRecord.js\":\"52144c721552617b\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/compileExtensionModule.js\":\"d50eb0ac7df89de7\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/compiledModuleCache.js\":\"f8d3e226b8517943\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/confirmExtensionApproval.js\":\"827c8902526a25ad\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/continuousGestures.js\":\"1faf223ed96dd7dc\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/core.js\":\"38d76c8d13ae0018\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/defaultRenderers.js\":\"555744fb9be4ddeb\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/definitionFanoutAppMount.js\":\"f1ddb5492b13ed68\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/dialogAppMount.js\":\"2825dd1ea05a6215\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/dynamicExtensionSeeds.js\":\"5c53ef848fd50818\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/dynamicExtensions.js\":\"eef766826997e688\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/exampleExtensions.js\":\"01611e00f7d65094\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionApprovalStatus.js\":\"433c8ce4e132059b\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionImportPolicy.js\":\"829ebf4183d35d8e\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionLoadErrorToast.js\":\"2085efa9fdd6a8f0\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionLoadErrors.js\":\"aabfcee65718b0f4\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionLookup.js\":\"76150d388bec4c60\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionToggles.js\":\"3c3c72d56a735280\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionUtilitiesCss.js\":\"438fc4c5b99a7831\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/kernelPageDeletionGuard.js\":\"1e220e7ef4b21aba\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/liveRuntime.js\":\"adfdc1dbaa8de9a3\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/normalizeExtensionSource.js\":\"d1ed5318749abfcc\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/openExtensionsSettings.js\":\"d6cfea84ba27872e\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/overridesCache.js\":\"184c79091e51c34f\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/pluginIds.js\":\"e0132d83352fa9a8\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/processorRejectionToast.js\":\"8bc514af126fe14c\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/runtimeActions.js\":\"f128ad1feeaa113a\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/runtimeContext.js\":\"18c96bbe27196bd0\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/staticAppExtensions.js\":\"937650bf9c0e4896\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/staticDataExtensions.js\":\"5ca9cc64e2db9d6e\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/toastAppMount.js\":\"3e67562fd8dcee85\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/transpileExtension.js\":\"0ce931c69edb6f18\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/useOverrides.js\":\"9861e59021976a0c\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/useShortcutSurfaceActivations.js\":\"8ef4b4c96ec079df\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/discoverToggleTree.js\":\"c41cfe4bfed358b6\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/facet.js\":\"a701e4c9c5d92233\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/resolveAppRuntime.js\":\"57b22144eb5738ce\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/runtimeEvents.js\":\"70927c10d275c0fa\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/togglable.js\":\"17b51f2cea6f0628\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/variantFacet.js\":\"e058cf4d2f4c94e4\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/verbFacet.js\":\"01deccdb3b66b382\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/block.js\":\"333ba1fb17e44665\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/focusedChild.js\":\"01c66d156d1f05b2\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/propertySchemas.js\":\"3ee70afeb8f1d418\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/typeRegistry.js\":\"fced3da574e703d9\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useAncestorCrumbs.js\":\"cdc37c56123b11b9\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useAutocompleteListbox.js\":\"2ba6b3bdb543ffea\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useDebouncedSearch.js\":\"c38da66b2d90e9e3\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useDebouncedValue.js\":\"7e72d2be4bedf223\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useFacetValue.js\":\"01154781d78735f7\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useIsFocalRender.js\":\"c88a29e213321045\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useIsReadOnly.js\":\"4bcd8451193be619\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useMaterializeBacklog.js\":\"b1add69ecebf2351\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useMinuteClock.js\":\"928e6b87d51c3beb\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/usePanelLayoutProjection.js\":\"9fe5119963b475b1\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/usePendingInvitations.js\":\"5bf1b84355130941\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useRendererRegistry.js\":\"4bb43e8ef7dfa6d6\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useRetainedFieldRows.js\":\"57eaa5c141a768d4\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useWorkspaces.js\":\"2941a7e021701602\",\"/knowledge-medium/pr-preview/pr-1984/src/lib/utils.js\":\"a8e738ffaa426678\",\"/knowledge-medium/pr-preview/pr-1984/src/main.js\":\"789d1a3601334eee\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/MarkdownImage.js\":\"fd587a4d94df1f54\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/blockSeparators.js\":\"e3a1db18b2ea03bb\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/context.js\":\"2a6479bce5f62a76\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/defaultMarkdownExtension.js\":\"a2fce55eef212540\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/extensions.js\":\"90e2d5a447b7c862\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/renderMarkdownHtml.js\":\"9151b865e5c31888\",\"/knowledge-medium/pr-preview/pr-1984/src/minimal-editor.js\":\"efe14cde6e2d5d3c\",\"/knowledge-medium/pr-preview/pr-1984/src/paste/armedCut.js\":\"dfa7d6ae88eb2ac8\",\"/knowledge-medium/pr-preview/pr-1984/src/paste/captureMediaVerb.js\":\"3443320c0d920586\",\"/knowledge-medium/pr-preview/pr-1984/src/paste/clipboard.js\":\"a85b8e4620d251a7\",\"/knowledge-medium/pr-preview/pr-1984/src/paste/decision.js\":\"2fc1f372816b7e0c\",\"/knowledge-medium/pr-preview/pr-1984/src/paste/operations.js\":\"811f75db49cf020e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/account-header/AccountHeaderItem.js\":\"3a6b3f593511703a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/account-header/index.js\":\"1366544cbb7bfc21\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"69e5425fe8689c82\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/askAgent.js\":\"6b83aaa28367db37\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/askedStore.js\":\"98f9e46418bd28e1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"99c8081c990a6732\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/chipState.js\":\"10d0cc6104ca502e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/dataExtension.js\":\"0dc2dee998b7ab60\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/index.js\":\"8f70579e087f0ce7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"e5e7f637c99c7cd5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/retryAgent.js\":\"ca82b87d9023ff49\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/schema.js\":\"127d02f75b5396c3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/AgentTokensDialog.js\":\"300e773c6532f93f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/BridgePairingDialog.js\":\"29c4a075542f3f5c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/addMedia.js\":\"c3dade900162638e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/backlinks.js\":\"fbb2e63a61de001f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/block.js\":\"17611bc51b204977\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/context.js\":\"c63cca23749a5358\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/displayIds.js\":\"c79c8ce9613822e2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/index.js\":\"b74eb3e87ceaa291\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/outline.js\":\"92d9938d191a9e5e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/properties.js\":\"c24bc9c5de05c3c2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/refs.js\":\"1f100e256330415a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"ee271098174ee35d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/search.js\":\"97e1727e282f15d6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/shared.js\":\"9c38db685bef9149\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"f7edd7be8d828730\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/text.js\":\"fe8edfa4f128d798\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentWrites.js\":\"654e5bdec7676731\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/authoringCatalog.js\":\"ead30ca6839a2be4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/blockRefTargets.js\":\"84c6b5dbcfb2a6b5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/bridge.js\":\"268711d773989ffa\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/bridgeLoop.js\":\"2c0e950893145eff\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/changeHistory.js\":\"ead018853d0550ad\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/commands.js\":\"222349831cea8c6e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/commentsCommands.js\":\"e81b6a7f1fb56e01\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/dataExtension.js\":\"193b605ad3a6dc99\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/dataModelGuide.js\":\"3689f98b5ecb5a82\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/dayPropertyInputs.js\":\"09627ee83ddbef23\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/describeRuntime.js\":\"81f6b34aa2b633c0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/extensionLint.js\":\"ece87de8dd8906ae\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/grainAudit.js\":\"af8b52f5806c7866\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/healthCommand.js\":\"198d1a1db01abe4d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/index.js\":\"fa6dbb4063f9df0c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/presetIdentity.js\":\"84e103b596eff091\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"61fa0b8c85ba7949\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/readMedia.js\":\"b6be8f96d1c06b64\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/schema.js\":\"46e61e22f63bcda3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/serialization.js\":\"572feecbbb034b51\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/targets.js\":\"006311554046e0a2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/tokens.js\":\"9eddd1707e896c21\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/watchEvents.js\":\"bbd2c4cc939e8acb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/workspaceGuard.js\":\"e870bcbf6239ac81\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/writeCommands.js\":\"594a35ad0842044b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/AliasCollisionToast.js\":\"50cd5fe5cf533147\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/DuplicateNameBanner.js\":\"a2f3536b2304925b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/collisionMerge.js\":\"9f4aecc579aa5aab\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/dataExtension.js\":\"d3858bc315b2bc56\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/index.js\":\"f4639cf6deb32090\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/mergeCollisionAction.js\":\"d2c169e3efd3a972\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/pageStyling.js\":\"04665d15b5a060c8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/rejectionToast.js\":\"643a1280db710ae7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/syncProcessor.js\":\"4996394ac6847c74\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/actions.js\":\"42cd9a4d2fd773bf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/addComment.js\":\"4395e77ec25d1dbb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/anchor.js\":\"8ba5b2e87a220858\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/anchorState.js\":\"2a7b5fb0b5c3b975\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/commentCard.js\":\"83121e3c5ace2057\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/commentLinks.js\":\"e67ebcb5c09c0821\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/commentMoveActions.js\":\"6e05c47e185de75a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/commentTargetPicker.js\":\"678c498c9cda7698\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/confirmThreadDeletion.js\":\"aedfb4de44014328\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/container.js\":\"82aafa1384e72f5c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/dataExtension.js\":\"bea69e5422e1fdc1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/deleteComment.js\":\"ad522e758d0126a8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/highlights.js\":\"3dee6ce537a37b1f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/index.js\":\"3922d31da314bb7e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/linkedCommentsPill.js\":\"8caeea8a2e646b27\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/margin.js\":\"fdd6d6e2a2147f0d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/marginAnchorLinks.js\":\"4c0709456e74fe89\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/marginSchema.js\":\"e80ef6bb75fd9806\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/newComment.js\":\"6add6ca865750fab\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/placement.js\":\"be1f04ba50d0be60\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/queries.js\":\"da7861479d4d6f26\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/quotePosition.js\":\"fbf9d127705ec213\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/quotedIn.js\":\"d6b4e1ffc1e45e96\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/quotedRange.js\":\"ad33c7d8c7d314f4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/rangeRefs.js\":\"d28ca0353613f892\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/readHighlights.js\":\"463e472df798c8a8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/readSelection.js\":\"7cda6a3d8eb70da3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/readSelectionUi.js\":\"0e451f58f230ce37\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/reanchor.js\":\"2e9f203720e28c61\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/schema.js\":\"3a11ef760b6c9ff9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/scope.js\":\"79ce8a09f13e2385\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/scopeThreads.js\":\"5c8e376f83fd8feb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/splitRetarget.js\":\"a9df0396d9f96f78\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/suggestionCard.js\":\"3f7944dbf6ded7c9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/suggestions.js\":\"faf607014e0230a1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/summaries.js\":\"0c2a1257ea28b787\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/summaryBatch.js\":\"9250c4e7d3ec3889\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/surface.js\":\"fc853bee5ab674b6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/threadNavigation.js\":\"48c2ca50e3501747\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/threads.js\":\"5d6fb8c2480d0275\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/ui.js\":\"9b2267ee463a0502\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/uiStore.js\":\"6afe3572dd104779\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/app-intents/appIntents.js\":\"86740d839302f197\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/app-intents/confirmSharedContent.js\":\"75b559f52176b1d6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/app-intents/index.js\":\"e267b1667cfa840c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/app-update-prompt/index.js\":\"a58131b840c67a40\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/app-update-prompt/status.js\":\"a2910b85bdf3d041\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"f0b08d3702ee65b0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/MediaBlockRenderer.js\":\"5890da528fb662f3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/MediaDownLaneReplicator.js\":\"8bcd4150e658c343\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/MediaUploadReconciler.js\":\"d17c68f2869cba49\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/assetDownLane.js\":\"5ddaa064e869d2de\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/assetResolver.js\":\"f6ec839231d1f896\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/assetUpload.js\":\"a372977ce23d2c71\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/attachmentCleanerIO.js\":\"8221abf0a00261a6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/supabaseAuditIO.js\":\"286c295cd1f899e4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/blobStore.js\":\"20c6e620b7dfc129\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/browserMedia.js\":\"5340df5511d52a6d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/byteStore.js\":\"2b3cc304d603077b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/cleanerIO.js\":\"ef025d3c8c3b4358\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/cleanupAttachments.js\":\"110b2192dca23cba\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/dataExtension.js\":\"c1459a0427712cb0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/downLane.js\":\"0aa4ca5daba99ebd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/index.js\":\"ac1ac271b0465934\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/insertImageContribution.js\":\"559bfb70f5d79975\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/laneArming.js\":\"709d70d523f0ea6a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/laneLock.js\":\"f7eb471bd2feab5f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/mediaBlock.js\":\"106f79e6ca4b6950\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/mediaCapture.js\":\"86fd428e39345733\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/mediaLanes.js\":\"f54f5a93308bed5e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/mediaViewers.js\":\"0f367c3b1492b3ae\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/mediaViewersFacet.js\":\"8f5f95df5864ce16\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/pasteCapture.js\":\"6bb33ee8057ae389\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/resolver.js\":\"665dcf2c71d8216b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/retryUploadsAction.js\":\"67cfe07fabf5aa23\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/storagePaths.js\":\"ed21a131def8fd34\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/uploadDrain.js\":\"c9186d46ac674190\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/uploadLaneStatus.js\":\"eb7aa893dced9bd7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/uploadReconcile.js\":\"da493a5e156c0395\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/uploadRecovery.js\":\"8b10c4a36e656eed\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/uploadStore.js\":\"76f43b95270bcef2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/useAssetObjectUrl.js\":\"6ad6058bff47a625\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"7f2bc1ba0025e27d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks-view/BacklinksViewSection.js\":\"6efb81b956df5611\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks-view/facet.js\":\"62129fecce85831c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks-view/index.js\":\"331d1e069078f043\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks-view/prop.js\":\"064e01f2888abd05\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/BacklinkFilters.js\":\"d8e3f21fc32a17a3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"ae2a23811a6f5682\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/BlockEntry.js\":\"e533a68c8c05dc4c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/LinkedReferences.js\":\"cbb78dc883862774\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"3f7712e0078dabd8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/dailyNoteDefaults.js\":\"08afdec72dc35b36\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/dataExtension.js\":\"e0870203904510bd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/edgeExclusions.js\":\"c67a01b410c85f43\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/filterProperty.js\":\"7a7c978b89e501fc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/index.js\":\"4a05a8f5c744450e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"3ccfeb3fa496663e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/applies.js\":\"72f7399ebf56ca25\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/countQuery.js\":\"76ea600a515edb01\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/expansionStore.js\":\"291d392c8d559874\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/index.js\":\"9c0a6f83de22c3bc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"10c9822de7983f49\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/presentationInvalidation.js\":\"14b4287b6f5bfb1f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/propertyEditorOverride.js\":\"db3a0e3c9c4df882\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/propertyFilter.js\":\"b6c516703554e14c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/query.js\":\"af024b72af988076\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/resolveFilter.js\":\"1df4b76874eac8cf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/sourceBatch.js\":\"b609355c0caafd93\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/sources.js\":\"f0337e5010be0413\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/useBacklinks.js\":\"afc45af5cf761ad8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"5f074d0d5c70813a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/birthday/BirthdayCelebration.js\":\"0ed950807d8a6542\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/birthday/BirthdayOverlay.js\":\"72a4f401cb7227ad\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/birthday/gate.js\":\"fcfbe7642f1aba3d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/birthday/index.js\":\"9409263a90a42948\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/birthday/wolfTheme.js\":\"85d10f1875e3a4f5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-drag/BlockDragLayer.js\":\"31715e8e6b8c37b9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-drag/dragController.js\":\"2170eb8a1d62933c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-drag/dropTarget.js\":\"23997dac5d3dd7ea\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-drag/index.js\":\"5a4ed944c4ce79e4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-drag/projection.js\":\"3d9d23fcfd13c465\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-info/BlockMetaCard.js\":\"d2097c2ee155234e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-info/index.js\":\"618d5d12e750f945\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/AddTagDialog.js\":\"62a5b58d4f846d51\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"3b5df3b93e04c6e7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/TagNameIssueHint.js\":\"9de18e181447015b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/addTagAction.js\":\"df979b0919ab773e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/appendTag.js\":\"8f0a967c914f358d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/config.js\":\"f3b499cd91bcd1f6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/dataExtension.js\":\"16a84f9c0b41ee7d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/index.js\":\"ac7f3f707a53c5e5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/propertyEditorOverride.js\":\"4c66e1f41b9e1486\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/BreadcrumbList.js\":\"9141bdd39b3ef611\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"2b261230e97fab71\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/Breadcrumbs.js\":\"7a355f64b7153ae7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"840c13d2092a6344\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"3355ed97e93a016a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/index.js\":\"9ad7e538377d4d69\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"0679bc71fb77fe8f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/CharacterCountItem.js\":\"9d2cdc3909289128\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/ProfilePropertyEditor.js\":\"8c1b8613907f6008\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/actions.js\":\"ea6f7d47a99def76\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/blockType.js\":\"7b2f9cbb95d169b5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/charCount.js\":\"86c1098466743075\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/dataExtension.js\":\"1cded4a66b9e1559\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/index.js\":\"3d9ad0b9747e50d1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/profiles.js\":\"27a25e5d26774826\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/properties.js\":\"8fa5d14caf95ad9c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/subtree.js\":\"66914daeaec0ba9b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/textCounts.js\":\"c549588bab2de6f8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/colemak-keybindings/index.js\":\"c86b78ff3c31525f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/CommandPalette.js\":\"412623cd08246d59\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/HeaderItem.js\":\"90a5e021bab979e7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/context.js\":\"e7c118824358a582\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/index.js\":\"ffa4acd46b7e630c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/selection.js\":\"11d672ec44575c04\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/toggleStore.js\":\"9cd00aab7ddcf8b5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/useCommandPaletteActions.js\":\"0f976f590cf8dd27\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/ContributorBadges.js\":\"50274df9fdb1d895\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/ProfilePicture.js\":\"627495fd4e059c1d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/author.js\":\"97769d8dcc9f4338\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/codeMirrorExtensions.js\":\"721cf9fb3fcd0db7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/dataExtension.js\":\"ae695d110df4645e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/index.js\":\"37ad7b7f691dec9d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/mentionAutocomplete.js\":\"14debd2b1ab253ce\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/processor.js\":\"4016a0d44e6644a0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/profiles.js\":\"9aa402d4553bb71e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/queries.js\":\"bae65dca53eee9c0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/schema.js\":\"0ac0e945d2380767\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/useCommentAuthor.js\":\"f739a3806fbdcc17\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"17e56f2f4d01e968\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/cursor-follows-scroll/followOrigin.js\":\"36839d5ee37d8e43\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/cursor-follows-scroll/index.js\":\"ae8ef9118b6bb407\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"13857914429b26d7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"59503af9eeccf7c1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/CalendarGrid.js\":\"cba1b8994aef8786\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DailyNotePicker.js\":\"0d91e2de4bcdadeb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"36bbb4b333ebbf1f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DateNavDecorator.js\":\"6a9361212774e8fe\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DateScrubOverlay.js\":\"555ce42897c1a53c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DayPropertyControl.js\":\"4c1aa137f985d86a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DayValueReferenceControl.js\":\"fbfb515b337baf58\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/HeaderItem.js\":\"fcc1a51b0f1c5d3e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/ReschedulePicker.js\":\"f930509493bac2d3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/SpreadDatesDialog.js\":\"28bc94c3f54d6a10\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/actions.js\":\"57dba7ec79c80210\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/blockDateAdapter.js\":\"8ec1fbafa3fa3685\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/calendar.js\":\"9501ec8e327b0573\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dailyNotes.js\":\"111f8d2da1409e6f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dataExtension.js\":\"c8dacc2d00102a27\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dateScrubActions.js\":\"3eebba44e08d9cd3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dateScrubGesture.js\":\"9b14748d2eeb0850\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dateScrubGestureActions.js\":\"da5b91715a3f20a7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dateScrubRecognizer.js\":\"8c1781c24cd377f2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dayProperty.js\":\"ae4bcb726c90beb3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"c0d4caf4de208311\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/deletionGuard.js\":\"0917eced9fa5ffdf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dueQuery.js\":\"012184bea5e161da\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/index.js\":\"3f3c4b2847820b4f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/landing.js\":\"e0527f9f78e098cb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/localSchema.js\":\"83acd608034f8b40\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/referenceDateAdapter.js\":\"2d3be79247be4fc1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/rescheduleAction.js\":\"1fbef2fe4a232fac\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/schema.js\":\"1f9fcca3dff292b8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/spreadBlockDates.js\":\"226d58963f07941f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/spreadDatesAction.js\":\"7573d27a2f8a6450\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/today.js\":\"19cd4e1f57713b68\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"eeb2f6e1d354db9b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"f33e3f9676572051\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/audit.js\":\"0dbcf6c3cd33b169\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/auditAction.js\":\"c5014b70957acc4b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/auditRanges.js\":\"5a53cd5c22a0a3c4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/diagnosticsSource.js\":\"65c1e2a794b8a5dc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/divergenceScan.js\":\"36b01529e898fa1a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/index.js\":\"3af001f466936c65\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/propertyChildrenChecks.js\":\"64581178822c5c95\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/referencesMirror.js\":\"38ea1d3e106278d9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/rowJson.js\":\"f8fa0fcdb2d76193\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/schedule.js\":\"3f306fab554bf21f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/store.js\":\"28fc40b435bcfb28\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-maintenance/action.js\":\"1a4d57a53104451b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-maintenance/index.js\":\"4f445b235bf7111f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-maintenance/plugin.js\":\"f194f08011486e7c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"f1eaebb2439ee2f9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/actions.js\":\"af9cc51d527c3b6e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/changeMarker.js\":\"f3da57bd2b955a29\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/diagnostics.js\":\"63a54f3edd345922\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/fileSystemAccess.js\":\"3959e37fc4b3e722\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/filenames.js\":\"676c90ec271fbc3e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/index.js\":\"f1aa781296e9e38d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/mirror.js\":\"79fb355c4045d239\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/runLock.js\":\"f7b5db21a481cc69\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/runtimeHealth.js\":\"09979a2c68e5164a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/schedule.js\":\"c29ea67c079fb76a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/store.js\":\"22228ad7c381ac2d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/default-themes/index.js\":\"79237b505eab61c3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/default-themes/themes.js\":\"b4dda2d90d1c9384\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/diagnostics/facet.js\":\"fad829df8f563b00\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/diagnostics/useDiagnostics.js\":\"fd414187469299f4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extension-prompts/dismissals.js\":\"589d7c33150fe7e2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extension-prompts/index.js\":\"49449fe101edd30a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extension-prompts/status.js\":\"5da46950b982fb64\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extension-prompts/store.js\":\"e3e54ad5bc95dc56\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"47f1b0f0005511c7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/ExtensionsSettings.js\":\"925f10831d5036ac\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/actions.js\":\"0a093554df61dc01\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/config.js\":\"580f576508522ab8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/dataExtension.js\":\"15182b626ed814e0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/effect.js\":\"6c2f7fb2900320a2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/index.js\":\"4a8ce93d0699019a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/propertyEditorOverride.js\":\"75cd3a13084f2450\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/useToggleTree.js\":\"ab570b8854a57d58\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extract-type/ExtractTypeDialog.js\":\"0f12f162d66a7cc9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"883d42a33da57d29\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extract-type/PropertyShapePicker.js\":\"6f860f1fe23bc615\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extract-type/action.js\":\"634492f4a6036036\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extract-type/index.js\":\"61132ad187791b84\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/FindReplaceDialog.js\":\"011c4453013c56ea\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/HeaderItem.js\":\"4bd7fc6b7a8ce343\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/dataExtension.js\":\"feceb180a9b82097\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/index.js\":\"1988601f1f5aa922\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/search.js\":\"9f0876a3a1bb0208\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/toggleStore.js\":\"424afb71f31ad3c8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/LocationPropertyEditor.js\":\"cc43d44a402eaac5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/MapView.js\":\"39e59cc2eaf8e43a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/blockTypes.js\":\"e14c69d87316fa99\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/codeMirrorExtensions.js\":\"49198ccbba88e04f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/createOrFindPlace.js\":\"1aaee7558969257e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/currentLocation.js\":\"9875f180dc418985\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/dataExtension.js\":\"074bbe13d57d2391\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/geoContentDecorator.js\":\"71dfe728200f4533\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/googlePlacesClient.js\":\"a7bd85b9fb0b516f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/index.js\":\"1180a70f5c51d436\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/locationsPage.js\":\"a2b137f208dc4d00\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/mapViewport.js\":\"9f81262e94f04555\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/pickCurrentLocation.js\":\"7ffc87f490c6febe\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/placeAutocomplete.js\":\"7426c430c1ac5874\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/placeNameCollision.js\":\"b45e040a41dfedd9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/properties.js\":\"5b543be7aa2be196\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/propertyEditorOverrides.js\":\"80794e4e3c1651d8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/query.js\":\"66bc2bd6b9112606\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/usePlaceSearch.js\":\"b61dcc028792e9cb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"a2cc8e94653e94f6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"6bc81afd91e1830e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"64aab4ea0300d7b5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/config.js\":\"75009c154663ec89\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/dataExtension.js\":\"135b3e2a8656c23e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/facet.js\":\"3945cd2e023a41ac\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/grouping.js\":\"1c8c7cfb29eafa8d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/index.js\":\"8946458113a67c8d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"f61b982deac2b152\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/query.js\":\"36c58f82514b2959\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/resolveConfig.js\":\"5bc26b977799a249\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"54686612686c6d28\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"2e8cd59387f1c943\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/HtmlDocumentContent.js\":\"c49ce0ad60a02b01\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/HtmlFrame.js\":\"77bc12a8b233caa3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/actions.js\":\"fdc4f6343c2032a0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/blockType.js\":\"102d569cbb21fb20\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/confirmRunScripts.js\":\"004ba54ef2674f7a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/dataExtension.js\":\"dd1de2d4315d8e2c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/frameAnnotations.js\":\"a538830b22e2dfab\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/frameDocument.js\":\"120105f8353dbc64\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/frameTheme.js\":\"cbc80ddefae9d248\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/index.js\":\"e9386267ba9f74aa\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/scriptConsent.js\":\"e0122a5b775712cc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/sourceMap.js\":\"4d60da9c511343c8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/useDocumentScripts.js\":\"a2e62024bdb3ccee\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/index.js\":\"fc8063600f2c312b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/record.js\":\"53aaba89e3e20cd2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/recordStore.js\":\"82a180f91f41521d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/responsiveness.js\":\"4e6e2466de7abbac\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/schedule.js\":\"2a94ed3d58936632\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/sessionContext.js\":\"c7bee09538aef2b1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"30f19d2ff4ed3200\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"4cdca22fd8dde000\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/actions.js\":\"128a190e8a7413b8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/config.js\":\"13591c444cff2f9f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/dataExtension.js\":\"3f0b957e9d78cb5c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/effect.js\":\"8b20e2bde5951848\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/index.js\":\"cdb90a7b9cf4f52d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/keyCapture.js\":\"b6e3310d701925f4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/overrideStore.js\":\"a7a4ab21bbe15690\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"2b8b5dabab1b162c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/HeaderItem.js\":\"2e52a43bc463f24f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/LeftSidebar.js\":\"c81e53630c1de25a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/actions.js\":\"77d2d6a1b9246546\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/facet.js\":\"3b8fb703c3f41b48\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/index.js\":\"b45678756d300870\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/shortcuts.js\":\"5042fb114e687972\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/toggleStore.js\":\"b87263e74772e830\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/merge-blocks/MergePicker.js\":\"53cf565f3e711652\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/merge-blocks/index.js\":\"b0394a096b86de36\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/merge-blocks/mergeAction.js\":\"806d935404dce458\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/merge-blocks/strategy.js\":\"240e960652ab7533\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-bottom-nav/Button.js\":\"ca380fed5de0a294\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"36a5d6cc25ac8776\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-bottom-nav/defaultItems.js\":\"ce72e10860e1b21e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-bottom-nav/facet.js\":\"0ee1ec30d88dd8be\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-bottom-nav/index.js\":\"604a1efca377d493\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"bed7f4a9b8ff063a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-keyboard-toolbar/actions.js\":\"a7542d701e60acef\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"914286bc39ecfbd5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-keyboard-toolbar/facet.js\":\"72cb6afe8c79b45f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-keyboard-toolbar/index.js\":\"285f479023786ec6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/MoveDestinationPicker.js\":\"edb2ef38043154b0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/blockSubtreeMembership.js\":\"00136ed98031d8ef\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/contextMenuItem.js\":\"813327b179a7a554\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/index.js\":\"086f6c073ea90a03\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/moveAction.js\":\"19e6644c60c39f41\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/moveBlocks.js\":\"e6fb041c5c3e8e37\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/selectionAfterMove.js\":\"7208e1bac77b50a6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/TutorialBanner.js\":\"3df47332b9cc26fd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/action.js\":\"4da17a4ce586f732\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/bannerDismissal.js\":\"6911737224275c4c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/documents/cheatSheet.js\":\"bbf838f7d80af3f2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/index.js\":\"da427d27194f8bde\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/keys.js\":\"6947555f24e1d1f6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/landing.js\":\"e42458130f4f0ccd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/outline.js\":\"737936fedd338376\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/seed.js\":\"785bd1fdac99af13\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/PerfTrendDialog.js\":\"06dc011fb7f64165\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/analyze.js\":\"9b52b751b32332f0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/diagnosticsSource.js\":\"96910c8efb60ac68\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/index.js\":\"094fac4f739e8383\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/load.js\":\"dfcb20d7bdb0065b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/monitorRun.js\":\"b29b99cf5892b3c3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/schedule.js\":\"199ab8449fe1aabb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/series.js\":\"2522c4140dadb6f4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/store.js\":\"8acaa5b10e0cab55\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/trendAction.js\":\"1d9965b002f8e905\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/verdict.js\":\"8408b8b2f61edc80\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/plain-outliner/clickToEditAction.js\":\"43df4b73327e18fe\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/plain-outliner/index.js\":\"43e4d66c1a19a430\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/plain-outliner/interactions.js\":\"bf8b056be0502cb0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"01194dca66592708\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/MigrationGate.js\":\"df51f3b94bd6eeef\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/MigrationGateDialog.js\":\"4b329e2b51ea9fd2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/action.js\":\"44cb4ba3b18761cd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/index.js\":\"169ebf08299acb42\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/localRunMessage.js\":\"a94747f47c0c355f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/plugin.js\":\"29b3c7b2e9a82291\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/progressReport.js\":\"345be768d8c1907f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/sweepProgress.js\":\"f84161bbf3197b1f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/FieldRowRenderer.js\":\"ee6acef03570968e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/ValueRowRenderer.js\":\"dd73a5bed31e3d60\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/actions.js\":\"ca11b291be9fbdf4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/autocomplete.js\":\"093e653c6367bf95\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/fieldRow.js\":\"cc123a73ba370b09\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/index.js\":\"115e55fc6efe0012\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/referenceWarning.js\":\"2bf30c407cb8b028\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/valueAutocomplete.js\":\"306f21b8b93fe993\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/valueSchema.js\":\"8f20e593d0a94065\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/HeaderItem.js\":\"eb8019b589a61c50\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/QuickFind.js\":\"48def64d7ed916f4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/index.js\":\"106256e89e75ec15\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/recents.js\":\"20acb4135ec3e4ea\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/resultItems.js\":\"9a68a180cb5e3dbc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/selection.js\":\"0187829be6ea2e64\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/toggleStore.js\":\"6bbc6687b7216269\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/recents/HeaderItem.js\":\"ea9365ea57cf6b86\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/recents/RecentsPageBlockRenderer.js\":\"a1bbebf0b2790665\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/recents/grouping.js\":\"7cf01042aebb7b8d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/recents/index.js\":\"7f81c795da919e4e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/recents/target.js\":\"d9c1579c2641748b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/codeMirrorExtensions.js\":\"3dc7c8d407927ba3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/contentPrefill.js\":\"db9874b7003810f5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/dataExtension.js\":\"fded994cc26cf999\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/index.js\":\"0f639786b01aae5e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"8bc7a8e0c4348695\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/invalidation.js\":\"4952dd0ea8dea933\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/localSchema.js\":\"acb8db5c0cb44319\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/blockrefs/index.js\":\"50a0d117e30df266\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"ee2ac2bc37ea04b3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/index.js\":\"87c79902e454de12\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/referenceNode.js\":\"cb22b019e155e305\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/remark-reference-occurrences.js\":\"1ebf7e38cdd37424\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"6ed56a196ef7697f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/wikilinks/index.js\":\"f426c91fd1784b55\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"e8b420549c76fb0a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"77189217d5454bed\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/mergeRetargetProcessor.js\":\"a690346a6565a70c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/parseFence.js\":\"5bcc6a90f80e293b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/referenceParser.js\":\"97f3060f7b086fe4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/referenceProjection.js\":\"b9b086ce4d30bc04\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/referencesProcessor.js\":\"ae1ecdc1f99f40de\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/renameProcessor.js\":\"3207558c8ad2f925\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/spanReplacement.js\":\"b2c4432c5f9ccdc8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/rich-paste/htmlToOutline.js\":\"2bf70320186438b0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/rich-paste/index.js\":\"19d6113c4c6987d3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/rich-paste/normalizeClipboardDom.js\":\"e48ac8606ffa5369\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/rich-paste/pasteDecision.js\":\"d2ac853d522176b3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/action.js\":\"78f92be43dafb771\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/blockIds.js\":\"835b33f91fbd17b1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/content.js\":\"caa1343ef7f040ea\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/effect.js\":\"f225e9bc77628813\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/ids.js\":\"15a22e28e0817a13\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/import.js\":\"8e0248315989dfc4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/index.js\":\"90cd83eb15a7e116\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/plan.js\":\"e51a7e49205d1d14\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/plugin.js\":\"998bada2366c70d8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/promotion.js\":\"8f154368017f1aa6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/properties.js\":\"d27d70995778f3e5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/references.js\":\"3934f62b29dd504a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/report.js\":\"4cc7035a11f1cef5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/roamMemo.js\":\"f8e09776fbb61e57\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/runtime.js\":\"93bf844867deb1ed\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/schemaReconciliation.js\":\"5bc8ff1674b91f5d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/srsMarkers.js\":\"fc8155b0d84612c6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/todo.js\":\"16df8422a900615e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/typeCandidates.js\":\"d6ba16611aa1a7d5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/types.js\":\"ae4bc23ee1a7f3ca\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/search-health/index.js\":\"45d283a5a64415f4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/search-health/store.js\":\"f832839b675f4e0b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/HeaderItem.js\":\"07cd17e097fcdd6b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"fae3d480cac4dad0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/index.js\":\"2e320bffca3ca4d5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/model.js\":\"6ef8f63b8fa2e765\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/toggleStore.js\":\"32eefb0a9e8e2fa1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/useKeyInspector.js\":\"281e976358c5d1b3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"39dfed4558b8af6f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/ShellDecorator.js\":\"7e109a0fde988ab9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/actions.js\":\"8746b4c9e29ccda7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/exclusionsFacet.js\":\"35b03793a39ae796\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/index.js\":\"e50dd91d03982a35\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/shell.js\":\"49823e5675a486b9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/surface.js\":\"a596d36cb1008a52\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/walker.js\":\"b3d7e196503f2142\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/RescheduleToast.js\":\"72f270311e047f17\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/dataExtension.js\":\"6c9fb28cf4b8b2cb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/index.js\":\"748e4964ed8170db\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/indicator.js\":\"29235f4755e76336\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/moveSrsState.js\":\"69dccb1cf80cc05f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"77f9469137ee249a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/scheduler.js\":\"5fbbbef22c714230\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/schema.js\":\"c4d1eb50d14946ed\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"f1026c5ba99fb2da\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/srsClipboard.js\":\"72bd32e5ab305f37\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"fd27f0efdd41c511\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/DailyNoteReviewHint.js\":\"dd06ed59b89e0cde\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/DeckPicker.js\":\"5eaa5ad42006752b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/ReviewControls.js\":\"dac696fb29213c59\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/ReviewDeckRenderer.js\":\"dd2fd2fda6efae81\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/ReviewSession.js\":\"27bfd76d8d325d05\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/actions.js\":\"8077b32dd0b7b96c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/archive.js\":\"16caa6ad64f6e0b3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/dataExtension.js\":\"5d9ee9d30d885ca6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/deck.js\":\"b3ce9b0e459221da\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/dueQuery.js\":\"703f24683c84f19a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/gradeDecision.js\":\"eb8e36b4e40d3340\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/index.js\":\"9b9fcb55eb01a7a5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/keyHints.js\":\"06f9ee2a1220997c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/reviewCardLayout.js\":\"e8771eadd7b537b1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/reviewProgress.js\":\"5b47745331c4f1a3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/schema.js\":\"36586a43541caa0f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/useDueCards.js\":\"65f401fec76cd1fd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/startup-metrics/index.js\":\"6cb2a4c00d490a84\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/startup-metrics/record.js\":\"83532e084e4a11ac\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/storage-persistence/index.js\":\"7ffc8b036680eb15\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/storage-persistence/persistenceStatus.js\":\"8d7f81b1490d80bd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/storage-persistence/requestAction.js\":\"cebb9a9b28ffeaff\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/supertags/TypeChipsDecorator.js\":\"684e8ee61c1672f7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/supertags/codeMirrorExtensions.js\":\"e4d18ce9a8e95d98\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/supertags/index.js\":\"bc50c819994690d6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/supertags/typeAutocomplete.js\":\"57c71278dbf1a328\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"200d3604ef92381c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/actions.js\":\"5baea56f6a27abb0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/anchor.js\":\"2a16002e765075b3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/events.js\":\"9d253421fced8cce\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/gestureActions.js\":\"eb9ed8cc58e71ef4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/index.js\":\"fa6db730aa0918de\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"192793f8c2eed5e4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/sync-metrics/collect.js\":\"9b3c8f505d6e3501\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/sync-metrics/index.js\":\"ab823425360f6bc4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/sync-metrics/record.js\":\"d8301a8304d5bd02\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/RejectionDialog.js\":\"5eecab112060bd67\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/SystemStatusHeaderItem.js\":\"ec7b79f5d8c55f97\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/index.js\":\"d76f0822e43ba8aa\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/model.js\":\"5d502f8083c392d5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/queueCounts.js\":\"8b0438f1c003ea57\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/rejectedHelpers.js\":\"979976b681b8dbb7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/rematerializeAction.js\":\"8cf76367af4d7949\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/useHysteresis.js\":\"c0fb00bba78efa9f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/ColumnHeaders.js\":\"e2aeabe7c3be54ef\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/QueryUi.js\":\"02e3673234d4e5d3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/TableLayout.js\":\"f12b2e206ed05c59\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/actions.js\":\"f147bf62840983fa\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/cellEdits.js\":\"edfc8649e7672c1a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/childrenViews.js\":\"ada52bcc6d38fd4b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/columns.js\":\"2268de9a132608e9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/controller.js\":\"c420fbbf0d723566\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/convert.js\":\"87c5e450a437877f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/dataExtension.js\":\"5f13adc2ea4f816f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/index.js\":\"5f7a7cd68141135e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/keys.js\":\"6f5f397381397e63\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/model.js\":\"5fc698e75c1ed8b2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/QueryText.js\":\"a502bef0b7f20d5c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/backfill.js\":\"54fe0060d0d7c2c1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/completion.js\":\"43aa176739b01f5f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/format.js\":\"bc7a45480c9f5055\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/parse.js\":\"dcdfed7a37f8906d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/queryValue.js\":\"331c0bd1ed85b584\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/registrations.js\":\"67e3f81d6539d43a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/source.js\":\"ccb1ac4fc6bcfa22\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/registry.js\":\"170009c3b6ced753\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/rowGutter.js\":\"4a3f6c34965da4b6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/rowVerbs.js\":\"9ea4e1807f9f5714\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/schema.js\":\"87d1f8377543bb66\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/sort.js\":\"669905d35f9bf35a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/theme-toggle/effect.js\":\"a2a785ac1b4256a4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/theme-toggle/index.js\":\"281b4fc8d59a953d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/theme-toggle/theme.js\":\"9106758e0738f35d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/todo/actions.js\":\"cb04e78275807563\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/todo/dataExtension.js\":\"6f5c9a0742171cfd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/todo/index.js\":\"234d46e044ccaf09\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/todo/schema.js\":\"42a0390b1a0e665d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/TouchSelectionLayer.js\":\"57fe93dae1c7b373\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/actions.js\":\"f55e46d3320b13f1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/defaultItems.js\":\"abaadbf540d3fe08\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/facet.js\":\"c501eb6c505010a7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/holdRecognizer.js\":\"7eb9ef240b81f927\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/index.js\":\"2086e4647431f6eb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/update-indicator/UpdateIndicator.js\":\"44a9857293021944\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/update-indicator/index.js\":\"41fdb7b1fe1e2f60\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/update-indicator/loadTimes.js\":\"78560c98f7da128f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/VideoNotesRenderer.js\":\"ffb5265a60bb2076\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/VideoPlayerRenderer.js\":\"72a4edef6f4c3170\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/VideoTimeStamp.js\":\"48ecf5cd1557a5d7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/actions.js\":\"ee9a517bc11c2268\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/index.js\":\"9738926fbdf4ae58\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/markdown.js\":\"5ed5e1606bbe043c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/notes.js\":\"55f24e5f825fc74e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/registry.js\":\"07ba5c288bdd690d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/remark-timestamps.js\":\"14b203aa89fdc448\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/view.js\":\"42ee4c658cc9b8e9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-link-hints/LinkHints.js\":\"b4f96629bf950212\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-link-hints/index.js\":\"ef7b58b6958c7964\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-link-hints/model.js\":\"01f059138d0744ed\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-link-hints/settings.js\":\"28d63c8c8aafccbe\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-normal-mode/actions.js\":\"310cc2d63987b3ca\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-normal-mode/index.js\":\"68aabac96a189033\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-normal-mode/interactions.js\":\"fdd4deb9ff75d727\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/workspace-header/index.js\":\"f644aaf823ce4674\",\"/knowledge-medium/pr-preview/pr-1984/src/registerServiceWorker.js\":\"8c41dac7268e3247\",\"/knowledge-medium/pr-preview/pr-1984/src/requestPersistentStorage.js\":\"0d7c94f7d8c06c91\",\"/knowledge-medium/pr-preview/pr-1984/src/services/authRequestDeadline.js\":\"2e8e6d210e771737\",\"/knowledge-medium/pr-preview/pr-1984/src/services/authStorage.js\":\"f5405989c7c2a36e\",\"/knowledge-medium/pr-preview/pr-1984/src/services/powersync.js\":\"97729019c3d527e1\",\"/knowledge-medium/pr-preview/pr-1984/src/services/supabase.js\":\"7454759c09916b36\",\"/knowledge-medium/pr-preview/pr-1984/src/services/uploadErrorClassifier.js\":\"051b4acddc4a83cd\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/ActiveContexts.js\":\"050b084700713eed\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/HotkeyReconciler.js\":\"e427abf9c838cd3e\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/WipeLocalDataDialog.js\":\"0771bf1a6c295086\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/actionDispatch.js\":\"3f9e97a75579f703\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/actionKeyHints.js\":\"da5a1674c4fb2714\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/actionRefItems.js\":\"cfb1e351c7cedc13\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/applyKeybindingOverrides.js\":\"731f504a084db85a\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/blockActions.js\":\"65d3a684ab881528\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/blockMergeGesture.js\":\"04379cfa9f6c45b2\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/canonicalizeChord.js\":\"b8ac25f379ab3a25\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/defaultContexts.js\":\"03e3d3eed8ab92e0\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/defaultShortcuts.js\":\"3fe3fd7e2431631c\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/effectiveActions.js\":\"530a77a0070b3f9e\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/formatChord.js\":\"61a8e3fb5d0ad5e0\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/gestureAction.js\":\"0242a91221152939\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/gestureBinding.js\":\"e3d485b6f8f55709\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/holdRegistry.js\":\"0e6a74872db16b8f\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/keybindingConflicts.js\":\"a0c4a775360d2c2e\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/keybindingOverrides.js\":\"f185523b9f5e8bbe\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/pointerAction.js\":\"31e33a3ad7d3f3af\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/resolve.js\":\"cb12f5af7f6e8bfd\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/runAction.js\":\"b014a00e612b0146\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/sequenceMatcher.js\":\"8a4bb2db1d0877de\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/types.js\":\"a583f36a66d76b00\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/useActionContext.js\":\"0851cb5113129e1d\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/useActionDiscovery.js\":\"2d76d291bc46b16c\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/utils.js\":\"8aaac21a9e7f6eb9\",\"/knowledge-medium/pr-preview/pr-1984/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1984/src/sw/bootStore.js\":\"ee246e2464bcd069\",\"/knowledge-medium/pr-preview/pr-1984/src/sw/previewDatabases.js\":\"7eb68900856cc9bb\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/byteTransform.js\":\"cedb6bdd4f25f088\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/attachmentCleaner.js\":\"5c668192556bb7d7\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/attachmentParts.js\":\"858b596a62585cc9\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/bundleParts.js\":\"f8cac7b9737e291b\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/bundleRecord.js\":\"0fb32af8682167c1\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/manifest.js\":\"2e50cffbdc9fb9f5\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/takeBundle.js\":\"00071593aa255969\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/verifyBundle.js\":\"058e30ca58f9e851\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/cleaningStage.js\":\"cdaa2c4ce5ff0f5a\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/conversionKey.js\":\"333b8237246ac9c0\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/conversionServer.js\":\"a2e9c72694a10bfb\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/flip.js\":\"58019379ca8fdac2\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/flipAttempts.js\":\"0cf73519472e231c\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/pages.js\":\"a69e7555807b1196\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/preflight.js\":\"94d1fccecbedd2ec\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/reseal.js\":\"97ea9ba5e85d5feb\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/runConversion.js\":\"f1d6f3ee96a2d462\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/runLock.js\":\"84d7f3b6116a91c2\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/sealing.js\":\"54272707ed8cf3df\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/sealingStage.js\":\"889efd1b4cc28293\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/stage.js\":\"0e2ad58dab7e2206\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/verifyReseal.js\":\"5e011fcf2e5a9319\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/aad.js\":\"39409e399ae495cf\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/aead.js\":\"2c6b168f4bd5ed60\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/base32.js\":\"87f84e2182e8a745\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/base64url.js\":\"b4a5f491caf7d818\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/binaryEnvelope.js\":\"247022edea26855e\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/byteAead.js\":\"ed1193ec18a7acdf\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/canary.js\":\"2bb980bc13736787\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/contentHash.js\":\"98c55873a785c7a9\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/contentKey.js\":\"fe5153e5c446eb52\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/derivedIdNamespace.js\":\"9767ac1e6b153028\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/envelope.js\":\"7fc543a684cd1f32\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/hex.js\":\"cb26d9f88813f635\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/sha256Hex.js\":\"0999b84ceeae8585\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/workspaceKey.js\":\"468672953fda4e3f\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/conversionState.js\":\"826cde84bb93b1bb\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/flows/createEncryptedWorkspace.js\":\"cdd68928d0c843ee\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/flows/pastedKey.js\":\"2f424581b82fdf44\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"b0771c21b6431e8f\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/flows/upgradeWorkspacePin.js\":\"0d04a1f61412fafe\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/keyStore.js\":\"642fbe04db29b69b\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/mintWorkspaceKey.js\":\"d0fb03c5172544ce\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/modePin.js\":\"f75d7daf25b3a535\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/openWorkspaceKeys.js\":\"8518bdaa7989300b\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/resolveWorkspaceEntry.js\":\"322348cf080e2cb9\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/resolver.js\":\"c888e907aad0722a\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/workspaceAccess.js\":\"02b5326bcd074611\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/transform.js\":\"2a58af9897d2d8d1\",\"/knowledge-medium/pr-preview/pr-1984/src/themeBootDefaults.js\":\"a76ba6c45849a20a\",\"/knowledge-medium/pr-preview/pr-1984/src/types.js\":\"424599f0525fe189\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/ClientLocalSettings.js\":\"dfda6555121eecf3\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/abortableSleep.js\":\"9b5b2f55596220e1\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/array.js\":\"7e3340376cb47a18\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/backlinkAutocomplete.js\":\"876f9a201c3bca4d\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/blockCrumbs.js\":\"a5e55e56e16ce17e\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/blockrefAutocomplete.js\":\"c32ec8eaa0cdad63\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/cadencedIdleJob.js\":\"aa29da711a1498d9\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/callbackSet.js\":\"1b48efa2e50cd9bf\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/clientId.js\":\"7b66615763f80b19\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/codemirror.js\":\"7a6ac36a93d39840\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/codemirrorCompletion.js\":\"99f0bbac210532a9\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/copy.js\":\"c1f4a294e8d3bf1f\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/dailyPage.js\":\"9c6b22781636fe2c\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/dbForensics.js\":\"9e0cec29c0960beb\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/dbForensicsHooks.js\":\"f53d7e53750593a6\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/deleteBlockThroughUi.js\":\"06fdc2f5ea84ca4a\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/dialogs.js\":\"54cf3a6cfe9e8bfa\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/dom.js\":\"7b51098b008d1d50\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/downloadBlob.js\":\"1e204e7d350860f3\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/drawnWalk.js\":\"5e73f4b390644e56\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/exportSqliteDb.js\":\"8016cc20d9dd8802\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/fileSystemAccess.js\":\"8064b96aa8b6861d\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/flipSlide.js\":\"9d5400116f6f3e8c\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/fnv1a.js\":\"6a67e1fd7e64659c\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/formatBytes.js\":\"756c863110fdc550\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/fuzzyRank.js\":\"412bd84ca7df8966\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/idbKeyedStore.js\":\"133c1bfef4d85bcb\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/idleCallbackPolyfill.js\":\"484c7fb33c092c53\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/keyboardAwareScroll.js\":\"380830f80a380b10\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/keyboardViewport.js\":\"13565d4a7169183f\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/lastWorkspace.js\":\"89da946003bc3c70\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/layoutColumns.js\":\"dcafbb16c3def44c\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/layoutSessionDom.js\":\"beab018628a4ba66\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/layoutSessionId.js\":\"13a7a6fd69538cad\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/linkClickGestures.js\":\"45558701d886b3ad\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/linkTargetAutocomplete.js\":\"bc9f62987fb8323d\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/localDbCorruption.js\":\"051371e90b6fa6cd\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/localDbRecovery.js\":\"f93ccedfb9e4d921\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/markdownParser.js\":\"1a2dcd9d2ff68bb1\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/memoize.js\":\"879ed4d8c9fa2a60\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/nameFieldCommit.js\":\"d6afebab106849b0\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/nameList.js\":\"3662ed4ac9f4c775\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/navigation.js\":\"a3f3e26ff94a510e\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/omnilinerNamespace.js\":\"eedb9396455d641f\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/opfsPageScan.js\":\"5e6cd53bd2aced3a\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelClearance.js\":\"044994987ff81366\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelHistory.js\":\"6b55516e4805ce97\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelLanes.js\":\"63701a810cfc6282\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelLayoutProjection.js\":\"4c688d412dda3b67\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelScrollAnchor.js\":\"abcc0ba965820646\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelUrlFlags.js\":\"388bbe8e11ddd03a\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/platform.js\":\"d07ad35645913bf0\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/pluralize.js\":\"1abf22884448fb99\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/propertyCreation.js\":\"b648d5da9ec35030\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/propertyNavigation.js\":\"b3c739d5b6f802a5\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/propertyValueContext.js\":\"0f859b4423ebd239\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/react.js\":\"3b17a14117ebeba6\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/relativeDate.js\":\"56c7f7c2c462cc28\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/relativeTime.js\":\"bbdd6ac6b9f53a59\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/renderScope.js\":\"ab6b4acf8bafe487\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/resolvedThenable.js\":\"165a86c4a800b947\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/routing.js\":\"446cb641056be631\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/safeMode.js\":\"c7bd4e3b790b7079\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/scheduleIdle.js\":\"fc2d3395dbbed498\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/screenWakeLock.js\":\"f87588d42d79edc7\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/selection.js\":\"4b143ad57f98e1e8\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/softKeyboardGrab.js\":\"ab9bcb677a4d1113\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/startupTimeline.js\":\"77853f3499d4ba96\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/state.js\":\"e98179eb7e1fd4bc\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/string.js\":\"5504ac695f98b950\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/surfaceZoom.js\":\"580ec0d02d8c2db1\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/time.js\":\"a1343ab7ebff2740\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/toast.js\":\"b10be155f248cb62\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/toggleStore.js\":\"bd12912e51757a9b\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/untilStopped.js\":\"8ef75e07c9378e34\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/userActivity.js\":\"ea3e1c0eaf41237c\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/viewTransition.js\":\"5945c008889eead9\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/viewport.js\":\"94ecdc082ef130f3\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/webLock.js\":\"d1ec3665e3154606\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/workspaceRecovery.js\":\"969d80618da51bd1\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/workspaceSnapshotStore.js\":\"f84295413c1b5288\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-compiler-runtime.js\":\"7b00e90433e32892\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-client.js\":\"6abc8218907573a5\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-server-edge.js\":\"5f310c168aad5f28\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-server.js\":\"1dc1df65c510b695\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-static-edge.js\":\"9892153b8f80dd94\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-static.js\":\"dd9b39f69a11df63\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-test-utils.js\":\"fcf3a2530243d8af\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom.js\":\"7bb326e9c6640319\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-jsx-runtime.js\":\"3855a7cafe013cc1\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react.js\":\"f5083ec5bfb26f72\",\"/knowledge-medium/pr-preview/pr-1984/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1984/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1984/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

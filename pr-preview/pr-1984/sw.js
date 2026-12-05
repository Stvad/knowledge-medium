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
		buildId: "2e5bb0024bc9-3e1d2606",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1984/\":\"f89ff6f80db8a7c3\",\"/knowledge-medium/pr-preview/pr-1984/index.html\":\"f89ff6f80db8a7c3\",\"/knowledge-medium/pr-preview/pr-1984/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1984/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1984/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1984/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1984/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1984/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1984/app.css\":\"aecd838431901431\",\"/knowledge-medium/pr-preview/pr-1984/assets/FacadeVFS-BXTLY1zX.js\":\"b7149fa85e55bfbf\",\"/knowledge-medium/pr-preview/pr-1984/assets/OPFSCoopSyncVFS-DTew1ePR.js\":\"b8c4e7b8442b191d\",\"/knowledge-medium/pr-preview/pr-1984/assets/OPFSWriteAheadVFS-D0nOnCWz.js\":\"09ba34cc798c170e\",\"/knowledge-medium/pr-preview/pr-1984/assets/wa-sqlite-B1yHMWE7.js\":\"c4b738a6a3589614\",\"/knowledge-medium/pr-preview/pr-1984/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1984/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1984/assets/wa-sqlite-async-DWOdf58v.js\":\"9a3b1fee3bc0b1cc\",\"/knowledge-medium/pr-preview/pr-1984/assets/worker-CmiWUJY6.js\":\"0bc9da451c832332\",\"/knowledge-medium/pr-preview/pr-1984/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1984/chunks/app-UBrgILy6.js\":\"d2b2d78e74e610f1\",\"/knowledge-medium/pr-preview/pr-1984/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1984/index.js\":\"e4357fc183438487\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1984/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1984/assets/AccessHandlePoolVFS--gYm_Pm5.js\":\"27bbbfffbb305491\",\"/knowledge-medium/pr-preview/pr-1984/assets/IDBBatchAtomicVFS-DQqyCF_0.js\":\"50110707e6544550\",\"/knowledge-medium/pr-preview/pr-1984/assets/MemoryVFS-DCdA7D0c.js\":\"709d7518e7d5a420\",\"/knowledge-medium/pr-preview/pr-1984/assets/SimpleOpfsFileSystem-DUEsuY04.js\":\"d1791ab8bcb4393a\",\"/knowledge-medium/pr-preview/pr-1984/assets/mc-wa-sqlite-BESin8zf.js\":\"cf3c29717a3f156b\",\"/knowledge-medium/pr-preview/pr-1984/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1984/assets/mc-wa-sqlite-async-BlDiSlqV.js\":\"1fbeff30d1325d71\",\"/knowledge-medium/pr-preview/pr-1984/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1984/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1984/chunks/AccessHandlePoolVFS-C4egB8_Q.js\":\"63dddd9396828089\",\"/knowledge-medium/pr-preview/pr-1984/chunks/FacadeVFS-f9DYDSfV.js\":\"8b70b649df8a32ff\",\"/knowledge-medium/pr-preview/pr-1984/chunks/IDBBatchAtomicVFS-BRDBvd_R.js\":\"d4dc606c29c9f304\",\"/knowledge-medium/pr-preview/pr-1984/chunks/MemoryVFS-RgObhN40.js\":\"de3de3657451ef63\",\"/knowledge-medium/pr-preview/pr-1984/chunks/OPFSCoopSyncVFS-89pw1uFw.js\":\"6f270a712acab275\",\"/knowledge-medium/pr-preview/pr-1984/chunks/OPFSWriteAheadVFS-UerhWcOO.js\":\"a37c3172bf9e35b3\",\"/knowledge-medium/pr-preview/pr-1984/chunks/Preview-gB61Cbvu.js\":\"355480b4cfdea848\",\"/knowledge-medium/pr-preview/pr-1984/chunks/SimpleOpfsFileSystem-Zgt9BJ-P.js\":\"d45f1aa35f3c5546\",\"/knowledge-medium/pr-preview/pr-1984/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1984/chunks/card-qTMEcRk0.js\":\"7f667a309682da19\",\"/knowledge-medium/pr-preview/pr-1984/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1984/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1984/chunks/dist-BTVqR7ug.js\":\"7e426d2a5f6bfa27\",\"/knowledge-medium/pr-preview/pr-1984/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1984/chunks/freezeExtensionImports-CK1ziRW7.js\":\"f8157c23bd8a8770\",\"/knowledge-medium/pr-preview/pr-1984/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1984/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1984/chunks/mc-wa-sqlite-CsqO3aBk.js\":\"8132168bb74cdef2\",\"/knowledge-medium/pr-preview/pr-1984/chunks/mc-wa-sqlite-async-H7EB5cpI.js\":\"57f258adb86e60a0\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-1mfBFR3B.js\":\"43411e1d5e0d5213\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-BI1__Niq.js\":\"9d94749fc2343e66\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-BNqFQ0Ah.js\":\"797f8d67e58948f8\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-Btj6CV5C.js\":\"504c610a180d0de8\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-D-Ma5XYl.js\":\"af2614f25cfa61ba\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-DmElmCOT.js\":\"7242f72ce0d47a4b\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-WbOQgfek.js\":\"8dfd67fe3306c9b2\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-dom-server-legacy.browser.production-Dpr8Jxzl.js\":\"2f2048d85c720f49\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-dom-server.browser.production-BMJsQF_W.js\":\"d1051016a108b3ec\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-dom-server.edge.production-DuQ8g-Km.js\":\"b3faf93659e0ba81\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-yXD5ANve.js\":\"d16fca38dc084c81\",\"/knowledge-medium/pr-preview/pr-1984/chunks/server.browser-D99FnO3u.js\":\"6c0215e9651329e1\",\"/knowledge-medium/pr-preview/pr-1984/chunks/textarea-COxZATmc.js\":\"1f6e2e25055495a2\",\"/knowledge-medium/pr-preview/pr-1984/chunks/ui-CeK4tK3b.js\":\"9be285ec2ab07a77\",\"/knowledge-medium/pr-preview/pr-1984/chunks/wa-sqlite-CmXYIEfW.js\":\"17f26f01ac29cae7\",\"/knowledge-medium/pr-preview/pr-1984/chunks/wa-sqlite-async-BHXXkQlj.js\":\"e62777e33856cd47\",\"/knowledge-medium/pr-preview/pr-1984/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1984/extension-utilities.css\":\"be3ad3b7890ad79c\",\"/knowledge-medium/pr-preview/pr-1984/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1984/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1984/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1984/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1984/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1984/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1984/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1984/src/App.js\":\"5e85bb9168f3a3e2\",\"/knowledge-medium/pr-preview/pr-1984/src/appUpdate.js\":\"be3ea66f4d630add\",\"/knowledge-medium/pr-preview/pr-1984/src/appVersion.js\":\"e1121b40032da809\",\"/knowledge-medium/pr-preview/pr-1984/src/bootstrap/initialLayout.js\":\"d15af72e92567fd5\",\"/knowledge-medium/pr-preview/pr-1984/src/bootstrap/openWorkspaceData.js\":\"a9f4495910bb6fc0\",\"/knowledge-medium/pr-preview/pr-1984/src/bootstrap/resolveWorkspace.js\":\"d3bc17cc5ab89f8d\",\"/knowledge-medium/pr-preview/pr-1984/src/bootstrap/workspaceBootstrap.js\":\"6dcb4a075f967c3f\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockComponent.js\":\"6e0b5e72cf0e1060\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockCrumbs.js\":\"1f071d2afcdf99c8\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockEditor.js\":\"94ef8578bed3428e\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockLoadingPlaceholder.js\":\"65ed216b14e8ff4e\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockProperties.js\":\"02936e0e5f30b735\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockSearchPicker.js\":\"40a4ca99146b9014\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ConfirmBulkDeleteDialog.js\":\"0108844956f05941\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ConsentDialog.js\":\"640fee6924f9dcc6\",\"/knowledge-medium/pr-preview/pr-1984/src/components/DividerHandle.js\":\"4046528259973df3\",\"/knowledge-medium/pr-preview/pr-1984/src/components/DraftEditor.js\":\"54a64ad821ec1a5b\",\"/knowledge-medium/pr-preview/pr-1984/src/components/GutterPill.js\":\"fea3ca045880a398\",\"/knowledge-medium/pr-preview/pr-1984/src/components/Header.js\":\"ecf969f1f238595e\",\"/knowledge-medium/pr-preview/pr-1984/src/components/LazyBlockComponent.js\":\"cb16c3d9cb0e7d78\",\"/knowledge-medium/pr-preview/pr-1984/src/components/Login.js\":\"889a3e366b2fbd47\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ZoomableSurface.js\":\"770965c75e0caf8a\",\"/knowledge-medium/pr-preview/pr-1984/src/components/editModeKeepalive.js\":\"d3e7e73a4b2cc35f\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyDisplay/PropertyDisplayScope.js\":\"2cff32b384b2d78b\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"c0a0218daf4220e4\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/RefPropertyEditor.js\":\"5985b850afe9a6ec\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/RefTargetTypePicker.js\":\"4aa010ee3902a65e\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/SelectPropertyEditor.js\":\"40e62e9656607308\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/TypesPropertyEditor.js\":\"9e69e96e2a506792\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/defaults.js\":\"45149234434ad05c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/kernelValuePresets.js\":\"08f5adeee7fad469\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/selectablePresets.js\":\"5277b42b848f1158\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/typesPropertyUi.js\":\"5592f98cf3cca221\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/AddPropertyForm.js\":\"4ab28de0bead7f6f\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/PropertyPicker.js\":\"0cac5b0362d0b9f0\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/PropertyRow.js\":\"e097a78bc5746a05\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/Rows.js\":\"2b6cdf02e9890ac2\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/actions.js\":\"f70f25fbf6f8c2b3\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/declarationOnly.js\":\"a74d68c876695003\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/layout.js\":\"a80f58c02e82fc32\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/model.js\":\"b6c936b02ff2b128\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/shapeUi.js\":\"5cef61261e325146\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/shapes.js\":\"4baa5f16a526dbe5\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/usePropertyEditingActivation.js\":\"637faf1a1cecc955\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/visibility.js\":\"cf3ef20d8fc5bc44\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanelSections.js\":\"6dd4fd34f0baf041\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/BlockEmbed.js\":\"4b8f95f412bd58bd\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/BlockLink.js\":\"bc5cdc29a17720fe\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/BlockRef.js\":\"64aed45f18bb072e\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/CompactReferenceLink.js\":\"46a50bd09e753c73\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/ReferenceLink.js\":\"fed27648fac00a2d\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/cycleGuard.js\":\"ebf3a5a7313de073\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/cycleGuardContext.js\":\"6639d5099aae33fd\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/linkInteraction.js\":\"6f1e543f64c26180\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/referenceLayout.js\":\"388d01c18d400850\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/useBlockRefAncestors.js\":\"8fecd429cd433954\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/BlockGutter.js\":\"ebf442e609f054d7\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/BlockInfoDialog.js\":\"835180a70bd103bf\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/BlockReadText.js\":\"fd6a14d49328488f\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/BlockTypeBlockRenderer.js\":\"b956fee9a156480f\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/BulletHoverCard.js\":\"c413770d21ca6c92\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/CodeMirrorContentRenderer.js\":\"3c8ff8e5fde65c03\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"1a5f6fed395aae65\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/ColumnResizeHandles.js\":\"117acb40d8c36b11\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"6d6eddeae3cb6f9f\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/DefaultBlockRenderer.js\":\"2df432956010c535\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/LayoutRenderer.js\":\"bd6ed38afd49c2b8\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/MarkdownContentRenderer.js\":\"9dd8682fea91bce7\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/MissingDataRenderer.js\":\"9ccaaaee886df9b3\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/PanelRenderer.js\":\"0f2f74874c4fea4d\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/PropertySchemaBlockRenderer.js\":\"640a36b9494af49b\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/TopLevelRenderer.js\":\"d50e202d036b7ddc\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/blockGutterMode.js\":\"9e53e3d6cf15d24f\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/blockTitleText.js\":\"e995e7e407903cfd\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/layoutRootContext.js\":\"88a6fe936544fc67\",\"/knowledge-medium/pr-preview/pr-1984/src/components/typeChip/TypeChip.js\":\"c041e2bfe44850a8\",\"/knowledge-medium/pr-preview/pr-1984/src/components/typeChip/chipStyle.js\":\"5492fb5dbb0d8153\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/anchored-floating.js\":\"a9052d8e2c9c272a\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/button.js\":\"2c367fea5a88421b\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/card.js\":\"965475fb9736d673\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/checkbox.js\":\"0245e02ac48d765c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/collapsible.js\":\"95bbce91bf0e36c5\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/command.js\":\"aae0fdd73d48ac7b\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/context-menu.js\":\"001597dbc63fd744\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/dialog.js\":\"f60733b7b56608d2\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/dropdown-menu.js\":\"154bf737564782ab\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/floating-listbox.js\":\"66faeb7c7ef73c9c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/index.js\":\"57a6836d02194f18\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/input.js\":\"b1f821c67c5c7378\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/kbd.js\":\"e409f3e5f47d23fc\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/label.js\":\"b3d47093ad9a709d\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/textarea.js\":\"6e518fe8ec78b531\",\"/knowledge-medium/pr-preview/pr-1984/src/components/useEditModeYieldKeepalive.js\":\"1e7ed2f59d6a9699\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/BootFallback.js\":\"e436f8c2d41f64b5\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/FocusedRowLazyMount.js\":\"5e35ce3e48553f2c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/LazyViewportMount.js\":\"3f8011b9ae636ab5\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/LocalDbCorruptionFallback.js\":\"6380aab37cd57ee9\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/error.js\":\"16d687fdb09455dc\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/lazyMountRegistry.js\":\"4cf68720a715c271\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/suspense.js\":\"cc0cc43d81990c2e\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/CreateWorkspaceDialog.js\":\"c576c2e373ceca0f\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/PendingInvitations.js\":\"1a654a5ab031a313\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/SyncProgress.js\":\"8ce02982e52e1a01\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/UnlockProgress.js\":\"439a365608654482\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/WorkspaceKeyGate.js\":\"f8379ade27c91edc\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/WorkspaceSettingsDialog.js\":\"d907b6a317508460\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/WorkspaceSwitcher.js\":\"0bb223195ee65b0a\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/WorkspaceSyncGate.js\":\"5907089c4545c8a1\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/ConversionFlow.js\":\"325a055d8ba04dd0\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/ConversionFlowHost.js\":\"824715fe60e4d210\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/EncryptionSection.js\":\"4e11d53a6b842c2e\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/attachmentPrompts.js\":\"ec0c62017da92e9e\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/bundleFolderPrompts.js\":\"10a6af06221fedd8\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/conversionFlowDeps.js\":\"1fff91ded3104f0c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/conversionFlowStore.js\":\"c91c9cc4dbd4316c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/flowUi.js\":\"cad634839b8a625d\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/useConversionRun.js\":\"db9c6b6f40ffcb60\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/keyUi.js\":\"6f9d69430361bd3c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/useCloseOnKeyLoss.js\":\"c2b9d5c230d6a9c0\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/useCloseOnServerE2ee.js\":\"3597fd74e8a180b7\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/workspaceUnlocked.js\":\"6f480f05a0fceac2\",\"/knowledge-medium/pr-preview/pr-1984/src/context/backgroundSubtree.js\":\"c2b814cecd8d183d\",\"/knowledge-medium/pr-preview/pr-1984/src/context/block.js\":\"df3f846771cb7cb1\",\"/knowledge-medium/pr-preview/pr-1984/src/context/layoutWsContext.js\":\"9e29c4d65d93f750\",\"/knowledge-medium/pr-preview/pr-1984/src/context/propertyDisplay.js\":\"52664261f3036a25\",\"/knowledge-medium/pr-preview/pr-1984/src/context/repo.js\":\"73aedd1db44db465\",\"/knowledge-medium/pr-preview/pr-1984/src/data/aliasClaim.js\":\"820c9e9f77af969f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/aliasSeatNamespace.js\":\"b04ee4e59c48154c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/blockData.js\":\"d9c8cabbef3318d4\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/blockType.js\":\"8e2a1a5aef67ed35\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/changeScope.js\":\"3a98ffb377f9f2bc\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/codecs.js\":\"6affe4a24476d973\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/derivedData.js\":\"eb8a0c6571ed9017\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/errors.js\":\"04680d2c760996ae\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/events.js\":\"95a478af5adf00d6\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/handle.js\":\"f49efdb1c57c8a7a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/index.js\":\"30e0707656837795\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/mutator.js\":\"3c7eba8e386d0347\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/processor.js\":\"278e165fedfce3c5\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/propertySchema.js\":\"61fad279cf1080de\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/query.js\":\"bdc6bc3adae8aaf2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/sameTxProcessor.js\":\"ed25eb204260c1d2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/schema.js\":\"f49efdb1c57c8a7a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/tx.js\":\"f49efdb1c57c8a7a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/typedBlockQuery.js\":\"578f5f36aba0e170\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/user.js\":\"90437e397edf9d13\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/valuePresetCore.js\":\"1c02b4f25cf412a7\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/valuePresets.js\":\"6cd59b082e354259\",\"/knowledge-medium/pr-preview/pr-1984/src/data/attachmentCleanerIOVerb.js\":\"529e099e332985a7\",\"/knowledge-medium/pr-preview/pr-1984/src/data/block.js\":\"9b405c1b589966cd\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockCache.js\":\"d66908dc95049b31\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockId.js\":\"06a0f406142ff02f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockLiveness.js\":\"8d65a432a1d19613\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockMerge.js\":\"29475fbe6ab06694\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockSchema.js\":\"4508d23ab6b21734\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockTypeLookup.js\":\"d91a633641a26cf4\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockTypes.js\":\"1c5d275b2f470028\",\"/knowledge-medium/pr-preview/pr-1984/src/data/childrenView.js\":\"8ecbf012e697fb83\",\"/knowledge-medium/pr-preview/pr-1984/src/data/clientContext.js\":\"da1b0ef4cf2d53d6\",\"/knowledge-medium/pr-preview/pr-1984/src/data/dbFileSiblings.js\":\"f72da825a04df4d3\",\"/knowledge-medium/pr-preview/pr-1984/src/data/definitionSeeds.js\":\"aef45fa9895da120\",\"/knowledge-medium/pr-preview/pr-1984/src/data/derivedIds.js\":\"1577c4229143f69b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/drawnSubtree.js\":\"6595c13a1e5ed95c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/facetBridge.js\":\"311e513f90396412\",\"/knowledge-medium/pr-preview/pr-1984/src/data/facets.js\":\"9948e5088774f512\",\"/knowledge-medium/pr-preview/pr-1984/src/data/globalState.js\":\"a593c78cb68ae68f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/aliasClaimRederiveProcessor.js\":\"8d769773af83f50e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/ancestorBatch.js\":\"6c588418c49810c5\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/blockTypeTypeifyProcessor.js\":\"c752a095fc8be7b5\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/clientSchema.js\":\"483329ede45bdc4b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/commitPipeline.js\":\"01842a0d2ba1a299\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/devAssertions.js\":\"cda6bd7101e6a9f0\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/firstSync.js\":\"c43e5e272a3ce9e9\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/freshInitialLoad.js\":\"43e7c1643e72a77a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/graphBackfillClaim.js\":\"9b651ec9570b0a03\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/handleStore.js\":\"65e2e4c77eede0c5\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/idleMarkerJobs.js\":\"7f2ed57fdb466443\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/initialDownload.js\":\"634d3475b2de70dc\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/initializeClientDatabase.js\":\"36faa4714a8a0ef2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/jsonCanonical.js\":\"30430b3288e7ca73\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/kernelInvalidation.js\":\"74267a8c0bbbc8e8\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/kernelProcessors.js\":\"75025cd08248e3e7\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/kernelQueries.js\":\"f2e5ff4769267b3a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/mergeTypeMembershipProcessor.js\":\"f1314d5a55ab4692\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/normalizeReferencesProcessor.js\":\"a53f7fa5bb75d678\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/poolInstrumentation.js\":\"cb671b223b0217e2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/processorRunner.js\":\"781377e6e8275bb2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyCellBackfill.js\":\"e9670eb97249fcaa\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyChildMint.js\":\"a744afd1319ecf72\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyChildrenProcessor.js\":\"b3bdfadd8c55e5f5\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyDefinitionChangeProcessor.js\":\"5c67ed75f034aba7\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyDefinitionSynthesis.js\":\"e7e94231c4894f18\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyKeyScan.js\":\"9044fa24ff898786\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertySchemaResolution.js\":\"756f71c72e599a4b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyValueEdits.js\":\"15735dbd5e15211b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/raiseProtocol.js\":\"027c28395dc4ca22\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/readBatch.js\":\"7865f74cdaf21e36\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/readerCatchUp.js\":\"e853697613e8d9d0\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/refProjection.js\":\"3ddb81f1fafde045\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/referenceTargetLookups.js\":\"2ad6350bc53dbb61\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/referenceTargetProcessor.js\":\"1f4012a7de1dea9d\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/replayMerge.js\":\"502b351d9ec9bf29\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/sqlBinds.js\":\"51f14495325f2c01\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"2603defc5d8047b3\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/arrivalProcessors.js\":\"45e9b69f65f84020\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/invalidate.js\":\"93be3fa3499ed7a7\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/materialize.js\":\"d07d10ec13ca5560\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/observer.js\":\"775df3e186fb6ee7\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/reconcile.js\":\"11a8ad729355d5bd\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/timingMetrics.js\":\"b7b55de6ae385327\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/treeQueries.js\":\"0164e9bedb457f91\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/txEngine.js\":\"8f708396ac5fa537\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/txSnapshots.js\":\"b2769b4fc34b95a1\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/typedBlockQuery.js\":\"c7095c17284b321d\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/undoManager.js\":\"9d4ca3ec391e7b5b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/invalidation.js\":\"1ce96403e66c2af7\",\"/knowledge-medium/pr-preview/pr-1984/src/data/kernelDataExtension.js\":\"21273d13899406cc\",\"/knowledge-medium/pr-preview/pr-1984/src/data/kernelPage.js\":\"866665749e84f24f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/kernelValuePresetCores.js\":\"969b94e3656e58d2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/localDbCorruptionSignal.js\":\"10927c1482fe6a93\",\"/knowledge-medium/pr-preview/pr-1984/src/data/localDbStorage.js\":\"a5c80726c6ffe0f1\",\"/knowledge-medium/pr-preview/pr-1984/src/data/localDbVfs.js\":\"d99b0ce453aa7f3f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/localSchema.js\":\"ad9e45df49f1a6ce\",\"/knowledge-medium/pr-preview/pr-1984/src/data/maintenance.js\":\"9b9e2c84fc0bd150\",\"/knowledge-medium/pr-preview/pr-1984/src/data/mergeProperties.js\":\"0cd26378a5cd69f5\",\"/knowledge-medium/pr-preview/pr-1984/src/data/metricsConsoleHook.js\":\"15f61d25a1412b69\",\"/knowledge-medium/pr-preview/pr-1984/src/data/migrationsPage.js\":\"9f1b8ac69417582b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/mutators.js\":\"95314afa946a8ad3\",\"/knowledge-medium/pr-preview/pr-1984/src/data/orderKey.js\":\"eb25f6d58d048500\",\"/knowledge-medium/pr-preview/pr-1984/src/data/orderKeyPlacement.js\":\"0c085c75784c7fb2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/outlineSurface.js\":\"d8f3068fda18c7fb\",\"/knowledge-medium/pr-preview/pr-1984/src/data/pendingEditorContent.js\":\"d613195413960e38\",\"/knowledge-medium/pr-preview/pr-1984/src/data/pendingUploadsSql.js\":\"8eaed9899cf83d76\",\"/knowledge-medium/pr-preview/pr-1984/src/data/pluginStateExtensions.js\":\"e5483fc3bbb7d654\",\"/knowledge-medium/pr-preview/pr-1984/src/data/powerSyncLogger.js\":\"331a201ce5e57e8c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/projectorRuntime.js\":\"616f2b1a82dea99a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/properties.js\":\"5b1f6bc56a4c391d\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertiesPage.js\":\"291b653077e0ec4d\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyChildren.js\":\"a04514d7d16f5ecb\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyDefinitionFanout.js\":\"5666ffd6b4124639\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyDefinitionMetadata.js\":\"83c6ca45f059ae5a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyDefinitionRegistry.js\":\"ff6e8097eb76bd45\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyDisplayMode.js\":\"dd02c852f488ad85\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyRowCreation.js\":\"2c4ee6f2c15cd892\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertySchemaCreation.js\":\"9d774d0547f31aed\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertySeeds.js\":\"7011be5be2f0de3d\",\"/knowledge-medium/pr-preview/pr-1984/src/data/recentsPage.js\":\"f6828cb128c14ab9\",\"/knowledge-medium/pr-preview/pr-1984/src/data/refTargetComparableProperty.js\":\"44f5384439626d15\",\"/knowledge-medium/pr-preview/pr-1984/src/data/referenceBlock.js\":\"582fe739e14d2bb9\",\"/knowledge-medium/pr-preview/pr-1984/src/data/rejectedUploads.js\":\"c7d73e7efd3ed4f9\",\"/knowledge-medium/pr-preview/pr-1984/src/data/releasePowerSyncConnection.js\":\"2e136c6edccb629a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/repo.js\":\"60d930ce763288e8\",\"/knowledge-medium/pr-preview/pr-1984/src/data/repoProvider.js\":\"3860cd9910086855\",\"/knowledge-medium/pr-preview/pr-1984/src/data/rowProperty.js\":\"8060de670a7faf6c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/searchFilter.js\":\"05027557e990f5b9\",\"/knowledge-medium/pr-preview/pr-1984/src/data/seedIdentityLedger.js\":\"af7723f0adc1e002\",\"/knowledge-medium/pr-preview/pr-1984/src/data/stateBlocks.js\":\"b35eb48e38c11afc\",\"/knowledge-medium/pr-preview/pr-1984/src/data/structuralEditPolicy.js\":\"d68a28fda35e3b49\",\"/knowledge-medium/pr-preview/pr-1984/src/data/structuralInsert.js\":\"8ef705404063b32c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/subtreeDelete.js\":\"6a6fe0958eb36d8e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/syncStreamLock.js\":\"e0b13fd5a553e762\",\"/knowledge-medium/pr-preview/pr-1984/src/data/syncedTableSqlRecognizer.js\":\"44e437f42758f7c2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/syncedTableWriteGuard.js\":\"ff1ab06000b7f807\",\"/knowledge-medium/pr-preview/pr-1984/src/data/targets.js\":\"dd49bc5ee2da55b2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeColors.js\":\"16f45efbf462e785\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeDefinitionMetadata.js\":\"a3016f0cc7d8daca\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeDefinitionRegistry.js\":\"27c4dcf8f0ec9499\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeExtraction.js\":\"e5e56019c5fea099\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeInitialValues.js\":\"a251d29739bcfc86\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typePropertyGroups.js\":\"483f2f1efb0db0b0\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeSeeds.js\":\"0125165c9f749b59\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeTagger.js\":\"6305f49aaab3bd7b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typedRecords.js\":\"35fc01b730162b72\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typesPage.js\":\"ed1cbab2e6c67955\",\"/knowledge-medium/pr-preview/pr-1984/src/data/userPrefs.js\":\"b10e252d4badcd74\",\"/knowledge-medium/pr-preview/pr-1984/src/data/userSchemasService.js\":\"8153af0ff3655f94\",\"/knowledge-medium/pr-preview/pr-1984/src/data/userTypesService.js\":\"c72fc5c96f722cfe\",\"/knowledge-medium/pr-preview/pr-1984/src/data/valuePresetRegistry.js\":\"76c55750fa28dfee\",\"/knowledge-medium/pr-preview/pr-1984/src/data/visibleChildren.js\":\"ca549240f3750d3f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/workspaceConversion.js\":\"fe26ef2ccf4e73e2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/workspaceFirstSync.js\":\"ba46166dfa1f0bd9\",\"/knowledge-medium/pr-preview/pr-1984/src/data/workspaceIdNamespace.js\":\"105e7e870758ef17\",\"/knowledge-medium/pr-preview/pr-1984/src/data/workspaceSchema.js\":\"64e96c661b310415\",\"/knowledge-medium/pr-preview/pr-1984/src/data/workspaces.js\":\"0a80be4ab40ba23a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/writeAheadLog.js\":\"b18d87d231a7d5fb\",\"/knowledge-medium/pr-preview/pr-1984/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/BlockPasteShellDecorator.js\":\"dc864bcf2c852520\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/atTrigger.js\":\"f9822350867fad49\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/autocomplete.js\":\"f91ddf6d7dc4ca4c\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/codeMirrorExtensions.js\":\"bfee936f9238c30b\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/contentFlush.js\":\"c936f14e107be34e\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/defaultInteractions.js\":\"ee3d7411867cb4a1\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/editSettleSignal.js\":\"160d6cc8019e611e\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/insertImage.js\":\"53d70357f3fdbf76\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/referenceCompletionRange.js\":\"8adc36424dea680b\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/referenceTargetTypes.js\":\"bbea6905c7f78933\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/syntaxContext.js\":\"c15361898f7bce10\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/triggerMatch.js\":\"55884d2307183ca8\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/AppRuntimeProvider.js\":\"f28cc9cd51f5c769\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/BlockFocusShellDecorator.js\":\"504f19f9841f9e2e\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/ExtensionRenderBoundary.js\":\"b8652247334bde64\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/PanelContentRecovery.js\":\"16e639f131068701\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/apiCatalog.js\":\"4fddf8f794ade9d2\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/appRuntimeController.js\":\"517a88ae7bbd8b19\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/approveExtensionHere.js\":\"ede565b95f934f40\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/armedCutAppMount.js\":\"5a138af220ebc0fc\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/batchableKeyedStore.js\":\"a363615a35fa1e4a\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/blockInteraction.js\":\"261f5cbe0b7d62e1\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/blockSelectionAction.js\":\"0e3c4ac85846fc82\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/buildApprovalRecord.js\":\"a92033476c9c0f67\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/compileExtensionModule.js\":\"a90652faad5dee45\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/compiledModuleCache.js\":\"1f3d49239adeb2e5\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/confirmExtensionApproval.js\":\"12d76246020f088d\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/continuousGestures.js\":\"bc21db49e792bdff\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/core.js\":\"b8d2a9c08e11def2\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/defaultRenderers.js\":\"fa3e2087a882be50\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/definitionFanoutAppMount.js\":\"026273e267535083\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/dialogAppMount.js\":\"b3ced6906511d995\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/dynamicExtensionSeeds.js\":\"81e1ec4fe311fbe0\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/dynamicExtensions.js\":\"2af3b69ac5640781\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/exampleExtensions.js\":\"2f8a03ddccdeb5e8\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionApprovalStatus.js\":\"1d7b84731b67e56d\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionImportPolicy.js\":\"cd4b3d31dcf16937\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionLoadErrorToast.js\":\"4937216329f9143e\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionLoadErrors.js\":\"0c6d0454d1d26b11\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionLookup.js\":\"c10d6f03ceeb2a94\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionToggles.js\":\"32f8c48ed654e8a6\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionUtilitiesCss.js\":\"9d66eb56abc1eebb\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/kernelPageDeletionGuard.js\":\"12b0cd0bbd16a170\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/liveRuntime.js\":\"7501eb960dfd9aa3\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/normalizeExtensionSource.js\":\"2d91869683bbb023\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/openExtensionsSettings.js\":\"f5ce077188819406\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/overridesCache.js\":\"0f26c2d2e532a0bb\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/pluginIds.js\":\"c499478eb5dfc97f\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/processorRejectionToast.js\":\"ebfb8327289d55f8\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/runtimeActions.js\":\"201ead405b7fa9e4\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/runtimeContext.js\":\"96e002793ace229a\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/staticAppExtensions.js\":\"f5218734aa108c29\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/staticDataExtensions.js\":\"92fcb6ef93d2da1e\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/toastAppMount.js\":\"a9c1f5be352ea985\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/transpileExtension.js\":\"a118d6667f08fc94\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/useOverrides.js\":\"322ce74eb44f8280\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/useShortcutSurfaceActivations.js\":\"fe09ee094f0de766\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/discoverToggleTree.js\":\"7c0afea1f9fb49ef\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/facet.js\":\"b97abf6d38074d32\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/resolveAppRuntime.js\":\"1ea8ca0c5572162f\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/runtimeEvents.js\":\"314abaa3131af58a\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/togglable.js\":\"ab4ba51d1ce2b737\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/variantFacet.js\":\"d9f05fd8a0423f9e\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/verbFacet.js\":\"dba3a055b4ad6ded\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/block.js\":\"39b8a324b069e4c5\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/focusedChild.js\":\"2f483cc584bfea7d\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/propertySchemas.js\":\"004cdcc220e8bbb3\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/typeRegistry.js\":\"6d2787be7e421a02\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useAncestorCrumbs.js\":\"461cac08c7094a58\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useAutocompleteListbox.js\":\"ed6f3ee135a20667\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useDebouncedSearch.js\":\"cdf8390e21b2fc12\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useDebouncedValue.js\":\"1c720791cf7012c5\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useFacetValue.js\":\"e1f2172c740643e9\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useIsFocalRender.js\":\"64929b93ac61cf13\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useIsReadOnly.js\":\"00abcd53498474d8\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useMaterializeBacklog.js\":\"a6d436d7b4e455c0\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useMinuteClock.js\":\"2e66b5bb0231c9e6\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/usePanelLayoutProjection.js\":\"062919ad41f7e503\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/usePendingInvitations.js\":\"cf91cb0dc9c6b68a\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useRendererRegistry.js\":\"5156c5dc6390603f\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useRetainedFieldRows.js\":\"3fe5c156376be625\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useWorkspaces.js\":\"0d329330db7fe9f9\",\"/knowledge-medium/pr-preview/pr-1984/src/lib/utils.js\":\"f5cb43970a8be8da\",\"/knowledge-medium/pr-preview/pr-1984/src/main.js\":\"c751f55bf850df72\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/MarkdownImage.js\":\"de2ebbb137e3a7f7\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/blockSeparators.js\":\"03ec75ec4ed7c5e8\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/context.js\":\"3f5d063f22f25aaf\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/defaultMarkdownExtension.js\":\"509145930a78f7cf\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/extensions.js\":\"1cf285d776b553c7\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/renderMarkdownHtml.js\":\"d0990991d01bb19e\",\"/knowledge-medium/pr-preview/pr-1984/src/minimal-editor.js\":\"e291100f501a3925\",\"/knowledge-medium/pr-preview/pr-1984/src/paste/armedCut.js\":\"9ed1352b4c6a429d\",\"/knowledge-medium/pr-preview/pr-1984/src/paste/captureMediaVerb.js\":\"e988d311d1fa1d81\",\"/knowledge-medium/pr-preview/pr-1984/src/paste/clipboard.js\":\"57d8e38400ef9c6f\",\"/knowledge-medium/pr-preview/pr-1984/src/paste/decision.js\":\"7b7c8f48fb8b2875\",\"/knowledge-medium/pr-preview/pr-1984/src/paste/operations.js\":\"92287763789803a5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/account-header/AccountHeaderItem.js\":\"27cb34916cba1479\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/account-header/index.js\":\"de9d42df06857773\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"f4a76458a3796434\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/askAgent.js\":\"9673e8520296f22f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/askedStore.js\":\"65afb190c614bc22\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"c2aa2aae65b2f502\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/chipState.js\":\"478adc30fb9e64f8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/dataExtension.js\":\"bc0568e194163da5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/index.js\":\"5df55a9e15b9df1d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"2a531c4a8b0c63f6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/retryAgent.js\":\"d292e537b0e7e7f5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/schema.js\":\"8f476db53087470d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/AgentTokensDialog.js\":\"a7ed534b70db9ab8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/BridgePairingDialog.js\":\"2d6733641aabed0f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/addMedia.js\":\"3464f1b9c830f8b2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/backlinks.js\":\"af41b856873d15f9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/block.js\":\"a5172e7a80779366\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/context.js\":\"5e27a568772146ac\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/displayIds.js\":\"d3c6d1941b444dfd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/index.js\":\"547884bb084a030d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/outline.js\":\"d0a10ce53e296416\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/properties.js\":\"db6b71cffcad97cb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/refs.js\":\"b6f75e204909a6d2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"3aa506cc6e0436fb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/search.js\":\"2eb35f5550a99346\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/shared.js\":\"99729841674fe3f2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"ce323102f97b26db\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/text.js\":\"120d619b2cc46b3b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentWrites.js\":\"1c92d0c36ecb1eff\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/authoringCatalog.js\":\"3ba3b91c708dd40d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/blockRefTargets.js\":\"56eecda2b83fbeb1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/bridge.js\":\"0f73820f08c85ce7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/bridgeLoop.js\":\"df8db698d036b300\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/changeHistory.js\":\"f07d67686e74eeb0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/commands.js\":\"1f6bde6354955c03\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/commentsCommands.js\":\"5d04be275d769f0b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/dataExtension.js\":\"d76b3cf40f42d8c1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/dataModelGuide.js\":\"c177afdeee8ec887\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/dayPropertyInputs.js\":\"f060ba65d7f48204\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/describeRuntime.js\":\"2698ff70450bff7b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/extensionLint.js\":\"8f381df08208021d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/grainAudit.js\":\"a753775b9019e146\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/healthCommand.js\":\"3cef04da84648a2f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/index.js\":\"99fe0b3e6d1db65e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/presetIdentity.js\":\"8f7aaf153d93db1b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"830a491febc49da2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/readMedia.js\":\"3017c3d80332e9d0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/schema.js\":\"5ed3ce242e1acb82\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/serialization.js\":\"3d9e2fb3574eb196\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/targets.js\":\"db62fb8f00a8d808\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/tokens.js\":\"475150fe6536d691\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/watchEvents.js\":\"48600194cf6652ce\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/workspaceGuard.js\":\"df6ea5efa24100d4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/writeCommands.js\":\"03a55b46abb2c183\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/AliasCollisionToast.js\":\"f3b3d334b1428dce\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/DuplicateNameBanner.js\":\"b4e1cf7f8577f4d1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/collisionMerge.js\":\"e714df301d0cad50\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/dataExtension.js\":\"92a2c888e794542f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/index.js\":\"37d6624e749c5307\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/mergeCollisionAction.js\":\"36c3afdcc014ff4b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/pageStyling.js\":\"0928b9fe1d191c4b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/rejectionToast.js\":\"fd725cd852ed485b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/syncProcessor.js\":\"7abaa1c5e743161a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/actions.js\":\"839c58f7cf05f89d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/addComment.js\":\"a9d9fab5e7a5fec6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/anchor.js\":\"dfe0d58ae7c216fa\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/anchorState.js\":\"5659e920c3e9b2cb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/commentCard.js\":\"d5cb9e7c329bf48f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/commentLinks.js\":\"7d62c35f6b6d601c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/commentMoveActions.js\":\"58bfdf6b48ee4b31\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/commentTargetPicker.js\":\"c08b31c51a5409a0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/confirmThreadDeletion.js\":\"b59fb714139ed461\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/container.js\":\"b22822f1b4b4d3b4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/dataExtension.js\":\"98ca4c64c1cda974\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/deleteComment.js\":\"5be211e2ddae8602\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/highlights.js\":\"b09ac0b6722308e2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/index.js\":\"e33dce9c817a3fcd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/linkedCommentsPill.js\":\"7e3b7857e539f394\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/margin.js\":\"df62afc9e0ef3b3c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/marginAnchorLinks.js\":\"2d84f2a2f129aea0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/marginSchema.js\":\"663d00152afc5ccd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/newComment.js\":\"294decc13b6e4610\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/placement.js\":\"2b335df9c2a70221\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/queries.js\":\"3003e4335bb19a3d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/quotePosition.js\":\"fe541d00fa88149c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/quotedIn.js\":\"b3a0e6e8bca5e628\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/quotedRange.js\":\"c9ce217f960cd93c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/rangeRefs.js\":\"a7436eeb519ffe6f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/readHighlights.js\":\"f76b515e9e08f72f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/readSelection.js\":\"186fb0205e218bf2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/readSelectionUi.js\":\"44140791e92c9c71\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/reanchor.js\":\"8961c1f5866b174d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/schema.js\":\"0baeefbfd02b8c5e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/scope.js\":\"b4be4350b174e31f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/scopeThreads.js\":\"43d1eb868fc6c006\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/splitRetarget.js\":\"bb50a9a7ec0ad9af\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/suggestionCard.js\":\"ee0af5be82259ba7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/suggestions.js\":\"99d05aaa828f8462\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/summaries.js\":\"23719aa89acb53df\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/summaryBatch.js\":\"eea120d24ea00f19\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/surface.js\":\"ab28bf231b737470\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/threadNavigation.js\":\"315351461b377728\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/threads.js\":\"4b4863168640b1ff\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/ui.js\":\"c6c1708fb2db6837\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/uiStore.js\":\"70e9bf02982bba12\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/app-intents/appIntents.js\":\"86f6239ad801f287\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/app-intents/confirmSharedContent.js\":\"38148170f43a549f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/app-intents/index.js\":\"0c7a9c75f6e6a11d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/app-update-prompt/index.js\":\"d32dae83c74bec40\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/app-update-prompt/status.js\":\"58241afb9ba7c4e4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"1c53882849a20a7e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/MediaBlockRenderer.js\":\"ce92713a50ae1444\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/MediaDownLaneReplicator.js\":\"2d196f2abf13627b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/MediaUploadReconciler.js\":\"8242ed2a862bbc4a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/assetDownLane.js\":\"7c42c8be95f815f7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/assetResolver.js\":\"8a6151cf888a8b6a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/assetUpload.js\":\"a49ebba837670e7d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/attachmentCleanerIO.js\":\"8df95e15c6597ace\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/supabaseAuditIO.js\":\"54920cdfe649e72b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/blobStore.js\":\"321c8eed0774d73b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/browserMedia.js\":\"948629d7b32143f2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/byteStore.js\":\"6fb5cc5666f97915\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/cleanerIO.js\":\"ce6afa1664da7e91\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/cleanupAttachments.js\":\"0a10042487e6d72f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/dataExtension.js\":\"8cbb4800f89f1382\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/downLane.js\":\"955c9bed9abc8907\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/index.js\":\"a43ca35b738db105\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/insertImageContribution.js\":\"2983e3b905b4c3ca\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/laneArming.js\":\"710825de944f78e2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/laneLock.js\":\"760cd541178f016f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/mediaBlock.js\":\"7c3b4093719593d8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/mediaCapture.js\":\"28ff88f9757843dd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/mediaLanes.js\":\"de4cedb566f53853\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/mediaViewers.js\":\"5d728721fc8caa78\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/mediaViewersFacet.js\":\"6ce10be4867d82d7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/pasteCapture.js\":\"580bc78983d6eeb8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/resolver.js\":\"71eb60bf4a0e542c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/retryUploadsAction.js\":\"13e8d505810027d8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/storagePaths.js\":\"4493b19c68cc50f1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/uploadDrain.js\":\"06be30ca1127847e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/uploadLaneStatus.js\":\"06e8fc9435d91705\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/uploadReconcile.js\":\"096bef5b076e8eec\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/uploadRecovery.js\":\"c7652bf8353479e6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/uploadStore.js\":\"1a161af629b7ba24\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/useAssetObjectUrl.js\":\"18f623f5d76c05ba\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"2744567ea0c4e5b9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks-view/BacklinksViewSection.js\":\"d5c67075bcc46f7d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks-view/facet.js\":\"4c96237fcc68052a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks-view/index.js\":\"41c27f5486a54afb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks-view/prop.js\":\"285e6045237678c6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/BacklinkFilters.js\":\"93051063af04225e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"cd5414d5aa635f30\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/BlockEntry.js\":\"c784058d11947ade\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/LinkedReferences.js\":\"016ba69784cf3488\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"8830d985f5138a28\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/dailyNoteDefaults.js\":\"e810c2b8796176d6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/dataExtension.js\":\"cb290eb01a7a19e4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/edgeExclusions.js\":\"20fd1191e45416fa\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/filterProperty.js\":\"6b13a1df012f91ac\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/index.js\":\"7894032b73be4f1b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"6d1a08ddf9fdf4c6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/applies.js\":\"d788e6ffb5aba03c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/countQuery.js\":\"1d96e2e2bfb19410\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/expansionStore.js\":\"0e882c3412219eee\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/index.js\":\"4b405add19bf7c0c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"530a8121da899a36\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/presentationInvalidation.js\":\"a28a1d852dc39dce\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/propertyEditorOverride.js\":\"3bdee6d91ca27c9a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/propertyFilter.js\":\"5254ab9a00358d33\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/query.js\":\"cf111a0d5f96b2f3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/resolveFilter.js\":\"12ee826f46c9b5a3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/sourceBatch.js\":\"b6a8f06046ba1ae9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/sources.js\":\"a2575eda4e6d652b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/useBacklinks.js\":\"59edcc9cd15a4547\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"627770f35d8a9d5e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/birthday/BirthdayCelebration.js\":\"5ae678387943848c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/birthday/BirthdayOverlay.js\":\"ea265fdf0ef9da0f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/birthday/gate.js\":\"a743f815e3c0c82b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/birthday/index.js\":\"e32babad1131b94f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/birthday/wolfTheme.js\":\"a3f7b924ed8661dd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-drag/BlockDragLayer.js\":\"e66d23a93fb161f2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-drag/dragController.js\":\"259db1f2403bb0ec\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-drag/dropTarget.js\":\"d00ee32c092c4c2d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-drag/index.js\":\"1b9c5c926a758a7b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-drag/projection.js\":\"60e510699c3dda44\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-info/BlockMetaCard.js\":\"daf294d3ca83b6c4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-info/index.js\":\"8ec4b49a2cce970b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/AddTagDialog.js\":\"cbbdea51bec09b5b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"4a37d09024a476d8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/TagNameIssueHint.js\":\"1b0afa3db3a2d321\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/addTagAction.js\":\"140d81e74e0d90e5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/appendTag.js\":\"bd39fcd9bc83aac8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/config.js\":\"882361ed409b5f72\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/dataExtension.js\":\"78ba4721ed2c85b1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/index.js\":\"2207bc0df2ffb785\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/propertyEditorOverride.js\":\"89f6fbf4a8ac547b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/BreadcrumbList.js\":\"d08b900dbd4312cd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"db23579df245c010\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/Breadcrumbs.js\":\"da51cc47e5f8b3ef\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"714eb30db6d69070\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"54c26571f3529c8a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/index.js\":\"070048209b2757b4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"d4402f43bfc6bd83\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/CharacterCountItem.js\":\"a4c2c1db89b46cdb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/ProfilePropertyEditor.js\":\"c79de97e8d71d035\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/actions.js\":\"7d364c5ab07a2a46\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/blockType.js\":\"014b78a78aded524\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/charCount.js\":\"0a720d6b36445c7a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/dataExtension.js\":\"fe8b688327386e6c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/index.js\":\"80cf793710f17d50\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/profiles.js\":\"aa217b67eb4d0646\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/properties.js\":\"d966ad9c346ef5e7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/subtree.js\":\"06c871e24655e349\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/textCounts.js\":\"657e5526ca00b150\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/colemak-keybindings/index.js\":\"4dfa97a112a00877\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/CommandPalette.js\":\"90d16d3ccdaefedd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/HeaderItem.js\":\"d813b8ab113f8e0f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/context.js\":\"2b2774eab667b60a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/index.js\":\"18645ccb7d056b28\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/selection.js\":\"2a124039a106a1bd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/toggleStore.js\":\"66906518e256dd93\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/useCommandPaletteActions.js\":\"cb5c7057e1b36ed4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/ContributorBadges.js\":\"b5044a0bc643a2ae\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/ProfilePicture.js\":\"f427acc29859224d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/author.js\":\"33426c2b4514564f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/codeMirrorExtensions.js\":\"42a0c87ad52d75ff\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/dataExtension.js\":\"0ef032bde31d68d3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/index.js\":\"5d6da0eadfc1cd86\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/mentionAutocomplete.js\":\"f2ea9b1bfefa4263\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/processor.js\":\"923ba3e356f5f9f4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/profiles.js\":\"51dda3cf6d013c5a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/queries.js\":\"33ff64034e24ecb2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/schema.js\":\"7a84a1097eb462c8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/useCommentAuthor.js\":\"3b51c82c9f853b36\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"e34a1db498d3edd9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/cursor-follows-scroll/followOrigin.js\":\"dfa193c933270999\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/cursor-follows-scroll/index.js\":\"c395ed5e64e25ff1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"7481d57d8f5f07df\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"56b13d96ca012742\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/CalendarGrid.js\":\"b8c1c0b5a05d766e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DailyNotePicker.js\":\"3810ed3a74668cdb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"af022662bcaea17c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DateNavDecorator.js\":\"4fb6760b95ac600a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DateScrubOverlay.js\":\"fe203a5cdb23b33b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DayPropertyControl.js\":\"a6b145f89f01123f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DayValueReferenceControl.js\":\"dcb51609c3df467a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/HeaderItem.js\":\"433f89475fd5d560\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/ReschedulePicker.js\":\"690061bdf4f1c689\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/SpreadDatesDialog.js\":\"7fbde3d0a14f8a6b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/actions.js\":\"4fab7f9a14b67609\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/blockDateAdapter.js\":\"6c97bd558852ff11\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/calendar.js\":\"f4022b3bed14442c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dailyNotes.js\":\"356c1fbaa64e4e27\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dataExtension.js\":\"ea658824d9362bf4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dateScrubActions.js\":\"4e7a9459c6b9b046\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dateScrubGesture.js\":\"d2226d2878935ea9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dateScrubGestureActions.js\":\"79015c4584728d09\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dateScrubRecognizer.js\":\"874f37df915196da\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dayProperty.js\":\"afaf4f68e8842867\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"4c4db3c976b93a71\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/deletionGuard.js\":\"439ecb5d9a7d24de\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dueQuery.js\":\"67972ab9cc1b5a15\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/index.js\":\"b663849ea8663bbb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/landing.js\":\"8707840f2604d5a0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/localSchema.js\":\"8bc515328f71e375\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/referenceDateAdapter.js\":\"5dfa88df526809b6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/rescheduleAction.js\":\"96f70222b1a6c430\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/schema.js\":\"2ee91bcd5895b29f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/spreadBlockDates.js\":\"a518d9ee2edc97d6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/spreadDatesAction.js\":\"eded037b93f46f69\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/today.js\":\"34b166ae46ead0c4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"16c3f7c68f68f324\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"839bff68167295ad\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/audit.js\":\"e3d75b623595b71f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/auditAction.js\":\"af0c9a4aa1931392\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/auditRanges.js\":\"51b251810dbe83cd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/diagnosticsSource.js\":\"e70cfde6ea759dc4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/divergenceScan.js\":\"6d59b382fad82cc7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/index.js\":\"c1812c5151518b9c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/propertyChildrenChecks.js\":\"7cfb6a6a3e744120\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/referencesMirror.js\":\"ded48b1b1c611fe8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/rowJson.js\":\"d75de5eccf9a06b2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/schedule.js\":\"53412baad107f823\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/store.js\":\"d5568193cdfe69ce\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-maintenance/action.js\":\"7d4d258edaeec86e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-maintenance/index.js\":\"6cde18cb767965cb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-maintenance/plugin.js\":\"ac1b6f9c5186bc3b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"b4111563492334e5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/actions.js\":\"088d90e2623e31af\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/changeMarker.js\":\"639a58803bc754f8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/diagnostics.js\":\"b2f4597a5ce74aca\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/fileSystemAccess.js\":\"537b9f4167f55a8f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/filenames.js\":\"ea1737d07521f83d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/index.js\":\"fcb013ed86e37212\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/mirror.js\":\"4084c9075aeaf2d4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/runLock.js\":\"6c78e5285102c527\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/runtimeHealth.js\":\"39956e585f72f95c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/schedule.js\":\"4f114ced44631e9f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/store.js\":\"3fdb25abedab0e8b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/default-themes/index.js\":\"15c13240349c209b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/default-themes/themes.js\":\"893ceacd8be289f3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/diagnostics/facet.js\":\"b5ecb130a873f559\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/diagnostics/useDiagnostics.js\":\"a57f58186b6ee11c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extension-prompts/dismissals.js\":\"021ef1ed50fe9a0b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extension-prompts/index.js\":\"6adb9a41587866de\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extension-prompts/status.js\":\"bcb86203067f9d92\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extension-prompts/store.js\":\"3ba4c032756955c3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"cf30892a7523b962\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/ExtensionsSettings.js\":\"bb532d990e529c53\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/actions.js\":\"d47938d2a15866c7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/config.js\":\"b61bb92a15bf24dc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/dataExtension.js\":\"be453bde3d7aab00\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/effect.js\":\"677789b2ce8502dd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/index.js\":\"1ee88e5654557df8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/propertyEditorOverride.js\":\"f6589f86b949c27d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/useToggleTree.js\":\"8f7ef38ff4328dff\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extract-type/ExtractTypeDialog.js\":\"ca148dd52b5075f5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"7303419eca7fa396\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extract-type/PropertyShapePicker.js\":\"97b012c83fe7f6bd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extract-type/action.js\":\"1340085c23cdf3f3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extract-type/index.js\":\"5f56d607baa81ea6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/FindReplaceDialog.js\":\"b31fb932af7e1ff2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/HeaderItem.js\":\"87e837b129d409d4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/dataExtension.js\":\"a4eacc9ca4af3cfa\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/index.js\":\"f6bb4f60723ba31b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/search.js\":\"ab80978d7ba1a884\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/toggleStore.js\":\"56c351e7fafd1528\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/LocationPropertyEditor.js\":\"aa014541adf6e863\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/MapView.js\":\"90258af76a3a57c5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/blockTypes.js\":\"f2d75d569f9a0aa9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/codeMirrorExtensions.js\":\"7749084a0f0869b7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/createOrFindPlace.js\":\"d1dabdf8929722ab\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/currentLocation.js\":\"d7f246ae9002c536\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/dataExtension.js\":\"254528b989e1ee09\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/geoContentDecorator.js\":\"fa22a495a1bc9760\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/googlePlacesClient.js\":\"e0403a7e4683d563\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/index.js\":\"898d7f8cd7869fa5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/locationsPage.js\":\"f2d5876047498de0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/mapViewport.js\":\"7e3314d06858baf5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/pickCurrentLocation.js\":\"252cbf9487017e97\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/placeAutocomplete.js\":\"77eb9f3d68c8ee69\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/placeNameCollision.js\":\"4f68c63e52674681\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/properties.js\":\"f1c57b96555a8292\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/propertyEditorOverrides.js\":\"4c904396b4c920a3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/query.js\":\"566cdb455413bd30\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/usePlaceSearch.js\":\"30b633893fd1c348\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"6544fd1e540a0792\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"ebc99dc24b60e0fd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"b115f1f314f95841\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/config.js\":\"2c5c212535b3fc1b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/dataExtension.js\":\"914e4c113cabb9e3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/facet.js\":\"a85d8427a6f917b6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/grouping.js\":\"24f7449a0b8df96c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/index.js\":\"2a3e062593d783fa\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"cd762964ec4d5c5d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/query.js\":\"e9aff70182252b32\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/resolveConfig.js\":\"9e0ef5fccf9066da\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"3ef4c405e2ab66e2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"5c297fb8f78da60c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/HtmlDocumentContent.js\":\"5fb75bc3d88ecc1b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/HtmlFrame.js\":\"08f8677545b33b75\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/actions.js\":\"8868c72833849f16\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/blockType.js\":\"c823c35bf483bc24\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/confirmRunScripts.js\":\"ed658a7092789d97\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/dataExtension.js\":\"cb6e5060f1c54057\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/frameAnnotations.js\":\"59ab54d46ec5dbf6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/frameDocument.js\":\"1543027f95b4b9c2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/frameTheme.js\":\"20d832f6093ce09e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/index.js\":\"d50b98635f5d9bef\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/scriptConsent.js\":\"6cd30cafa1af7a0d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/sourceMap.js\":\"7cf889d075720412\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/useDocumentScripts.js\":\"59b88e8a6d584c7c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/index.js\":\"3f2b154165d8cb53\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/record.js\":\"5a58f142089d7f48\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/recordStore.js\":\"c2be62f59235459d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/responsiveness.js\":\"bcde6db22ac953c2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/schedule.js\":\"0b986af2d13723b6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/sessionContext.js\":\"5580bcb49b0596dd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"5700b50a88ec6dce\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"db56627c4b21a78f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/actions.js\":\"beae2c6ffb6d7522\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/config.js\":\"fa35419e08dcb2a0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/dataExtension.js\":\"51a628524bdea265\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/effect.js\":\"470724f881387b58\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/index.js\":\"7080487807fb2fc2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/keyCapture.js\":\"16fab4612eb5cb96\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/overrideStore.js\":\"d494e3d46e1fe143\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"6da4c66277089fe9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/HeaderItem.js\":\"cf1d18c1930bcb9d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/LeftSidebar.js\":\"053f768c2f7f07fd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/actions.js\":\"cc0023333156756f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/facet.js\":\"5bbdcd37a3394f6b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/index.js\":\"c6350f69f5d77d1a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/shortcuts.js\":\"4a03437ffdcc8636\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/toggleStore.js\":\"4e0187c12bec9c78\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/merge-blocks/MergePicker.js\":\"ee654b9767e7fa2b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/merge-blocks/index.js\":\"b9ab0cc3dc48a6c9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/merge-blocks/mergeAction.js\":\"bdde864d991369c1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/merge-blocks/strategy.js\":\"8f0c97b704184ec8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-bottom-nav/Button.js\":\"5d856a1a29d938fc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"69be5f417a24b1cf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-bottom-nav/defaultItems.js\":\"5b241d67aee3a256\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-bottom-nav/facet.js\":\"ff99ac9b9afc0a4a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-bottom-nav/index.js\":\"ccc1d43d5d0a0677\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"01f47ef33ebbab3b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-keyboard-toolbar/actions.js\":\"b7ae5859c34f00d5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"d62b09afd433ca42\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-keyboard-toolbar/facet.js\":\"174b0832031aaada\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-keyboard-toolbar/index.js\":\"6a35fe13f99515a8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/MoveDestinationPicker.js\":\"cb3888af6b584916\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/blockSubtreeMembership.js\":\"1ad426b36bf11839\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/contextMenuItem.js\":\"8638d47265c91ea0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/index.js\":\"76048d64d4310815\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/moveAction.js\":\"62b9c9eceee53ff2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/moveBlocks.js\":\"bdaefac3fe212b4d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/selectionAfterMove.js\":\"10e6fffda954a13d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/TutorialBanner.js\":\"228efcecd5632f7c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/action.js\":\"6668b00e4d2b95f1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/bannerDismissal.js\":\"239f3c187407b30e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/documents/cheatSheet.js\":\"269c28aac1b383e8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/index.js\":\"d8c315e877cc5dcc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/keys.js\":\"c51b03479dbb9323\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/landing.js\":\"6a957bd3e9543a82\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/outline.js\":\"0d64b499d7d62a40\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/seed.js\":\"18df3ceabca5035e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/PerfTrendDialog.js\":\"cb4d1925c7657d35\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/analyze.js\":\"80def65be2625f36\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/diagnosticsSource.js\":\"094f817147948552\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/index.js\":\"dee4083550ef5aac\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/load.js\":\"8c96265f7f7f74a3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/monitorRun.js\":\"3de38d4f2bf9bf97\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/schedule.js\":\"ba71473f84b0d311\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/series.js\":\"62d6f6f844932277\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/store.js\":\"ebf160736104b449\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/trendAction.js\":\"1dacb8e9e3672d00\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/verdict.js\":\"fadda9a80755180a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/plain-outliner/clickToEditAction.js\":\"e5516800c9de8c92\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/plain-outliner/index.js\":\"a7029d7e19c6bfc8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/plain-outliner/interactions.js\":\"addf68bb2515cc55\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"32d74cfeb0290955\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/MigrationGate.js\":\"7ec9e694a4b17d40\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/MigrationGateDialog.js\":\"3e6a5b69f00134e3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/action.js\":\"a061772c10a81df5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/index.js\":\"89f57aa708910e86\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/localRunMessage.js\":\"f4fd8eb7bb2a892d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/plugin.js\":\"fb685f894bc53180\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/progressReport.js\":\"dabd48493561b60a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/sweepProgress.js\":\"0e82308f66e7f716\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/FieldRowRenderer.js\":\"cb5d1a249f5edd20\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/ValueRowRenderer.js\":\"6ab75075b6fac95f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/actions.js\":\"cec045c5a80b53a8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/autocomplete.js\":\"72270b792bafd8be\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/fieldRow.js\":\"cb7dbdfc75df2713\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/index.js\":\"87ce1d765438a7d1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/referenceWarning.js\":\"1cb13f7cf9df7dd4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/valueAutocomplete.js\":\"b4212df6945d3312\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/valueSchema.js\":\"2b1396e691b86814\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/HeaderItem.js\":\"1d6a821cfdd2d451\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/QuickFind.js\":\"97e5997b0c3f29c6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/index.js\":\"1d88bb8ad8dfa062\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/recents.js\":\"d90e31b02906098d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/resultItems.js\":\"4d1eec63980a7a24\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/selection.js\":\"43fd6fa50643f8f2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/toggleStore.js\":\"61740e0b9176c3b7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/recents/HeaderItem.js\":\"d0c7b5603dceba07\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/recents/RecentsPageBlockRenderer.js\":\"e3649f7f7087ddce\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/recents/grouping.js\":\"57905b5bec7fba33\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/recents/index.js\":\"09afdcbaa5fb4986\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/recents/target.js\":\"889edafd5785a33f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/codeMirrorExtensions.js\":\"317660ce054d7e2c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/contentPrefill.js\":\"f9f7c8ab8519ce81\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/dataExtension.js\":\"412a24962dfc7ded\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/index.js\":\"6c19f24eb5f55baa\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"87780861dd9fd141\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/invalidation.js\":\"4b82628aad04b0af\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/localSchema.js\":\"12c7b8bc1f8eb836\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/blockrefs/index.js\":\"7619b0c22cfb74ff\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"6669ba307372f1c1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/index.js\":\"0ab9b1403b8db3b7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/referenceNode.js\":\"b453314c3c91145e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/remark-reference-occurrences.js\":\"206e635fc22d1ba1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"acbabf36dbf95560\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/wikilinks/index.js\":\"6741ef4dac75913b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"2ed96df3a662dde7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"dba31e3e795a4418\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/mergeRetargetProcessor.js\":\"23cdaf41e3bb839e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/parseFence.js\":\"3d2a8ab37845fc77\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/referenceParser.js\":\"aa261bcd58123b0d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/referenceProjection.js\":\"db1f63fe42f1d60e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/referencesProcessor.js\":\"80669cb0665294b2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/renameProcessor.js\":\"426931d7d907d48c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/spanReplacement.js\":\"ff4d07b5ac58a70f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/rich-paste/htmlToOutline.js\":\"15c1ce4ebf79f2ee\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/rich-paste/index.js\":\"c8a284e333032ce1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/rich-paste/normalizeClipboardDom.js\":\"429d2bf2fa81118f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/rich-paste/pasteDecision.js\":\"5409b1992a62d0b7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/action.js\":\"c69499ec6824d32f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/blockIds.js\":\"a29c9a142875f0ed\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/content.js\":\"3c0f3f03a340df7b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/effect.js\":\"8531afcbb4c2f0be\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/ids.js\":\"65c7bcb84471f95a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/import.js\":\"d55a65ad67ab801a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/index.js\":\"beb2025010b54138\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/plan.js\":\"2b34b5a4e86eb759\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/plugin.js\":\"aa7fb2a03bb5a33d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/promotion.js\":\"4ad18b67b56c8586\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/properties.js\":\"d2b8e7d6e89b9d76\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/references.js\":\"7dc25bee9c88321a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/report.js\":\"acfa00759007f94f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/roamMemo.js\":\"638a37b660149e0b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/runtime.js\":\"b0a466480c2ece2d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/schemaReconciliation.js\":\"8fefaa6071518db2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/srsMarkers.js\":\"01228f3ac824efb8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/todo.js\":\"dfdbaf651b03af32\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/typeCandidates.js\":\"7c28607432e7d17d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/types.js\":\"6717c4836cbcbfdd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/search-health/index.js\":\"cf37809438e7743f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/search-health/store.js\":\"2cd866bde397c1f1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/HeaderItem.js\":\"a31eed0aaa54a213\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"2bb52ea1ee87ed7b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/index.js\":\"d5a6a108c0c6853f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/model.js\":\"ec83db1ab0261839\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/toggleStore.js\":\"f4a011523d45dbab\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/useKeyInspector.js\":\"ead9455a83671554\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"414d6800fb1b3b74\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/ShellDecorator.js\":\"a98f1e3d077b9988\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/actions.js\":\"8f36eec0ac0a42a6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/exclusionsFacet.js\":\"203a7ecf12a68bfd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/index.js\":\"cb04240226cbcce2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/shell.js\":\"509760211573357d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/surface.js\":\"b58753d4486b978c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/walker.js\":\"5e97237433d08b86\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/RescheduleToast.js\":\"b94e5986329f8875\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/dataExtension.js\":\"1e771efe8d4e00a8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/index.js\":\"71777016c961b505\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/indicator.js\":\"3d7622bb74faf112\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/moveSrsState.js\":\"b34d0a5c42ae3c9e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"58c26191f812d94e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/scheduler.js\":\"55da3b03e4aeaf45\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/schema.js\":\"6faa5d2cc1d343d9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"02815bc2e99d6d38\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/srsClipboard.js\":\"e6e078f689100aed\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"d9c86eaaa9687243\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/DailyNoteReviewHint.js\":\"be5140265bfbd593\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/DeckPicker.js\":\"3c1be3050819d15b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/ReviewControls.js\":\"06f874630e2b6515\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/ReviewDeckRenderer.js\":\"111f5b830b4c28bd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/ReviewSession.js\":\"598d8ce03a255a37\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/actions.js\":\"39c0b97fba239765\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/archive.js\":\"f631af2dd0ca1cca\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/dataExtension.js\":\"aacf74957126f909\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/deck.js\":\"5151f266ebe1915a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/dueQuery.js\":\"0a0ee69503924f05\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/gradeDecision.js\":\"cbc6f216a2b76d72\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/index.js\":\"a906b40eb2aa200c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/keyHints.js\":\"db3b0bc1db4a6042\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/reviewCardLayout.js\":\"805d35ebfc3fa151\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/reviewProgress.js\":\"d0aa8ff4737cf6aa\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/schema.js\":\"3b2d919862188cbd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/useDueCards.js\":\"a959b43f0c9bb700\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/startup-metrics/index.js\":\"e244a854d8a41622\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/startup-metrics/record.js\":\"32319e861ab8db64\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/storage-persistence/index.js\":\"578c86e0f71d73a2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/storage-persistence/persistenceStatus.js\":\"39efa692b095da72\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/storage-persistence/requestAction.js\":\"86eff25bb4b9b741\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/supertags/TypeChipsDecorator.js\":\"a1f72f867dd703e3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/supertags/codeMirrorExtensions.js\":\"2aa34d1b2bcf415a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/supertags/index.js\":\"fbdbe71b8bb10a73\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/supertags/typeAutocomplete.js\":\"09cfae7598c76acf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"138a4f65ab982bcc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/actions.js\":\"ba6b13888fc6dfa6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/anchor.js\":\"35bc496f845973ad\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/events.js\":\"399c25d4b1c60d37\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/gestureActions.js\":\"07b211ca93826bf8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/index.js\":\"cc9722f1431642b5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"d5d4fda732b8553d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/sync-metrics/collect.js\":\"d37260f92802315e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/sync-metrics/index.js\":\"b62cb58ba83ad8b8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/sync-metrics/record.js\":\"855dda70f8301af2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/RejectionDialog.js\":\"9c1960c38675b5ed\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/SystemStatusHeaderItem.js\":\"e3b181b9967f7778\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/index.js\":\"b7dfa668d91a9555\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/model.js\":\"6930d9161eaa3420\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/queueCounts.js\":\"94e3e8f16c342a65\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/rejectedHelpers.js\":\"d1027e9deb16fcd7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/rematerializeAction.js\":\"23b8ea4ee7b959ac\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/useHysteresis.js\":\"69a7c6b6cd2ea8cd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/ColumnHeaders.js\":\"a501253784d45f87\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/QueryUi.js\":\"61422784406c707f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/TableLayout.js\":\"dfb1c53eeaeda94b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/actions.js\":\"90b913da149ca21a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/cellEdits.js\":\"23bdd3fd1ead188e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/childrenViews.js\":\"3f1bb28e71ea6ab8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/columns.js\":\"ae3a6c941150b760\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/controller.js\":\"6a404656e9f3b015\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/convert.js\":\"5a6817e76491b017\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/dataExtension.js\":\"c273dd7699cbacec\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/index.js\":\"15da37f1c3754098\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/keys.js\":\"d8cc87cae07db891\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/model.js\":\"42ad7762ef53b7cd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/QueryText.js\":\"54f96b3a7f9d3caf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/backfill.js\":\"95795555e11ba4f0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/completion.js\":\"b634b4450a2e261f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/format.js\":\"3e759d1a47854c09\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/parse.js\":\"91a5305f95966f6b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/queryValue.js\":\"09f844b617cd0240\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/registrations.js\":\"da9d33aeb7a5f944\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/source.js\":\"767b6c0d24786989\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/registry.js\":\"7b2e0612fd9bda25\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/rowGutter.js\":\"63df9681f6a83eef\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/rowVerbs.js\":\"b3b3ad72ff70fdea\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/schema.js\":\"66033cc01b6e6388\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/sort.js\":\"b3d7dba809340afc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/theme-toggle/effect.js\":\"47b5662663501f34\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/theme-toggle/index.js\":\"249c00a7e3546f3b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/theme-toggle/theme.js\":\"074e3b00d0f95635\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/todo/actions.js\":\"b1ddc4f713e3e83e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/todo/dataExtension.js\":\"c569fac364eec013\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/todo/index.js\":\"c2b805193a3cf046\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/todo/schema.js\":\"9112b6beb6fbb4c5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/TouchSelectionLayer.js\":\"14f8e9bb8d9d7334\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/actions.js\":\"c386d3a2cc0b88ce\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/defaultItems.js\":\"71ee0467e08bf075\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/facet.js\":\"9ca72589f8884ccd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/holdRecognizer.js\":\"8a14fb864234e433\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/index.js\":\"65ed6beaca899915\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/update-indicator/UpdateIndicator.js\":\"c7184280dedead6b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/update-indicator/index.js\":\"612f9cfd2dbdd83f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/update-indicator/loadTimes.js\":\"13e42a733018dd79\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/VideoNotesRenderer.js\":\"dfeccc6c60c134d9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/VideoPlayerRenderer.js\":\"7864dd7217f7a9c4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/VideoTimeStamp.js\":\"2ff81ccfa0f29e7e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/actions.js\":\"8f1e77cdbf414c55\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/index.js\":\"2c3accdcc8b89ddf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/markdown.js\":\"721b7d6831072c69\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/notes.js\":\"3eb0c7b5d45f12cc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/registry.js\":\"832ebe0c59b6740f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/remark-timestamps.js\":\"feff8b9e4895fb62\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/view.js\":\"f2cef38ab57a80f2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-link-hints/LinkHints.js\":\"820892f61015737a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-link-hints/index.js\":\"9f29953577ff7c9a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-link-hints/model.js\":\"5efcd2c1a3e7bd60\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-link-hints/settings.js\":\"5f3196b429f3b9f3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-normal-mode/actions.js\":\"5f484853a50cbafe\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-normal-mode/index.js\":\"1ae7db065a7a1711\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-normal-mode/interactions.js\":\"f66149ce9e1e5c07\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/workspace-header/index.js\":\"1d50cceebd88624f\",\"/knowledge-medium/pr-preview/pr-1984/src/registerServiceWorker.js\":\"8cd83bc86e2bc10d\",\"/knowledge-medium/pr-preview/pr-1984/src/requestPersistentStorage.js\":\"67c2093309c59480\",\"/knowledge-medium/pr-preview/pr-1984/src/services/authRequestDeadline.js\":\"7b82092ed5a0b20e\",\"/knowledge-medium/pr-preview/pr-1984/src/services/authStorage.js\":\"2e997ddea8c83084\",\"/knowledge-medium/pr-preview/pr-1984/src/services/powersync.js\":\"c16284dfa643093c\",\"/knowledge-medium/pr-preview/pr-1984/src/services/supabase.js\":\"c2745f1930cf3ec4\",\"/knowledge-medium/pr-preview/pr-1984/src/services/uploadErrorClassifier.js\":\"1835d03f3766e61f\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/ActiveContexts.js\":\"5ca5d08b5c2f60c8\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/HotkeyReconciler.js\":\"99bef2c4d3da7fa4\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/WipeLocalDataDialog.js\":\"87d0fe4c5129a4c2\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/actionDispatch.js\":\"75ee899a69a841ca\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/actionKeyHints.js\":\"f9c26b183cd1912c\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/actionRefItems.js\":\"14f60146b7b6caf0\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/applyKeybindingOverrides.js\":\"410b7d23dfcf47db\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/blockActions.js\":\"6b163d1e0b29a05e\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/blockMergeGesture.js\":\"02fe1937dfb8d8e6\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/canonicalizeChord.js\":\"921e34107de397bb\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/defaultContexts.js\":\"e6c4fc4a32fadd45\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/defaultShortcuts.js\":\"77ce2f179feb44a0\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/effectiveActions.js\":\"8791e94cbc86cf03\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/formatChord.js\":\"5c57dc39909af001\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/gestureAction.js\":\"b833063a3dc2de9c\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/gestureBinding.js\":\"2a9412e478b3df7c\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/holdRegistry.js\":\"37a56bc4a968f881\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/keybindingConflicts.js\":\"cf180ae53ece7343\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/keybindingOverrides.js\":\"5ae4ec6865467069\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/pointerAction.js\":\"b5e4992a00cf0a6e\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/resolve.js\":\"71f1f4ae01c1da47\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/runAction.js\":\"a9b1499147481a19\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/sequenceMatcher.js\":\"fcfcec8997c0b428\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/types.js\":\"0a0e6bda0e09907d\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/useActionContext.js\":\"ef77fd933626b5c7\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/useActionDiscovery.js\":\"8fe7727e1394fc6e\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/utils.js\":\"b0c6634a9d6bb54a\",\"/knowledge-medium/pr-preview/pr-1984/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1984/src/sw/bootStore.js\":\"7811564f04307e1e\",\"/knowledge-medium/pr-preview/pr-1984/src/sw/previewDatabases.js\":\"eaef8033b7f16ddb\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/byteTransform.js\":\"ab42aebe51f989d3\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/attachmentCleaner.js\":\"dcf4a996ed35d6b1\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/attachmentParts.js\":\"4156bce1cac8bf3e\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/bundleParts.js\":\"53c0b62e270e74f2\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/bundleRecord.js\":\"3712b2c51c8ba5e5\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/manifest.js\":\"25643fe520c2b108\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/takeBundle.js\":\"cef621d483e0333b\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/verifyBundle.js\":\"5636e38c1d2febc9\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/cleaningStage.js\":\"8c4ac01ac42a97b6\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/conversionKey.js\":\"661f2c7f440ae657\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/conversionServer.js\":\"6e721d5f2a29792e\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/flip.js\":\"ff8f02b2133b48c3\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/flipAttempts.js\":\"34993872811fc913\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/pages.js\":\"fc64f4a4d6f94aa8\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/preflight.js\":\"dc12732278b246f4\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/reseal.js\":\"6f666d2a55f5d551\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/runConversion.js\":\"41ce5a88b7048f95\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/runLock.js\":\"3a735e2d6532253a\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/sealing.js\":\"8e05d64d0f56e1f3\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/sealingStage.js\":\"620056d7eab4b884\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/stage.js\":\"cc0a81696f321348\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/verifyReseal.js\":\"6822b68a71b5f7a7\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/aad.js\":\"67427e5353897112\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/aead.js\":\"95e922d0965973de\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/base32.js\":\"4ee77b3f16a2ad69\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/base64url.js\":\"68bc4e4b55593339\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/binaryEnvelope.js\":\"e41c067055323bc6\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/byteAead.js\":\"d37c0910d291693b\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/canary.js\":\"3624fcb0d4e3ea39\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/contentHash.js\":\"fbf865a5024c7dd1\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/contentKey.js\":\"d60adc48aef596c1\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/derivedIdNamespace.js\":\"7c4b30df30ec002e\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/envelope.js\":\"aae231b511c4148e\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/hex.js\":\"b24bf51bad640762\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/sha256Hex.js\":\"adef2863fe6564c0\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/workspaceKey.js\":\"dbd8a9d7c70c9b4e\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/conversionState.js\":\"5310845ee72e7167\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/flows/createEncryptedWorkspace.js\":\"0d308a3df0160401\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/flows/pastedKey.js\":\"bae496fb3c494957\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"a0594fd7c58b65a0\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/flows/upgradeWorkspacePin.js\":\"f2bbd80a0c7a3459\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/keyStore.js\":\"be75cd54618672d0\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/mintWorkspaceKey.js\":\"36d8b770b0e4dc0f\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/modePin.js\":\"877f017851300319\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/openWorkspaceKeys.js\":\"e86d83de19c9a30b\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/resolveWorkspaceEntry.js\":\"bc580388e46b7d23\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/resolver.js\":\"5bd64b761493cb9a\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/workspaceAccess.js\":\"d14b28cc25f1eecb\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/transform.js\":\"416e7eeae87e136c\",\"/knowledge-medium/pr-preview/pr-1984/src/themeBootDefaults.js\":\"3634095057f1250b\",\"/knowledge-medium/pr-preview/pr-1984/src/types.js\":\"59d353c160c8afd5\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/ClientLocalSettings.js\":\"dbbfc111ddb0ddfd\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/abortableSleep.js\":\"99106d3d723c0424\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/array.js\":\"c5eb1e1956238af7\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/backlinkAutocomplete.js\":\"7dddb0d755ba5fb5\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/blockCrumbs.js\":\"132df2f5418ed946\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/blockrefAutocomplete.js\":\"ce459a399861ea6b\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/cadencedIdleJob.js\":\"b22e75a5e86d3333\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/callbackSet.js\":\"339bd34710d78aaa\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/clientId.js\":\"7763d68ee8e2bd7d\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/codemirror.js\":\"0928e3b08a6c608a\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/codemirrorCompletion.js\":\"5409daad2ded5407\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/copy.js\":\"fa051eaef54ed847\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/dailyPage.js\":\"8f4aeec7e1f16b1e\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/dbForensics.js\":\"e27c807df23926dd\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/dbForensicsHooks.js\":\"b90ceedcb9c228ef\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/deleteBlockThroughUi.js\":\"ed24ac6a713a7445\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/dialogs.js\":\"b691a53c668c67e2\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/dom.js\":\"73ac70f6f083c2fc\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/downloadBlob.js\":\"efcbc07a57ab07a8\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/drawnWalk.js\":\"1f7e9e5484e24372\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/exportSqliteDb.js\":\"5492673f0edc47e9\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/fileSystemAccess.js\":\"d5b70aefa216ab8a\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/flipSlide.js\":\"ebe9c7d0da05cba7\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/fnv1a.js\":\"165d3ce12c397472\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/formatBytes.js\":\"465cee6b92322fac\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/fuzzyRank.js\":\"7c1cc13c6b2f078a\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/idbKeyedStore.js\":\"92cbe7c4af68c1c5\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/idleCallbackPolyfill.js\":\"c31bcbc588a8e473\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/keyboardAwareScroll.js\":\"ec84d2eb4d72bafe\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/keyboardViewport.js\":\"2a5cb0760410e381\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/lastWorkspace.js\":\"d4d755aeed1786b1\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/layoutColumns.js\":\"82c4ff1b7319a8fb\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/layoutSessionDom.js\":\"465390fce0a7917c\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/layoutSessionId.js\":\"62eabe75cc803355\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/linkClickGestures.js\":\"fa3d9f6bab46f136\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/linkTargetAutocomplete.js\":\"6cc450093a391ac3\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/localDbCorruption.js\":\"3fbd52f6df40ccc2\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/localDbRecovery.js\":\"7068aff8273ad77c\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/markdownParser.js\":\"127726b43c9969d2\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/memoize.js\":\"7a0ed8c00b791b24\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/nameFieldCommit.js\":\"667050e5c4d3b7b7\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/nameList.js\":\"b9dcfc0f89a64acf\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/navigation.js\":\"5f91a79042ded81f\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/omnilinerNamespace.js\":\"26fa5cbca92b8aac\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/opfsPageScan.js\":\"8b7ffe3090f15502\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelClearance.js\":\"1a521e3bb34f9f08\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelHistory.js\":\"e92bcd84126a234a\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelLanes.js\":\"d1514a7812dcb084\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelLayoutProjection.js\":\"f3708eca7efed8ff\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelScrollAnchor.js\":\"e8e4ac50a920e945\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelUrlFlags.js\":\"24943b6601ed8f01\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/platform.js\":\"bc53b76dd13b1d7e\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/pluralize.js\":\"726ed01bb8bcd7d8\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/propertyCreation.js\":\"f83d900f081a95e1\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/propertyNavigation.js\":\"7c9c91180f6d624d\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/propertyValueContext.js\":\"6afb70c3e6430b04\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/react.js\":\"cea76f92b7e5648a\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/relativeDate.js\":\"7ffb8a925dea7875\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/relativeTime.js\":\"86cd55c84481a10f\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/renderScope.js\":\"7e09b5b6bd023593\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/resolvedThenable.js\":\"70667d8f4f87473d\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/routing.js\":\"10b504a4fac92b31\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/safeMode.js\":\"53c73145f83636ad\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/scheduleIdle.js\":\"8a7dbf0aa65cf1c9\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/screenWakeLock.js\":\"4602e5f0b6954fc3\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/selection.js\":\"50d2feb238d45583\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/softKeyboardGrab.js\":\"155a7d76626ddb8e\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/startupTimeline.js\":\"6175600aa1b02420\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/state.js\":\"b8f581722cc38820\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/string.js\":\"9a68c3a090f349c7\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/surfaceZoom.js\":\"1faa14002cd48ec9\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/time.js\":\"c73db16386c96541\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/toast.js\":\"01a4f2e855656df7\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/toggleStore.js\":\"17410e0d0be23770\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/untilStopped.js\":\"614a0db2454c5d6f\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/userActivity.js\":\"9d5f808a4a4a7309\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/viewTransition.js\":\"e9a09274dd011326\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/viewport.js\":\"0b498c4d6301a4bb\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/webLock.js\":\"a1f1a3c94af6556f\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/workspaceRecovery.js\":\"c30bc43a2ce588e4\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/workspaceSnapshotStore.js\":\"8bd102798a0814ed\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-compiler-runtime.js\":\"b5ebc0e2c5dc47be\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-client.js\":\"71b367f616aeaead\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-server-edge.js\":\"6ed1f9635bf3fa9c\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-server.js\":\"66a15d5db9520ee9\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-static-edge.js\":\"a18d3517b35dfd18\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-static.js\":\"46bf9b909943a4e6\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-test-utils.js\":\"8d5c11455e32fe81\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom.js\":\"2948e8f49a315507\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-jsx-runtime.js\":\"0dee4d29f98aa350\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react.js\":\"495f753bae4b53d6\",\"/knowledge-medium/pr-preview/pr-1984/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1984/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1984/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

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
		buildId: "fb47eb9a168e-7e904f98",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1984/\":\"dbcd2045f42dd511\",\"/knowledge-medium/pr-preview/pr-1984/index.html\":\"dbcd2045f42dd511\",\"/knowledge-medium/pr-preview/pr-1984/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1984/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1984/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1984/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1984/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1984/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1984/app.css\":\"aecd838431901431\",\"/knowledge-medium/pr-preview/pr-1984/assets/FacadeVFS-BXTLY1zX.js\":\"b7149fa85e55bfbf\",\"/knowledge-medium/pr-preview/pr-1984/assets/OPFSCoopSyncVFS-DTew1ePR.js\":\"b8c4e7b8442b191d\",\"/knowledge-medium/pr-preview/pr-1984/assets/OPFSWriteAheadVFS-D0nOnCWz.js\":\"09ba34cc798c170e\",\"/knowledge-medium/pr-preview/pr-1984/assets/wa-sqlite-B1yHMWE7.js\":\"c4b738a6a3589614\",\"/knowledge-medium/pr-preview/pr-1984/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1984/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1984/assets/wa-sqlite-async-DWOdf58v.js\":\"9a3b1fee3bc0b1cc\",\"/knowledge-medium/pr-preview/pr-1984/assets/worker-CmiWUJY6.js\":\"0bc9da451c832332\",\"/knowledge-medium/pr-preview/pr-1984/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1984/chunks/app-CBJUqxLQ.js\":\"016116c1266cf59e\",\"/knowledge-medium/pr-preview/pr-1984/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1984/index.js\":\"bd7af0a33344e740\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1984/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1984/assets/AccessHandlePoolVFS--gYm_Pm5.js\":\"27bbbfffbb305491\",\"/knowledge-medium/pr-preview/pr-1984/assets/IDBBatchAtomicVFS-DQqyCF_0.js\":\"50110707e6544550\",\"/knowledge-medium/pr-preview/pr-1984/assets/MemoryVFS-DCdA7D0c.js\":\"709d7518e7d5a420\",\"/knowledge-medium/pr-preview/pr-1984/assets/SimpleOpfsFileSystem-DUEsuY04.js\":\"d1791ab8bcb4393a\",\"/knowledge-medium/pr-preview/pr-1984/assets/mc-wa-sqlite-BESin8zf.js\":\"cf3c29717a3f156b\",\"/knowledge-medium/pr-preview/pr-1984/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1984/assets/mc-wa-sqlite-async-BlDiSlqV.js\":\"1fbeff30d1325d71\",\"/knowledge-medium/pr-preview/pr-1984/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1984/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1984/chunks/AccessHandlePoolVFS-6yTsDkOC.js\":\"985e8b1362a2062e\",\"/knowledge-medium/pr-preview/pr-1984/chunks/FacadeVFS-BlgsnxlH.js\":\"dede982e464891f4\",\"/knowledge-medium/pr-preview/pr-1984/chunks/IDBBatchAtomicVFS-BKMnmMOF.js\":\"d52fe4b9886b3ad7\",\"/knowledge-medium/pr-preview/pr-1984/chunks/MemoryVFS-y2RruF_P.js\":\"23ca98cea8ef187e\",\"/knowledge-medium/pr-preview/pr-1984/chunks/OPFSCoopSyncVFS-150pL2l_.js\":\"1b70bd4541b8ce3e\",\"/knowledge-medium/pr-preview/pr-1984/chunks/OPFSWriteAheadVFS-CQTcInzJ.js\":\"2287613889586098\",\"/knowledge-medium/pr-preview/pr-1984/chunks/Preview-CTrbVAEV.js\":\"0b7dc86d02d20d26\",\"/knowledge-medium/pr-preview/pr-1984/chunks/SimpleOpfsFileSystem-D-EQ_Wlr.js\":\"bd8647b84b69937c\",\"/knowledge-medium/pr-preview/pr-1984/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1984/chunks/card-225f2eD1.js\":\"6c6aa18a184ff012\",\"/knowledge-medium/pr-preview/pr-1984/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1984/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1984/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1984/chunks/dist-y-asz6lA.js\":\"4e0ce6b7792edff6\",\"/knowledge-medium/pr-preview/pr-1984/chunks/freezeExtensionImports-DC4MNLUK.js\":\"70dbc74afa2404d5\",\"/knowledge-medium/pr-preview/pr-1984/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1984/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1984/chunks/mc-wa-sqlite-CsqO3aBk.js\":\"8132168bb74cdef2\",\"/knowledge-medium/pr-preview/pr-1984/chunks/mc-wa-sqlite-async-H7EB5cpI.js\":\"57f258adb86e60a0\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-BRE4Jkwf.js\":\"b11f0f2b63f896ac\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-BcUK9ClR.js\":\"5b417ebeb5679580\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-Bga9fGxB.js\":\"9d33cc9ad9365811\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-BnDYk8le.js\":\"bcaddc049b299062\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-Ci0MAumo.js\":\"c25ea1a36734f6ee\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-CiVNn-Vh.js\":\"00c5e44051f02df1\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-Dkz6lCkl.js\":\"f5d5e6fd4242320e\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-EP_8fqkD.js\":\"a3eb92a7f6e5779a\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-dom-server-legacy.browser.production-DamKfZ1k.js\":\"169fa6ecdb7767ba\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-dom-server.browser.production-bwp_c29Y.js\":\"ef1536d9fd8f45d4\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-dom-server.edge.production-CBqK1A6v.js\":\"66e3de52593a2e45\",\"/knowledge-medium/pr-preview/pr-1984/chunks/server.browser-D71DXyeS.js\":\"78204d98d9384718\",\"/knowledge-medium/pr-preview/pr-1984/chunks/textarea-xZZIVTKz.js\":\"e85fe60273935145\",\"/knowledge-medium/pr-preview/pr-1984/chunks/ui-D-REoUIW.js\":\"6e72c4e9dee55115\",\"/knowledge-medium/pr-preview/pr-1984/chunks/wa-sqlite-CmXYIEfW.js\":\"17f26f01ac29cae7\",\"/knowledge-medium/pr-preview/pr-1984/chunks/wa-sqlite-async-BHXXkQlj.js\":\"e62777e33856cd47\",\"/knowledge-medium/pr-preview/pr-1984/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1984/extension-utilities.css\":\"be3ad3b7890ad79c\",\"/knowledge-medium/pr-preview/pr-1984/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1984/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1984/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1984/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1984/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1984/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1984/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1984/src/App.js\":\"42b8e04235268ccb\",\"/knowledge-medium/pr-preview/pr-1984/src/appUpdate.js\":\"9dcbd28cca770683\",\"/knowledge-medium/pr-preview/pr-1984/src/appVersion.js\":\"0bc2549fa9483fcd\",\"/knowledge-medium/pr-preview/pr-1984/src/bootstrap/initialLayout.js\":\"22dc5b7ae0b31773\",\"/knowledge-medium/pr-preview/pr-1984/src/bootstrap/openWorkspaceData.js\":\"7f91fce462e7b890\",\"/knowledge-medium/pr-preview/pr-1984/src/bootstrap/resolveWorkspace.js\":\"9c2b45b039be2d44\",\"/knowledge-medium/pr-preview/pr-1984/src/bootstrap/workspaceBootstrap.js\":\"9f1d9be188a4d0c3\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockComponent.js\":\"fd6f5e9de2ef93ca\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockCrumbs.js\":\"b59fddbbb853caaf\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockEditor.js\":\"acc97d0b25bc67e7\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockLoadingPlaceholder.js\":\"d661ef2ef960e0ce\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockProperties.js\":\"4db1e82717ef9164\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockSearchPicker.js\":\"bfc51a0e4049a8c9\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ConfirmBulkDeleteDialog.js\":\"7c3aab864522ada9\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ConsentDialog.js\":\"f1320cda128a2657\",\"/knowledge-medium/pr-preview/pr-1984/src/components/DividerHandle.js\":\"b3070549b26ed52c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/DraftEditor.js\":\"9249749b585f07fd\",\"/knowledge-medium/pr-preview/pr-1984/src/components/GutterPill.js\":\"22070e854c4af4f3\",\"/knowledge-medium/pr-preview/pr-1984/src/components/Header.js\":\"2ceadda11c50cbd5\",\"/knowledge-medium/pr-preview/pr-1984/src/components/LazyBlockComponent.js\":\"1020952f2c78445d\",\"/knowledge-medium/pr-preview/pr-1984/src/components/Login.js\":\"b42ad51fee51a4b4\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ZoomableSurface.js\":\"c7cc5f7647dd3413\",\"/knowledge-medium/pr-preview/pr-1984/src/components/editModeKeepalive.js\":\"152ef6d464e262e8\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyDisplay/PropertyDisplayScope.js\":\"4ee212c87064c5ff\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"8d3676b19cf4cdda\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/RefPropertyEditor.js\":\"9b952db8bd4db09f\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/RefTargetTypePicker.js\":\"4848cd8e7ac62ed8\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/SelectPropertyEditor.js\":\"69362ab527975d0c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/TypesPropertyEditor.js\":\"586ba230e8a1f08f\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/defaults.js\":\"45997ac8f9e78030\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/kernelValuePresets.js\":\"2e3d307e34f7c55b\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/selectablePresets.js\":\"4d178d18d0798501\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/typesPropertyUi.js\":\"8df92a9cafbcc15c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/AddPropertyForm.js\":\"0a9ff969e1023432\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/PropertyPicker.js\":\"df1744380e1596f7\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/PropertyRow.js\":\"5d6003965fce1e6a\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/Rows.js\":\"615769d7266b075c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/actions.js\":\"1882b67021454c79\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/declarationOnly.js\":\"b79b4376f77f9ca1\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/layout.js\":\"e3c832ad20cd57ea\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/model.js\":\"9999863205c4cf70\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/shapeUi.js\":\"1e0691a97cc1bb7c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/shapes.js\":\"2b1581911df50661\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/usePropertyEditingActivation.js\":\"add6b97c08b210a4\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/visibility.js\":\"a1dbc6065817c583\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanelSections.js\":\"c8db3dddf5163f0f\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/BlockEmbed.js\":\"31757a1a08a4e107\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/BlockLink.js\":\"c9819eab6b4f5b6d\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/BlockRef.js\":\"d2bb2214f423b233\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/CompactReferenceLink.js\":\"5b80cfccae63fb98\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/ReferenceLink.js\":\"1da135ba8af65dce\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/cycleGuard.js\":\"5734dc312f12d05f\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/cycleGuardContext.js\":\"60fe9cd6ca8948a1\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/linkInteraction.js\":\"8e1f58d36d359dec\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/referenceLayout.js\":\"f295ad4f50c751b0\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/useBlockRefAncestors.js\":\"14a3288cb4552e17\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/BlockGutter.js\":\"7649c05468b6b983\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/BlockInfoDialog.js\":\"5889f92f22e6455b\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/BlockReadText.js\":\"c8749482c6c48d84\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/BlockTypeBlockRenderer.js\":\"cfbbb87ab20263b6\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/BulletHoverCard.js\":\"7c352b2c8563b8e3\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/CodeMirrorContentRenderer.js\":\"30d173df1debc1a7\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"91ac803c8c4e1dae\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/ColumnResizeHandles.js\":\"3046a82299a9da0e\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"db59f758f8a5dc7a\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/DefaultBlockRenderer.js\":\"0619331509a206e7\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/LayoutRenderer.js\":\"a71a240b6e381de5\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/MarkdownContentRenderer.js\":\"7b4217a4ed94c6fb\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/MissingDataRenderer.js\":\"4ffc825c175511a2\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/PanelRenderer.js\":\"59049c641ed06260\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/PropertySchemaBlockRenderer.js\":\"782baf47b9ffddf7\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/TopLevelRenderer.js\":\"09012e16ac46cc7b\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/blockGutterMode.js\":\"27ab4169ae70e372\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/blockTitleText.js\":\"1c273f4a048b393c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/layoutRootContext.js\":\"0933fe3cd29c7472\",\"/knowledge-medium/pr-preview/pr-1984/src/components/typeChip/TypeChip.js\":\"0b228d1710368c09\",\"/knowledge-medium/pr-preview/pr-1984/src/components/typeChip/chipStyle.js\":\"ef51bd78ad0d216d\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/anchored-floating.js\":\"9f37864a6011f0ab\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/button.js\":\"4da2c44cca8a992c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/card.js\":\"36f2420b38eab26d\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/checkbox.js\":\"72dd7f3c4c37646f\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/collapsible.js\":\"4d8707c2bd64fcbb\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/command.js\":\"b2d3b604643a3a67\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/context-menu.js\":\"47bae918169b6a0d\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/dialog.js\":\"1d1746694ac21a8f\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/dropdown-menu.js\":\"1b79992bd6ec152c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/floating-listbox.js\":\"e1a3e9faec1c4712\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/index.js\":\"2b668e774f26234c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/input.js\":\"acfb7361d8c58480\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/kbd.js\":\"7c039ce2afc1124c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/label.js\":\"7fcb1c9fb51a827a\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/textarea.js\":\"3c018e82547e07a8\",\"/knowledge-medium/pr-preview/pr-1984/src/components/useEditModeYieldKeepalive.js\":\"4fba6b29e380f16b\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/BootFallback.js\":\"87bb7b8d0d25347c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/FocusedRowLazyMount.js\":\"1fd67c492d535a2c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/LazyViewportMount.js\":\"c988515871ca77c9\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/LocalDbCorruptionFallback.js\":\"46a5a2a8757256b7\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/error.js\":\"82336839d7c7d490\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/lazyMountRegistry.js\":\"2fd6fd7591d47b98\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/suspense.js\":\"34d7449c1670871e\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/CreateWorkspaceDialog.js\":\"b6730f0049957fcc\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/PendingInvitations.js\":\"14ab0d0c24780bdb\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/SyncProgress.js\":\"c70bc138b4b9a68a\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/UnlockProgress.js\":\"3048455677195f94\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/WorkspaceKeyGate.js\":\"b57e4d48b00a80a4\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/WorkspaceSettingsDialog.js\":\"82cfb3e4c2735983\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/WorkspaceSwitcher.js\":\"f779101a2357b15d\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/WorkspaceSyncGate.js\":\"26d300bd036beb4d\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/ConversionFlow.js\":\"841463e1f3d2282d\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/ConversionFlowHost.js\":\"6e0c420571af19e7\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/EncryptionSection.js\":\"bb0273b9d3806e91\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/attachmentPrompts.js\":\"dbf0f886719923a5\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/bundleFolderPrompts.js\":\"5ba4a765a86fdc9c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/conversionFlowDeps.js\":\"1b7a31bc87bf87f0\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/conversionFlowStore.js\":\"848e87b16315c807\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/flowUi.js\":\"0ff1e297833b069c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/useConversionRun.js\":\"e1740468a8caa603\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/keyUi.js\":\"fbfcc80e8e8cf3b2\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/useCloseOnKeyLoss.js\":\"2d55805dab1ad2d1\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/useCloseOnServerE2ee.js\":\"94acca35e7e41587\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/workspaceUnlocked.js\":\"f3b3b70d0b204f25\",\"/knowledge-medium/pr-preview/pr-1984/src/context/backgroundSubtree.js\":\"3a0228f5a67e582d\",\"/knowledge-medium/pr-preview/pr-1984/src/context/block.js\":\"b98cc3ab68374994\",\"/knowledge-medium/pr-preview/pr-1984/src/context/layoutWsContext.js\":\"492c84fac35fe919\",\"/knowledge-medium/pr-preview/pr-1984/src/context/propertyDisplay.js\":\"db3cfb862ec9d75f\",\"/knowledge-medium/pr-preview/pr-1984/src/context/repo.js\":\"d15fed36fa7ff144\",\"/knowledge-medium/pr-preview/pr-1984/src/data/aliasClaim.js\":\"40775206231f4b90\",\"/knowledge-medium/pr-preview/pr-1984/src/data/aliasSeatNamespace.js\":\"2087f73c995a510a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/blockData.js\":\"47eb5b56e569e2cf\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/blockType.js\":\"f703b066852fa9a1\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/changeScope.js\":\"f251c7709520f15f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/codecs.js\":\"5463d2c0c19eee78\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/derivedData.js\":\"b6755900408e4b0f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/errors.js\":\"471fb807f5964b40\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/events.js\":\"3f875496ed7149a9\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/handle.js\":\"c266c4267436093a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/index.js\":\"af53854ca9bd318a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/mutator.js\":\"95d27cb2c775a90d\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/processor.js\":\"5ecead54cb5d944e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/propertySchema.js\":\"67211e1ec157f608\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/query.js\":\"ea4e1ce1bafb9b54\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/sameTxProcessor.js\":\"27a04ad5ab4c780b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/schema.js\":\"c266c4267436093a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/tx.js\":\"c266c4267436093a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/typedBlockQuery.js\":\"f747f89d4240ac58\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/user.js\":\"730b4dbd8543eae2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/valuePresetCore.js\":\"aac90e4248dd05aa\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/valuePresets.js\":\"93aee61860adebb6\",\"/knowledge-medium/pr-preview/pr-1984/src/data/attachmentCleanerIOVerb.js\":\"1957800dec5a968a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/block.js\":\"50a472b2cb0f8736\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockCache.js\":\"89043d32270f58d1\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockId.js\":\"1cb9a745ead73975\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockLiveness.js\":\"9505f2173f1810f8\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockMerge.js\":\"8e3a9fece460c5bf\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockSchema.js\":\"5486de7d93f163d2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockTypeLookup.js\":\"5f30b929f63c5813\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockTypes.js\":\"9b02b1e392689536\",\"/knowledge-medium/pr-preview/pr-1984/src/data/childrenView.js\":\"0fdc9389ce35647e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/clientContext.js\":\"e068a8bec1fee652\",\"/knowledge-medium/pr-preview/pr-1984/src/data/dbFileSiblings.js\":\"52df0ae663bc9c52\",\"/knowledge-medium/pr-preview/pr-1984/src/data/definitionSeeds.js\":\"4b0a91343ab21240\",\"/knowledge-medium/pr-preview/pr-1984/src/data/derivedIds.js\":\"cbbbda749881856c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/drawnSubtree.js\":\"0ddeaf45d8a51fda\",\"/knowledge-medium/pr-preview/pr-1984/src/data/facetBridge.js\":\"637827a5eb2684ae\",\"/knowledge-medium/pr-preview/pr-1984/src/data/facets.js\":\"dfa63a68761c53de\",\"/knowledge-medium/pr-preview/pr-1984/src/data/globalState.js\":\"98c121858438b49a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/aliasClaimRederiveProcessor.js\":\"18db66d159dd69f6\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/ancestorBatch.js\":\"4063aad9c34d0e59\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/blockTypeTypeifyProcessor.js\":\"6af7ad7624ef7b11\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/clientSchema.js\":\"a58177f547936508\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/commitPipeline.js\":\"5aee19d9e45d8f1f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/devAssertions.js\":\"301267aa468bf259\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/firstSync.js\":\"d57523f8a7a1d582\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/freshInitialLoad.js\":\"92fbec4012ca02f7\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/graphBackfillClaim.js\":\"288ad315bed44dad\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/handleStore.js\":\"c43bc1a7d9216b74\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/idleMarkerJobs.js\":\"b8575137824b8fc2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/initialDownload.js\":\"68d0532b414ff7a9\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/initializeClientDatabase.js\":\"d87a5dc4b503fb34\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/jsonCanonical.js\":\"50511c88f5507ac7\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/kernelInvalidation.js\":\"2a1ec5bf52fb3128\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/kernelProcessors.js\":\"5de4da9bfdfc6c52\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/kernelQueries.js\":\"c60a978c1907db04\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/mergeTypeMembershipProcessor.js\":\"29fe1c98d8b8e0e1\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/normalizeReferencesProcessor.js\":\"8824d5627a1955a3\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/poolInstrumentation.js\":\"19f9fe92c34d2bcc\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/processorRunner.js\":\"f6a9577875387941\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyCellBackfill.js\":\"6a38c0dabfb68f2c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyChildMint.js\":\"8149956c5cf7dc57\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyChildrenProcessor.js\":\"a1e7d5b28c926228\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyDefinitionChangeProcessor.js\":\"66c27aee47266e7e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyDefinitionSynthesis.js\":\"fb467daaed551576\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyKeyScan.js\":\"382be56324934fb3\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertySchemaResolution.js\":\"3e93aefd6156919c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyValueEdits.js\":\"984add3eaa1f6f24\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/raiseProtocol.js\":\"77923c17f7be0abc\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/readBatch.js\":\"bfa1e4d6e7d38491\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/readerCatchUp.js\":\"06b1fe425c01b5db\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/refProjection.js\":\"27f35f2e5878dedc\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/referenceTargetLookups.js\":\"3aa6e04265d9797f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/referenceTargetProcessor.js\":\"400f86f8e94fc6c6\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/replayMerge.js\":\"80b03c020c820fb5\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/sqlBinds.js\":\"1b2487117f4566f3\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"a0e69b50516d0ff9\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/arrivalProcessors.js\":\"021891adc74ddad6\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/invalidate.js\":\"c9ca35e4b3e09cd5\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/materialize.js\":\"f2da209f999707d8\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/observer.js\":\"4934b6b3632d3e83\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/reconcile.js\":\"7dbb959b93baab92\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/timingMetrics.js\":\"b0c29d8a7eca1b41\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/treeQueries.js\":\"e79e8c47841b29f2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/txEngine.js\":\"a4f86e4d2d4fc885\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/txSnapshots.js\":\"ce4ffa4938d8023f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/typedBlockQuery.js\":\"13ea34a2e5767e63\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/undoManager.js\":\"5ff2c32681fbe09b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/invalidation.js\":\"75f363a81407b889\",\"/knowledge-medium/pr-preview/pr-1984/src/data/kernelDataExtension.js\":\"d01c313291dbdb47\",\"/knowledge-medium/pr-preview/pr-1984/src/data/kernelPage.js\":\"c3afc08ae09fa5a0\",\"/knowledge-medium/pr-preview/pr-1984/src/data/kernelValuePresetCores.js\":\"720be36b73502bf6\",\"/knowledge-medium/pr-preview/pr-1984/src/data/localDbCorruptionSignal.js\":\"96f420e476bc06c9\",\"/knowledge-medium/pr-preview/pr-1984/src/data/localDbStorage.js\":\"943d5f2b9f244eab\",\"/knowledge-medium/pr-preview/pr-1984/src/data/localDbVfs.js\":\"a9d71dd3fa4f575c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/localSchema.js\":\"b8ef19771ad20ba9\",\"/knowledge-medium/pr-preview/pr-1984/src/data/maintenance.js\":\"7043f10431f5757f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/mergeProperties.js\":\"a7ac17326bcbc46a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/metricsConsoleHook.js\":\"2b39e89040190bf3\",\"/knowledge-medium/pr-preview/pr-1984/src/data/migrationsPage.js\":\"84c60d8c82c90d64\",\"/knowledge-medium/pr-preview/pr-1984/src/data/mutators.js\":\"775028522199bcb2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/orderKey.js\":\"6a625e49427ec268\",\"/knowledge-medium/pr-preview/pr-1984/src/data/orderKeyPlacement.js\":\"290c4486aaefbb1d\",\"/knowledge-medium/pr-preview/pr-1984/src/data/outlineSurface.js\":\"9a3dde114ee39bfb\",\"/knowledge-medium/pr-preview/pr-1984/src/data/pendingEditorContent.js\":\"f93ee28579aeda2e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/pendingUploadsSql.js\":\"1affa53236d2cf93\",\"/knowledge-medium/pr-preview/pr-1984/src/data/pluginStateExtensions.js\":\"50bc07ed982bd2a8\",\"/knowledge-medium/pr-preview/pr-1984/src/data/powerSyncLogger.js\":\"7c378aeff9dc2033\",\"/knowledge-medium/pr-preview/pr-1984/src/data/projectorRuntime.js\":\"964c9186f5f87516\",\"/knowledge-medium/pr-preview/pr-1984/src/data/properties.js\":\"f99c840d18c74ced\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertiesPage.js\":\"2ba4d1d085bf23c0\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyChildren.js\":\"75f7a8e82d2856f8\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyDefinitionFanout.js\":\"b48ca76b1dc7631d\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyDefinitionMetadata.js\":\"983c99e1c641ec2c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyDefinitionRegistry.js\":\"3546eb30915377c6\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyDisplayMode.js\":\"67e4adb939a7cf3a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyRowCreation.js\":\"5dabebd892f04900\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertySchemaCreation.js\":\"86b06aac4141a73a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertySeeds.js\":\"32bed240f5f872bb\",\"/knowledge-medium/pr-preview/pr-1984/src/data/recentsPage.js\":\"3caf08f1e63ae314\",\"/knowledge-medium/pr-preview/pr-1984/src/data/refTargetComparableProperty.js\":\"f64e1e2f88444845\",\"/knowledge-medium/pr-preview/pr-1984/src/data/referenceBlock.js\":\"0ab572babe78aba7\",\"/knowledge-medium/pr-preview/pr-1984/src/data/rejectedUploads.js\":\"6d5e9b29f1241a91\",\"/knowledge-medium/pr-preview/pr-1984/src/data/releasePowerSyncConnection.js\":\"c145feb69ab6f465\",\"/knowledge-medium/pr-preview/pr-1984/src/data/repo.js\":\"80ba6c859bc92a46\",\"/knowledge-medium/pr-preview/pr-1984/src/data/repoProvider.js\":\"ca4827befbbcec7c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/rowProperty.js\":\"1fe18780994e334c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/searchFilter.js\":\"0a5453c10eddf7f7\",\"/knowledge-medium/pr-preview/pr-1984/src/data/seedIdentityLedger.js\":\"ef8621a645f011d3\",\"/knowledge-medium/pr-preview/pr-1984/src/data/stateBlocks.js\":\"edb0abe1d92e989c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/structuralEditPolicy.js\":\"787a6e0522f3388b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/structuralInsert.js\":\"b4249ad3e7027eaa\",\"/knowledge-medium/pr-preview/pr-1984/src/data/subtreeDelete.js\":\"f27eb2c91e91e367\",\"/knowledge-medium/pr-preview/pr-1984/src/data/syncStreamLock.js\":\"d1714902f5ae45d8\",\"/knowledge-medium/pr-preview/pr-1984/src/data/syncedTableSqlRecognizer.js\":\"97a85beebc6737aa\",\"/knowledge-medium/pr-preview/pr-1984/src/data/syncedTableWriteGuard.js\":\"0e1c9ee086dba0cb\",\"/knowledge-medium/pr-preview/pr-1984/src/data/targets.js\":\"6690ab73a6c8c5d5\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeColors.js\":\"c3b43186ee56b12d\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeDefinitionMetadata.js\":\"0b91d7a19843ba6e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeDefinitionRegistry.js\":\"fe7fa09fb8a5d8ef\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeExtraction.js\":\"f0f98a1683d0adc3\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeInitialValues.js\":\"1c2614cd2c4cd921\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typePropertyGroups.js\":\"3b67a7f9ae5d47e8\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeSeeds.js\":\"eda5dbc9f9201f0b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeTagger.js\":\"c9c67e5e95906017\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typedRecords.js\":\"feed164a66b59271\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typesPage.js\":\"8b26562e30a8de6b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/userPrefs.js\":\"6a5c9c78f79b0d67\",\"/knowledge-medium/pr-preview/pr-1984/src/data/userSchemasService.js\":\"ce88fc94e3d49dd2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/userTypesService.js\":\"be2ace6d11db9dcd\",\"/knowledge-medium/pr-preview/pr-1984/src/data/valuePresetRegistry.js\":\"2dc644f9df845b82\",\"/knowledge-medium/pr-preview/pr-1984/src/data/visibleChildren.js\":\"5fcefc3e232d5963\",\"/knowledge-medium/pr-preview/pr-1984/src/data/workspaceConversion.js\":\"7a790a9161e0082f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/workspaceFirstSync.js\":\"74d32b10eccf3c4f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/workspaceIdNamespace.js\":\"057b093e884a6052\",\"/knowledge-medium/pr-preview/pr-1984/src/data/workspaceSchema.js\":\"386beb1b7b51f4bc\",\"/knowledge-medium/pr-preview/pr-1984/src/data/workspaces.js\":\"c235a11671d7162e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/writeAheadLog.js\":\"c9edc724f5ec986a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/BlockPasteShellDecorator.js\":\"0de3bc29bbbd5df7\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/atTrigger.js\":\"6ca13e16f8ebd51f\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/autocomplete.js\":\"420a7df0a0a73fad\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/codeMirrorExtensions.js\":\"93a39b8672e79213\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/contentFlush.js\":\"afc51368d6c4679f\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/defaultInteractions.js\":\"17fb410b755783f0\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/editSettleSignal.js\":\"88561eaefaf0b0e5\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/insertImage.js\":\"1328b3d34eb5a7af\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/referenceCompletionRange.js\":\"e1973215176aee0a\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/referenceTargetTypes.js\":\"605dc4dd478bfdda\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/syntaxContext.js\":\"4617735c71de90de\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/triggerMatch.js\":\"803ef0cd1f34022a\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/AppRuntimeProvider.js\":\"330bdee04d062d69\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/BlockFocusShellDecorator.js\":\"3cd95e482d018313\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/ExtensionRenderBoundary.js\":\"ceead73e5819205d\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/PanelContentRecovery.js\":\"393ed0d3607f7709\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/apiCatalog.js\":\"75e9e8eadc1f91c7\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/appRuntimeController.js\":\"1bbda390ec15ac0c\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/approveExtensionHere.js\":\"bec008fe143ababe\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/armedCutAppMount.js\":\"263fed0878a90fde\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/batchableKeyedStore.js\":\"625f575b683bf8e0\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/blockInteraction.js\":\"b31db75b32afaff0\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/blockSelectionAction.js\":\"b70d35c8691213c9\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/buildApprovalRecord.js\":\"581241f8ad3d8bfd\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/compileExtensionModule.js\":\"4a96ec25529af422\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/compiledModuleCache.js\":\"4aed05b4ebcbfe61\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/confirmExtensionApproval.js\":\"2e59c611af1ed447\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/continuousGestures.js\":\"397fab3e0fdb113f\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/core.js\":\"65aacde8f47bc8be\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/defaultRenderers.js\":\"89f5b7ae710d0d4d\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/definitionFanoutAppMount.js\":\"8beeb1f23c0544ca\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/dialogAppMount.js\":\"2cd97d1542f17815\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/dynamicExtensionSeeds.js\":\"1b53c69d20d0cb2a\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/dynamicExtensions.js\":\"2ddd8a7568a04d82\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/exampleExtensions.js\":\"d3f6a3fa745becf3\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionApprovalStatus.js\":\"905e69ed0610419b\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionImportPolicy.js\":\"9f81e68a30ed5603\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionLoadErrorToast.js\":\"42bbc44061096032\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionLoadErrors.js\":\"791da6bd877d53b3\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionLookup.js\":\"b55823f4e7f23627\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionToggles.js\":\"b19a2856f0cc61d5\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionUtilitiesCss.js\":\"581f0c6cad149a01\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/kernelPageDeletionGuard.js\":\"ad4626bbd100701b\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/liveRuntime.js\":\"c2d25edd6d25359e\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/normalizeExtensionSource.js\":\"f707787b3e0ad46e\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/openExtensionsSettings.js\":\"20b9717c07e5006c\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/overridesCache.js\":\"bdd98c564fd7f88b\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/pluginIds.js\":\"75e6a4ff2f2fbbe0\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/processorRejectionToast.js\":\"74db491603bf3d3e\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/runtimeActions.js\":\"bba9944e93ae0b53\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/runtimeContext.js\":\"859ba7ece73ee72c\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/staticAppExtensions.js\":\"921360f926cc6b50\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/staticDataExtensions.js\":\"e78de366dadfc29c\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/toastAppMount.js\":\"f5abfbd0f1721843\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/transpileExtension.js\":\"b35c218d0f8b5470\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/useOverrides.js\":\"8bffd45e89bfbc19\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/useShortcutSurfaceActivations.js\":\"7684b21f4101bacb\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/discoverToggleTree.js\":\"f30891ed92125c82\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/facet.js\":\"9599ee8d0cc143bb\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/resolveAppRuntime.js\":\"0c128e599b490f73\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/runtimeEvents.js\":\"7648cdadd980d7da\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/togglable.js\":\"6f0e95fc64ffc48d\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/variantFacet.js\":\"55367fe40a5da7cd\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/verbFacet.js\":\"0c4ab9a4d3c8488c\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/block.js\":\"ae6f341052b43ba6\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/focusedChild.js\":\"5518962fd6854b9f\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/propertySchemas.js\":\"806e27f048e2be92\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/typeRegistry.js\":\"12ccf405295edc80\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useAncestorCrumbs.js\":\"b2a9a7cbde1d43d7\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useAutocompleteListbox.js\":\"ac67dcbc1811b949\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useDebouncedSearch.js\":\"d525d9c4badbd50c\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useDebouncedValue.js\":\"57215d528458f137\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useFacetValue.js\":\"a76c8f47e070d0c7\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useIsFocalRender.js\":\"882d6f2851fccd22\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useIsReadOnly.js\":\"6b2b632f085a9ac8\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useMaterializeBacklog.js\":\"1a0c10cbd64c2fce\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useMinuteClock.js\":\"12e934c83430bcd4\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/usePanelLayoutProjection.js\":\"49af944282a000f2\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/usePendingInvitations.js\":\"06c617e0f041346f\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useRendererRegistry.js\":\"59acb3ca465e20fd\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useRetainedFieldRows.js\":\"7559576d783256d5\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useWorkspaces.js\":\"255d775e2ec6d887\",\"/knowledge-medium/pr-preview/pr-1984/src/lib/utils.js\":\"47e4803cacebdb36\",\"/knowledge-medium/pr-preview/pr-1984/src/main.js\":\"81ff2af7287b8053\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/MarkdownImage.js\":\"cb5a3caf6a56638e\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/blockSeparators.js\":\"f02ed13efef310ba\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/context.js\":\"e9a43f34da78f5ed\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/defaultMarkdownExtension.js\":\"5d12b5a5aa443dc2\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/extensions.js\":\"85f96fd79f047713\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/renderMarkdownHtml.js\":\"cccc8a10bcc1c4d7\",\"/knowledge-medium/pr-preview/pr-1984/src/minimal-editor.js\":\"ab6f42c3a35fef85\",\"/knowledge-medium/pr-preview/pr-1984/src/paste/armedCut.js\":\"0d9ca546f59ac7f7\",\"/knowledge-medium/pr-preview/pr-1984/src/paste/captureMediaVerb.js\":\"b3898650099f5373\",\"/knowledge-medium/pr-preview/pr-1984/src/paste/clipboard.js\":\"a4d1bc9cd50f49b1\",\"/knowledge-medium/pr-preview/pr-1984/src/paste/decision.js\":\"1b07ec73c7117f4b\",\"/knowledge-medium/pr-preview/pr-1984/src/paste/operations.js\":\"5c23764f4bfb91fd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/account-header/AccountHeaderItem.js\":\"de2382b81f21d1a8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/account-header/index.js\":\"036aa75fdb57f70a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"393dc688be9b2853\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/askAgent.js\":\"ca8d4e84c8ba8f1e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/askedStore.js\":\"fce3b7313bd75b97\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"ec7613d23b9ea709\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/chipState.js\":\"6655d0c669d21346\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/dataExtension.js\":\"8da3f229671480cb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/index.js\":\"3602986452f62a1d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"0750c5907e2b74f2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/retryAgent.js\":\"248311ff4f0f7bc3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/schema.js\":\"8145412cd708b901\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/AgentTokensDialog.js\":\"2c329eb2723443fe\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/BridgePairingDialog.js\":\"184e8c6704319c72\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/addMedia.js\":\"34c18c3328709cbe\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/backlinks.js\":\"0b29b525c0a5d942\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/block.js\":\"ba7545c59b989536\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/context.js\":\"f2215c777ffbad57\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/displayIds.js\":\"ac3813ce0a63cf3e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/index.js\":\"bbec6e4abba0f9ac\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/outline.js\":\"733e852ed466cf95\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/properties.js\":\"ca1d1873bfbaecb2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/refs.js\":\"f6a798ff53c15aa3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"b3ee29d4a5d86043\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/search.js\":\"e1ef70a52031ff0c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/shared.js\":\"24570bc8483d44d7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"5f5bc20df263dbae\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/text.js\":\"88e7e426d5ae5759\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentWrites.js\":\"3784569b0c586690\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/authoringCatalog.js\":\"8bc809983c608fd1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/blockRefTargets.js\":\"25126504e776376c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/bridge.js\":\"ec69ea11a8a7da33\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/bridgeLoop.js\":\"5c94ed95c4da96c9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/changeHistory.js\":\"bd9b5d66eed027cb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/commands.js\":\"1ade3c891a37cb56\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/commentsCommands.js\":\"23d03a09d6e268a3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/dataExtension.js\":\"809a424507fc3888\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/dataModelGuide.js\":\"db41994a2b5f7dd4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/dayPropertyInputs.js\":\"e7643308c3b5d218\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/describeRuntime.js\":\"1b9b8a0f568474c5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/extensionLint.js\":\"fd7714a78a3800a5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/grainAudit.js\":\"d8213afb7016fd64\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/healthCommand.js\":\"7e4633a2727ce281\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/index.js\":\"5a6de78f055a4f0c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/presetIdentity.js\":\"c8e839df3a2d4648\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"329444607aff8ef2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/readMedia.js\":\"35dc06e045d850f4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/schema.js\":\"fbb82ed7bb104478\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/serialization.js\":\"9b841799ec82569d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/targets.js\":\"8029b64ce4f32494\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/tokens.js\":\"82148fbfcdd31587\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/watchEvents.js\":\"efde526bc4223bff\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/workspaceGuard.js\":\"35dce84aa6447496\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/writeCommands.js\":\"22789f7178f1fbe7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/AliasCollisionToast.js\":\"d06c9e5a697f16cf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/DuplicateNameBanner.js\":\"fe12aa0448f60cdb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/collisionMerge.js\":\"0237facb61570029\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/dataExtension.js\":\"cef74ec02a7b33bc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/index.js\":\"ee2a03dc1977df16\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/mergeCollisionAction.js\":\"4e0bc7bdf0dceebf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/pageStyling.js\":\"be520321be12c535\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/rejectionToast.js\":\"83799c7b8bf3af4e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/syncProcessor.js\":\"108734c27f30d3a5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/actions.js\":\"987a39f0bc542951\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/addComment.js\":\"fe95395d7af77179\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/anchor.js\":\"7957879b8653deb6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/anchorState.js\":\"cd9d098a7d739ecd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/commentCard.js\":\"b23c6bce1d981b09\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/commentLinks.js\":\"812e1db49ff20386\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/commentMoveActions.js\":\"18588d178fee7193\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/commentTargetPicker.js\":\"99509025d1964841\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/confirmThreadDeletion.js\":\"8491efab86dcdd5f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/container.js\":\"3689f9486d10726a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/dataExtension.js\":\"76cd6be67f541309\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/deleteComment.js\":\"a7afe28d1592c8c2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/highlights.js\":\"31c7f2a31f475b6d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/index.js\":\"b44456683bb794a2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/linkedCommentsPill.js\":\"51e80cd8c2ec3e57\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/margin.js\":\"adb688471ce0f633\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/marginAnchorLinks.js\":\"c06bdc7e16c5e68d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/marginSchema.js\":\"f3075f3510cf0b42\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/newComment.js\":\"c31c53cee8549d58\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/placement.js\":\"214a5f2ab0939697\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/queries.js\":\"1b4ba8d13b4e2e4e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/quotePosition.js\":\"a8d504a0e410fdf5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/quotedIn.js\":\"54ba5708a775ca74\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/quotedRange.js\":\"b374d3af1575a762\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/rangeRefs.js\":\"f8055dbdb331817d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/readHighlights.js\":\"c19e0e59ce23c319\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/readSelection.js\":\"a43d877ffc55f978\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/readSelectionUi.js\":\"a8321242fbccf31e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/reanchor.js\":\"ece2060222aa8a31\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/schema.js\":\"ddaaef02224670e9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/scope.js\":\"1ca1493696c55fb4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/scopeThreads.js\":\"ca60b5adefde4e39\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/splitRetarget.js\":\"6ef819c5b84e86b6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/suggestionCard.js\":\"3d47cc9b7cf49fdf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/suggestions.js\":\"cd3c04daf517ecab\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/summaries.js\":\"9537e9dc4e0b3a36\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/summaryBatch.js\":\"3d6fdc0e914dc1ad\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/surface.js\":\"6204ae7ec663fe6a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/threadNavigation.js\":\"9f9b21992d8d81fb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/threads.js\":\"7a2de2f4ca7c3b3a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/ui.js\":\"817ef9de0085a674\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/uiStore.js\":\"7870f0e07ceb261c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/app-intents/appIntents.js\":\"fee320d28f3bf347\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/app-intents/confirmSharedContent.js\":\"cbcef8c118178300\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/app-intents/index.js\":\"667634638ed33e9f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/app-update-prompt/index.js\":\"c252c70b716b0efe\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/app-update-prompt/status.js\":\"55471439577fdf9e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"8ff9e8b04e0c60c4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/MediaBlockRenderer.js\":\"3835203ffa83088c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/MediaDownLaneReplicator.js\":\"85e9c73aab2d00d6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/MediaUploadReconciler.js\":\"72b798c15ac479de\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/assetDownLane.js\":\"5a5bab35738fd8c2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/assetResolver.js\":\"aae9ec87298594ad\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/assetUpload.js\":\"c93961abd1023c5e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/attachmentCleanerIO.js\":\"6bdeba25cabd8d86\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/supabaseAuditIO.js\":\"626f67ee61ce35a1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/blobStore.js\":\"f64f0766be9f1152\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/browserMedia.js\":\"23496db7cb607c2e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/byteStore.js\":\"3da0df128b2aeb1d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/cleanerIO.js\":\"d8aa88c494e574d6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/cleanupAttachments.js\":\"e8a4cf2176b37ae7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/dataExtension.js\":\"4f6ee2be3c536e17\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/downLane.js\":\"2bda79fb986f4777\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/index.js\":\"a3ef6ac3d2107ba6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/insertImageContribution.js\":\"9b628ca6957a68e4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/laneArming.js\":\"390e0cfb9b32581e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/laneLock.js\":\"2f0bf2d598878237\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/mediaBlock.js\":\"b38a239466902f63\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/mediaCapture.js\":\"341a6143d130f6e9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/mediaLanes.js\":\"d0ab6b0b29b8b5a2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/mediaViewers.js\":\"7999469c9bd9dca4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/mediaViewersFacet.js\":\"13a746b3b64f2c1d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/pasteCapture.js\":\"48fdf095611b78bf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/resolver.js\":\"7e92f8dc20ef3b76\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/retryUploadsAction.js\":\"a4688c310dd534f9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/storagePaths.js\":\"ba6cf50d156c415e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/uploadDrain.js\":\"73ed2bb7a7e8e0bf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/uploadLaneStatus.js\":\"67bda29690dd1b33\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/uploadReconcile.js\":\"04e3d86a549df399\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/uploadRecovery.js\":\"1482c7bcbd326076\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/uploadStore.js\":\"ce45a0a45174282c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/useAssetObjectUrl.js\":\"59a0b4c620dc6394\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"64b5ad7e67195f4c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks-view/BacklinksViewSection.js\":\"0d8c18866414c1c7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks-view/facet.js\":\"61966ee8524f3425\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks-view/index.js\":\"59c6aa87ae4c96f2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks-view/prop.js\":\"a60dfa561c8cc114\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/BacklinkFilters.js\":\"a3627f12bab00cd6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"08483ff8ae3058db\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/BlockEntry.js\":\"991c3c8a2070ec36\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/LinkedReferences.js\":\"3df28af03e16e35c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"131bfd277bdbc6ee\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/dailyNoteDefaults.js\":\"9793d9832d8412ca\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/dataExtension.js\":\"e67fdaade9bbbce4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/edgeExclusions.js\":\"7b95586eebb295c4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/filterProperty.js\":\"acb8fb6d8cf57629\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/index.js\":\"aa80ba077532ef2b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"daca9998a32dcc1b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/applies.js\":\"c3ce4e9dd1b8d11a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/countQuery.js\":\"557f3bd63332728c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/expansionStore.js\":\"d860a7fea13a947d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/index.js\":\"4aac2002a16fe22e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"10ec40af92dbdf04\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/presentationInvalidation.js\":\"22c0a7ae56d0061b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/propertyEditorOverride.js\":\"c003372832818154\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/propertyFilter.js\":\"a7a71257034cd7ce\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/query.js\":\"0c247188059dd1e5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/resolveFilter.js\":\"fd329417245b16d0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/sourceBatch.js\":\"339ae89204ae8851\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/sources.js\":\"0c6003657d817acb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/useBacklinks.js\":\"20bf979fc13f9510\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"835a57a5e86a07c9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/birthday/BirthdayCelebration.js\":\"34cf3e83e45cfe1e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/birthday/BirthdayOverlay.js\":\"4d025a17a9b43382\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/birthday/gate.js\":\"ac77ddbdc4b50c8c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/birthday/index.js\":\"5a79d5762e20bcce\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/birthday/wolfTheme.js\":\"d1c7e782ebc3e088\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-drag/BlockDragLayer.js\":\"b488ab2090a7cde3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-drag/dragController.js\":\"a692ed15e287130c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-drag/dropTarget.js\":\"9b64f9831820664a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-drag/index.js\":\"544b5cf3c6d14013\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-drag/projection.js\":\"c0cb0b1b63efa0fc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-info/BlockMetaCard.js\":\"35bdc40ea847997e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-info/index.js\":\"a95f381aef36e7ab\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/AddTagDialog.js\":\"c649918a6228ef43\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"7e3817d860d156e6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/TagNameIssueHint.js\":\"07518635791ba1e4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/addTagAction.js\":\"bee0d70b1377b7de\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/appendTag.js\":\"ec6dd87fac53a89d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/config.js\":\"e0940b3b3e3a4247\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/dataExtension.js\":\"140d100ea0a374fb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/index.js\":\"008c77b6cc2c5bdf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/propertyEditorOverride.js\":\"d4d90af7adadef45\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/BreadcrumbList.js\":\"ee5485bee4b44e4e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"455da943642a1c57\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/Breadcrumbs.js\":\"250795dac5177764\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"91c2d003956b4661\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"aad150b8c388f6e3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/index.js\":\"091be49ffdc9a9e4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"2d7c1f943068e47e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/CharacterCountItem.js\":\"90cdb5348778d4f3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/ProfilePropertyEditor.js\":\"a0d314b95ff97a1c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/actions.js\":\"5c072ab4746a29fe\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/blockType.js\":\"c09f8536fac3f18f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/charCount.js\":\"d549ae02c9ff8366\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/dataExtension.js\":\"22f763d2adca9fe6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/index.js\":\"388c57c40b1f1181\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/profiles.js\":\"ac26ceb06a735177\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/properties.js\":\"9f2bce8f716497d3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/subtree.js\":\"3235eb35b6e8b4d0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/textCounts.js\":\"6538c10e52bf6e09\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/colemak-keybindings/index.js\":\"f4dbdd593703edce\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/CommandPalette.js\":\"1d7357b8e2abbb13\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/HeaderItem.js\":\"5ec6225613c3808a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/context.js\":\"f7af16bc86d4da5e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/index.js\":\"9703ac505236f7a4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/selection.js\":\"055fdc3ff8886b61\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/toggleStore.js\":\"7723ab05bdaa0b1f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/useCommandPaletteActions.js\":\"dc249478dfa1c69c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/ContributorBadges.js\":\"def67ebad19f73f4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/ProfilePicture.js\":\"22b3f88e31e63ad0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/author.js\":\"c45a7d3272e73507\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/codeMirrorExtensions.js\":\"f81034e279f285d4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/dataExtension.js\":\"3202d5412a1edd46\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/index.js\":\"cb5ae7b58fbff17b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/mentionAutocomplete.js\":\"1777c6cf7179773d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/processor.js\":\"2ac766ff3ab1f23a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/profiles.js\":\"b6222b784d59a788\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/queries.js\":\"6bbf126eb92804e4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/schema.js\":\"cef491c6e056d849\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/useCommentAuthor.js\":\"28471251461b78db\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"262ccd15c3e0a099\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/cursor-follows-scroll/followOrigin.js\":\"521fce3fd98de97e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/cursor-follows-scroll/index.js\":\"a2f85c5eff1b5ac6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"3392b0fcd68887d9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"d4db93226907f6e2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/CalendarGrid.js\":\"1080ef91c8ee67a0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DailyNotePicker.js\":\"cf86630485403d8d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"b95468bc1d81e584\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DateNavDecorator.js\":\"6afe0febe1480cec\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DateScrubOverlay.js\":\"6b14fc217f7965ad\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DayPropertyControl.js\":\"ed19808315052e93\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DayValueReferenceControl.js\":\"72113bef78b50ea9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/HeaderItem.js\":\"e93898847dd8c0dc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/ReschedulePicker.js\":\"70ea7de274ce210d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/SpreadDatesDialog.js\":\"f314108daf167dbd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/actions.js\":\"35ae18e908367595\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/blockDateAdapter.js\":\"5999afebfe9b1d2a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/calendar.js\":\"c0abb209d633e12b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dailyNotes.js\":\"2b1f8eb861a34d91\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dataExtension.js\":\"3c1bc1c365327f8f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dateScrubActions.js\":\"0879e6df05bdd44d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dateScrubGesture.js\":\"febd63630d6c77f4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dateScrubGestureActions.js\":\"10f29c1d24fafb58\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dateScrubRecognizer.js\":\"8738d1597e909868\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dayProperty.js\":\"8f4b9c001735f24c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"63b6430b52fc0c04\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/deletionGuard.js\":\"f52c260c393504f7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dueQuery.js\":\"317eacf68896423d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/index.js\":\"36dde79112f02149\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/landing.js\":\"737ae06f2c126f56\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/localSchema.js\":\"adcf934740d18f68\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/referenceDateAdapter.js\":\"8fc51b2cc1a383b6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/rescheduleAction.js\":\"0f4230f460d2ab78\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/schema.js\":\"8f988ad7cd3bd435\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/spreadBlockDates.js\":\"390277331710e9f0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/spreadDatesAction.js\":\"91798bcb1ea7b9de\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/today.js\":\"af229f0040532242\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"07b1731c15755e2d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"7008ce55dd9e8276\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/audit.js\":\"fd69355d5505315a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/auditAction.js\":\"35bfb0feef58cd8f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/auditRanges.js\":\"1d89822921343c4d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/diagnosticsSource.js\":\"553b2e3eba037929\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/divergenceScan.js\":\"c8f386a768ebb3a0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/index.js\":\"0e8fa67c0592ac1a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/propertyChildrenChecks.js\":\"9052d3b71b145bac\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/referencesMirror.js\":\"3326febd44865ba7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/rowJson.js\":\"64b31b723564f563\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/schedule.js\":\"aef5e0501d557b6f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/store.js\":\"60a1506ab1772ec4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-maintenance/action.js\":\"635792f581365b1d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-maintenance/index.js\":\"f47223a0295a15ae\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-maintenance/plugin.js\":\"aed1e26f4258421e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"b322c63a0a28102c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/actions.js\":\"e88bccc9f7315ff7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/changeMarker.js\":\"c819f1f1e447cc92\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/diagnostics.js\":\"4cd42b7bb75812b3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/fileSystemAccess.js\":\"9e00027514ee5c0b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/filenames.js\":\"4b63876358d839c5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/index.js\":\"1d5c0e9cb595941c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/mirror.js\":\"eb66ed30c45b71ed\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/runLock.js\":\"ba49709028d96528\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/runtimeHealth.js\":\"ff5b156dce20fc77\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/schedule.js\":\"5f05ed90a9a77631\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/store.js\":\"e0769ae5680ae0f6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/default-themes/index.js\":\"38c224c01451c3e5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/default-themes/themes.js\":\"25842a84918f0b51\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/diagnostics/facet.js\":\"f4ba45a70c9f744c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/diagnostics/useDiagnostics.js\":\"f6b12940eb9c0725\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extension-prompts/dismissals.js\":\"112a3fb1f0cc353a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extension-prompts/index.js\":\"aa1f88bc596c626c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extension-prompts/status.js\":\"ff375c7198945dd3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extension-prompts/store.js\":\"d4e40783a165eb3b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"22c848fea574b1bf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/ExtensionsSettings.js\":\"986bd811b1ef070f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/actions.js\":\"6a2fb7aa5cae8f7f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/config.js\":\"47d3c1abe3d97c1a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/dataExtension.js\":\"f43d0f543355f888\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/effect.js\":\"d5b5e4dffd62db86\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/index.js\":\"47f5e9893047a524\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/propertyEditorOverride.js\":\"5d4995834e0dfe32\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/useToggleTree.js\":\"dbd29e98a9c5b566\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extract-type/ExtractTypeDialog.js\":\"022b916b924333c5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"ee813aa45eabdf24\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extract-type/PropertyShapePicker.js\":\"7f5fbe149d6df6cb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extract-type/action.js\":\"89fe59511238bbed\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extract-type/index.js\":\"1ce67c0381da516e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/FindReplaceDialog.js\":\"dfd02bb1c58ff2f8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/HeaderItem.js\":\"f045c546428fab0e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/dataExtension.js\":\"badf1cc369558975\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/index.js\":\"754519836fad2817\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/search.js\":\"1a4f2f5930e02ba5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/toggleStore.js\":\"5b6b7eada2a9c193\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/LocationPropertyEditor.js\":\"a67706ba15325489\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/MapView.js\":\"77d74c29caf6d137\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/blockTypes.js\":\"210a951ccd1500ab\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/codeMirrorExtensions.js\":\"5902c93d0bc1a218\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/createOrFindPlace.js\":\"809353bd8dd234a4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/currentLocation.js\":\"26e9c29ce68f0c6e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/dataExtension.js\":\"089a4301102b234c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/geoContentDecorator.js\":\"1dc9d095fb5c1d39\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/googlePlacesClient.js\":\"547403bf6e7435ff\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/index.js\":\"664d79bf112ea839\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/locationsPage.js\":\"93b9ef6adb004595\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/mapViewport.js\":\"767782389202ad97\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/pickCurrentLocation.js\":\"1cab6c6d9ba067b2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/placeAutocomplete.js\":\"1f0109ae6a3850be\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/placeNameCollision.js\":\"81afa5c546582f62\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/properties.js\":\"8d772573033e0527\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/propertyEditorOverrides.js\":\"6be12897d40d1931\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/query.js\":\"e0874b75a1c8450d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/usePlaceSearch.js\":\"2969053635657582\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"e310419e47616939\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"256823a6fceda43e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"18b197997eab067f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/config.js\":\"49196a200ae13711\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/dataExtension.js\":\"d06c18c54d0b83ae\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/facet.js\":\"a2dc6d1d85a49cdd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/grouping.js\":\"46e9fa12327eaf78\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/index.js\":\"e1f1153657a41d69\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"dac82bdab5ea5b25\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/query.js\":\"3244147a2ca90073\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/resolveConfig.js\":\"7aca625f988356ce\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"cc3598db01a60b3c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"8d7502bd8732fd1f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/HtmlDocumentContent.js\":\"d741efe60429cc05\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/HtmlFrame.js\":\"e817ccf3dae61d76\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/actions.js\":\"11de688ded33133b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/blockType.js\":\"ad2f9dbc8fa0d9e8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/confirmRunScripts.js\":\"7fef1f74e743c68c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/dataExtension.js\":\"a15c164275c638d2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/frameAnnotations.js\":\"66c51d7c7f30fed8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/frameDocument.js\":\"d6cebf64721bfed8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/frameTheme.js\":\"881bf74f671f2692\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/index.js\":\"70c0c889950456fc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/scriptConsent.js\":\"a766e89cc5b3f13d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/sourceMap.js\":\"832b5b722b3f7c1f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/useDocumentScripts.js\":\"536aed838576b1c6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/index.js\":\"8a8aca00f297b70b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/record.js\":\"5890dceb6ab2c7cf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/recordStore.js\":\"ad04bd55449cd4ba\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/responsiveness.js\":\"95adefc396fc9a83\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/schedule.js\":\"f4a397631a42393b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/sessionContext.js\":\"012720bca9c22905\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"affee51109016e19\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"5e2a5a193fa8ae25\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/actions.js\":\"279e3c0bbc123b70\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/config.js\":\"278a5687e8709def\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/dataExtension.js\":\"84f06cfd7200a88a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/effect.js\":\"b5bdc946b68e7020\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/index.js\":\"e9a0c1277d7432c9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/keyCapture.js\":\"fa251c23a8c145e7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/overrideStore.js\":\"c0ed2a00b4d26314\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"62d65b7fbc83b5da\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/HeaderItem.js\":\"03c5a4d20ffb6b46\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/LeftSidebar.js\":\"70b5c0598b7492a4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/actions.js\":\"fd552db730091964\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/facet.js\":\"6824f82dfad944e0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/index.js\":\"4cb3c4059ce8fef0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/shortcuts.js\":\"af3f249c6e727d46\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/toggleStore.js\":\"4a18017c0610b98b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/merge-blocks/MergePicker.js\":\"dc8633b9ac7c79a5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/merge-blocks/index.js\":\"6323232e1dac6fe6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/merge-blocks/mergeAction.js\":\"7cd9d96a1e452912\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/merge-blocks/strategy.js\":\"276dcb8a2b461185\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-bottom-nav/Button.js\":\"e97efa0f68e312e5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"9c6134102a47b4da\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-bottom-nav/defaultItems.js\":\"b42e78a75443f72b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-bottom-nav/facet.js\":\"b15c1f33e92ac034\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-bottom-nav/index.js\":\"d5a6df76480ff422\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"f0716a1ba9a93ae9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-keyboard-toolbar/actions.js\":\"7448a8091dbe221e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"c866a92e351e343f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-keyboard-toolbar/facet.js\":\"0c6c2e3ced4485fb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-keyboard-toolbar/index.js\":\"10a9d34ac1fd6d51\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/MoveDestinationPicker.js\":\"8327fa2395edf560\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/blockSubtreeMembership.js\":\"5dff40f873ed5cec\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/contextMenuItem.js\":\"2782d06e2c42cd68\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/index.js\":\"c9f64a386913983e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/moveAction.js\":\"8d1c08f5fa61fe81\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/moveBlocks.js\":\"9f4fdbfb9a12acaf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/selectionAfterMove.js\":\"0c4ebc17f3994af3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/TutorialBanner.js\":\"9e54d8d0e632147b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/action.js\":\"19412cde9c9b6ae1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/bannerDismissal.js\":\"020ef8e212201473\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/documents/cheatSheet.js\":\"0ea44b0c89ce04f9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/index.js\":\"e2139bf6fbf4301a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/keys.js\":\"30326a79c95ff4f9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/landing.js\":\"b6243bfad5ef0d4e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/outline.js\":\"75e5fe592b29598b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/seed.js\":\"1424dfeed0c50a3d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/PerfTrendDialog.js\":\"feff8e5b44aa09e3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/analyze.js\":\"a70b3ebed142190a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/diagnosticsSource.js\":\"c4e3e2efae9827ac\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/index.js\":\"4643fbcc4cec9603\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/load.js\":\"04b858e80e111116\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/monitorRun.js\":\"6740bde74eb36791\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/schedule.js\":\"a73b727efb039e65\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/series.js\":\"854258613e4a1209\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/store.js\":\"82293bc6e81fddc4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/trendAction.js\":\"51dce46cf0d9bd18\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/verdict.js\":\"e47f093197188336\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/plain-outliner/clickToEditAction.js\":\"4f1bc9d68a1501a6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/plain-outliner/index.js\":\"2b4ab721ec5d5f87\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/plain-outliner/interactions.js\":\"d89713a257e042e2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"1e63aee1f29dde9e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/MigrationGate.js\":\"ffe55d742225cf66\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/MigrationGateDialog.js\":\"f83849810d5e3586\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/action.js\":\"7889eb65276a459a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/index.js\":\"459f128f0f17f7c9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/localRunMessage.js\":\"6efffbdcd1353993\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/plugin.js\":\"c9daad63df07c7ea\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/progressReport.js\":\"866f29e7a5e8ab69\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/sweepProgress.js\":\"232ecc898605b4e7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/FieldRowRenderer.js\":\"ae6b12265f3d2fae\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/ValueRowRenderer.js\":\"b1d60881f22026fd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/actions.js\":\"bdb11f01921d28c1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/autocomplete.js\":\"323ea978b2712b6d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/fieldRow.js\":\"664ea16b475beee1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/index.js\":\"49740f28da4b7e8d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/referenceWarning.js\":\"226a45ed94f35efd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/valueAutocomplete.js\":\"9f46ef819d38d7c4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/valueSchema.js\":\"034a45e9e5107968\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/HeaderItem.js\":\"857ff14c7ec7ab9d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/QuickFind.js\":\"271feb99ca78c66e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/index.js\":\"72d8620beeea15ea\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/recents.js\":\"41c16a4e8e7c5825\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/resultItems.js\":\"36ff3638012a54e6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/selection.js\":\"f32c5cf9440631e6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/toggleStore.js\":\"0e0a39b1ae8da61e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/recents/HeaderItem.js\":\"a011e7a547b9850d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/recents/RecentsPageBlockRenderer.js\":\"248435fed9538c7c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/recents/grouping.js\":\"24819b3a694776b0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/recents/index.js\":\"043e2cd72d7a4653\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/recents/target.js\":\"0890745cd9970ea3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/codeMirrorExtensions.js\":\"2d83f41f7ef195b0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/contentPrefill.js\":\"1fe19ad46a34b60a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/dataExtension.js\":\"9bd7ef7494b2dc4e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/index.js\":\"2bb692ba4e801a67\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"5eb8fbf33ac73a4f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/invalidation.js\":\"d3c037b54b009164\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/localSchema.js\":\"7c46c9154bea7c89\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/blockrefs/index.js\":\"22d3c12c752e2395\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"f11a8f065cb7172a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/index.js\":\"dd1482fcbe9bbeeb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/referenceNode.js\":\"1d90cd9558347707\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/remark-reference-occurrences.js\":\"45a94ba29260a133\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"f59a37608bf0d1a6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/wikilinks/index.js\":\"963ea47af5237fcc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"73efe26130f9c0e3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"0543a8f593c1ef0b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/mergeRetargetProcessor.js\":\"166f259227d102d7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/parseFence.js\":\"4db65ae5f2d0f969\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/referenceParser.js\":\"0c1cc199c663cc14\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/referenceProjection.js\":\"731d4197f4f6f2cc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/referencesProcessor.js\":\"82242a82da7d9eb3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/renameProcessor.js\":\"06b7f1ef170ab12f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/spanReplacement.js\":\"09a1f348386aab3b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/rich-paste/htmlToOutline.js\":\"53c5cba5cc3fb313\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/rich-paste/index.js\":\"523a5bbfed4c2b58\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/rich-paste/normalizeClipboardDom.js\":\"1012df686ad0ebb8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/rich-paste/pasteDecision.js\":\"bd59aaac82b1aab6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/action.js\":\"df789a1a1ee8352a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/blockIds.js\":\"c4ec4ab26e439a42\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/content.js\":\"6a32ec0290199fe5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/effect.js\":\"5973edce8d152a2f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/ids.js\":\"33e58cf8a7a95798\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/import.js\":\"a7e974c009b7aa8e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/index.js\":\"4d267f136aa2f3ae\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/plan.js\":\"98a7518fe2b81f21\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/plugin.js\":\"3516b78591d7bae7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/promotion.js\":\"c286d9d53cbfbb2c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/properties.js\":\"a78ab9f2b40347c7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/references.js\":\"8b849382d9f41eaf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/report.js\":\"595eb23b680a7cf5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/roamMemo.js\":\"f63821914b4c4ad5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/runtime.js\":\"558375217efcd050\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/schemaReconciliation.js\":\"80bdd865dc7c6cf6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/srsMarkers.js\":\"7d77c8a0a66e35a0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/todo.js\":\"0d42124af16cd99d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/typeCandidates.js\":\"90d37c45fdabca21\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/types.js\":\"40b67d58d807829f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/search-health/index.js\":\"a57f95e22f8e0459\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/search-health/store.js\":\"6d3cc369dfc9d5e5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/HeaderItem.js\":\"b0eb419e1a03d650\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"f4d4f9cfed5783c8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/index.js\":\"72186a9c7bd96fa9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/model.js\":\"b362a65f514c9750\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/toggleStore.js\":\"0e30f65e58547b0b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/useKeyInspector.js\":\"5c61cd0597845bd1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"70634395715cad10\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/ShellDecorator.js\":\"a608b79bbc78e972\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/actions.js\":\"216182ddf6f94739\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/exclusionsFacet.js\":\"0018ed0201300298\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/index.js\":\"a2dbc25af96c94e2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/shell.js\":\"a94c55e92eb5853d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/surface.js\":\"c6944751e30d53cc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/walker.js\":\"648ceb95472988d5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/RescheduleToast.js\":\"34f51452abf918a4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/dataExtension.js\":\"8fd1b8ef3751e941\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/index.js\":\"1b5b3d81cc6f27a4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/indicator.js\":\"7df6ad824f26813b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/moveSrsState.js\":\"6aabb722c19b458a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"40042cac2219b584\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/scheduler.js\":\"ad633271af54531e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/schema.js\":\"8fe0f88a161a2ea6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"4c7be0a02cf23f20\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/srsClipboard.js\":\"0401a51a28ce03af\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"21cc478a52184891\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/DailyNoteReviewHint.js\":\"a657537041e7f592\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/DeckPicker.js\":\"7dbe7a2d87514dc7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/ReviewControls.js\":\"4cba37bcb38cf712\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/ReviewDeckRenderer.js\":\"0e6848c4ed9f253a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/ReviewSession.js\":\"61b05c9f7745b833\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/actions.js\":\"54546a4b958dd842\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/archive.js\":\"b358cee40338bf0a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/dataExtension.js\":\"210d8572f2603cd4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/deck.js\":\"c5f010941f58a4c0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/dueQuery.js\":\"c2ea216acefd643f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/gradeDecision.js\":\"892c65478883905a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/index.js\":\"c1a8e8177a661062\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/keyHints.js\":\"bd22b20cda4cd641\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/reviewCardLayout.js\":\"1c67a80de378bb06\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/reviewProgress.js\":\"e1a5d007586d0ec9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/schema.js\":\"b4e8a9a42755a091\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/useDueCards.js\":\"d3004bd99095e9c7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/startup-metrics/index.js\":\"39f41e67f8e435e1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/startup-metrics/record.js\":\"773a09db0868b744\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/storage-persistence/index.js\":\"17afa98589b6aad1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/storage-persistence/persistenceStatus.js\":\"b9433ae1abccd03b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/storage-persistence/requestAction.js\":\"9afb7bbcb70527d3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/supertags/TypeChipsDecorator.js\":\"301bb85062d8ae0c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/supertags/codeMirrorExtensions.js\":\"e840808ea10e5533\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/supertags/index.js\":\"8ecbaf2b598fa2b6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/supertags/typeAutocomplete.js\":\"01ed27882f105c89\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"07bf99f4cc3464eb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/actions.js\":\"04017b2d74cc90a1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/anchor.js\":\"e3633e2e35ea2995\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/events.js\":\"e15a3101f1b2377f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/gestureActions.js\":\"bdbcac4e4bffd3c9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/index.js\":\"ea974855bf858750\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"790b3187ff60a8fb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/sync-metrics/collect.js\":\"46aab8327ea2129e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/sync-metrics/index.js\":\"08e06b0dfe12217b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/sync-metrics/record.js\":\"f64ca572f170928a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/RejectionDialog.js\":\"516502ee57e4176e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/SystemStatusHeaderItem.js\":\"f7430af0c3fbe874\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/index.js\":\"29200fee406fd273\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/model.js\":\"b7146c5a25d6177d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/queueCounts.js\":\"aba3585344671b2b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/rejectedHelpers.js\":\"43726c4ef9fa9d13\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/rematerializeAction.js\":\"df48236bb28af280\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/useHysteresis.js\":\"2f56e322b2453a86\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/ColumnHeaders.js\":\"47bf06757c21b09c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/QueryUi.js\":\"e6043761ee9be8fa\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/TableLayout.js\":\"520b76ce601c4cdd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/actions.js\":\"4930a61b0848ac38\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/cellEdits.js\":\"3627d792a1033d71\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/childrenViews.js\":\"c141140aa720230c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/columns.js\":\"3b12282598b23221\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/controller.js\":\"64d5722ca33614ed\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/convert.js\":\"3a5966b88760b8be\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/dataExtension.js\":\"1ecb806407af5260\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/index.js\":\"098d60fde2322860\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/keys.js\":\"641e4e883936a9dc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/model.js\":\"46624335d3d11d4b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/QueryText.js\":\"18e042d29eeb91d3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/backfill.js\":\"63b84f53deeabbc4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/completion.js\":\"2d540a2d84b170e4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/format.js\":\"02153a648d58da5d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/parse.js\":\"ed3bfa6c4d955568\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/queryValue.js\":\"8f5c41665069a398\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/registrations.js\":\"55cf44444a3f3c45\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/source.js\":\"e57091d4ba284718\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/registry.js\":\"5e65fa021335adc9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/rowGutter.js\":\"3e170999d9ab3e87\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/rowVerbs.js\":\"bf898f57fbd88f33\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/schema.js\":\"0f71424d6a85fb71\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/sort.js\":\"57c8295382299a74\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/theme-toggle/effect.js\":\"7bf87cb7e79a5290\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/theme-toggle/index.js\":\"c7cc09bba91d4f94\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/theme-toggle/theme.js\":\"00c0af9cd1e5e773\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/todo/actions.js\":\"2e4e2d3f5e0faed8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/todo/dataExtension.js\":\"2887bfde74b2c184\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/todo/index.js\":\"1a8c86586ddebf52\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/todo/schema.js\":\"978fa754a0159517\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/TouchSelectionLayer.js\":\"d18b931e03627173\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/actions.js\":\"28b7f70ef72aa607\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/defaultItems.js\":\"49ae36804788505f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/facet.js\":\"638b53ef2fc89d3a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/holdRecognizer.js\":\"4819665a689ec831\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/index.js\":\"66fad90a6ee7fc57\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/update-indicator/UpdateIndicator.js\":\"e2860efc49534966\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/update-indicator/index.js\":\"a1c5c5a15b817212\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/update-indicator/loadTimes.js\":\"80ac9e6aa92e425e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/VideoNotesRenderer.js\":\"a733f915a7a7624b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/VideoPlayerRenderer.js\":\"dfeccc00c2d2eb15\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/VideoTimeStamp.js\":\"6deabb1b31a4ada7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/actions.js\":\"3feca2a7a3a539af\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/index.js\":\"fd4952972077105a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/markdown.js\":\"58ee65ae4a8a0b21\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/notes.js\":\"fc8f3a8d4720ec2c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/registry.js\":\"254b6bb308e1eedf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/remark-timestamps.js\":\"0316f4cf94b13b54\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/view.js\":\"40908262866c7fb5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-link-hints/LinkHints.js\":\"c3239ce8a71d1c92\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-link-hints/index.js\":\"b256a001bfc2ae2a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-link-hints/model.js\":\"4d21fccda74f979c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-link-hints/settings.js\":\"96b3fc98518d0c8a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-normal-mode/actions.js\":\"1c9263bc47edbddb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-normal-mode/index.js\":\"aa9e9ec1bc41247f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-normal-mode/interactions.js\":\"6e2af9baa5d6b1e3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/workspace-header/index.js\":\"c78a035191021c71\",\"/knowledge-medium/pr-preview/pr-1984/src/registerServiceWorker.js\":\"5ecbe9688a35feeb\",\"/knowledge-medium/pr-preview/pr-1984/src/requestPersistentStorage.js\":\"836bf9a421d9f754\",\"/knowledge-medium/pr-preview/pr-1984/src/services/authRequestDeadline.js\":\"83c42c0f86d20110\",\"/knowledge-medium/pr-preview/pr-1984/src/services/authStorage.js\":\"fc9ce3f6bb544a07\",\"/knowledge-medium/pr-preview/pr-1984/src/services/powersync.js\":\"bbdffecb68d27e70\",\"/knowledge-medium/pr-preview/pr-1984/src/services/supabase.js\":\"e452883bfce881ef\",\"/knowledge-medium/pr-preview/pr-1984/src/services/uploadErrorClassifier.js\":\"d7a38020c1dac24d\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/ActiveContexts.js\":\"ab65f3b7e0802b8f\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/HotkeyReconciler.js\":\"a62416e9e2bee89b\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/WipeLocalDataDialog.js\":\"a75756d232f9e46c\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/actionDispatch.js\":\"819f432d82775021\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/actionKeyHints.js\":\"efb51d8a73cfb54f\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/actionRefItems.js\":\"6eb302f9d06650fd\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/applyKeybindingOverrides.js\":\"50df5fa50af811fc\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/blockActions.js\":\"8141fdfc324d27d1\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/blockMergeGesture.js\":\"aa248f97a42f3aca\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/canonicalizeChord.js\":\"9ccc15d655ef9e7d\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/defaultContexts.js\":\"c754c316d300f168\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/defaultShortcuts.js\":\"4429be37a0b4b3f9\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/effectiveActions.js\":\"1f9aa2fba19eb0f8\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/formatChord.js\":\"e0c35c89e6ddbd44\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/gestureAction.js\":\"eba7911f88d3bc6e\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/gestureBinding.js\":\"2e2aef5ad9dab9a2\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/holdRegistry.js\":\"327cc8ca401dc9ae\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/keybindingConflicts.js\":\"c3921fd52dfcaca6\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/keybindingOverrides.js\":\"a756804d7bbb9b1d\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/pointerAction.js\":\"32922e6c16646aed\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/resolve.js\":\"6048a516924d661c\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/runAction.js\":\"a63abb414f99ee64\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/sequenceMatcher.js\":\"8b12c7d624e862d0\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/types.js\":\"ee84e51d960cffc6\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/useActionContext.js\":\"71317d41feb1fe00\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/useActionDiscovery.js\":\"660e2ef9ceb50182\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/utils.js\":\"b0e148c3713f3b0d\",\"/knowledge-medium/pr-preview/pr-1984/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1984/src/sw/bootStore.js\":\"6b6d1bbe7aefb7c2\",\"/knowledge-medium/pr-preview/pr-1984/src/sw/previewDatabases.js\":\"883e0c827617c44a\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/byteTransform.js\":\"55e4c6e34c1e93d0\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/attachmentCleaner.js\":\"e63ac9f950423834\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/attachmentParts.js\":\"e8ce1c8379d6e8a2\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/bundleParts.js\":\"a498264a5ad6d1e7\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/bundleRecord.js\":\"f2041a1accbb07b9\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/manifest.js\":\"1d9ffb4985873301\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/takeBundle.js\":\"a77b486553f8f3ab\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/verifyBundle.js\":\"78061d513f43f7cb\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/cleaningStage.js\":\"9dba5c4bff9aaa8f\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/conversionKey.js\":\"f96e9ad88ae63aca\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/conversionServer.js\":\"e76028f380d7b85f\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/flip.js\":\"0c206e94dd233909\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/flipAttempts.js\":\"1f638537926359a8\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/pages.js\":\"dba80a652d766716\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/preflight.js\":\"759bd099bd43fc2d\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/reseal.js\":\"a6bb5e7867fba87c\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/runConversion.js\":\"ef4e290c179373e9\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/runLock.js\":\"134a2846801c052e\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/sealing.js\":\"3e1b3f292cfc32a0\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/sealingStage.js\":\"3ba46975952a6323\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/stage.js\":\"07c724b1c29c0262\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/verifyReseal.js\":\"0feb883e6ba238bc\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/aad.js\":\"1c51e889efe0393d\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/aead.js\":\"53c8a3594e69d13b\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/base32.js\":\"d212bc82b7d8d355\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/base64url.js\":\"7c32da385945c212\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/binaryEnvelope.js\":\"579de529dc2e7a5e\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/byteAead.js\":\"149fbee29cf193c7\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/canary.js\":\"0060aa8d5409ae12\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/contentHash.js\":\"49c4faf6096345fe\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/contentKey.js\":\"ea6bb6999de77a88\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/derivedIdNamespace.js\":\"15bf1962c8fd107d\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/envelope.js\":\"93252debc8cf7139\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/hex.js\":\"ac3b5e34b80c5fb9\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/sha256Hex.js\":\"8d31e983df9206fb\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/workspaceKey.js\":\"50c091fee6d66b80\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/conversionState.js\":\"e268f0f87316521d\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/flows/createEncryptedWorkspace.js\":\"9f85bde627556699\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/flows/pastedKey.js\":\"2f979eeb76b1f270\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"c71a0cfd3ce307a5\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/flows/upgradeWorkspacePin.js\":\"08c6fc9c5894fa14\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/keyStore.js\":\"7e204bb8813374b0\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/mintWorkspaceKey.js\":\"3ca2d9033147ca34\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/modePin.js\":\"2ac7064e716ae7fe\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/openWorkspaceKeys.js\":\"197a1553591a1c39\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/resolveWorkspaceEntry.js\":\"fdd7d06697880bb2\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/resolver.js\":\"1e0f3776de3353ac\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/workspaceAccess.js\":\"a3617ace2e792c1f\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/transform.js\":\"757151a88585e908\",\"/knowledge-medium/pr-preview/pr-1984/src/themeBootDefaults.js\":\"9689b5dd824409cb\",\"/knowledge-medium/pr-preview/pr-1984/src/types.js\":\"7aff3e72d86204bb\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/ClientLocalSettings.js\":\"0529fd886a21dc94\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/abortableSleep.js\":\"11876a5415b4ba2f\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/array.js\":\"e34f68f4791dd3d9\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/backlinkAutocomplete.js\":\"cee5d8804b467d69\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/blockCrumbs.js\":\"a0102e368e2270a4\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/blockrefAutocomplete.js\":\"782d62fa97256fea\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/cadencedIdleJob.js\":\"32ef298af772411e\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/callbackSet.js\":\"2e4e4f1449f530c1\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/clientId.js\":\"8c6977372977e187\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/codemirror.js\":\"6150d9c6f37493f7\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/codemirrorCompletion.js\":\"a73ed49ffdcb2e95\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/copy.js\":\"ef8bd56351e4cdb6\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/dailyPage.js\":\"3fe94cb8ccf663df\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/dbForensics.js\":\"06f3532a8d9fe528\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/dbForensicsHooks.js\":\"036d858abf9c3f43\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/deleteBlockThroughUi.js\":\"97f75dbf6ce15914\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/dialogs.js\":\"122f75db7e833825\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/dom.js\":\"7d5a266f8c4e4c14\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/downloadBlob.js\":\"c8429e8ef1ceb8d3\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/drawnWalk.js\":\"78149aaf1496ca77\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/exportSqliteDb.js\":\"9cab9698577e87de\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/fileSystemAccess.js\":\"a1cd8553b5b09137\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/flipSlide.js\":\"cfc27b76babfae84\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/fnv1a.js\":\"d88b0b96bd184574\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/formatBytes.js\":\"6477d4a339ddc1ac\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/fuzzyRank.js\":\"df4370eaab2cc668\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/idbKeyedStore.js\":\"e0347de5f736812f\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/idleCallbackPolyfill.js\":\"94e23ba4fd7ec3a0\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/keyboardAwareScroll.js\":\"27da4f6b2f70452e\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/keyboardViewport.js\":\"640a0e228b295cf3\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/lastWorkspace.js\":\"e91f16cf568b0296\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/layoutColumns.js\":\"3cfacc3aafe4ff2a\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/layoutSessionDom.js\":\"3d882e973f51ea59\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/layoutSessionId.js\":\"83ffb8dcab4ca9e9\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/linkClickGestures.js\":\"1805f9a1a2fe2a65\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/linkTargetAutocomplete.js\":\"2638928220a2437f\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/localDbCorruption.js\":\"ad8f1d19950213e6\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/localDbRecovery.js\":\"fa42023595886d6a\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/markdownParser.js\":\"56984ab1afaed34c\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/memoize.js\":\"9479327373aa2ff1\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/nameFieldCommit.js\":\"9f1a93459614256a\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/nameList.js\":\"1835173fe7133906\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/navigation.js\":\"1abdabe2fff9a1a1\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/omnilinerNamespace.js\":\"a2bf03d582c49b6f\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/opfsPageScan.js\":\"cdc3d8174728df4b\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelClearance.js\":\"e10c4f346b949b9c\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelHistory.js\":\"61604ab4b513d8b4\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelLanes.js\":\"7648599ad63bd9b8\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelLayoutProjection.js\":\"b176c72ec3eba917\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelScrollAnchor.js\":\"ec717315ff0593d1\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelUrlFlags.js\":\"8917235c4af022eb\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/platform.js\":\"5fe37ce2a0e4e0da\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/pluralize.js\":\"ac1e68529b5bc053\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/propertyCreation.js\":\"ffb8fa76a9a4533c\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/propertyNavigation.js\":\"c699e8597f751100\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/propertyValueContext.js\":\"c7c7ea03eca050d1\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/react.js\":\"a2021975c3c84e02\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/relativeDate.js\":\"a282bda5c4d9b5ca\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/relativeTime.js\":\"c052c38adc072f53\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/renderScope.js\":\"bb6d91fd91e64176\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/resolvedThenable.js\":\"6bc4e83d81e97c21\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/routing.js\":\"0369a36623e82108\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/safeMode.js\":\"23335a10cd9afc19\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/scheduleIdle.js\":\"a43ec70cdde8d196\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/screenWakeLock.js\":\"71ce811ab82dd2ba\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/selection.js\":\"f16d2efb049c2cc6\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/softKeyboardGrab.js\":\"e4ea738d0dc1e010\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/startupTimeline.js\":\"215f81ff071a1ae7\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/state.js\":\"ea347dbf9d462258\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/string.js\":\"f396710e43c58c27\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/surfaceZoom.js\":\"e2cdf5f48639f37d\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/time.js\":\"7042fa6d07d14dc6\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/toast.js\":\"88910d968d1584f1\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/toggleStore.js\":\"38fdf8fd7d8e166e\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/untilStopped.js\":\"0b1ea8c06062090b\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/userActivity.js\":\"ec8cdf74fc4a9e79\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/viewTransition.js\":\"ebb5a0cb4efebdb5\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/viewport.js\":\"b5c6e593b5eb432b\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/webLock.js\":\"39bdc6e1b8626ee7\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/workspaceRecovery.js\":\"0aacd7c4c7b8297a\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/workspaceSnapshotStore.js\":\"e9c64c9f0121ff69\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-compiler-runtime.js\":\"6183bebacfcbd5b4\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-client.js\":\"9b44ec9ead060e45\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-server-edge.js\":\"ddf070b3d34a6e20\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-server.js\":\"907ae7125dd40107\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-static-edge.js\":\"5d0042ef0ea0a5fc\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-static.js\":\"7ccf36584d7e051d\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-test-utils.js\":\"5add79ea077f4071\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom.js\":\"2bb59b28264cf3e0\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-jsx-runtime.js\":\"8bb2b9f90c6442e0\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react.js\":\"4bf637c309d25ade\",\"/knowledge-medium/pr-preview/pr-1984/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1984/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1984/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

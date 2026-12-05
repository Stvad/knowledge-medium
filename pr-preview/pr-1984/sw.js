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
		buildId: "e3e585a91cf8-06792319",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1984/\":\"a64307a2f25a787e\",\"/knowledge-medium/pr-preview/pr-1984/index.html\":\"a64307a2f25a787e\",\"/knowledge-medium/pr-preview/pr-1984/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1984/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1984/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1984/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1984/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1984/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1984/app.css\":\"aecd838431901431\",\"/knowledge-medium/pr-preview/pr-1984/assets/FacadeVFS-BXTLY1zX.js\":\"b7149fa85e55bfbf\",\"/knowledge-medium/pr-preview/pr-1984/assets/OPFSCoopSyncVFS-DTew1ePR.js\":\"b8c4e7b8442b191d\",\"/knowledge-medium/pr-preview/pr-1984/assets/OPFSWriteAheadVFS-D0nOnCWz.js\":\"09ba34cc798c170e\",\"/knowledge-medium/pr-preview/pr-1984/assets/wa-sqlite-B1yHMWE7.js\":\"c4b738a6a3589614\",\"/knowledge-medium/pr-preview/pr-1984/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1984/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1984/assets/wa-sqlite-async-DWOdf58v.js\":\"9a3b1fee3bc0b1cc\",\"/knowledge-medium/pr-preview/pr-1984/assets/worker-CmiWUJY6.js\":\"0bc9da451c832332\",\"/knowledge-medium/pr-preview/pr-1984/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1984/chunks/app-D_gm06Nl.js\":\"c4f27bf61a68b405\",\"/knowledge-medium/pr-preview/pr-1984/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1984/index.js\":\"7649d61753aed9e6\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1984/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1984/assets/AccessHandlePoolVFS--gYm_Pm5.js\":\"27bbbfffbb305491\",\"/knowledge-medium/pr-preview/pr-1984/assets/IDBBatchAtomicVFS-DQqyCF_0.js\":\"50110707e6544550\",\"/knowledge-medium/pr-preview/pr-1984/assets/MemoryVFS-DCdA7D0c.js\":\"709d7518e7d5a420\",\"/knowledge-medium/pr-preview/pr-1984/assets/SimpleOpfsFileSystem-DUEsuY04.js\":\"d1791ab8bcb4393a\",\"/knowledge-medium/pr-preview/pr-1984/assets/mc-wa-sqlite-BESin8zf.js\":\"cf3c29717a3f156b\",\"/knowledge-medium/pr-preview/pr-1984/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1984/assets/mc-wa-sqlite-async-BlDiSlqV.js\":\"1fbeff30d1325d71\",\"/knowledge-medium/pr-preview/pr-1984/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1984/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1984/chunks/AccessHandlePoolVFS-CJXftBm-.js\":\"5f2619610c12b6e1\",\"/knowledge-medium/pr-preview/pr-1984/chunks/FacadeVFS-CMf5h_9W.js\":\"cda97857ae57796b\",\"/knowledge-medium/pr-preview/pr-1984/chunks/IDBBatchAtomicVFS-CqUtTg7r.js\":\"49af8c5bf26f944c\",\"/knowledge-medium/pr-preview/pr-1984/chunks/MemoryVFS-DIcI11iT.js\":\"5ee554cc02639464\",\"/knowledge-medium/pr-preview/pr-1984/chunks/OPFSCoopSyncVFS-B0geKXZ3.js\":\"45ffe2937387fcaa\",\"/knowledge-medium/pr-preview/pr-1984/chunks/OPFSWriteAheadVFS-BJw7cxVp.js\":\"51ac064cc37e7378\",\"/knowledge-medium/pr-preview/pr-1984/chunks/Preview-CtVBUBsA.js\":\"fdb546255dd07db5\",\"/knowledge-medium/pr-preview/pr-1984/chunks/SimpleOpfsFileSystem-DMkZsHNC.js\":\"616cf0c1af582251\",\"/knowledge-medium/pr-preview/pr-1984/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1984/chunks/card-C2TrL61R.js\":\"638287f795b741a7\",\"/knowledge-medium/pr-preview/pr-1984/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1984/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1984/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1984/chunks/dist-DBJ-XUIs.js\":\"720162c8399eb0e4\",\"/knowledge-medium/pr-preview/pr-1984/chunks/freezeExtensionImports-DwQGpalX.js\":\"0b18285e99424613\",\"/knowledge-medium/pr-preview/pr-1984/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1984/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1984/chunks/mc-wa-sqlite-CsqO3aBk.js\":\"8132168bb74cdef2\",\"/knowledge-medium/pr-preview/pr-1984/chunks/mc-wa-sqlite-async-H7EB5cpI.js\":\"57f258adb86e60a0\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-Beew3pjX.js\":\"9daf0bb25e76009d\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-Bwp7O-dl.js\":\"ddcb48df88133312\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-CLxhYFTs.js\":\"92ccdc6e035fb4d3\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-CRH0x0ni.js\":\"6c594c2333547d28\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-D3HMI5SS.js\":\"ce4fd7376afc0744\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-DfsbqMOA.js\":\"f74c0a0b2befd203\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-Dj02nOKB.js\":\"f9c0076a21c2d40e\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-dom-server-legacy.browser.production-BSceT8LU.js\":\"661741ccff67131f\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-dom-server.browser.production-Ccyr5POs.js\":\"95a825ed98ae211e\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-dom-server.edge.production-DNdOQqIt.js\":\"76b944f91fbc4d3e\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-xEWu1JOW.js\":\"191362273bfc53d5\",\"/knowledge-medium/pr-preview/pr-1984/chunks/server.browser-D5H9uqgt.js\":\"cf14b791c643ac4f\",\"/knowledge-medium/pr-preview/pr-1984/chunks/textarea-Ozxfg4BO.js\":\"4ca52ee5c20e2bf7\",\"/knowledge-medium/pr-preview/pr-1984/chunks/ui-B72GI76E.js\":\"b2240b704cc34fb1\",\"/knowledge-medium/pr-preview/pr-1984/chunks/wa-sqlite-CmXYIEfW.js\":\"17f26f01ac29cae7\",\"/knowledge-medium/pr-preview/pr-1984/chunks/wa-sqlite-async-BHXXkQlj.js\":\"e62777e33856cd47\",\"/knowledge-medium/pr-preview/pr-1984/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1984/extension-utilities.css\":\"be3ad3b7890ad79c\",\"/knowledge-medium/pr-preview/pr-1984/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1984/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1984/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1984/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1984/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1984/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1984/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1984/src/App.js\":\"0da999148224c671\",\"/knowledge-medium/pr-preview/pr-1984/src/appUpdate.js\":\"912401c5850c5397\",\"/knowledge-medium/pr-preview/pr-1984/src/appVersion.js\":\"ab88a03bd55194c5\",\"/knowledge-medium/pr-preview/pr-1984/src/bootstrap/initialLayout.js\":\"59ec54ebdad10d78\",\"/knowledge-medium/pr-preview/pr-1984/src/bootstrap/openWorkspaceData.js\":\"540e8dee7077c6bd\",\"/knowledge-medium/pr-preview/pr-1984/src/bootstrap/resolveWorkspace.js\":\"1b4196490dbafaaa\",\"/knowledge-medium/pr-preview/pr-1984/src/bootstrap/workspaceBootstrap.js\":\"7a3940876f8fa648\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockComponent.js\":\"5d779f4e0cbcfba4\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockCrumbs.js\":\"e0c80249030881e9\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockEditor.js\":\"4db2a242f1bdc943\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockLoadingPlaceholder.js\":\"cdde6d96124443bd\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockProperties.js\":\"cb772ee7ccb6c3bb\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockSearchPicker.js\":\"ac310731d3064712\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ConfirmBulkDeleteDialog.js\":\"cbad95790a5ad5b0\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ConsentDialog.js\":\"144bf038ae2b1dcb\",\"/knowledge-medium/pr-preview/pr-1984/src/components/DividerHandle.js\":\"5eb97187cf43d21d\",\"/knowledge-medium/pr-preview/pr-1984/src/components/DraftEditor.js\":\"2cbe14a0a5405b69\",\"/knowledge-medium/pr-preview/pr-1984/src/components/GutterPill.js\":\"7d36892538005d7d\",\"/knowledge-medium/pr-preview/pr-1984/src/components/Header.js\":\"25ab9b831e2d352d\",\"/knowledge-medium/pr-preview/pr-1984/src/components/LazyBlockComponent.js\":\"fdecadb4b118d0f6\",\"/knowledge-medium/pr-preview/pr-1984/src/components/Login.js\":\"1cece155e5ffc4e9\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ZoomableSurface.js\":\"76be8448d058d968\",\"/knowledge-medium/pr-preview/pr-1984/src/components/editModeKeepalive.js\":\"3c1b848acc3a22f6\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyDisplay/PropertyDisplayScope.js\":\"4045e8390e297610\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"0fa1bd2c4e062a6b\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/RefPropertyEditor.js\":\"6ca1d934c96ad4b4\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/RefTargetTypePicker.js\":\"bb21e98d0132e61e\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/SelectPropertyEditor.js\":\"38a4af6de12bfd06\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/TypesPropertyEditor.js\":\"3960ddf78c9f14c9\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/defaults.js\":\"48ade7a5051672e5\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/kernelValuePresets.js\":\"3c5cce69c946b468\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/selectablePresets.js\":\"ba35344bf24f58d1\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/typesPropertyUi.js\":\"daadabec8fff24de\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/AddPropertyForm.js\":\"350735ec09436f0d\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/PropertyPicker.js\":\"1b7d211ffbaf8cc2\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/PropertyRow.js\":\"30708a4e65d03e48\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/Rows.js\":\"a75c143725490924\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/actions.js\":\"bae9bd36755a0d53\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/declarationOnly.js\":\"96a8c797f1c6a055\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/layout.js\":\"b020940be7c5d5bb\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/model.js\":\"d54f49f50692aea6\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/shapeUi.js\":\"2da9f0b69fafb724\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/shapes.js\":\"e89fd9412fe8d3be\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/usePropertyEditingActivation.js\":\"3acfabc48f67755b\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/visibility.js\":\"4ddf87e21d445cbe\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanelSections.js\":\"662f0e4a7aa1d056\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/BlockEmbed.js\":\"4cc7bac153210b63\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/BlockLink.js\":\"6acee9bca0b3f1a5\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/BlockRef.js\":\"e492a245ad7d74b6\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/CompactReferenceLink.js\":\"15bd32c186d2f914\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/ReferenceLink.js\":\"4f08a22b8721e5a2\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/cycleGuard.js\":\"a14afb3d1cd4d74d\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/cycleGuardContext.js\":\"ad75d3e1bac55985\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/linkInteraction.js\":\"ff0795792a2b8637\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/referenceLayout.js\":\"79a8e713bed41df9\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/useBlockRefAncestors.js\":\"8f653c704c60d54b\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/BlockGutter.js\":\"4582e70f4d9f780d\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/BlockInfoDialog.js\":\"08c5c0b694a3c123\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/BlockReadText.js\":\"60b6e1969e475451\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/BlockTypeBlockRenderer.js\":\"22dde65e9f561f1e\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/BulletHoverCard.js\":\"873f253f17f06acd\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/CodeMirrorContentRenderer.js\":\"736439e897895b3e\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"b13b7ec4dd20db49\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/ColumnResizeHandles.js\":\"e77547649aa09a95\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"596b530bfb8b94eb\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/DefaultBlockRenderer.js\":\"0f4a24ea876093b3\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/LayoutRenderer.js\":\"1b229dd9df8d8322\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/MarkdownContentRenderer.js\":\"367ad86fb383a9e6\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/MissingDataRenderer.js\":\"5cd810e3be6bca2e\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/PanelRenderer.js\":\"2a1c7f95166bfdb1\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/PropertySchemaBlockRenderer.js\":\"6e5099a5620c0082\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/TopLevelRenderer.js\":\"11c4d62da8931eab\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/blockGutterMode.js\":\"1344c42fb8377a59\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/blockTitleText.js\":\"7b72d2290fb97222\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/layoutRootContext.js\":\"0852100dc585b4aa\",\"/knowledge-medium/pr-preview/pr-1984/src/components/typeChip/TypeChip.js\":\"080a12f54e27a8ac\",\"/knowledge-medium/pr-preview/pr-1984/src/components/typeChip/chipStyle.js\":\"f17a376977b8430f\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/anchored-floating.js\":\"b77475486d4c9a8d\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/button.js\":\"3b55573eb36cfb74\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/card.js\":\"3597cc85b47b1053\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/checkbox.js\":\"955460fa1c8a15a5\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/collapsible.js\":\"f49585089d07a69f\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/command.js\":\"b4f7f750ea844eb8\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/context-menu.js\":\"e3ca67c1f5734170\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/dialog.js\":\"892290771e8222ca\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/dropdown-menu.js\":\"5a0315b5c19359b6\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/floating-listbox.js\":\"f1b1a96a24c240e5\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/index.js\":\"a4eb390f5975abe0\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/input.js\":\"51e72ee9238236cc\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/kbd.js\":\"5ca7a24ba37595a2\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/label.js\":\"5901bc969ac6dfe4\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/textarea.js\":\"4014060022b22395\",\"/knowledge-medium/pr-preview/pr-1984/src/components/useEditModeYieldKeepalive.js\":\"f5fa1efdbad8cb78\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/BootFallback.js\":\"dcd724ecce80a172\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/FocusedRowLazyMount.js\":\"d11b691693195fa9\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/LazyViewportMount.js\":\"0ee6f2c96384ba8f\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/LocalDbCorruptionFallback.js\":\"88d8f70d72ba41be\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/error.js\":\"7330aad9a4c6e942\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/lazyMountRegistry.js\":\"ebfcf86d33ed2902\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/suspense.js\":\"06efbccef2d8665e\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/CreateWorkspaceDialog.js\":\"0fe81f440b38f3d4\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/PendingInvitations.js\":\"ac1f7f9cdd7a4bab\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/SyncProgress.js\":\"04ac901ee6036611\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/UnlockProgress.js\":\"ec6184896151d62f\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/WorkspaceKeyGate.js\":\"9eafe182ee869beb\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/WorkspaceSettingsDialog.js\":\"40329e11d9c49d3b\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/WorkspaceSwitcher.js\":\"5a28a1acc530afc6\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/WorkspaceSyncGate.js\":\"97199650bce72caa\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/ConversionFlow.js\":\"161c6943b8b1c8a8\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/ConversionFlowHost.js\":\"5e57b95dc86f5466\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/EncryptionSection.js\":\"63719c311e430dee\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/attachmentPrompts.js\":\"5984e916614b7460\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/bundleFolderPrompts.js\":\"4a2fb910ee855177\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/conversionFlowDeps.js\":\"3a3fe2c1e4c1baa7\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/conversionFlowStore.js\":\"8bfc4d6df8346ecd\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/flowUi.js\":\"8828697295019266\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/useConversionRun.js\":\"8a257406009520e0\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/keyUi.js\":\"aa793eac0df31789\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/useCloseOnKeyLoss.js\":\"78f856bcac7d0dee\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/useCloseOnServerE2ee.js\":\"75f35defa4c21947\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/workspaceUnlocked.js\":\"cf0f07622e1d4ddf\",\"/knowledge-medium/pr-preview/pr-1984/src/context/backgroundSubtree.js\":\"5c2e29441c61056a\",\"/knowledge-medium/pr-preview/pr-1984/src/context/block.js\":\"130109ad67be102a\",\"/knowledge-medium/pr-preview/pr-1984/src/context/layoutWsContext.js\":\"743c3023cfa42c1d\",\"/knowledge-medium/pr-preview/pr-1984/src/context/propertyDisplay.js\":\"6aec5175502f9eee\",\"/knowledge-medium/pr-preview/pr-1984/src/context/repo.js\":\"7801e5f04a0eef8b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/aliasClaim.js\":\"097aa48927b2fb73\",\"/knowledge-medium/pr-preview/pr-1984/src/data/aliasSeatNamespace.js\":\"b251e1da416f11c8\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/blockData.js\":\"e567c10fd920a27d\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/blockType.js\":\"2a31ece8aba70c56\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/changeScope.js\":\"9823b9cdbc9bbedd\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/codecs.js\":\"27bf81b1c2757084\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/derivedData.js\":\"10872a25c6c50438\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/errors.js\":\"b2be63b3e82e71ae\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/events.js\":\"fe3dd620f1401f01\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/handle.js\":\"90e60dddcbe9cfe1\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/index.js\":\"3aabac931d6d723a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/mutator.js\":\"e5cded47a0e7ea97\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/processor.js\":\"85df52295ff9ef4d\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/propertySchema.js\":\"ca3b3f23602fa4d9\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/query.js\":\"71a368607989440b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/sameTxProcessor.js\":\"8171737eda4dd5aa\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/schema.js\":\"90e60dddcbe9cfe1\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/tx.js\":\"90e60dddcbe9cfe1\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/typedBlockQuery.js\":\"9ba67fe673ff0dc1\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/user.js\":\"4bd8954325640bd6\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/valuePresetCore.js\":\"a8f952958697e625\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/valuePresets.js\":\"16cd870e81aa213e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/attachmentCleanerIOVerb.js\":\"3c566edaec692cba\",\"/knowledge-medium/pr-preview/pr-1984/src/data/block.js\":\"eda8a4cd5d54ee4a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockCache.js\":\"512fc7a1dee609cb\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockId.js\":\"3e8dd8d5b5be6622\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockLiveness.js\":\"da4a76e1721c3b1e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockMerge.js\":\"1847a819f6b045f5\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockSchema.js\":\"251df71a6b1487c3\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockTypeLookup.js\":\"cda7e577dc0c1d1f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockTypes.js\":\"7665332a850a088e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/childrenView.js\":\"9230aef1532a531b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/clientContext.js\":\"7867dd9dbb2d27f5\",\"/knowledge-medium/pr-preview/pr-1984/src/data/dbFileSiblings.js\":\"8cf0f21d2394c1e3\",\"/knowledge-medium/pr-preview/pr-1984/src/data/definitionSeeds.js\":\"669814c2d4cf1dfb\",\"/knowledge-medium/pr-preview/pr-1984/src/data/derivedIds.js\":\"088418ab66c14cc3\",\"/knowledge-medium/pr-preview/pr-1984/src/data/drawnSubtree.js\":\"fe2f7d648c071d5d\",\"/knowledge-medium/pr-preview/pr-1984/src/data/facetBridge.js\":\"2c88a8ea5523fccc\",\"/knowledge-medium/pr-preview/pr-1984/src/data/facets.js\":\"578b903794cbb92a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/globalState.js\":\"5451202c856a7cf0\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/aliasClaimRederiveProcessor.js\":\"a706a342ed2ca3d5\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/ancestorBatch.js\":\"2582602e49c0a7b2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/blockTypeTypeifyProcessor.js\":\"1b13156c60fe80ee\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/clientSchema.js\":\"c884be4c468707a1\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/commitPipeline.js\":\"09a54e163e165cd1\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/devAssertions.js\":\"35907149824e6486\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/firstSync.js\":\"36bee06acf6359c6\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/freshInitialLoad.js\":\"0434d7a2a1f7bc2c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/graphBackfillClaim.js\":\"c6bb668255d6f2c1\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/handleStore.js\":\"e8a72db11be03578\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/idleMarkerJobs.js\":\"8a319dbd71bcd3ae\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/initialDownload.js\":\"3ccbc82e68e81713\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/initializeClientDatabase.js\":\"6091177e7b93465b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/jsonCanonical.js\":\"cfb8fd3ad54c4829\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/kernelInvalidation.js\":\"2a67fba1c301605e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/kernelProcessors.js\":\"7605f02e733f56a2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/kernelQueries.js\":\"9806d1169ed6642b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/mergeTypeMembershipProcessor.js\":\"b158f00c62cd58fa\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/normalizeReferencesProcessor.js\":\"99df0345eb989026\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/poolInstrumentation.js\":\"ec8e6991d1bece15\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/processorRunner.js\":\"398624349df7ca80\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyCellBackfill.js\":\"5e588fb92ae01f2f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyChildMint.js\":\"84ece153ecf466c2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyChildrenProcessor.js\":\"0b4185b226b973a3\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyDefinitionChangeProcessor.js\":\"e6e674645166fe8a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyDefinitionSynthesis.js\":\"68feb4f9ca39647d\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyKeyScan.js\":\"fec7d8e917c41552\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertySchemaResolution.js\":\"a7de94d086f6e548\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyValueEdits.js\":\"93623fdbc8da1117\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/raiseProtocol.js\":\"eff5043c963cc0f5\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/readBatch.js\":\"8912a82385a1755e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/readerCatchUp.js\":\"953cef1569f860f0\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/refProjection.js\":\"941ec66edac4c159\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/referenceTargetLookups.js\":\"1c9e7fb6bf2c9e04\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/referenceTargetProcessor.js\":\"318f08e7814318d4\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/replayMerge.js\":\"f1c322294d133e7f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/sqlBinds.js\":\"01cec13860b97876\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"3407e7b41119dd9a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/arrivalProcessors.js\":\"1d12c0aad7e9474b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/invalidate.js\":\"d67fac3ec06c525d\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/materialize.js\":\"412f78d96aec1326\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/observer.js\":\"346f28e5cdd2f080\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/reconcile.js\":\"fd343aa1dcc95fef\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/timingMetrics.js\":\"479077c62953f67c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/treeQueries.js\":\"0106894453faa063\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/txEngine.js\":\"a4d09802de919208\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/txSnapshots.js\":\"e84e8320f7f1f10e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/typedBlockQuery.js\":\"b5c297772e72d88e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/undoManager.js\":\"7fc1d5bcc8734de5\",\"/knowledge-medium/pr-preview/pr-1984/src/data/invalidation.js\":\"1614952c3c987e9f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/kernelDataExtension.js\":\"041b2b619c2186a8\",\"/knowledge-medium/pr-preview/pr-1984/src/data/kernelPage.js\":\"53b5bd2785f24cd2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/kernelValuePresetCores.js\":\"73ba9e4473fc26ba\",\"/knowledge-medium/pr-preview/pr-1984/src/data/localDbCorruptionSignal.js\":\"a3141c3ef3064c81\",\"/knowledge-medium/pr-preview/pr-1984/src/data/localDbStorage.js\":\"f2b21acd48274550\",\"/knowledge-medium/pr-preview/pr-1984/src/data/localDbVfs.js\":\"4a51d5f5a8459b0a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/localSchema.js\":\"1b0e31d0d41dabae\",\"/knowledge-medium/pr-preview/pr-1984/src/data/maintenance.js\":\"b0c7381f4fe390fe\",\"/knowledge-medium/pr-preview/pr-1984/src/data/mergeProperties.js\":\"9b0f669b5eb41b2b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/metricsConsoleHook.js\":\"63ee1876d36a80a2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/migrationsPage.js\":\"2b91f29b71b5be13\",\"/knowledge-medium/pr-preview/pr-1984/src/data/mutators.js\":\"8612fb7a25668261\",\"/knowledge-medium/pr-preview/pr-1984/src/data/orderKey.js\":\"7538ff7f0bba5dbc\",\"/knowledge-medium/pr-preview/pr-1984/src/data/orderKeyPlacement.js\":\"d725ce297ff39acf\",\"/knowledge-medium/pr-preview/pr-1984/src/data/outlineSurface.js\":\"7cb7eba3f6b6d4c9\",\"/knowledge-medium/pr-preview/pr-1984/src/data/pendingEditorContent.js\":\"05830d775750e065\",\"/knowledge-medium/pr-preview/pr-1984/src/data/pendingUploadsSql.js\":\"4d2f2ba5e6d77445\",\"/knowledge-medium/pr-preview/pr-1984/src/data/pluginStateExtensions.js\":\"9013957fcdb79498\",\"/knowledge-medium/pr-preview/pr-1984/src/data/powerSyncLogger.js\":\"2efa25344e961186\",\"/knowledge-medium/pr-preview/pr-1984/src/data/projectorRuntime.js\":\"9f0410577e67dc52\",\"/knowledge-medium/pr-preview/pr-1984/src/data/properties.js\":\"1b697db11e3d99d9\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertiesPage.js\":\"eb4558f261996056\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyChildren.js\":\"566c365982df4924\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyDefinitionFanout.js\":\"2121cd30d60b7e3a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyDefinitionMetadata.js\":\"e055cf7167e39e3d\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyDefinitionRegistry.js\":\"f4ba36e7286b589d\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyDisplayMode.js\":\"f2608090d62bdfe7\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyRowCreation.js\":\"a52b5dad2237b0f4\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertySchemaCreation.js\":\"e8f67034fe17dd15\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertySeeds.js\":\"3d2ee85a6fb14950\",\"/knowledge-medium/pr-preview/pr-1984/src/data/recentsPage.js\":\"5d6f98719a614837\",\"/knowledge-medium/pr-preview/pr-1984/src/data/refTargetComparableProperty.js\":\"f9e53dab35f07566\",\"/knowledge-medium/pr-preview/pr-1984/src/data/referenceBlock.js\":\"922e7e77bfdd338a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/rejectedUploads.js\":\"478fcfff4a67fc5b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/releasePowerSyncConnection.js\":\"0519db8497c9b590\",\"/knowledge-medium/pr-preview/pr-1984/src/data/repo.js\":\"2791ae514267071c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/repoProvider.js\":\"e055c6b2e704ad5e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/rowProperty.js\":\"d4d1c5aa79da481f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/searchFilter.js\":\"34c4960d48f3efe1\",\"/knowledge-medium/pr-preview/pr-1984/src/data/seedIdentityLedger.js\":\"4007ce650ef770d8\",\"/knowledge-medium/pr-preview/pr-1984/src/data/stateBlocks.js\":\"ccb01b376908b38e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/structuralEditPolicy.js\":\"01d567fb996159c8\",\"/knowledge-medium/pr-preview/pr-1984/src/data/structuralInsert.js\":\"3daf990f5364c2ee\",\"/knowledge-medium/pr-preview/pr-1984/src/data/subtreeDelete.js\":\"e280ef196905d1ad\",\"/knowledge-medium/pr-preview/pr-1984/src/data/syncStreamLock.js\":\"20833363a941532f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/syncedTableSqlRecognizer.js\":\"b13d6733eac60053\",\"/knowledge-medium/pr-preview/pr-1984/src/data/syncedTableWriteGuard.js\":\"fcca57528f0af29c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/targets.js\":\"7a0a9dcf3877ddb4\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeColors.js\":\"7c7a3c04a5c4e512\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeDefinitionMetadata.js\":\"bf5751e62e7cbbc9\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeDefinitionRegistry.js\":\"135cb5c472d45307\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeExtraction.js\":\"e4473d80225cbf75\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeInitialValues.js\":\"d54178c539a73c03\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typePropertyGroups.js\":\"4746eba37a30fd6c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeSeeds.js\":\"9e77c56ba7fde10b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeTagger.js\":\"77f11f52c94157d2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typedRecords.js\":\"c4d0a00994f7501c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typesPage.js\":\"6b60177a9e072193\",\"/knowledge-medium/pr-preview/pr-1984/src/data/userPrefs.js\":\"ef061644ec4f30d5\",\"/knowledge-medium/pr-preview/pr-1984/src/data/userSchemasService.js\":\"5f00a36604d1ed55\",\"/knowledge-medium/pr-preview/pr-1984/src/data/userTypesService.js\":\"92303fc98efffb80\",\"/knowledge-medium/pr-preview/pr-1984/src/data/valuePresetRegistry.js\":\"86e6e29e86859fd3\",\"/knowledge-medium/pr-preview/pr-1984/src/data/visibleChildren.js\":\"0e6ccc538b77fd71\",\"/knowledge-medium/pr-preview/pr-1984/src/data/workspaceConversion.js\":\"fe6e78a9468877d1\",\"/knowledge-medium/pr-preview/pr-1984/src/data/workspaceFirstSync.js\":\"b2fa745e85cb3d1c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/workspaceIdNamespace.js\":\"547234b2709a9211\",\"/knowledge-medium/pr-preview/pr-1984/src/data/workspaceSchema.js\":\"ae21081d8d2bea4d\",\"/knowledge-medium/pr-preview/pr-1984/src/data/workspaces.js\":\"e8da8040e3a3fee4\",\"/knowledge-medium/pr-preview/pr-1984/src/data/writeAheadLog.js\":\"11d1659fd6292bc6\",\"/knowledge-medium/pr-preview/pr-1984/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/BlockPasteShellDecorator.js\":\"c45ded1318e05624\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/atTrigger.js\":\"14e13eeded72fc33\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/autocomplete.js\":\"6b7cd3d487d2414f\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/codeMirrorExtensions.js\":\"ee6fb176fd395652\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/contentFlush.js\":\"80b3b503ae5f0964\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/defaultInteractions.js\":\"d22a0f8a09c8cd37\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/editSettleSignal.js\":\"5d10b188a043624e\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/insertImage.js\":\"69b92a916d26125f\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/referenceCompletionRange.js\":\"44371b8993b83107\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/referenceTargetTypes.js\":\"04eec227f87739c2\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/syntaxContext.js\":\"200ca65846804edb\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/triggerMatch.js\":\"33a28482801f1733\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/AppRuntimeProvider.js\":\"79deef25b3438b61\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/BlockFocusShellDecorator.js\":\"3b7a7fefa7af4d18\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/ExtensionRenderBoundary.js\":\"37e27611f39bda1e\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/PanelContentRecovery.js\":\"5d323cb061c56bd6\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/apiCatalog.js\":\"c3b27364b9a080b8\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/appRuntimeController.js\":\"05ffb71ee712cba8\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/approveExtensionHere.js\":\"6545e4349c44c247\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/armedCutAppMount.js\":\"9118bccd6f3b682c\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/batchableKeyedStore.js\":\"d6ff792708162e54\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/blockInteraction.js\":\"9c2ff118e53eb874\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/blockSelectionAction.js\":\"ba91273dd5c75fd4\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/buildApprovalRecord.js\":\"5df65b9544cb2f8e\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/compileExtensionModule.js\":\"601ff451c60f955f\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/compiledModuleCache.js\":\"a115581ea4a9cd10\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/confirmExtensionApproval.js\":\"20fc9a9b9338b54d\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/continuousGestures.js\":\"85449107cbef00e1\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/core.js\":\"8ea4807e9312fb74\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/defaultRenderers.js\":\"39682cc271159446\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/definitionFanoutAppMount.js\":\"56a5d367dd45fb30\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/dialogAppMount.js\":\"61542ccfca903904\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/dynamicExtensionSeeds.js\":\"f6f13ab9e8ddf4a9\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/dynamicExtensions.js\":\"7a38d35739e41927\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/exampleExtensions.js\":\"3299cb9dcfbfa90e\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionApprovalStatus.js\":\"6241e64002aa4175\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionImportPolicy.js\":\"f3a780e2f1489811\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionLoadErrorToast.js\":\"529e242da0a23296\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionLoadErrors.js\":\"93d09d205b669cba\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionLookup.js\":\"e9f11acc90728813\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionToggles.js\":\"c471f3aaaa72bbe0\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionUtilitiesCss.js\":\"e18dfddbc3cad298\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/kernelPageDeletionGuard.js\":\"c0cece9769954b58\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/liveRuntime.js\":\"0e107f4956528867\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/normalizeExtensionSource.js\":\"772c64a5ff07f893\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/openExtensionsSettings.js\":\"468c3fb767152810\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/overridesCache.js\":\"8bdce69fcc338de6\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/pluginIds.js\":\"bc731bb672761d2f\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/processorRejectionToast.js\":\"c78594eddd6c3bbf\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/runtimeActions.js\":\"1e47261c4a4fe641\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/runtimeContext.js\":\"d33b68a998f3ef18\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/staticAppExtensions.js\":\"bd736138dbd922f8\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/staticDataExtensions.js\":\"fea3cc2d82cac85e\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/toastAppMount.js\":\"d2e3667317f36952\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/transpileExtension.js\":\"c984be77365528fe\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/useOverrides.js\":\"86cdcc3ccc7e9123\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/useShortcutSurfaceActivations.js\":\"cb805a26f8868da2\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/discoverToggleTree.js\":\"bbb327a31b095266\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/facet.js\":\"27eeea02a52977d0\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/resolveAppRuntime.js\":\"7d0b7fe764aff7f8\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/runtimeEvents.js\":\"1bb88ff3c3e73c6d\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/togglable.js\":\"44b9d649239c5a8b\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/variantFacet.js\":\"6e94f6d89b23ca7b\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/verbFacet.js\":\"fdd0c7595bffd041\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/block.js\":\"f30a595a9f37e3fa\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/focusedChild.js\":\"5047867e73c66ec9\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/propertySchemas.js\":\"92c81e9b984eae75\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/typeRegistry.js\":\"a67302b3a2055dd7\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useAncestorCrumbs.js\":\"bb33a03e99b95e7d\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useAutocompleteListbox.js\":\"e6070b3f843fa9f8\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useDebouncedSearch.js\":\"1603aba0984cac04\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useDebouncedValue.js\":\"23b24ff2a18c99fe\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useFacetValue.js\":\"94045a4261d0e6b0\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useIsFocalRender.js\":\"de29a0e505cd9927\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useIsReadOnly.js\":\"9d3143bfc7a6b483\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useMaterializeBacklog.js\":\"6888cb9c96acaa00\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useMinuteClock.js\":\"e9f137962b0af50d\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/usePanelLayoutProjection.js\":\"2b8375ef417ca0e6\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/usePendingInvitations.js\":\"96c1a68b19f96d66\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useRendererRegistry.js\":\"1bc7fde323e63a5c\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useRetainedFieldRows.js\":\"f849046870d4ae54\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useWorkspaces.js\":\"2e1c8ed55ec2aee1\",\"/knowledge-medium/pr-preview/pr-1984/src/lib/utils.js\":\"50663094e47de276\",\"/knowledge-medium/pr-preview/pr-1984/src/main.js\":\"851e515e63445af3\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/MarkdownImage.js\":\"cfab3f217a973490\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/blockSeparators.js\":\"219f98056f3507b7\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/context.js\":\"d534755c5412fa42\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/defaultMarkdownExtension.js\":\"ab8cb8aa7df02cde\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/extensions.js\":\"5dbffe99ecafa8ec\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/renderMarkdownHtml.js\":\"0f1ebdebf996ab23\",\"/knowledge-medium/pr-preview/pr-1984/src/minimal-editor.js\":\"610f1c7f8d546b30\",\"/knowledge-medium/pr-preview/pr-1984/src/paste/armedCut.js\":\"76f4fcd3ae2773fd\",\"/knowledge-medium/pr-preview/pr-1984/src/paste/captureMediaVerb.js\":\"111e19cbc2e13675\",\"/knowledge-medium/pr-preview/pr-1984/src/paste/clipboard.js\":\"58ddedf63cb6ab62\",\"/knowledge-medium/pr-preview/pr-1984/src/paste/decision.js\":\"a2fa318e6b14bf67\",\"/knowledge-medium/pr-preview/pr-1984/src/paste/operations.js\":\"09338287d0bd6e1e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/account-header/AccountHeaderItem.js\":\"80d7bfd74c6b0934\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/account-header/index.js\":\"764305338f5c4129\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"099379e520fd8d9b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/askAgent.js\":\"62fa52d82acef084\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/askedStore.js\":\"486db1d08e0c5d70\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"19053eee6430857e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/chipState.js\":\"85f6121c2535f2bd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/dataExtension.js\":\"b61f840befd4e928\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/index.js\":\"818c3a4210251818\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"8d26897ee28c6acf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/retryAgent.js\":\"783a47857125920a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/schema.js\":\"479da33506983168\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/AgentTokensDialog.js\":\"c6be5f4def523ecb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/BridgePairingDialog.js\":\"a41d09efe5b5859b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/addMedia.js\":\"04f97cd6f42b98f2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/backlinks.js\":\"693e6be9bf0c5b1a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/block.js\":\"0a6bf95b994a01b0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/context.js\":\"37d6ada69543b3d6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/displayIds.js\":\"ae8f17922084d7f8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/index.js\":\"65a4056b3a21db5a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/outline.js\":\"1976b415382f91c0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/properties.js\":\"08fa3ebbff7b3820\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/refs.js\":\"2167705f3c5bbbf6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"3e85f318c1da6366\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/search.js\":\"be8fe76d73a9172c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/shared.js\":\"bf3d6ecd0c4b8c97\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"4c95b5a603b2b2ef\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/text.js\":\"65c658e7c07407ca\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentWrites.js\":\"8b7608e204b9cd75\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/authoringCatalog.js\":\"ae3800e8e083d2b0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/blockRefTargets.js\":\"54920bab01cca0f7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/bridge.js\":\"5d6cbb9c68d31aca\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/bridgeLoop.js\":\"669efaa7eb0c282b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/changeHistory.js\":\"96565e886f231179\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/commands.js\":\"65fed8b53b642f2a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/commentsCommands.js\":\"acfc4fa94c4042e5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/dataExtension.js\":\"708c80cbc146edae\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/dataModelGuide.js\":\"38e183720f52bf06\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/dayPropertyInputs.js\":\"5ea7edf277c9d02f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/describeRuntime.js\":\"70c58bce19ecc792\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/extensionLint.js\":\"d129130330d01c90\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/grainAudit.js\":\"e0b93f5b2c1ca297\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/healthCommand.js\":\"d8609c2d6a230ec6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/index.js\":\"166874075c21f800\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/presetIdentity.js\":\"f5005c9d08e0dd00\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"06c268debe5cb824\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/readMedia.js\":\"c0bf6b62f8be7cc3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/schema.js\":\"802980a3b959ea2b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/serialization.js\":\"6c2b64e46b1cf13d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/targets.js\":\"cfa872f68522f355\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/tokens.js\":\"2865676545ec4910\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/watchEvents.js\":\"090849e93ad27841\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/workspaceGuard.js\":\"a3caf77571c287a6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/writeCommands.js\":\"965f3ec7ab602e43\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/AliasCollisionToast.js\":\"8a1d6003d9b76890\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/DuplicateNameBanner.js\":\"41a11993ba4ae75d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/collisionMerge.js\":\"93974ce5e89a02a7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/dataExtension.js\":\"ba8c42ea7fedc48c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/index.js\":\"9dccdafdbfda05fd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/mergeCollisionAction.js\":\"448581e31b587f90\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/pageStyling.js\":\"47fa02667369e56d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/rejectionToast.js\":\"78890313a8567364\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/syncProcessor.js\":\"85af8b98f19dfff2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/actions.js\":\"1c3a4838138f36ab\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/addComment.js\":\"30bcb347814696f5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/anchor.js\":\"5c65777c64e674f5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/anchorState.js\":\"937ccbf71e673c8a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/commentCard.js\":\"8929aebc1460cd47\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/commentLinks.js\":\"37422f7b127b403b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/commentMoveActions.js\":\"a2212a809e0a10ff\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/commentTargetPicker.js\":\"11789795801d7957\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/confirmThreadDeletion.js\":\"d6a514f2c2ea49a3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/container.js\":\"e91b16e89de303b9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/dataExtension.js\":\"7b10280e91db71b1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/deleteComment.js\":\"c3a345e24f420394\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/highlights.js\":\"f31f1cbd8b5bdae2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/index.js\":\"be61113d2640aec2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/linkedCommentsPill.js\":\"4f9acc1b1fabb212\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/margin.js\":\"2cf17be17be355b4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/marginAnchorLinks.js\":\"7ea53c7a623c7998\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/marginSchema.js\":\"c26a5afdca0e2d59\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/newComment.js\":\"146ecb427b66af08\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/placement.js\":\"83b88bed71ca3d5f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/queries.js\":\"04ed53b9d2dcf790\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/quotePosition.js\":\"d8f1b76cb682b2c9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/quotedIn.js\":\"8af7b63e887d465f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/quotedRange.js\":\"e69590f3ffb6c2a9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/rangeRefs.js\":\"08348d0418ff39c9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/readHighlights.js\":\"48d21864cebb15e3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/readSelection.js\":\"d00954827785f50e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/readSelectionUi.js\":\"8dc85b2853b5309c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/reanchor.js\":\"223d93ed988e8e0c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/schema.js\":\"ad565d48588732e4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/scope.js\":\"cf6e1712fcd681ea\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/scopeThreads.js\":\"ce5e6ee3ef285685\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/splitRetarget.js\":\"0e43a6877a79bc26\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/suggestionCard.js\":\"cec9e39689f80c3e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/suggestions.js\":\"87e6471a1a385f98\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/summaries.js\":\"cd16ac056973a36c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/summaryBatch.js\":\"4aebe97b08f3993f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/surface.js\":\"71d9a991ac2d54f0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/threadNavigation.js\":\"159611f4d9713084\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/threads.js\":\"bd6994145b1fd711\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/ui.js\":\"f17c40b13ef9280a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/uiStore.js\":\"bf8f47dbbed3363b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/app-intents/appIntents.js\":\"2621ea5f973dc280\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/app-intents/confirmSharedContent.js\":\"29c540c593dbe5fb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/app-intents/index.js\":\"311268b283a7c6c3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/app-update-prompt/index.js\":\"98c10365ba156057\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/app-update-prompt/status.js\":\"07dc18b8088b294a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"e7c3498f6da0d8fb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/MediaBlockRenderer.js\":\"c01788fa93706f72\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/MediaDownLaneReplicator.js\":\"6878816f7e6efa2c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/MediaUploadReconciler.js\":\"b4a2b02cfbcda11f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/assetDownLane.js\":\"99d2fa33c6aebf9c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/assetResolver.js\":\"8e7abce4cbc1118b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/assetUpload.js\":\"d861061fa12dddfb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/attachmentCleanerIO.js\":\"1e0a3800dff17bef\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/supabaseAuditIO.js\":\"ff7fab8932c166a0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/blobStore.js\":\"bd07391e15e57b53\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/browserMedia.js\":\"71e2b57bc494fde0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/byteStore.js\":\"01cf4f67ffe11e4c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/cleanerIO.js\":\"de398ddebad98dbc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/cleanupAttachments.js\":\"251587261d922954\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/dataExtension.js\":\"3efb4bb0049a8c81\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/downLane.js\":\"2f9fc75e2b9f093f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/index.js\":\"f68b6339960b9272\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/insertImageContribution.js\":\"cc892d09e4808bf8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/laneArming.js\":\"c3dff77449ccf1be\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/laneLock.js\":\"e40413bc47f0266c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/mediaBlock.js\":\"c6bd29ffc92f509b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/mediaCapture.js\":\"0d7898a98b55dcdf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/mediaLanes.js\":\"18140b24b530abe4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/mediaViewers.js\":\"4a5e7f62587b1f36\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/mediaViewersFacet.js\":\"723b0ea6eafaab38\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/pasteCapture.js\":\"fea9b25d2aeca352\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/resolver.js\":\"3f8f73040dadbc8f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/retryUploadsAction.js\":\"768dd0f4d65eefbe\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/storagePaths.js\":\"e23bf3c51c77e442\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/uploadDrain.js\":\"1affdc8fd55baa84\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/uploadLaneStatus.js\":\"bd8b5b665d2c1c93\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/uploadReconcile.js\":\"cb0a5b407c936be0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/uploadRecovery.js\":\"2d23f2a9e139f39c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/uploadStore.js\":\"8a3ce0d752537f15\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/useAssetObjectUrl.js\":\"2b441e43c8373c8f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"f887460b37ad279f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks-view/BacklinksViewSection.js\":\"9cbe8b136474ea27\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks-view/facet.js\":\"426640bbebfd43ff\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks-view/index.js\":\"5259e3d21b665e42\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks-view/prop.js\":\"01e1588a63881409\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/BacklinkFilters.js\":\"ff5de1cefb1c91d5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"5f5e8d7950e022b0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/BlockEntry.js\":\"d66227519f7b183b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/LinkedReferences.js\":\"86d9ae4cbc140640\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"4dab6ed5d787965f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/dailyNoteDefaults.js\":\"cda5a7b13e14e68e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/dataExtension.js\":\"9fecaf0a6a5e9437\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/edgeExclusions.js\":\"8fe18095db53b203\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/filterProperty.js\":\"b405974a150954e3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/index.js\":\"9ba91fae2aa14802\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"9c8d90ec7d105540\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/applies.js\":\"19bef3919f9fcbbe\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/countQuery.js\":\"6a3934a85c07a5b1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/expansionStore.js\":\"ac18fd2f040a7a9d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/index.js\":\"9c5833c6e149a573\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"2cc2c879f945d9de\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/presentationInvalidation.js\":\"2e4c6a6f264ba50a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/propertyEditorOverride.js\":\"04cc8441af442fde\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/propertyFilter.js\":\"ebc0af449fa1c5b9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/query.js\":\"45bdf25de815eeb0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/resolveFilter.js\":\"e5e016c5ce0a5860\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/sourceBatch.js\":\"db37f8266b2edf50\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/sources.js\":\"950e6cf78e3e9301\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/useBacklinks.js\":\"68917983068094e8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"19c39e3d1ff7dbe5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/birthday/BirthdayCelebration.js\":\"ed47e1fd91376a7f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/birthday/BirthdayOverlay.js\":\"77939db258b493e9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/birthday/gate.js\":\"a7b953f1fa671023\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/birthday/index.js\":\"942e83b230cc0306\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/birthday/wolfTheme.js\":\"907ab1cb9b1aa981\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-drag/BlockDragLayer.js\":\"ba3312e9c76ea957\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-drag/dragController.js\":\"70f792bd859976fb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-drag/dropTarget.js\":\"dd4c0cf7b73b8c1a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-drag/index.js\":\"0660c82a7b1697dc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-drag/projection.js\":\"ff310c412d85c468\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-info/BlockMetaCard.js\":\"487a29f520224e12\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-info/index.js\":\"6bfd0b2c8951f95f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/AddTagDialog.js\":\"289e7988a17e6b29\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"0638f55f4faf0f36\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/TagNameIssueHint.js\":\"0beed12ca25057f2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/addTagAction.js\":\"9d9cf4f487acf5d7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/appendTag.js\":\"11aac8a5b118968f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/config.js\":\"b4c8737c5259a24c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/dataExtension.js\":\"879b0dd91bcff395\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/index.js\":\"88dfe630a9eebc63\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/propertyEditorOverride.js\":\"1aa08e1ed3402691\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/BreadcrumbList.js\":\"e476eff19127ccbf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"6289025684837b9a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/Breadcrumbs.js\":\"b69e36c0d4d91857\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"f8bfc5bd34e19cf6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"1b4d63f0ceeb6c86\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/index.js\":\"46082feceb7d25c6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"324cf54eb5714c5a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/CharacterCountItem.js\":\"5ea8c53231914bc3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/ProfilePropertyEditor.js\":\"57d00078ec5dabbe\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/actions.js\":\"104391d5aff181b9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/blockType.js\":\"0753c6935684d889\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/charCount.js\":\"f2fd46db6dc5cb84\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/dataExtension.js\":\"9dbed40f75bf90ca\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/index.js\":\"b3a296896cbfe318\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/profiles.js\":\"7db90b46d3dd695c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/properties.js\":\"0cbff0c41110ac76\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/subtree.js\":\"80e644ccae8d5d98\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/textCounts.js\":\"59eb6a1a3844d9a2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/colemak-keybindings/index.js\":\"35461ed3ad423175\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/CommandPalette.js\":\"88527a7a7c150695\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/HeaderItem.js\":\"296428c9b6b7a5a2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/context.js\":\"2c1eee94e35d7bc9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/index.js\":\"dbfec49e174c8056\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/selection.js\":\"d8bb96f69c06adca\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/toggleStore.js\":\"aab615f409120bcc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/useCommandPaletteActions.js\":\"47933d05133f16f5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/ContributorBadges.js\":\"a52b29ae975efac1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/ProfilePicture.js\":\"b1afd7047865715a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/author.js\":\"ba93c3f2fd3d12eb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/codeMirrorExtensions.js\":\"5052417cc29be31c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/dataExtension.js\":\"4b281b2c42027336\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/index.js\":\"96315b8eca3816d5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/mentionAutocomplete.js\":\"7aeb08ce9d2630b3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/processor.js\":\"fd24676319238924\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/profiles.js\":\"2d8b2c5890572ef7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/queries.js\":\"4aec2bc830b76ca3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/schema.js\":\"5ee8a14975d4ae53\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/useCommentAuthor.js\":\"06ffdbca76133da6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"a0220190ed5790a4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/cursor-follows-scroll/followOrigin.js\":\"bf7132061fb8f675\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/cursor-follows-scroll/index.js\":\"884dac020731350b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"9ff5d7c0200c6708\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"de94d7dd56f908d7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/CalendarGrid.js\":\"007641ea1a221ceb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DailyNotePicker.js\":\"7ddacb92bd398247\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"1d68ae5a02b5e190\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DateNavDecorator.js\":\"d3019766cc43497f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DateScrubOverlay.js\":\"785233bec6eb05f0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DayPropertyControl.js\":\"af1d5292b8a0979a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DayValueReferenceControl.js\":\"eac736a98bb0c1c4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/HeaderItem.js\":\"f4208527e29ea5fa\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/ReschedulePicker.js\":\"2d0a9a714132b0c7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/SpreadDatesDialog.js\":\"b078c5ee7647bc5a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/actions.js\":\"9657a173218efac6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/blockDateAdapter.js\":\"c161d1492b74b975\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/calendar.js\":\"da6e5b202a5d9dd1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dailyNotes.js\":\"e6b5ccae333ff81c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dataExtension.js\":\"d83789a839e2f768\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dateScrubActions.js\":\"e726187ea5dd37d4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dateScrubGesture.js\":\"2b302e6cfa9e23dd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dateScrubGestureActions.js\":\"e24c5c03632505f0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dateScrubRecognizer.js\":\"6696a139cdd529c1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dayProperty.js\":\"2974c21c0bae54c5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"013cb059cdbbb411\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/deletionGuard.js\":\"498171cf22e0f34e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dueQuery.js\":\"16f9a638274040e4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/index.js\":\"6d956bea28255282\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/landing.js\":\"038f88b7ed27f082\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/localSchema.js\":\"320437a4646ac621\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/referenceDateAdapter.js\":\"a82913fb3987d517\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/rescheduleAction.js\":\"b08cf8e0248f848c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/schema.js\":\"59b0a989112e42c3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/spreadBlockDates.js\":\"32d8c5b6ed92dc26\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/spreadDatesAction.js\":\"c4e2fbaf17164cda\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/today.js\":\"1dfe7f51bdf5b29a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"578ee340a9659420\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"987e636d3e108c3f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/audit.js\":\"856f489b1bfb9fae\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/auditAction.js\":\"2481b442afd4a6fe\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/auditRanges.js\":\"48b3855b25159b74\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/diagnosticsSource.js\":\"2469251d9135638a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/divergenceScan.js\":\"5ceb1b395c17e660\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/index.js\":\"9b83e64aabc0c61d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/propertyChildrenChecks.js\":\"58f5e60d1e15d168\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/referencesMirror.js\":\"ca44307c4640b075\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/rowJson.js\":\"5b2dab13db31ea03\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/schedule.js\":\"c776650dd412d6fe\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/store.js\":\"9778a04019689f7c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-maintenance/action.js\":\"99082031d664736c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-maintenance/index.js\":\"5f26b9351242178a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-maintenance/plugin.js\":\"82a9a539eb30dbc3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"280bfd00079aee1a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/actions.js\":\"53cd605f211f1262\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/changeMarker.js\":\"6fcbf571fcbd984f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/diagnostics.js\":\"e0ee905290cdc7dd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/fileSystemAccess.js\":\"c99e934e4622010a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/filenames.js\":\"3c69daa1752ed258\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/index.js\":\"2a9666a62adc4558\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/mirror.js\":\"a64710808ed2de5a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/runLock.js\":\"ab99d27c83660253\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/runtimeHealth.js\":\"f806f6cf21f9144e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/schedule.js\":\"7d8e8c048dcb6996\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/store.js\":\"bc539b3d03b80284\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/default-themes/index.js\":\"b00bc4b0ed7bd39f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/default-themes/themes.js\":\"bee4318da753800b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/diagnostics/facet.js\":\"f213217099039cff\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/diagnostics/useDiagnostics.js\":\"bda95b12f1e2b2ec\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extension-prompts/dismissals.js\":\"72443db721407447\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extension-prompts/index.js\":\"f597ffd196f31cf3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extension-prompts/status.js\":\"76729f583a9442e6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extension-prompts/store.js\":\"374062da07812e0e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"32927eebbd85fff0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/ExtensionsSettings.js\":\"6bb1e1e9ad25df3a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/actions.js\":\"9660da1d6f6c5e46\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/config.js\":\"c50133e9abf88e1d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/dataExtension.js\":\"1458288ea7b676e2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/effect.js\":\"2f04b9a3bc6b8380\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/index.js\":\"be1aa6d260c12aca\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/propertyEditorOverride.js\":\"f92f40462b6083a7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/useToggleTree.js\":\"aeafca2dd555d966\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extract-type/ExtractTypeDialog.js\":\"3f4b599e31d3ce31\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"e01e36849a70c7f9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extract-type/PropertyShapePicker.js\":\"f074b9396a6f8e19\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extract-type/action.js\":\"55331364bf2c90c1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extract-type/index.js\":\"0464cdc18c2699fb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/FindReplaceDialog.js\":\"205f1fe977771bea\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/HeaderItem.js\":\"2bfd2bdb204304d9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/dataExtension.js\":\"11c53c74b962395e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/index.js\":\"a69dbd15e50219e4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/search.js\":\"ce4557254e0445ea\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/toggleStore.js\":\"ffdc0d6cbc937de6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/LocationPropertyEditor.js\":\"f97a705aea0000e1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/MapView.js\":\"12148595e753c5ed\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/blockTypes.js\":\"637c83cdb931ae7f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/codeMirrorExtensions.js\":\"9ea3cdf87b97b0e4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/createOrFindPlace.js\":\"4ef7560a5e3df7fa\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/currentLocation.js\":\"52c275de0eadb39b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/dataExtension.js\":\"ab1fd004dcc314bf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/geoContentDecorator.js\":\"2a4e20768ebf9fa4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/googlePlacesClient.js\":\"f258acc19e6aafcd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/index.js\":\"fbcbb8ad7951d3da\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/locationsPage.js\":\"68951b811f096748\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/mapViewport.js\":\"3fbc64d197709444\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/pickCurrentLocation.js\":\"612a93feeca040fa\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/placeAutocomplete.js\":\"e132d9f441b1952e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/placeNameCollision.js\":\"487525ae9cec7e71\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/properties.js\":\"37de35910d53b92f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/propertyEditorOverrides.js\":\"aa2d35607d45eddf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/query.js\":\"6a33df98e51c982d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/usePlaceSearch.js\":\"f48f2864752e59d1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"72d3269b63e088e2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"b8e1915df85b68ff\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"810ac16a7fb5b6a0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/config.js\":\"55ee656b0fa54f6f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/dataExtension.js\":\"0a4bc0214838a326\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/facet.js\":\"9ddecb1e7c32bdc3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/grouping.js\":\"15593193acc03b9a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/index.js\":\"9167eed33374b121\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"b8e8de18589f85c9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/query.js\":\"9bac35be09a4aea6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/resolveConfig.js\":\"a1f80074de7061db\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"564ee153101a68f8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"981dc59b4635f12a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/HtmlDocumentContent.js\":\"27c50a06f9b7a443\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/HtmlFrame.js\":\"0bdf26756c8954bd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/actions.js\":\"6c38b4754685776a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/blockType.js\":\"32e184ae6ded0fb4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/confirmRunScripts.js\":\"610f5fbc3e09c409\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/dataExtension.js\":\"02bbda0d67cfd5fc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/frameAnnotations.js\":\"9256f8203dd28910\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/frameDocument.js\":\"2f0c31251ef2fa1f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/frameTheme.js\":\"0fa45a9b019978ec\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/index.js\":\"eae327599d7887fa\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/scriptConsent.js\":\"bc3d243e017ad5f8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/sourceMap.js\":\"41daec7177231d8a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/useDocumentScripts.js\":\"df86bd6bc64cfda4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/index.js\":\"d6d9ede4dc54c8c4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/record.js\":\"da6847c5511db633\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/recordStore.js\":\"93a97fed8a34c1a2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/responsiveness.js\":\"191ae5e62ab89b58\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/schedule.js\":\"ddcb3a9c17c57c4b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/sessionContext.js\":\"579495c075a299b6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"0ed459adc76c784c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"bd46dc8a96bc4eaf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/actions.js\":\"f46467308db0b46e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/config.js\":\"0168bc151eb67e7c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/dataExtension.js\":\"2587684d3b030dee\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/effect.js\":\"a358e29c21662a8e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/index.js\":\"16ea374502c0a50d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/keyCapture.js\":\"f24614f581f3d8b3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/overrideStore.js\":\"6c7637be7c7f32f3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"e30d6f5d0521913a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/HeaderItem.js\":\"7cf774b4262fc78b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/LeftSidebar.js\":\"a5e9057e0cd5f08d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/actions.js\":\"47c17ffe4d8286e8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/facet.js\":\"f8f105a963038d36\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/index.js\":\"b7da68de6a56be03\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/shortcuts.js\":\"25986ce53911f2ba\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/toggleStore.js\":\"73a68b8acae53c3c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/merge-blocks/MergePicker.js\":\"b5637e7569b81c70\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/merge-blocks/index.js\":\"c21f9d3d5a162688\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/merge-blocks/mergeAction.js\":\"5852467eba87ed3f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/merge-blocks/strategy.js\":\"628ae7e520b12b68\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-bottom-nav/Button.js\":\"2549cefc7f4996ae\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"ccffcefe5b898c41\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-bottom-nav/defaultItems.js\":\"d173ea8756f72b18\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-bottom-nav/facet.js\":\"43dd610711e5c9a5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-bottom-nav/index.js\":\"b87b5d3577ededcc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"b579f38dd5e04648\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-keyboard-toolbar/actions.js\":\"5e25d534745c5ac4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"9095271585386c3f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-keyboard-toolbar/facet.js\":\"7b02b04e84737750\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-keyboard-toolbar/index.js\":\"4bf1a8d7153c95ea\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/MoveDestinationPicker.js\":\"d6c27c4feabf7c50\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/blockSubtreeMembership.js\":\"c27b526495341e6b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/contextMenuItem.js\":\"b0a8ff80e8b9ed09\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/index.js\":\"dad7e4ab65d54907\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/moveAction.js\":\"73eb479d53e4cd28\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/moveBlocks.js\":\"edf2708d2cecfc54\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/selectionAfterMove.js\":\"cf74bc3fb310d221\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/TutorialBanner.js\":\"1532a462dd9ff78a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/action.js\":\"185adc40b08a4b05\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/bannerDismissal.js\":\"531bda87c48a33a0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/documents/cheatSheet.js\":\"d0d1c3d8f33e1b18\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/index.js\":\"ac16744c9ee6d735\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/keys.js\":\"d3c2cf90d1447223\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/landing.js\":\"c9d836f558cb901f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/outline.js\":\"c69e6b74be036ef6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/seed.js\":\"3680028f4548a301\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/PerfTrendDialog.js\":\"86f1687f2d0bce58\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/analyze.js\":\"bdfc6da097665815\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/diagnosticsSource.js\":\"20eca578863a4702\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/index.js\":\"e2d163ceb3e2600b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/load.js\":\"acf702c83ed59044\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/monitorRun.js\":\"215b26bec2cd5c94\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/schedule.js\":\"76d924668de887f1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/series.js\":\"f8d440d8e3b75bbf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/store.js\":\"40013c4b8f43b2a4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/trendAction.js\":\"8b7aa448c2c4eca3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/verdict.js\":\"bb2da03da0d6e07b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/plain-outliner/clickToEditAction.js\":\"68eae0d4dfaa6490\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/plain-outliner/index.js\":\"a5a3d53176e8678d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/plain-outliner/interactions.js\":\"dd2439180433dc22\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"65802c4b770d16c2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/MigrationGate.js\":\"9c01b8632ae69808\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/MigrationGateDialog.js\":\"2a8d67311c8f64f9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/action.js\":\"6aaf6159ef0f5362\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/index.js\":\"21bb8399b5fddb91\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/localRunMessage.js\":\"0437d229723485a2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/plugin.js\":\"37b81a9bb260afc8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/progressReport.js\":\"ceb1d93ca9fdcba7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/sweepProgress.js\":\"3a26d10bb520f645\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/FieldRowRenderer.js\":\"ce6854bfe429a241\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/ValueRowRenderer.js\":\"307c1bb296d51af6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/actions.js\":\"722785dde02e53bf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/autocomplete.js\":\"9e8181776db0e6b9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/fieldRow.js\":\"40884b11bbb2258a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/index.js\":\"239c43af1436995e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/referenceWarning.js\":\"f1041a2874185975\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/valueAutocomplete.js\":\"f5491dfebb17966a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/valueSchema.js\":\"a0cdf7edf5fc7dc8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/HeaderItem.js\":\"45658ca20afa319d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/QuickFind.js\":\"633d6c3963749a07\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/index.js\":\"8f03590cf35dc223\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/recents.js\":\"d5422a8ca4cf19cc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/resultItems.js\":\"080379b8f83fdffb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/selection.js\":\"31e71d53adcdebb7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/toggleStore.js\":\"689b48f702cbd779\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/recents/HeaderItem.js\":\"72b7d527aa8570d9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/recents/RecentsPageBlockRenderer.js\":\"b0c4716a5fb26922\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/recents/grouping.js\":\"54b7d29dfd654597\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/recents/index.js\":\"ec45e01830bc8cdc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/recents/target.js\":\"2811536a0d3d2688\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/codeMirrorExtensions.js\":\"7a398bbd0a528f3e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/contentPrefill.js\":\"b18e8d47b7ae31e6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/dataExtension.js\":\"80d75b1b63e86bd5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/index.js\":\"d312878d0647ad98\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"c9527b64bb8efc24\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/invalidation.js\":\"032820418303e444\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/localSchema.js\":\"5f2d67c8b4ade73a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/blockrefs/index.js\":\"2b0ec835847ad6ed\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"4202b9540daddf83\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/index.js\":\"4433f917b592c6d3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/referenceNode.js\":\"5df58f37b9a23bbd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/remark-reference-occurrences.js\":\"a25b92a96406b956\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"03e3ca98042ab511\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/wikilinks/index.js\":\"ba68613857fa7f1a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"f740bda6eb044070\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"6e866ef27efcd351\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/mergeRetargetProcessor.js\":\"c107c8bbc93a12e5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/parseFence.js\":\"845cb0617ab3f512\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/referenceParser.js\":\"5644250bcaaee88f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/referenceProjection.js\":\"d38a6f9f3b049904\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/referencesProcessor.js\":\"3db95ffe223b2f6d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/renameProcessor.js\":\"e01c76d2db8c8053\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/spanReplacement.js\":\"e8da81b0f5246f79\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/rich-paste/htmlToOutline.js\":\"51532388f1b5da11\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/rich-paste/index.js\":\"83c482d3c23acb5d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/rich-paste/normalizeClipboardDom.js\":\"1c82081d4583bb19\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/rich-paste/pasteDecision.js\":\"af6c38b030c9e4ea\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/action.js\":\"31091ee7f5b1dc21\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/blockIds.js\":\"94e72c7ad15090d7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/content.js\":\"051dfae98a57f94f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/effect.js\":\"b00e8e881253f899\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/ids.js\":\"32f0a4db5fc61dc0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/import.js\":\"4914b53528543744\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/index.js\":\"f6b962f0945845a3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/plan.js\":\"28fa74051b4819cc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/plugin.js\":\"923312fa74da2dab\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/promotion.js\":\"56546e300c78c0c6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/properties.js\":\"8e324ff98169777e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/references.js\":\"70acb0adaf3e393a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/report.js\":\"15ba09acb88e55a5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/roamMemo.js\":\"f64c3e17542ce2c7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/runtime.js\":\"480973652c4e2215\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/schemaReconciliation.js\":\"2bf44180c5398756\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/srsMarkers.js\":\"c67433390499206b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/todo.js\":\"649731236512e92d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/typeCandidates.js\":\"e957e5de51c1c0ac\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/types.js\":\"5431432c95ac6904\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/search-health/index.js\":\"43adad88147adf66\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/search-health/store.js\":\"aef2ef46555927df\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/HeaderItem.js\":\"ece1389eea02b1d0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"84f5980caf961d93\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/index.js\":\"b88c692fe8e877db\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/model.js\":\"16dd2b0619f5155d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/toggleStore.js\":\"990b62899da1c16d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/useKeyInspector.js\":\"e3979019c42c00ff\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"2c40e6d7fce93ee9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/ShellDecorator.js\":\"f8fb38ec3f1fb565\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/actions.js\":\"bdcbd38ffbae4192\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/exclusionsFacet.js\":\"19f8583ebc4413fd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/index.js\":\"c30d8dbad9f78326\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/shell.js\":\"2fee5861dc789f86\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/surface.js\":\"c0285c1865aa8a63\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/walker.js\":\"1affa87cf6e9250a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/RescheduleToast.js\":\"f8a17c5218826ecf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/dataExtension.js\":\"c7e4be8bb0b63031\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/index.js\":\"48cb195068b35c0b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/indicator.js\":\"b7102e8878a345bd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/moveSrsState.js\":\"634d6af08bedfc27\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"dc9ad15a6c0174e0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/scheduler.js\":\"7ac5d7a39df3208f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/schema.js\":\"3ccb79044ba97b3b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"b205a96da798b3ab\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/srsClipboard.js\":\"c5b357d24ce5e265\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"c0b55070777dfb61\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/DailyNoteReviewHint.js\":\"c6f85faa131d4807\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/DeckPicker.js\":\"e32401ddaa8f218d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/ReviewControls.js\":\"e4e558b6190e4ee7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/ReviewDeckRenderer.js\":\"f4dc0d0d10eec90e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/ReviewSession.js\":\"4a2573511eaf60f9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/actions.js\":\"ae6f64cb636a4c48\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/archive.js\":\"8c27a87bbf1f9383\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/dataExtension.js\":\"6977c75312b9f98c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/deck.js\":\"5bd52bba52ed773e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/dueQuery.js\":\"b2dd6cee8c50c6eb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/gradeDecision.js\":\"77e4e212dfe8d630\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/index.js\":\"def1cd7aaa0b205d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/keyHints.js\":\"d80208c3488ac486\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/reviewCardLayout.js\":\"195bf0e9eb71a3c1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/reviewProgress.js\":\"b66fe9ed74a1227d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/schema.js\":\"a7b2426794c20267\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/useDueCards.js\":\"2bb105fbc1a064cd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/startup-metrics/index.js\":\"bb9c2bfc5df61892\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/startup-metrics/record.js\":\"9518fff23e704786\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/storage-persistence/index.js\":\"b0b53de46fc6a8a6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/storage-persistence/persistenceStatus.js\":\"13014a1608d0ed11\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/storage-persistence/requestAction.js\":\"0284d150be7baf41\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/supertags/TypeChipsDecorator.js\":\"7e80f3e45f0a410e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/supertags/codeMirrorExtensions.js\":\"54d3a4e2769bff40\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/supertags/index.js\":\"7b6c344991bffb9f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/supertags/typeAutocomplete.js\":\"df3697d9ee3ba39d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"4cdd35259e151014\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/actions.js\":\"e7a24ce3d0a3d49f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/anchor.js\":\"06c7675cf81d05a6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/events.js\":\"7d85a54d611927ef\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/gestureActions.js\":\"5f81cdbddf091303\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/index.js\":\"f7038c8e6dfb2c81\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"9dfb07892e6aa4a8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/sync-metrics/collect.js\":\"ade816f4643c1ddf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/sync-metrics/index.js\":\"5a03a3f66616e01c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/sync-metrics/record.js\":\"decbf78c6049e3ef\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/RejectionDialog.js\":\"7836b1309badfbec\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/SystemStatusHeaderItem.js\":\"36d9cad7b3076f40\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/index.js\":\"5cce59f8e11c7fb5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/model.js\":\"307b68d560c5ea5d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/queueCounts.js\":\"bcd53a76afc64ce3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/rejectedHelpers.js\":\"a808d2a2ee65cc50\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/rematerializeAction.js\":\"6340e7cce3b069e7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/useHysteresis.js\":\"c206e57c25ff1813\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/ColumnHeaders.js\":\"0087dd4cc6fffc9c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/QueryUi.js\":\"4f28a2fa5658fd2a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/TableLayout.js\":\"990e64d30e746564\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/actions.js\":\"d060cf2bfc471085\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/cellEdits.js\":\"69851e099202ca65\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/childrenViews.js\":\"bb3e0bacc0a81730\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/columns.js\":\"c892dc723ce09010\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/controller.js\":\"537066b03f863c7d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/convert.js\":\"7fe4234b7087ad37\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/dataExtension.js\":\"5641eb94db54d83c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/index.js\":\"1202d8c5c707953a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/keys.js\":\"d7d2a059cda59df7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/model.js\":\"f7dffed8687e13b0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/QueryText.js\":\"5490a7a2613d06db\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/backfill.js\":\"7cd40bdab90ab6c4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/completion.js\":\"5e7a9d397bd738e4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/format.js\":\"01fe508f531349b3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/parse.js\":\"633d8bf3710cfa9b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/queryValue.js\":\"4bcae2045dcc87b8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/registrations.js\":\"1f926438fa974a37\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/source.js\":\"eab726c3fe3c6e64\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/registry.js\":\"aaf33220868f8eed\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/rowGutter.js\":\"d47c0448fec3f737\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/rowVerbs.js\":\"71dd2e38e0d175d2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/schema.js\":\"7cb35876a9d9a9b8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/sort.js\":\"c5557078457ee96a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/theme-toggle/effect.js\":\"8fa2a2ef3dac6b82\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/theme-toggle/index.js\":\"b51d805a5d81a448\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/theme-toggle/theme.js\":\"80ecc2e687548857\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/todo/actions.js\":\"1472566e017c4ee7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/todo/dataExtension.js\":\"61e6f0164783fc61\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/todo/index.js\":\"6d61885c3be88439\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/todo/schema.js\":\"e28440d58f867872\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/TouchSelectionLayer.js\":\"fcdc0b6e23b8f241\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/actions.js\":\"65aea1e00c4288d1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/defaultItems.js\":\"b96c51d0561b50f2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/facet.js\":\"14ee1b20849fce8c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/holdRecognizer.js\":\"7edacdcfe2de0af7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/index.js\":\"5c0242b6de596a4f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/update-indicator/UpdateIndicator.js\":\"ef7bac7b2c609519\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/update-indicator/index.js\":\"fad4a86c0c6b534c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/update-indicator/loadTimes.js\":\"bed35b636cb6f0dd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/VideoNotesRenderer.js\":\"e02bd69ec25342c5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/VideoPlayerRenderer.js\":\"c9937b8c23d3131b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/VideoTimeStamp.js\":\"0390fcaf9731745d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/actions.js\":\"f640a18874f5a1ba\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/index.js\":\"e16ec0ce4cff8ae9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/markdown.js\":\"10110a340f68c572\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/notes.js\":\"4d2d823122fdca71\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/registry.js\":\"f0eb4edf0cba2baf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/remark-timestamps.js\":\"a4136731b5c5d18d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/view.js\":\"480d9d11f66d8413\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-link-hints/LinkHints.js\":\"e008604bc778a933\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-link-hints/index.js\":\"5a6df715cc57f9d7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-link-hints/model.js\":\"268ec6b97b52f0a3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-link-hints/settings.js\":\"28c829aa0ab4ffe8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-normal-mode/actions.js\":\"55d89dd2c8242fc6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-normal-mode/index.js\":\"7c605e806d7d6cca\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-normal-mode/interactions.js\":\"f63e1a8be008eee2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/workspace-header/index.js\":\"405f195e937ab3b8\",\"/knowledge-medium/pr-preview/pr-1984/src/registerServiceWorker.js\":\"2a2879a30ceb80db\",\"/knowledge-medium/pr-preview/pr-1984/src/requestPersistentStorage.js\":\"34453b56d2cf3c66\",\"/knowledge-medium/pr-preview/pr-1984/src/services/authRequestDeadline.js\":\"962533ad39c52b0e\",\"/knowledge-medium/pr-preview/pr-1984/src/services/authStorage.js\":\"c5db9c240dd9b31a\",\"/knowledge-medium/pr-preview/pr-1984/src/services/powersync.js\":\"f9949109082cd07b\",\"/knowledge-medium/pr-preview/pr-1984/src/services/supabase.js\":\"4b58e7f3e4730f85\",\"/knowledge-medium/pr-preview/pr-1984/src/services/uploadErrorClassifier.js\":\"0680708ec7b97659\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/ActiveContexts.js\":\"8e407bc8f40a2a2f\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/HotkeyReconciler.js\":\"9bdfbe0158919119\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/WipeLocalDataDialog.js\":\"020d3fa382db769d\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/actionDispatch.js\":\"e1cee1b4d364359d\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/actionKeyHints.js\":\"540fc5b66e589a23\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/actionRefItems.js\":\"3a35d422e2832d58\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/applyKeybindingOverrides.js\":\"5bc590ff8e817340\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/blockActions.js\":\"ed1c40a9d95b4077\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/blockMergeGesture.js\":\"88d640aabb2031e4\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/canonicalizeChord.js\":\"f41ccf52e0f78156\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/defaultContexts.js\":\"92c77ab6aaa8aee8\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/defaultShortcuts.js\":\"4dac8261ff8f96bf\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/effectiveActions.js\":\"6fd202031527f6cc\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/formatChord.js\":\"cc12b47ae9666f4f\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/gestureAction.js\":\"4c19704adf34da61\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/gestureBinding.js\":\"a6cd3d2b41367803\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/holdRegistry.js\":\"4e39e7d47b7da7df\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/keybindingConflicts.js\":\"04894385119e6ebd\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/keybindingOverrides.js\":\"7f49d6272dbf3ff7\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/pointerAction.js\":\"0d65c86f12e85515\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/resolve.js\":\"22870d40cb50aedd\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/runAction.js\":\"dc10eed7f0a8b4d8\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/sequenceMatcher.js\":\"716bdf33b6f45b07\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/types.js\":\"aa3a3f2adf1abefa\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/useActionContext.js\":\"38f0ab9f9458ab20\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/useActionDiscovery.js\":\"852694272f55d2be\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/utils.js\":\"f62cf6ef9cf06604\",\"/knowledge-medium/pr-preview/pr-1984/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1984/src/sw/bootStore.js\":\"bfb4a5c6e848f232\",\"/knowledge-medium/pr-preview/pr-1984/src/sw/previewDatabases.js\":\"de09305a7a147a59\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/byteTransform.js\":\"8f578108eab533ea\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/attachmentCleaner.js\":\"9f6ba393abc0f883\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/attachmentParts.js\":\"19e9af94825cfc8c\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/bundleParts.js\":\"a04272fd23754d06\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/bundleRecord.js\":\"d74c845170b909d9\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/manifest.js\":\"2380721dff66ea2d\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/takeBundle.js\":\"6c89577b532bd6bb\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/verifyBundle.js\":\"f52c51680246a2e3\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/cleaningStage.js\":\"5eaf27c81b36561a\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/conversionKey.js\":\"722a84e9862617d3\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/conversionServer.js\":\"0b9168b25d07081c\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/flip.js\":\"c5b55979d6c75028\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/flipAttempts.js\":\"d651c93096623fd7\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/pages.js\":\"2ea67e0af6f99966\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/preflight.js\":\"eabb5ffadb85a1c2\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/reseal.js\":\"69356a5c46dcb33d\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/runConversion.js\":\"982711cdd462598b\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/runLock.js\":\"1e7a2911a97768bb\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/sealing.js\":\"69b0fe5260454a72\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/sealingStage.js\":\"4d94b2fad6a8cc16\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/stage.js\":\"371ce434cabef30a\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/verifyReseal.js\":\"7272d7f12144a1e6\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/aad.js\":\"b0d06230a48a7a64\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/aead.js\":\"847ef03cfb9589b6\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/base32.js\":\"f439e39ece129e90\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/base64url.js\":\"c9de7684ab616072\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/binaryEnvelope.js\":\"8705817103aa00a8\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/byteAead.js\":\"2ec050cfaa54635c\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/canary.js\":\"75a3e7dfdbef2e1f\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/contentHash.js\":\"9637b532eac0bad6\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/contentKey.js\":\"8e311c4c48c8a36f\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/derivedIdNamespace.js\":\"7b926f388fed1e24\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/envelope.js\":\"bf389aaf01901f1e\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/hex.js\":\"61e3c7f7b5405910\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/sha256Hex.js\":\"726bdea3d3754687\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/workspaceKey.js\":\"6fa5edb813e3205f\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/conversionState.js\":\"e8e443c83984fbad\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/flows/createEncryptedWorkspace.js\":\"c41365a8535f8198\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/flows/pastedKey.js\":\"01d88d871eb46dab\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"c88994e80e4f6412\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/flows/upgradeWorkspacePin.js\":\"85173eae4d71e50b\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/keyStore.js\":\"c4d651bca50d23da\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/mintWorkspaceKey.js\":\"374f5a5c3d8400b0\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/modePin.js\":\"6dce29c6cf4f6304\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/openWorkspaceKeys.js\":\"d60230fca2fb01f4\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/resolveWorkspaceEntry.js\":\"1fc555c2a15d7673\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/resolver.js\":\"f61837e02fceb21b\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/workspaceAccess.js\":\"1c5d158f4e3f99d2\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/transform.js\":\"6eec723e2059458f\",\"/knowledge-medium/pr-preview/pr-1984/src/themeBootDefaults.js\":\"b87df99e6373ccaa\",\"/knowledge-medium/pr-preview/pr-1984/src/types.js\":\"957e040d1e85ae2b\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/ClientLocalSettings.js\":\"8ac9d4ae8d8bb33a\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/abortableSleep.js\":\"674c5bcc0ff749a2\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/array.js\":\"0177ba96568312a2\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/backlinkAutocomplete.js\":\"bb2a2eefa077f334\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/blockCrumbs.js\":\"b3df4dafd5461e40\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/blockrefAutocomplete.js\":\"4fe189589708e6ec\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/cadencedIdleJob.js\":\"323553d585e3971f\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/callbackSet.js\":\"47a32c818a9f5bea\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/clientId.js\":\"eb5f97cbd02df3af\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/codemirror.js\":\"e884f0d56de2e5fa\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/codemirrorCompletion.js\":\"d77edc4eceae8029\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/copy.js\":\"df3134b270b00e3d\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/dailyPage.js\":\"6d4560b3b0c3ac5a\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/dbForensics.js\":\"68e4ebeaacfedf12\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/dbForensicsHooks.js\":\"59218be82e39c2ef\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/deleteBlockThroughUi.js\":\"1571b7e340719e1f\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/dialogs.js\":\"5a5ea7a1d917216f\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/dom.js\":\"2384556a740221df\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/downloadBlob.js\":\"a10d005406f1ca2c\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/drawnWalk.js\":\"d54dfc5fa8c40ed5\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/exportSqliteDb.js\":\"4d8662614dd5bb60\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/fileSystemAccess.js\":\"d0941b3adcc42914\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/flipSlide.js\":\"6eb9105f44ec112f\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/fnv1a.js\":\"d0cd0adfbf82edfd\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/formatBytes.js\":\"e897e39b1073b503\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/fuzzyRank.js\":\"cbec1847e0798a91\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/idbKeyedStore.js\":\"06eb890117ece9d1\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/idleCallbackPolyfill.js\":\"cc42824fd4a448eb\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/keyboardAwareScroll.js\":\"df39094b7343727a\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/keyboardViewport.js\":\"db173e7d06542c3d\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/lastWorkspace.js\":\"28fcd14151f07c37\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/layoutColumns.js\":\"8502c37cdf52c3de\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/layoutSessionDom.js\":\"2dccc50dd2399ee8\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/layoutSessionId.js\":\"150e6eff697e19e6\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/linkClickGestures.js\":\"9e5a596af5ce0888\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/linkTargetAutocomplete.js\":\"c389cd7f19ea0cd1\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/localDbCorruption.js\":\"7e8737b2b5a969cd\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/localDbRecovery.js\":\"0794949fbfaaa392\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/markdownParser.js\":\"a0882df0c176565c\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/memoize.js\":\"fbbbd3a4515f779e\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/nameFieldCommit.js\":\"7ae65aab245465b9\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/nameList.js\":\"e9e7b06474d747c2\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/navigation.js\":\"08fd0c760a6e51bb\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/omnilinerNamespace.js\":\"00ea1a4ea35dbb46\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/opfsPageScan.js\":\"efb5cc01d83cd82d\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelClearance.js\":\"f1907397a99c9c5c\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelHistory.js\":\"04241bd5bd446ab0\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelLanes.js\":\"6a2b1220b76d0e78\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelLayoutProjection.js\":\"b1e7cd6b79cb3138\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelScrollAnchor.js\":\"423f3f406146356e\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelUrlFlags.js\":\"36f2f9e476f04980\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/platform.js\":\"54f824ea3a8b8bb8\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/pluralize.js\":\"9a7c8ac24a2fff9b\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/propertyCreation.js\":\"c2e1bd7e2d692374\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/propertyNavigation.js\":\"9dcc0957249d5312\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/propertyValueContext.js\":\"8aeeecde2baf9218\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/react.js\":\"dba674647bcd1632\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/relativeDate.js\":\"9671a8e754a0d476\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/relativeTime.js\":\"007751ace451de15\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/renderScope.js\":\"d63bbef98f5da215\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/resolvedThenable.js\":\"063e71852cd7868a\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/routing.js\":\"d2833571eed49be2\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/safeMode.js\":\"b6bc8fbc6899c198\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/scheduleIdle.js\":\"d872affaef61f708\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/screenWakeLock.js\":\"9cc6ac83bb58dd39\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/selection.js\":\"ce35476c5d378b4b\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/softKeyboardGrab.js\":\"27cec421fc2eedee\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/startupTimeline.js\":\"1823613d0a7176ed\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/state.js\":\"8f02d2fad3290b63\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/string.js\":\"7cbc03411e5b87fc\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/surfaceZoom.js\":\"a4dc8d393619b5b7\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/time.js\":\"5640284334b23aae\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/toast.js\":\"b027d1befe4a71b4\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/toggleStore.js\":\"b5d287e225cb8643\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/untilStopped.js\":\"60684c30129b7c8d\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/userActivity.js\":\"94686abf2d2d75cc\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/viewTransition.js\":\"ac23ca828cb941e2\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/viewport.js\":\"85f00b3defb7d0b1\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/webLock.js\":\"5245c58eebf03ac9\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/workspaceRecovery.js\":\"9b48769dec0b4915\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/workspaceSnapshotStore.js\":\"e0e705f877f20c0a\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-compiler-runtime.js\":\"011eb14f740f102f\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-client.js\":\"e591767c922e15a3\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-server-edge.js\":\"c690d34c50e1f1df\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-server.js\":\"f0dd9c9d0c14d4a4\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-static-edge.js\":\"b4fb118c425139ba\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-static.js\":\"9bb7a3709218197a\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-test-utils.js\":\"555c44fdf16a2e2d\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom.js\":\"b7f4ae5e8168f5be\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-jsx-runtime.js\":\"5f300d9089698c20\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react.js\":\"61a8f553e499aac1\",\"/knowledge-medium/pr-preview/pr-1984/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1984/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1984/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

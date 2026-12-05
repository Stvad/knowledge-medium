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
		buildId: "8686d9b0b7ec-327b0c2b",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1984/\":\"db1a47513b45136f\",\"/knowledge-medium/pr-preview/pr-1984/index.html\":\"db1a47513b45136f\",\"/knowledge-medium/pr-preview/pr-1984/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1984/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1984/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1984/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1984/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1984/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1984/app.css\":\"aecd838431901431\",\"/knowledge-medium/pr-preview/pr-1984/assets/FacadeVFS-BXTLY1zX.js\":\"b7149fa85e55bfbf\",\"/knowledge-medium/pr-preview/pr-1984/assets/OPFSCoopSyncVFS-DTew1ePR.js\":\"b8c4e7b8442b191d\",\"/knowledge-medium/pr-preview/pr-1984/assets/OPFSWriteAheadVFS-D0nOnCWz.js\":\"09ba34cc798c170e\",\"/knowledge-medium/pr-preview/pr-1984/assets/wa-sqlite-B1yHMWE7.js\":\"c4b738a6a3589614\",\"/knowledge-medium/pr-preview/pr-1984/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1984/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1984/assets/wa-sqlite-async-DWOdf58v.js\":\"9a3b1fee3bc0b1cc\",\"/knowledge-medium/pr-preview/pr-1984/assets/worker-CmiWUJY6.js\":\"0bc9da451c832332\",\"/knowledge-medium/pr-preview/pr-1984/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1984/chunks/app-CVJAeo37.js\":\"6eab4f0d863bae53\",\"/knowledge-medium/pr-preview/pr-1984/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1984/index.js\":\"2659de46a43695c3\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1984/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1984/assets/AccessHandlePoolVFS--gYm_Pm5.js\":\"27bbbfffbb305491\",\"/knowledge-medium/pr-preview/pr-1984/assets/IDBBatchAtomicVFS-DQqyCF_0.js\":\"50110707e6544550\",\"/knowledge-medium/pr-preview/pr-1984/assets/MemoryVFS-DCdA7D0c.js\":\"709d7518e7d5a420\",\"/knowledge-medium/pr-preview/pr-1984/assets/SimpleOpfsFileSystem-DUEsuY04.js\":\"d1791ab8bcb4393a\",\"/knowledge-medium/pr-preview/pr-1984/assets/mc-wa-sqlite-BESin8zf.js\":\"cf3c29717a3f156b\",\"/knowledge-medium/pr-preview/pr-1984/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1984/assets/mc-wa-sqlite-async-BlDiSlqV.js\":\"1fbeff30d1325d71\",\"/knowledge-medium/pr-preview/pr-1984/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1984/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1984/chunks/AccessHandlePoolVFS--3ZW2XHe.js\":\"9f7e104195318c79\",\"/knowledge-medium/pr-preview/pr-1984/chunks/FacadeVFS-CjSNSKTA.js\":\"e68cd022b7ab64d4\",\"/knowledge-medium/pr-preview/pr-1984/chunks/IDBBatchAtomicVFS-892KaU7i.js\":\"a68f933c1a52ece7\",\"/knowledge-medium/pr-preview/pr-1984/chunks/MemoryVFS-ee2eT2jC.js\":\"df9104ed4c171a2c\",\"/knowledge-medium/pr-preview/pr-1984/chunks/OPFSCoopSyncVFS-BOST_I5o.js\":\"8a3e9cac3c59fcbb\",\"/knowledge-medium/pr-preview/pr-1984/chunks/OPFSWriteAheadVFS-C8d688jG.js\":\"73732e52337bef49\",\"/knowledge-medium/pr-preview/pr-1984/chunks/Preview-Cn609i0C.js\":\"4b6ce2963d20c4f0\",\"/knowledge-medium/pr-preview/pr-1984/chunks/SimpleOpfsFileSystem-BAluaHmM.js\":\"a73a5fbb27adb080\",\"/knowledge-medium/pr-preview/pr-1984/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1984/chunks/card-CGaweW1W.js\":\"b0a5a03664175227\",\"/knowledge-medium/pr-preview/pr-1984/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1984/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1984/chunks/dist-BejBtRkB.js\":\"be57ed3317cc5959\",\"/knowledge-medium/pr-preview/pr-1984/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1984/chunks/freezeExtensionImports-CNVEO0No.js\":\"40db3c13949e052d\",\"/knowledge-medium/pr-preview/pr-1984/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1984/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1984/chunks/mc-wa-sqlite-CsqO3aBk.js\":\"8132168bb74cdef2\",\"/knowledge-medium/pr-preview/pr-1984/chunks/mc-wa-sqlite-async-H7EB5cpI.js\":\"57f258adb86e60a0\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-BYezYjp_.js\":\"d57f34e81a05307d\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-Bvw2jlSq.js\":\"3a5a3becd5a3d9fa\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-CdOecUbh.js\":\"3d66d88ac3cd07cd\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-DKWA2u9G.js\":\"bacba84e15d2f707\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-DkQLre9D.js\":\"8e49a7bf34ef6d5c\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-DsFPzTxb.js\":\"b7325d536114913c\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-VmfY5Ika.js\":\"dc94eb4bad4a47db\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-dom-server-legacy.browser.production-Bci9FfJ7.js\":\"ff461ad1def47cf1\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-dom-server.browser.production-SDzd6dP4.js\":\"672ba1dc00dcba05\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-dom-server.edge.production-Dt3j540a.js\":\"bf321dd363fa7a7a\",\"/knowledge-medium/pr-preview/pr-1984/chunks/react-kcviqmM3.js\":\"03208405e9fdf7ae\",\"/knowledge-medium/pr-preview/pr-1984/chunks/server.browser-D6WFYjdC.js\":\"387ea257ac7b37a5\",\"/knowledge-medium/pr-preview/pr-1984/chunks/textarea-BAJepVSf.js\":\"62febb75f671a898\",\"/knowledge-medium/pr-preview/pr-1984/chunks/ui-D2s7MK-K.js\":\"76a3bf19f3580208\",\"/knowledge-medium/pr-preview/pr-1984/chunks/wa-sqlite-CmXYIEfW.js\":\"17f26f01ac29cae7\",\"/knowledge-medium/pr-preview/pr-1984/chunks/wa-sqlite-async-BHXXkQlj.js\":\"e62777e33856cd47\",\"/knowledge-medium/pr-preview/pr-1984/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1984/extension-utilities.css\":\"be3ad3b7890ad79c\",\"/knowledge-medium/pr-preview/pr-1984/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1984/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1984/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1984/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1984/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1984/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1984/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1984/src/App.js\":\"ff9409d1186ab13a\",\"/knowledge-medium/pr-preview/pr-1984/src/appUpdate.js\":\"7822664c065b6e39\",\"/knowledge-medium/pr-preview/pr-1984/src/appVersion.js\":\"9863de54c83973ed\",\"/knowledge-medium/pr-preview/pr-1984/src/bootstrap/initialLayout.js\":\"4be6b941ac38a2df\",\"/knowledge-medium/pr-preview/pr-1984/src/bootstrap/openWorkspaceData.js\":\"730e8fd4e8e00c07\",\"/knowledge-medium/pr-preview/pr-1984/src/bootstrap/resolveWorkspace.js\":\"8ad996927e61b2ee\",\"/knowledge-medium/pr-preview/pr-1984/src/bootstrap/workspaceBootstrap.js\":\"eec11400ee395e75\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockComponent.js\":\"e1eda126a81b4baa\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockCrumbs.js\":\"277ef0366a0d472c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockEditor.js\":\"b34199e52229957c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockLoadingPlaceholder.js\":\"11d7aca75681dba4\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockProperties.js\":\"45989f5bbeaca84b\",\"/knowledge-medium/pr-preview/pr-1984/src/components/BlockSearchPicker.js\":\"d3cc62503b1e38f9\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ConfirmBulkDeleteDialog.js\":\"902396a1c91ac651\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ConsentDialog.js\":\"797f387bcc7294ac\",\"/knowledge-medium/pr-preview/pr-1984/src/components/DividerHandle.js\":\"3782b83e62cd83dd\",\"/knowledge-medium/pr-preview/pr-1984/src/components/DraftEditor.js\":\"4d0dab0b90ec792d\",\"/knowledge-medium/pr-preview/pr-1984/src/components/GutterPill.js\":\"5860fbaca060bbba\",\"/knowledge-medium/pr-preview/pr-1984/src/components/Header.js\":\"789c3a88e9e33962\",\"/knowledge-medium/pr-preview/pr-1984/src/components/LazyBlockComponent.js\":\"e4a19273cc107a28\",\"/knowledge-medium/pr-preview/pr-1984/src/components/Login.js\":\"cbb04c6d1b02e3e1\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ZoomableSurface.js\":\"6ec1045a774c317e\",\"/knowledge-medium/pr-preview/pr-1984/src/components/editModeKeepalive.js\":\"62363c394ab18771\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyDisplay/PropertyDisplayScope.js\":\"b4ca910e16eff19e\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"c4a4913c7ed31e12\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/RefPropertyEditor.js\":\"e4c2c0a0c13faf8b\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/RefTargetTypePicker.js\":\"ab5b27bf53347a76\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/SelectPropertyEditor.js\":\"fdde1a948012f366\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/TypesPropertyEditor.js\":\"b23bcc73371f1829\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/defaults.js\":\"e04ecc163ed44d88\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/kernelValuePresets.js\":\"149874ccb43860f8\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/selectablePresets.js\":\"e44113c91cbffa92\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyEditors/typesPropertyUi.js\":\"5e445f923ae1760c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/AddPropertyForm.js\":\"0fa372557f2b5060\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/PropertyPicker.js\":\"4d756b29c7f3502f\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/PropertyRow.js\":\"96531f8ccc698d46\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/Rows.js\":\"4331a01680cf6217\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/actions.js\":\"cc7034d2380bd8a9\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/declarationOnly.js\":\"58937ca4f3de3534\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/layout.js\":\"b70a7d7aa3224259\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/model.js\":\"f1efb41811d8214d\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/shapeUi.js\":\"793a706b177052c7\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/shapes.js\":\"20b62c0f634b6750\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/usePropertyEditingActivation.js\":\"d5d90f5f6d2a6e14\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanel/visibility.js\":\"689488ca7f9be655\",\"/knowledge-medium/pr-preview/pr-1984/src/components/propertyPanelSections.js\":\"eace53f3b73be39a\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/BlockEmbed.js\":\"fade1e13e122624f\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/BlockLink.js\":\"86c793feff0ab931\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/BlockRef.js\":\"3af83ef32c672a74\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/CompactReferenceLink.js\":\"70f141c249675fe1\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/ReferenceLink.js\":\"02e17a4c8efcddb1\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/cycleGuard.js\":\"6cab5236b954f2a4\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/cycleGuardContext.js\":\"a35e428cce0d0c20\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/linkInteraction.js\":\"8001d73965d14628\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/referenceLayout.js\":\"296bdb5897740673\",\"/knowledge-medium/pr-preview/pr-1984/src/components/references/useBlockRefAncestors.js\":\"91d9ea926a9de8ba\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/BlockGutter.js\":\"c1a72172d6d92eab\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/BlockInfoDialog.js\":\"15d6915137b22599\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/BlockReadText.js\":\"e46ad0c560f829f3\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/BlockTypeBlockRenderer.js\":\"f220cceec6cdef10\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/BulletHoverCard.js\":\"67981bd8ee29770f\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/CodeMirrorContentRenderer.js\":\"61a2507f155b069d\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"506c59d1a8bc724b\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/ColumnResizeHandles.js\":\"609a0450c128d2fe\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"8978cd6d9be4c369\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/DefaultBlockRenderer.js\":\"317b295ff7278964\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/LayoutRenderer.js\":\"709d9b4b4d346b64\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/MarkdownContentRenderer.js\":\"6539f8fc88d908dd\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/MissingDataRenderer.js\":\"74cc26c2aa48a0e8\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/PanelRenderer.js\":\"647238341c649dee\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/PropertySchemaBlockRenderer.js\":\"d9b846f3996743fa\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/TopLevelRenderer.js\":\"a64413e3d0523ea9\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/blockGutterMode.js\":\"894965f39c6c0690\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/blockTitleText.js\":\"05454c425b2824f9\",\"/knowledge-medium/pr-preview/pr-1984/src/components/renderer/layoutRootContext.js\":\"b86b1565d1ba54a8\",\"/knowledge-medium/pr-preview/pr-1984/src/components/typeChip/TypeChip.js\":\"19d59f38b7ec9843\",\"/knowledge-medium/pr-preview/pr-1984/src/components/typeChip/chipStyle.js\":\"b015a2cdcdc0fc93\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/anchored-floating.js\":\"3e6c2b572454cb35\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/button.js\":\"a0610349aed5f957\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/card.js\":\"1477781c6e798669\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/checkbox.js\":\"af338b30336ea40f\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/collapsible.js\":\"b3cc368f5a4fbf35\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/command.js\":\"3f662f61f9510633\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/context-menu.js\":\"1b15ebe0ff337842\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/dialog.js\":\"e8ab40dd7bdfa07a\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/dropdown-menu.js\":\"1fd6ac2a27d3e61b\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/floating-listbox.js\":\"327b5655c9e44a7c\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/index.js\":\"1d874366c67cb2af\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/input.js\":\"616269501832a768\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/kbd.js\":\"5c30831b81e094bd\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/label.js\":\"3034b353ea9a3acc\",\"/knowledge-medium/pr-preview/pr-1984/src/components/ui/textarea.js\":\"69f44d1e38e0f814\",\"/knowledge-medium/pr-preview/pr-1984/src/components/useEditModeYieldKeepalive.js\":\"ae094bd4ce0eefd4\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/BootFallback.js\":\"b2a3a6d8170f0937\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/FocusedRowLazyMount.js\":\"585c8dbaded9df72\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/LazyViewportMount.js\":\"2b06e1cf3757daf2\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/LocalDbCorruptionFallback.js\":\"d0bd9f7e341aa17b\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/error.js\":\"db46100f544416a4\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/lazyMountRegistry.js\":\"68b65aa0e383a5ca\",\"/knowledge-medium/pr-preview/pr-1984/src/components/util/suspense.js\":\"d00cc036da270b8d\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/CreateWorkspaceDialog.js\":\"b3d1dd4756e939e7\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/PendingInvitations.js\":\"d36c69a93c9fd37b\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/SyncProgress.js\":\"a4560df252289173\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/UnlockProgress.js\":\"ea37eea5e1363e93\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/WorkspaceKeyGate.js\":\"2892fa93a635c4bc\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/WorkspaceSettingsDialog.js\":\"56b5a57db26b007a\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/WorkspaceSwitcher.js\":\"29e51c593ac82c13\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/WorkspaceSyncGate.js\":\"00fbdd8690c2a6ab\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/ConversionFlow.js\":\"08f8188d41d3106f\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/ConversionFlowHost.js\":\"0f3f48337d8ea1c3\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/EncryptionSection.js\":\"73e11b8856ec4bed\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/attachmentPrompts.js\":\"f030f04ce5ab0755\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/bundleFolderPrompts.js\":\"10122d503f3be77e\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/conversionFlowDeps.js\":\"2f26b4105d6ae698\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/conversionFlowStore.js\":\"abee3614dcf00dbe\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/flowUi.js\":\"4512f7a176a6e5b5\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/conversion/useConversionRun.js\":\"afc7ac0023239b08\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/keyUi.js\":\"1e0914a041390603\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/useCloseOnKeyLoss.js\":\"1a6cacf0b9e2cd74\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/useCloseOnServerE2ee.js\":\"f6de270fb21c8f6f\",\"/knowledge-medium/pr-preview/pr-1984/src/components/workspace/workspaceUnlocked.js\":\"f5f1623f5f587467\",\"/knowledge-medium/pr-preview/pr-1984/src/context/backgroundSubtree.js\":\"030861f2e59615fa\",\"/knowledge-medium/pr-preview/pr-1984/src/context/block.js\":\"7b27c122c181bb69\",\"/knowledge-medium/pr-preview/pr-1984/src/context/layoutWsContext.js\":\"dc65e9e512703258\",\"/knowledge-medium/pr-preview/pr-1984/src/context/propertyDisplay.js\":\"883d465d1aabc800\",\"/knowledge-medium/pr-preview/pr-1984/src/context/repo.js\":\"1191d607d7f3d452\",\"/knowledge-medium/pr-preview/pr-1984/src/data/aliasClaim.js\":\"3c55a7684ffbb89a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/aliasSeatNamespace.js\":\"73d1a529d7005f9c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/blockData.js\":\"2e3da299d247c0dc\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/blockType.js\":\"d24ed480d685eb4c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/changeScope.js\":\"d5878a850a1dcce9\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/codecs.js\":\"b5c62020b1c00c09\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/derivedData.js\":\"e6cc31eea6aed3b5\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/errors.js\":\"9ae52d4a0a49ad48\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/events.js\":\"1ca119fb17e89d1e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/handle.js\":\"ec3525524bccda4d\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/index.js\":\"98362b014165bfc5\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/mutator.js\":\"a4d6573c631f792f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/processor.js\":\"1767b66650fe8f05\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/propertySchema.js\":\"16d76e45df0eecd2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/query.js\":\"5ab787a490252003\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/sameTxProcessor.js\":\"16d4b7d933c35f54\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/schema.js\":\"ec3525524bccda4d\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/tx.js\":\"ec3525524bccda4d\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/typedBlockQuery.js\":\"ec95661e9e19694b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/user.js\":\"b3682967e3d10364\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/valuePresetCore.js\":\"ce3ab31bfc4d8327\",\"/knowledge-medium/pr-preview/pr-1984/src/data/api/valuePresets.js\":\"7c4cb71ded8c6649\",\"/knowledge-medium/pr-preview/pr-1984/src/data/attachmentCleanerIOVerb.js\":\"845f4567cbc4fff0\",\"/knowledge-medium/pr-preview/pr-1984/src/data/block.js\":\"6c37dc54b1235f85\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockCache.js\":\"e09a9db3302ac4a2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockId.js\":\"8c64a5c8f4c2abf6\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockLiveness.js\":\"68ba468041bec358\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockMerge.js\":\"181a2010e26cfe1b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockSchema.js\":\"25ebe84605377d24\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockTypeLookup.js\":\"f603748444db1f64\",\"/knowledge-medium/pr-preview/pr-1984/src/data/blockTypes.js\":\"fd4c6c136c54edaf\",\"/knowledge-medium/pr-preview/pr-1984/src/data/childrenView.js\":\"9615206d2f98d926\",\"/knowledge-medium/pr-preview/pr-1984/src/data/clientContext.js\":\"cc16de1f40bab1fb\",\"/knowledge-medium/pr-preview/pr-1984/src/data/dbFileSiblings.js\":\"b991b0b9ee6001b6\",\"/knowledge-medium/pr-preview/pr-1984/src/data/definitionSeeds.js\":\"36837c5a33d2a380\",\"/knowledge-medium/pr-preview/pr-1984/src/data/derivedIds.js\":\"f2a8e9a5d76f7a78\",\"/knowledge-medium/pr-preview/pr-1984/src/data/drawnSubtree.js\":\"687dbc204892491c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/facetBridge.js\":\"f410ef15e7385855\",\"/knowledge-medium/pr-preview/pr-1984/src/data/facets.js\":\"5f867f26ded75d35\",\"/knowledge-medium/pr-preview/pr-1984/src/data/globalState.js\":\"286e129bab6109f3\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/aliasClaimRederiveProcessor.js\":\"6dfdb1722185ab10\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/ancestorBatch.js\":\"1c16903382436cd9\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/blockTypeTypeifyProcessor.js\":\"7f3f9ff9b8584632\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/clientSchema.js\":\"563af25cdccd8e95\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/commitPipeline.js\":\"c935c3cbc669d137\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/devAssertions.js\":\"67253630de925387\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/firstSync.js\":\"f41a9096910167a6\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/freshInitialLoad.js\":\"2e6b262f63791c2c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/graphBackfillClaim.js\":\"73394c61ffa22091\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/handleStore.js\":\"9847b4e5f225a2c7\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/idleMarkerJobs.js\":\"79f2a0bca2d1afa2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/initialDownload.js\":\"58525e5f2254dd71\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/initializeClientDatabase.js\":\"45517440600d435c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/jsonCanonical.js\":\"c56e8d25681b012c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/kernelInvalidation.js\":\"392a2fc1cd0b8d5b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/kernelProcessors.js\":\"78face946638265a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/kernelQueries.js\":\"dfabfbeead1ac828\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/mergeTypeMembershipProcessor.js\":\"39a94784a0a9188a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/normalizeReferencesProcessor.js\":\"d4b3544868ae0590\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/poolInstrumentation.js\":\"2c4d81fd3b8dfe0a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/processorRunner.js\":\"6fd3f7a25f4e135f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyCellBackfill.js\":\"50bdc94d115ff6e5\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyChildMint.js\":\"373b702efc9cb2e1\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyChildrenProcessor.js\":\"014abf8dea6f0b2f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyDefinitionChangeProcessor.js\":\"0a28e5c0007d1c56\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyDefinitionSynthesis.js\":\"441f2f476f980bb8\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyKeyScan.js\":\"707f8836b850e70e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertySchemaResolution.js\":\"eeffabd9e63c3905\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/propertyValueEdits.js\":\"11d410171170b1ba\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/raiseProtocol.js\":\"52a71bf700267f3b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/readBatch.js\":\"e16ea9ac4e898111\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/readerCatchUp.js\":\"feab2ffddeeeb3b6\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/refProjection.js\":\"caa27fc5a12149da\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/referenceTargetLookups.js\":\"d84f3ae4c0ed2438\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/referenceTargetProcessor.js\":\"826b9c4bf45611b7\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/replayMerge.js\":\"76a66219d73ad63a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/sqlBinds.js\":\"1a2ad7d3144b646f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"7e079bf4d39d42e2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/arrivalProcessors.js\":\"1faac11f6f79a4cb\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/invalidate.js\":\"00021c3e8ed939fe\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/materialize.js\":\"041a375335fd31ec\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/observer.js\":\"fc48ec074ab6491f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/syncObserver/reconcile.js\":\"d0a644080b981068\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/timingMetrics.js\":\"c449de2b41c8c9be\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/treeQueries.js\":\"1f220622e81fbbe8\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/txEngine.js\":\"e0b078dbfccba701\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/txSnapshots.js\":\"85e92ebdd34fb801\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/typedBlockQuery.js\":\"46669d51a5c0d537\",\"/knowledge-medium/pr-preview/pr-1984/src/data/internals/undoManager.js\":\"e6ef7b90004eabb4\",\"/knowledge-medium/pr-preview/pr-1984/src/data/invalidation.js\":\"bc5fecdfc108d0bb\",\"/knowledge-medium/pr-preview/pr-1984/src/data/kernelDataExtension.js\":\"27015be219fef2fd\",\"/knowledge-medium/pr-preview/pr-1984/src/data/kernelPage.js\":\"f08a7506c422d97b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/kernelValuePresetCores.js\":\"00dd58a813729fb2\",\"/knowledge-medium/pr-preview/pr-1984/src/data/localDbCorruptionSignal.js\":\"61574c21a1bb5320\",\"/knowledge-medium/pr-preview/pr-1984/src/data/localDbStorage.js\":\"fdeb027a82ac22a3\",\"/knowledge-medium/pr-preview/pr-1984/src/data/localDbVfs.js\":\"b40bcdbbd3a5f146\",\"/knowledge-medium/pr-preview/pr-1984/src/data/localSchema.js\":\"c4678e6c7e0dd473\",\"/knowledge-medium/pr-preview/pr-1984/src/data/maintenance.js\":\"619643180bee6838\",\"/knowledge-medium/pr-preview/pr-1984/src/data/mergeProperties.js\":\"255a68503b8c7ba4\",\"/knowledge-medium/pr-preview/pr-1984/src/data/metricsConsoleHook.js\":\"8dd2f6374d024809\",\"/knowledge-medium/pr-preview/pr-1984/src/data/migrationsPage.js\":\"0cb773a211d50c1c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/mutators.js\":\"5887d743fb26df21\",\"/knowledge-medium/pr-preview/pr-1984/src/data/orderKey.js\":\"15aa4734a2bfbd9d\",\"/knowledge-medium/pr-preview/pr-1984/src/data/orderKeyPlacement.js\":\"af1c9b31c5181d66\",\"/knowledge-medium/pr-preview/pr-1984/src/data/outlineSurface.js\":\"1d3e17f400d0b59f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/pendingEditorContent.js\":\"a9e0becbcab24102\",\"/knowledge-medium/pr-preview/pr-1984/src/data/pendingUploadsSql.js\":\"2f0ed4f800bd0317\",\"/knowledge-medium/pr-preview/pr-1984/src/data/pluginStateExtensions.js\":\"8504b4413dc997c4\",\"/knowledge-medium/pr-preview/pr-1984/src/data/powerSyncLogger.js\":\"f2d81ab07b85d5c8\",\"/knowledge-medium/pr-preview/pr-1984/src/data/projectorRuntime.js\":\"ebcf5206c4df2222\",\"/knowledge-medium/pr-preview/pr-1984/src/data/properties.js\":\"7e0e69c891e51a1c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertiesPage.js\":\"21fabb730129ec6f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyChildren.js\":\"c567a9ad77517c70\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyDefinitionFanout.js\":\"ed02fc62e40dcd91\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyDefinitionMetadata.js\":\"bdc309ce5ccc38f1\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyDefinitionRegistry.js\":\"60086299503f7da1\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyDisplayMode.js\":\"16696af584f8ae95\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertyRowCreation.js\":\"ec118664df0e58b0\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertySchemaCreation.js\":\"a5c84a963c4bb736\",\"/knowledge-medium/pr-preview/pr-1984/src/data/propertySeeds.js\":\"aef750f88860364e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/recentsPage.js\":\"4fdb19ab87dd5350\",\"/knowledge-medium/pr-preview/pr-1984/src/data/refTargetComparableProperty.js\":\"fed805d9cbefc9dd\",\"/knowledge-medium/pr-preview/pr-1984/src/data/referenceBlock.js\":\"f5dea330e840b404\",\"/knowledge-medium/pr-preview/pr-1984/src/data/rejectedUploads.js\":\"ba8a65dfa857788c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/releasePowerSyncConnection.js\":\"e7c849976f7f5c84\",\"/knowledge-medium/pr-preview/pr-1984/src/data/repo.js\":\"b84d0dc8e60d8900\",\"/knowledge-medium/pr-preview/pr-1984/src/data/repoProvider.js\":\"8e16b279c7cce01e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/rowProperty.js\":\"eb173a42596cc512\",\"/knowledge-medium/pr-preview/pr-1984/src/data/searchFilter.js\":\"063b6d78f8ba7138\",\"/knowledge-medium/pr-preview/pr-1984/src/data/seedIdentityLedger.js\":\"c7b57f3496d3cf3e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/stateBlocks.js\":\"0181c8d23e9d2122\",\"/knowledge-medium/pr-preview/pr-1984/src/data/structuralEditPolicy.js\":\"a831631a81686c48\",\"/knowledge-medium/pr-preview/pr-1984/src/data/structuralInsert.js\":\"375b3ca9afefdc07\",\"/knowledge-medium/pr-preview/pr-1984/src/data/subtreeDelete.js\":\"15a40f346d982467\",\"/knowledge-medium/pr-preview/pr-1984/src/data/syncStreamLock.js\":\"46a8a71926a87225\",\"/knowledge-medium/pr-preview/pr-1984/src/data/syncedTableSqlRecognizer.js\":\"7153ba6abf80ab0f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/syncedTableWriteGuard.js\":\"cbf5e30a30131904\",\"/knowledge-medium/pr-preview/pr-1984/src/data/targets.js\":\"fb02ffaa7145440a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeColors.js\":\"783f362faf9edfef\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeDefinitionMetadata.js\":\"b2b8bb4f260d89d1\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeDefinitionRegistry.js\":\"3fda21479d1b92ff\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeExtraction.js\":\"24e0d50e7b1dec2f\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeInitialValues.js\":\"fbd6e085f1e61751\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typePropertyGroups.js\":\"b7817260bcb4f504\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeSeeds.js\":\"e7bedd281f22cbf5\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typeTagger.js\":\"c8e21918d9a08275\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typedRecords.js\":\"af2b44e2ff52ce0c\",\"/knowledge-medium/pr-preview/pr-1984/src/data/typesPage.js\":\"69e54adc520d2e08\",\"/knowledge-medium/pr-preview/pr-1984/src/data/userPrefs.js\":\"016e8406ee1a50ba\",\"/knowledge-medium/pr-preview/pr-1984/src/data/userSchemasService.js\":\"fdb3cdf244eb0b2a\",\"/knowledge-medium/pr-preview/pr-1984/src/data/userTypesService.js\":\"efd5a1237d88414d\",\"/knowledge-medium/pr-preview/pr-1984/src/data/valuePresetRegistry.js\":\"41fa7e4dd1c23cad\",\"/knowledge-medium/pr-preview/pr-1984/src/data/visibleChildren.js\":\"21be8f08d7b26c6e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/workspaceConversion.js\":\"3c52b6982ca026a6\",\"/knowledge-medium/pr-preview/pr-1984/src/data/workspaceFirstSync.js\":\"129869699f574481\",\"/knowledge-medium/pr-preview/pr-1984/src/data/workspaceIdNamespace.js\":\"82d7cb872d3a1a5b\",\"/knowledge-medium/pr-preview/pr-1984/src/data/workspaceSchema.js\":\"272eaefd9b7562cd\",\"/knowledge-medium/pr-preview/pr-1984/src/data/workspaces.js\":\"a978d730614be3f5\",\"/knowledge-medium/pr-preview/pr-1984/src/data/writeAheadLog.js\":\"42d6e8f7d5f74b6e\",\"/knowledge-medium/pr-preview/pr-1984/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/BlockPasteShellDecorator.js\":\"89b971b65259e4b8\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/atTrigger.js\":\"46277097750dd8c9\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/autocomplete.js\":\"7783995cdcab7cdc\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/codeMirrorExtensions.js\":\"2de5eb725496f442\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/contentFlush.js\":\"cdac5bddf6ad3d8e\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/defaultInteractions.js\":\"26965431fbf06e2b\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/editSettleSignal.js\":\"39b3b60e86227fc4\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/insertImage.js\":\"6abeeae59d80978c\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/referenceCompletionRange.js\":\"019265f5c25a3837\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/referenceTargetTypes.js\":\"cb541f5f6b52fa35\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/syntaxContext.js\":\"1c45a60c86d573d7\",\"/knowledge-medium/pr-preview/pr-1984/src/editor/triggerMatch.js\":\"699b8fcc4325dc07\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/AppRuntimeProvider.js\":\"db88a13fb07427ff\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/BlockFocusShellDecorator.js\":\"b48b9c15a5da1d59\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/ExtensionRenderBoundary.js\":\"f6a419b8e2372c6d\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/PanelContentRecovery.js\":\"875f8a8fb16091f0\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/apiCatalog.js\":\"17838a3ec235d62b\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/appRuntimeController.js\":\"9ef352c28f9c6625\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/approveExtensionHere.js\":\"a91e1c6407b8fb4f\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/armedCutAppMount.js\":\"78cb8e85d61c1b70\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/batchableKeyedStore.js\":\"6e74a3e62239b071\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/blockInteraction.js\":\"12309be4b5e5ecf0\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/blockSelectionAction.js\":\"0be8e9d8fa2ce5d6\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/buildApprovalRecord.js\":\"9804a33c5bf2f0a4\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/compileExtensionModule.js\":\"5de68e27fd63e7eb\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/compiledModuleCache.js\":\"4b533b23f021ddf1\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/confirmExtensionApproval.js\":\"e944397a15cf2491\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/continuousGestures.js\":\"ed60dd4e199a0665\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/core.js\":\"1cc9dcb69b484831\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/defaultRenderers.js\":\"94901cf728b93e83\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/definitionFanoutAppMount.js\":\"a74ab2809f202189\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/dialogAppMount.js\":\"79a601d6cac54c36\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/dynamicExtensionSeeds.js\":\"8d9413094a732377\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/dynamicExtensions.js\":\"a1cc45bb4383ea32\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/exampleExtensions.js\":\"5bf07f4ac6126de0\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionApprovalStatus.js\":\"9584d842350d1797\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionImportPolicy.js\":\"f6dcbb0301bb4c67\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionLoadErrorToast.js\":\"a3241c2ca5da4ac7\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionLoadErrors.js\":\"b9545dfb80d32763\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionLookup.js\":\"8414d8302cea8650\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionToggles.js\":\"a2b8b6438bf7bda1\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/extensionUtilitiesCss.js\":\"aa9657fe82415a6b\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/kernelPageDeletionGuard.js\":\"707676275baca598\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/liveRuntime.js\":\"67b44b097022ee22\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/normalizeExtensionSource.js\":\"22aa1550630da2f4\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/openExtensionsSettings.js\":\"39c1d0f68e97a3f8\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/overridesCache.js\":\"804e869f575d41fa\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/pluginIds.js\":\"7c39aaad84140c31\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/processorRejectionToast.js\":\"f6a0bc228696769f\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/runtimeActions.js\":\"2f209a620778eb4c\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/runtimeContext.js\":\"66e293e8beceb957\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/staticAppExtensions.js\":\"0e1c8c1946780455\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/staticDataExtensions.js\":\"534fd697f2977c93\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/toastAppMount.js\":\"2c4d3c43ca3d8b14\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/transpileExtension.js\":\"2b9fe1a07e326dec\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/useOverrides.js\":\"49fe8843d5935348\",\"/knowledge-medium/pr-preview/pr-1984/src/extensions/useShortcutSurfaceActivations.js\":\"8dc75ef942d1382c\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/discoverToggleTree.js\":\"67451c2c863fe52f\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/facet.js\":\"30a013d3cd3441c4\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/resolveAppRuntime.js\":\"a68f86d1a728fdaa\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/runtimeEvents.js\":\"c1377c172f49cbd6\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/togglable.js\":\"7925b1e45a14106f\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/variantFacet.js\":\"839e4a2acb47a820\",\"/knowledge-medium/pr-preview/pr-1984/src/facets/verbFacet.js\":\"032fee335e2ea230\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/block.js\":\"a075587d1d9ce58b\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/focusedChild.js\":\"bdcc97ab0b3c616b\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/propertySchemas.js\":\"c6af6ef647c5f208\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/typeRegistry.js\":\"07bdcd01b4a4eddb\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useAncestorCrumbs.js\":\"f31e80d5aee73dd7\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useAutocompleteListbox.js\":\"9a1a7561b853428c\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useDebouncedSearch.js\":\"ef7bd1d59b80216e\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useDebouncedValue.js\":\"611419c8f479fee6\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useFacetValue.js\":\"b413c1c4774549f8\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useIsFocalRender.js\":\"040d70e06f0647d8\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useIsReadOnly.js\":\"a4599daee2b95cb6\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useMaterializeBacklog.js\":\"732eb8d3641990df\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useMinuteClock.js\":\"dd84a51020bde9b2\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/usePanelLayoutProjection.js\":\"3a8131fa00cb2fa7\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/usePendingInvitations.js\":\"4b7dbf80b0733233\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useRendererRegistry.js\":\"40d8681980bcc4ec\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useRetainedFieldRows.js\":\"58e097a3209bcaf1\",\"/knowledge-medium/pr-preview/pr-1984/src/hooks/useWorkspaces.js\":\"c353a49d0beb6f84\",\"/knowledge-medium/pr-preview/pr-1984/src/lib/utils.js\":\"c786e91ce16007d2\",\"/knowledge-medium/pr-preview/pr-1984/src/main.js\":\"0b255b30007f1055\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/MarkdownImage.js\":\"4458da016632b42f\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/blockSeparators.js\":\"cae84b130308b1b4\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/context.js\":\"8ffbdcbda8241ec5\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/defaultMarkdownExtension.js\":\"d97c69c6e9136507\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/extensions.js\":\"6f2ff2210ca714bc\",\"/knowledge-medium/pr-preview/pr-1984/src/markdown/renderMarkdownHtml.js\":\"e92dc3a40c21fade\",\"/knowledge-medium/pr-preview/pr-1984/src/minimal-editor.js\":\"3e7fcac96699475a\",\"/knowledge-medium/pr-preview/pr-1984/src/paste/armedCut.js\":\"ecebbeb3a7f52900\",\"/knowledge-medium/pr-preview/pr-1984/src/paste/captureMediaVerb.js\":\"037f82a9717fae8c\",\"/knowledge-medium/pr-preview/pr-1984/src/paste/clipboard.js\":\"b65cec1639427ae4\",\"/knowledge-medium/pr-preview/pr-1984/src/paste/decision.js\":\"4013352cfb189c5c\",\"/knowledge-medium/pr-preview/pr-1984/src/paste/operations.js\":\"2e7d4f40b5cc5df6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/account-header/AccountHeaderItem.js\":\"209451aa5b0dccbd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/account-header/index.js\":\"32a9cc5188e6f3c9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"30303a3da4335a50\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/askAgent.js\":\"973bbcec7b404ba2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/askedStore.js\":\"7a6f272ba3cc4436\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"9f2eb0a4fa47ed97\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/chipState.js\":\"af6a36506164e866\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/dataExtension.js\":\"569d305b11335e7e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/index.js\":\"3c42ad701e1a9bb1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"653dbca970ea8c61\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/retryAgent.js\":\"bf7b365897dbcacd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-dispatch-companion/schema.js\":\"c04108d0451f9fc3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/AgentTokensDialog.js\":\"89d3fba8e29708ac\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/BridgePairingDialog.js\":\"9ec55226d06469a0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/addMedia.js\":\"b318499f9c7d7fee\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/backlinks.js\":\"347e9db1bcf5f367\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/block.js\":\"3adba00a7ce62199\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/context.js\":\"eda1ed39e36cd818\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/displayIds.js\":\"0b12d7edd425bfc4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/index.js\":\"a2c3f96407d8807a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/outline.js\":\"586421516116c1fb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/properties.js\":\"b63af1908aebb83d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/refs.js\":\"863a9ec74c55f892\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"961b05b07bd26102\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/search.js\":\"8156dfe1e7eb880a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/shared.js\":\"1c715f81045defb0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"f37cb70fb72391fe\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentViews/text.js\":\"60396a409952dbb1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/agentWrites.js\":\"9bd4d34ca1f002ec\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/authoringCatalog.js\":\"61e2ab19cb6fdd15\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/blockRefTargets.js\":\"703ec40c9200f6db\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/bridge.js\":\"52e460e96aad321d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/bridgeLoop.js\":\"0731c47761aeecf2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/changeHistory.js\":\"95f039f0f3503d36\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/commands.js\":\"3abab86da3e4d078\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/commentsCommands.js\":\"14ee744fb95d735f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/dataExtension.js\":\"f32a9959bc7845b1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/dataModelGuide.js\":\"a652deb8d5368836\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/dayPropertyInputs.js\":\"0d9a5f01be3bd4fc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/describeRuntime.js\":\"20cc288bd41fcb81\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/extensionLint.js\":\"daabd82dc1257f21\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/grainAudit.js\":\"fb91f9077d5961b8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/healthCommand.js\":\"9973f3326d575203\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/index.js\":\"6bd5b3e43a367856\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/presetIdentity.js\":\"eda6d655d36a047c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"d781199de796d34e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/readMedia.js\":\"e12b9b5c831f1b5b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/schema.js\":\"7335cb0f2c0d53f5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/serialization.js\":\"95b2f932fdc3fcb1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/targets.js\":\"14ffbdc84de43497\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/tokens.js\":\"37aa64f3066ab132\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/watchEvents.js\":\"fd2829447d205b68\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/workspaceGuard.js\":\"c5fde7bb238edaab\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/agent-runtime/writeCommands.js\":\"1d509be5756f593b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/AliasCollisionToast.js\":\"636e2989673288ed\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/DuplicateNameBanner.js\":\"599251a222657720\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/collisionMerge.js\":\"8f3faceaad3c0d66\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/dataExtension.js\":\"d8e967a7a6a1e502\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/index.js\":\"c30d7c150ec3b2e4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/mergeCollisionAction.js\":\"c0cbc76b6dffb074\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/pageStyling.js\":\"86bb32611a91bd63\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/rejectionToast.js\":\"994a3a574ad9ba4f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/alias/syncProcessor.js\":\"56ae31c2f20f4ccd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/actions.js\":\"e1e36a97a5261ce4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/addComment.js\":\"5d65211e24443eab\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/anchor.js\":\"cf30ddb2f4ae0af3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/anchorState.js\":\"cf1409558e34d810\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/commentCard.js\":\"300b7e51084648b4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/commentLinks.js\":\"bfd2a837716179fc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/commentMoveActions.js\":\"8ada865e8f3f2867\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/commentTargetPicker.js\":\"8d7085697ffb792f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/confirmThreadDeletion.js\":\"df606437abb56cbe\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/container.js\":\"f6a68404f36ab539\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/dataExtension.js\":\"fc9e6b902caf289a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/deleteComment.js\":\"ab456982c900ef23\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/highlights.js\":\"f02f812ab289f50e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/index.js\":\"fba6f1389ffa6492\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/linkedCommentsPill.js\":\"524054e8a5e4a839\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/margin.js\":\"7f23aa0c1cd52817\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/marginAnchorLinks.js\":\"746703ed16d92a23\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/marginSchema.js\":\"949b56389793928e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/newComment.js\":\"fd517a21c1fbf530\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/placement.js\":\"2e3aa47fa5021591\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/queries.js\":\"0932402089068942\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/quotePosition.js\":\"add195edc34e2eff\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/quotedIn.js\":\"3d7ae7536de483f5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/quotedRange.js\":\"8436867428b6fcb5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/rangeRefs.js\":\"9a7fe10ef3b009ff\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/readHighlights.js\":\"cfb4cf7db90ae848\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/readSelection.js\":\"244dee1c005f0208\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/readSelectionUi.js\":\"bf70b03760eb1a63\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/reanchor.js\":\"8e21e07e3ed94266\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/schema.js\":\"5e2ef1df5124da52\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/scope.js\":\"0445eafe53f9e592\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/scopeThreads.js\":\"eff140bb3004ffa9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/splitRetarget.js\":\"804307ba18c08b36\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/suggestionCard.js\":\"f08f064e58c26b55\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/suggestions.js\":\"02918ad4d0808165\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/summaries.js\":\"2cfb29673d906f65\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/summaryBatch.js\":\"3ab0a9ca3119bf24\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/surface.js\":\"9ec2a277d6b2e1cd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/threadNavigation.js\":\"fda9783842cb9052\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/threads.js\":\"863193dba4aa05e0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/ui.js\":\"0aa0768d0851bc99\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/annotations/uiStore.js\":\"06204143079aa1f6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/app-intents/appIntents.js\":\"aa3424093beebac5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/app-intents/confirmSharedContent.js\":\"1ce92782b4a5402a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/app-intents/index.js\":\"18a508df2fac12b8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/app-update-prompt/index.js\":\"3630e308b00674cd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/app-update-prompt/status.js\":\"9904960d6cce00a6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"6602b98d7329019c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/MediaBlockRenderer.js\":\"bbf9bcfa8f1822f8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/MediaDownLaneReplicator.js\":\"dfb8ae56cdae74a8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/MediaUploadReconciler.js\":\"3a78161d7f737fca\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/assetDownLane.js\":\"c371fa6a2840b1aa\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/assetResolver.js\":\"571b23c48d712b0a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/assetUpload.js\":\"cb4af439a4510907\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/attachmentCleanerIO.js\":\"93b0555ea882b90e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/supabaseAuditIO.js\":\"c8f61e0e255a248b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/blobStore.js\":\"85b3f8589e0f4dab\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/browserMedia.js\":\"9918482b03302a4c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/byteStore.js\":\"8677b52d7992e1a4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/cleanerIO.js\":\"96cf8744dba04e44\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/cleanupAttachments.js\":\"c410dd56b3add51d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/dataExtension.js\":\"133edad190fbeb28\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/downLane.js\":\"884b26c9bee8f942\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/index.js\":\"f41c6351dbce224d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/insertImageContribution.js\":\"502f639aae11623c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/laneArming.js\":\"4f250f9196d936cb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/laneLock.js\":\"88b1bb78a9331780\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/mediaBlock.js\":\"f84072a71c5582ea\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/mediaCapture.js\":\"0c5033141f4eea60\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/mediaLanes.js\":\"4801f342458d684f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/mediaViewers.js\":\"663a9495e162068b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/mediaViewersFacet.js\":\"1c3325041800a18e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/pasteCapture.js\":\"dd113eef3c848aff\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/resolver.js\":\"7b84a17deca0cb83\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/retryUploadsAction.js\":\"1b8c67745dbae7f6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/storagePaths.js\":\"9b23fc918bb0e66c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/uploadDrain.js\":\"b2b005931e95f3a0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/uploadLaneStatus.js\":\"880a175743832e4d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/uploadReconcile.js\":\"7aba0dc76fb04bdc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/uploadRecovery.js\":\"395324522360e1f3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/uploadStore.js\":\"66c5feced1df238b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/attachments/useAssetObjectUrl.js\":\"2262dbbb5030d097\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"beab30b0fa6e9d46\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks-view/BacklinksViewSection.js\":\"e8ac76daa6158a89\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks-view/facet.js\":\"3a6a2c83309c0c7d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks-view/index.js\":\"c236f79ef859afe5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks-view/prop.js\":\"1fc1be76d75c59c3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/BacklinkFilters.js\":\"fbc90599ea47991f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"6c581cec6f617793\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/BlockEntry.js\":\"b27055dfe5839cc7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/LinkedReferences.js\":\"dcea4f160f0be018\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"24cba0739f6cfd0d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/dailyNoteDefaults.js\":\"cebddf71df54a51a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/dataExtension.js\":\"889af965ebe5956d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/edgeExclusions.js\":\"5a2c56b9be7c54f3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/filterProperty.js\":\"146c70903dd47409\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/index.js\":\"be9e109b67ca84a4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"2053081208ae5356\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/applies.js\":\"07be33c650c93057\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/countQuery.js\":\"92e05d2ebdfd57c9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/expansionStore.js\":\"0f7bf9fb2a977170\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/index.js\":\"e4c5a6012d8e8419\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"15b8bdd40e7c2299\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/presentationInvalidation.js\":\"f5fd28fa5c2a23b9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/propertyEditorOverride.js\":\"a24c4a313392e9eb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/propertyFilter.js\":\"e816677e28ecdf8a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/query.js\":\"75b9d57a58f0bcc3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/resolveFilter.js\":\"1618b19e585dc8e1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/sourceBatch.js\":\"7064f9d146fc78b6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/sources.js\":\"a7f8dd0749eecd7e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/useBacklinks.js\":\"125a5dc51aeed42d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"9a9fc623337880ff\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/birthday/BirthdayCelebration.js\":\"4fec6b020334d34e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/birthday/BirthdayOverlay.js\":\"8f491bd56709e95c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/birthday/gate.js\":\"2ff22a9149523519\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/birthday/index.js\":\"241dbc68b8a56af3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/birthday/wolfTheme.js\":\"8f2e39cdc0cbe28a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-drag/BlockDragLayer.js\":\"4d76873ce3d16aff\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-drag/dragController.js\":\"134096833a390850\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-drag/dropTarget.js\":\"002882238fb1ba82\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-drag/index.js\":\"5ba0eff83994861a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-drag/projection.js\":\"65bc6c59e9d61e1b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-info/BlockMetaCard.js\":\"c5a05bcfad312842\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-info/index.js\":\"b48433f0867bf365\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/AddTagDialog.js\":\"24b07458650eec23\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"80f6166dfdd73fc7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/TagNameIssueHint.js\":\"8ada2378a26848f0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/addTagAction.js\":\"1bc25f9297a59c09\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/appendTag.js\":\"41e008322d713210\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/config.js\":\"ca4e4ccfed822c64\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/dataExtension.js\":\"88ee65ec9fdf56cc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/index.js\":\"553bcbfc6eded3d4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/block-tagging/propertyEditorOverride.js\":\"61759d238f684f1f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/BreadcrumbList.js\":\"f590d19a5665b031\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"614f33130a168b0c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/Breadcrumbs.js\":\"cfa249b25637889f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"7486449718b44ae7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"1d3e2973fc1a29f1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/index.js\":\"a92ad6a1fbdf2971\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"0aafb38242285a10\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/CharacterCountItem.js\":\"189ebe0ff77a7388\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/ProfilePropertyEditor.js\":\"f6989cf7bb7103f6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/actions.js\":\"1f0bc9917a7eaca1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/blockType.js\":\"e86df3813bf38c30\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/charCount.js\":\"ba5a94a020ba60c3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/dataExtension.js\":\"db564c34ebba772b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/index.js\":\"86941acc408c104a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/profiles.js\":\"68fcd28ee6defa67\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/properties.js\":\"85344c0f5c373759\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/subtree.js\":\"50a40d21c5fce82d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/character-counter/textCounts.js\":\"ada57966da15ee2f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/colemak-keybindings/index.js\":\"eb6e511cfaf56544\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/CommandPalette.js\":\"f65cf243fbbf2276\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/HeaderItem.js\":\"d471f5f1699a0560\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/context.js\":\"ba5da1170ed1f5e5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/index.js\":\"b9a949b2f7f05573\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/selection.js\":\"1ca25dad194b4be2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/toggleStore.js\":\"847d9ac0d2f8f8a1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/command-palette/useCommandPaletteActions.js\":\"b071e6d7414f6cc7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/ContributorBadges.js\":\"83387d3dea220a04\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/ProfilePicture.js\":\"3d3a554e03511303\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/author.js\":\"dd7a37c7c474659f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/codeMirrorExtensions.js\":\"e077958015101a79\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/dataExtension.js\":\"a3443c2b34d306a1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/index.js\":\"ba6eedc82d9d948d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/mentionAutocomplete.js\":\"ea21c7df71c4b298\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/processor.js\":\"83fed0f212947cf7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/profiles.js\":\"2dcff27cd2a1a36d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/queries.js\":\"c12eef21dfa1025b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/schema.js\":\"52374aca7780bf33\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/contributors/useCommentAuthor.js\":\"f90af72628a9bdf3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"601a327ac35f990c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/cursor-follows-scroll/followOrigin.js\":\"a09475913748db4f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/cursor-follows-scroll/index.js\":\"f174bb001946f3b0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"0f7e01498d8efa75\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"230714fe20d4762b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/CalendarGrid.js\":\"516b596cdf369265\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DailyNotePicker.js\":\"5f1ec7246b411aae\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"76e03f19526ed7cb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DateNavDecorator.js\":\"b42ab6f19a6fdb36\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DateScrubOverlay.js\":\"47bbee3c9d9c39c5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DayPropertyControl.js\":\"e13a9de805375359\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/DayValueReferenceControl.js\":\"ae89fb6745b3c860\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/HeaderItem.js\":\"539ba377e1fcbe57\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/ReschedulePicker.js\":\"c12703170772c797\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/SpreadDatesDialog.js\":\"d44cf162f54285a9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/actions.js\":\"7fb98881fc7c17ef\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/blockDateAdapter.js\":\"de116bab8bca0a6b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/calendar.js\":\"df4663fe77cdada9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dailyNotes.js\":\"c59ce7e8bc192bd9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dataExtension.js\":\"304a2d15673cfa67\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dateScrubActions.js\":\"a76e72e3ab826fbb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dateScrubGesture.js\":\"938041d8d139ea6a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dateScrubGestureActions.js\":\"eccbcf332255c5ba\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dateScrubRecognizer.js\":\"ce7410d383e51d29\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dayProperty.js\":\"32e9bec2dd91ce46\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"d1dd7ae4177ceb89\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/deletionGuard.js\":\"b57a129933962234\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/dueQuery.js\":\"5b5fad4cb194dfda\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/index.js\":\"40682cf2dbed1730\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/landing.js\":\"122f5b68140879d5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/localSchema.js\":\"2c85ba565308df03\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/referenceDateAdapter.js\":\"6d7e33b84946aa7d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/rescheduleAction.js\":\"cd06af6fccca6e35\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/schema.js\":\"c935a3d3d9ecfae6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/spreadBlockDates.js\":\"61a942752b2f38b9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/spreadDatesAction.js\":\"9252982f0cf55703\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/today.js\":\"50677d286208b4ce\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"912203bb2b56a464\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"5973007a2e21cb89\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/audit.js\":\"bb6c5fc7d0d749e3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/auditAction.js\":\"f0517f4a87a7371c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/auditRanges.js\":\"23427cd03218af4d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/diagnosticsSource.js\":\"1fad9d4762c4e5f3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/divergenceScan.js\":\"8004dcd6482582db\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/index.js\":\"27122edd947b658e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/propertyChildrenChecks.js\":\"c4ce4a3c763a5f7b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/referencesMirror.js\":\"44161a97ddc4638d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/rowJson.js\":\"ed54ab02ebaa32fc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/schedule.js\":\"eb6e551e3c38f7e1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/data-integrity/store.js\":\"0f880cfe7e1f5572\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-maintenance/action.js\":\"3780b32b4a2ea89b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-maintenance/index.js\":\"1e1bd9ec9ecd3a19\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-maintenance/plugin.js\":\"b70fdd5aee89ad51\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"8b6ee38e78aa51c7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/actions.js\":\"e40e4c8e663d0b26\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/changeMarker.js\":\"8acd32a007308d17\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/diagnostics.js\":\"84a0f8fbe0493e2d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/fileSystemAccess.js\":\"5c8626291aa964e7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/filenames.js\":\"019ea9e3577d9903\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/index.js\":\"69a08ebd0d46dca9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/mirror.js\":\"7839941942807f08\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/runLock.js\":\"817fdabfaf8f57f1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/runtimeHealth.js\":\"33427a46a68f5055\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/schedule.js\":\"685b844f372d8d07\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/db-mirror/store.js\":\"b7643263bcf82898\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/default-themes/index.js\":\"a3660d4aac6a0377\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/default-themes/themes.js\":\"fc53b9bc521e426c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/diagnostics/facet.js\":\"a74500067baafcb3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/diagnostics/useDiagnostics.js\":\"0bbb8c0484acd85c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extension-prompts/dismissals.js\":\"c1c2ebbf80775975\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extension-prompts/index.js\":\"4d75529906e6ea92\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extension-prompts/status.js\":\"c3fc792b75649b37\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extension-prompts/store.js\":\"dac84796752ffcf1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"f660d655eb094b71\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/ExtensionsSettings.js\":\"2ffd4be93fdb3245\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/actions.js\":\"ff98b91e9718e2a3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/config.js\":\"269305d9851e9582\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/dataExtension.js\":\"f1dce709263a503e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/effect.js\":\"1535c53c3be6bf9b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/index.js\":\"c8d09cd06e5e6a1e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/propertyEditorOverride.js\":\"ab0ebc01aea225d2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extensions-settings/useToggleTree.js\":\"a481b009995ad636\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extract-type/ExtractTypeDialog.js\":\"050178ed69af23d7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"9e762d7cf4a7e0aa\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extract-type/PropertyShapePicker.js\":\"ede345f4cf55c01a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extract-type/action.js\":\"47c595f8c7220465\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/extract-type/index.js\":\"485aac935dac1156\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/FindReplaceDialog.js\":\"cfff8b86b1ed9eb6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/HeaderItem.js\":\"cf53d0d2aefdcc7e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/dataExtension.js\":\"d3e6c764ca6f1fc8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/index.js\":\"6840045133c0a5a1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/search.js\":\"8233022b850f903c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/toggleStore.js\":\"262764a8a76bb488\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/LocationPropertyEditor.js\":\"d9b8b448737cf0f3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/MapView.js\":\"b999f7e9e3c43c16\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/blockTypes.js\":\"881ba17200fd13a3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/codeMirrorExtensions.js\":\"7755843136f62fc3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/createOrFindPlace.js\":\"41a957bb5baf702c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/currentLocation.js\":\"54e391da11921aec\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/dataExtension.js\":\"12655b4683f4c3e8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/geoContentDecorator.js\":\"1481004f409485ec\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/googlePlacesClient.js\":\"c1488d302d5ab4bb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/index.js\":\"7aa9bde4254b5ff4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/locationsPage.js\":\"777bc68747648e29\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/mapViewport.js\":\"a0d123cf972b6bc2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/pickCurrentLocation.js\":\"8a1a030f7e858e07\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/placeAutocomplete.js\":\"1e1b97aab6efc4c8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/placeNameCollision.js\":\"024cf50e353a0320\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/properties.js\":\"58b05aeeb93616ef\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/propertyEditorOverrides.js\":\"baea71bb3573a59e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/query.js\":\"6ae41621933dbf58\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/geo/usePlaceSearch.js\":\"529d5e19fe30ab91\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"ffcd7bf258ce3ee8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"dc9f1921c7710cdc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"216a5e7a9d5d050b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/config.js\":\"2eaff63296852d69\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/dataExtension.js\":\"9ce0a66858d70d66\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/facet.js\":\"5bf27d09b4c9fba8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/grouping.js\":\"703941a08b309569\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/index.js\":\"faa150097bd75409\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"4354c8e3ed6a713e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/query.js\":\"09aacc35a582ea29\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/resolveConfig.js\":\"75618511cb99dcc9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"b68f36422700240e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"8a864189356f2a64\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/HtmlDocumentContent.js\":\"2d9f9249efa2307a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/HtmlFrame.js\":\"ff544edcb5c6cf3d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/actions.js\":\"d49c3518978a7865\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/blockType.js\":\"e816aee643bfded0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/confirmRunScripts.js\":\"52bdf5102845d65a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/dataExtension.js\":\"c6a4782da3e9fd1a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/frameAnnotations.js\":\"11d33c4bf80ee37e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/frameDocument.js\":\"109e569c8bf47454\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/frameTheme.js\":\"68a2ef32cb4c7e54\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/index.js\":\"078733eaedd60aec\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/scriptConsent.js\":\"bc48ee6db0af8806\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/sourceMap.js\":\"222c3b17e557e0ad\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/html-document/useDocumentScripts.js\":\"97ce758c0f5b99d8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/index.js\":\"c7388ae086647560\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/record.js\":\"b037e7b576cf4062\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/recordStore.js\":\"94d7caa85f64ce19\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/responsiveness.js\":\"537324d74269c2ef\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/schedule.js\":\"26332dbd3317d91c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/interaction-metrics/sessionContext.js\":\"3f0cf9f2b7e77dca\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"d9f6bbea37c8d19c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"55b7949c3c0617c7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/actions.js\":\"8495a625ddc7e222\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/config.js\":\"1108c1060b04ed4a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/dataExtension.js\":\"2337633cd37bd1fd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/effect.js\":\"5a37049a036d1db6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/index.js\":\"26fde1a05e4b4e96\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/keyCapture.js\":\"eda3e068fe1c3b19\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/overrideStore.js\":\"f1df14726c35a756\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"e8a416e7871ed646\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/HeaderItem.js\":\"38e8423a010d7314\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/LeftSidebar.js\":\"a002628f336648f2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/actions.js\":\"9dbc5ca703d06892\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/facet.js\":\"c4011a11ff6c3f7b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/index.js\":\"28f850584820279e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/shortcuts.js\":\"4797f74864cd22c9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/left-sidebar/toggleStore.js\":\"e9fbd127e4cce762\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/merge-blocks/MergePicker.js\":\"22de4f83275dcda8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/merge-blocks/index.js\":\"5fb5ccb7e29b762e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/merge-blocks/mergeAction.js\":\"61e8411db20ab15e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/merge-blocks/strategy.js\":\"5b3fc7eedb23d10a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-bottom-nav/Button.js\":\"cc12f74e43841768\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"7a5ee5f28380327c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-bottom-nav/defaultItems.js\":\"a4aca98d52d6b23b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-bottom-nav/facet.js\":\"a8e7cf354f98361d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-bottom-nav/index.js\":\"54deaa461fe83627\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"418d76a8120d96b3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-keyboard-toolbar/actions.js\":\"23e203abd1795100\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"aa5ef69b3461e564\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-keyboard-toolbar/facet.js\":\"571a1a2e64468707\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/mobile-keyboard-toolbar/index.js\":\"79eb459bbaca0f74\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/MoveDestinationPicker.js\":\"5a26f6d319511d37\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/blockSubtreeMembership.js\":\"40f7112395893d25\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/contextMenuItem.js\":\"8fa230ea9e87f6ad\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/index.js\":\"c5240285be3b47d1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/moveAction.js\":\"a83489f85099a244\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/moveBlocks.js\":\"eab85a3039ca53d2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/move-blocks/selectionAfterMove.js\":\"a543f8a1354cf669\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/TutorialBanner.js\":\"301bbe2c07d312f2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/action.js\":\"866372d267a65190\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/bannerDismissal.js\":\"4d3debdf20beafc6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/documents/cheatSheet.js\":\"9a5e5769153659fd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/index.js\":\"e82d47e56e3820e2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/keys.js\":\"8dd906bf9856e190\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/landing.js\":\"92b7b9a8a47465d5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/outline.js\":\"b80d176da00055c8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/onboarding/seed.js\":\"2dd652517065d9af\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/PerfTrendDialog.js\":\"7a2720e9b69996a3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/analyze.js\":\"d308d3620809477b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/diagnosticsSource.js\":\"849f65661d5f123e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/index.js\":\"39c53347f0d55ed7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/load.js\":\"0f6c84ac3210b2f1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/monitorRun.js\":\"bc57084295952c18\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/schedule.js\":\"39b832bc2d809106\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/series.js\":\"07d5f4ac03aea2b0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/store.js\":\"e03dbad3bee93082\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/trendAction.js\":\"1813991437aaba8f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/perf-monitor/verdict.js\":\"a98664502875fd50\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/plain-outliner/clickToEditAction.js\":\"05cbdd645140d038\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/plain-outliner/index.js\":\"8b3db938c43d8fb7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/plain-outliner/interactions.js\":\"06bf1250e7fff27e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"3390ce2ffb12cba4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/MigrationGate.js\":\"5b1d355590d80bad\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/MigrationGateDialog.js\":\"248089b612c885f5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/action.js\":\"bf8fa8ef221eae0b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/index.js\":\"c4d9b7f09fa198a9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/localRunMessage.js\":\"ff0334e153d19678\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/plugin.js\":\"785bec6bc14c5330\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/progressReport.js\":\"d880aab4b15fd561\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/properties-migration/sweepProgress.js\":\"72b171542f590a81\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/FieldRowRenderer.js\":\"1612e530e6b1546f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/ValueRowRenderer.js\":\"83f31ca8242eb216\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/actions.js\":\"aa780be8b1a50773\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/autocomplete.js\":\"300e54e693b60f2f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/fieldRow.js\":\"2a92a4da3814fe1c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/index.js\":\"4248371ceb60175d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/referenceWarning.js\":\"20b6bd6bd862520d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/valueAutocomplete.js\":\"0845e5d6b1ffead5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/property-rows/valueSchema.js\":\"fcd9e9c8e04b0603\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/HeaderItem.js\":\"af0732ead7425961\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/QuickFind.js\":\"646e11afe7f072be\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/index.js\":\"d1bea41ee5dd6744\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/recents.js\":\"2a913ca98eedf10f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/resultItems.js\":\"3a7d09adf956f15b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/selection.js\":\"f7e3645b37a20fb2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/quick-find/toggleStore.js\":\"ba508992195d4ffc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/recents/HeaderItem.js\":\"b0f2d42249bb2558\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/recents/RecentsPageBlockRenderer.js\":\"2d437e074cceced6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/recents/grouping.js\":\"3b7254dbe5de3844\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/recents/index.js\":\"c9c8c9e0484172b9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/recents/target.js\":\"373cae8bdfc30dd1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/codeMirrorExtensions.js\":\"0765e3ed7d39428a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/contentPrefill.js\":\"ebd2ac1cef82c8d3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/dataExtension.js\":\"7cf265aaca72fde7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/index.js\":\"d839adf81af98ebc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"36418a48a1a72f82\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/invalidation.js\":\"25039f1e2464ec62\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/localSchema.js\":\"cee00b925235c6b6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/blockrefs/index.js\":\"91e67b7fff5487bc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"1b90f0364f797369\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/index.js\":\"f484320805073342\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/referenceNode.js\":\"f5f9b434b56a276a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/remark-reference-occurrences.js\":\"fddc67f847f4b293\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"71642b9124890d69\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/wikilinks/index.js\":\"42e615c64072fcf1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"484733caefc4635f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"2b679bcfbedf370b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/mergeRetargetProcessor.js\":\"39020c0a72276666\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/parseFence.js\":\"2a0ecaa89fa3252b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/referenceParser.js\":\"52efe551f9dc20c9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/referenceProjection.js\":\"f366e64769099c77\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/referencesProcessor.js\":\"311aeea6ea17714f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/renameProcessor.js\":\"f69f24029d12d067\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/references/spanReplacement.js\":\"122b4b2c9397250f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/rich-paste/htmlToOutline.js\":\"f398a3c6059e226f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/rich-paste/index.js\":\"8ac700ad077c67b9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/rich-paste/normalizeClipboardDom.js\":\"bc77319baa012af3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/rich-paste/pasteDecision.js\":\"9e7b099dfcfe3351\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/action.js\":\"19deae861bcfe355\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/blockIds.js\":\"348d0a9dbf808d2b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/content.js\":\"36a16fff30b8b734\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/effect.js\":\"137823620a8c7861\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/ids.js\":\"fc4a3d451e1a045a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/import.js\":\"2264baeffa9cf891\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/index.js\":\"7d34c8b8734918c9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/plan.js\":\"618746344b434d5f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/plugin.js\":\"ecf88a8aa249f900\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/promotion.js\":\"79fdc7e25638f53d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/properties.js\":\"f265af6ff1d204ca\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/references.js\":\"567051d81401a94e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/report.js\":\"1be4015ad07c3390\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/roamMemo.js\":\"1b1a26a13edc8eb6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/runtime.js\":\"228659dd86c1a44e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/schemaReconciliation.js\":\"5e60d58805360dfc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/srsMarkers.js\":\"20c94741c11fa646\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/todo.js\":\"fb91f5720535dc2c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/typeCandidates.js\":\"1901955fcddb3270\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/roam-import/types.js\":\"6f3931bb517d2286\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/search-health/index.js\":\"a6016f54513f5747\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/search-health/store.js\":\"4c6357cd39cb49de\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/HeaderItem.js\":\"0c1e6bf652682c2d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"db6561c66c4ebcdf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/index.js\":\"191a7768f1a50609\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/model.js\":\"13888864aa2e85fc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/toggleStore.js\":\"51c3ea52c99aa903\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/shortcut-help/useKeyInspector.js\":\"c08818a47ab10f95\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"f32c3f650172d241\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/ShellDecorator.js\":\"3416c8e4e9ddcf44\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/actions.js\":\"e59bb24b8dd680e3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/exclusionsFacet.js\":\"232f1379b1bd1841\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/index.js\":\"86cd6579ddb75e67\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/shell.js\":\"1d132787f0e0d5db\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/surface.js\":\"56c24685941d7b72\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/spatial-navigation/walker.js\":\"2684473c10db9c62\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/RescheduleToast.js\":\"4e7a1358b230325b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/dataExtension.js\":\"7da4edc7e61d388d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/index.js\":\"acc8ce7a137fa8ea\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/indicator.js\":\"f61b4ae6d6f0ff34\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/moveSrsState.js\":\"d3750b81aa6faabb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"cb8bd7688bc20ef3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/scheduler.js\":\"c01b90cc62a37d97\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/schema.js\":\"8ffcb9e244c530df\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"d39e3e57605e2400\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/srsClipboard.js\":\"07098c3331b22fd6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"ef17be0eddee7835\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/DailyNoteReviewHint.js\":\"84da95943c041afd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/DeckPicker.js\":\"0f772629c3add885\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/ReviewControls.js\":\"39844ecb54295a6e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/ReviewDeckRenderer.js\":\"0f0c6eb7a4164270\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/ReviewSession.js\":\"83809a2ebdecaab7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/actions.js\":\"514a7f7680e93b28\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/archive.js\":\"ede7a913cf9417e5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/dataExtension.js\":\"23161867ffb311d5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/deck.js\":\"27268e3d5383660f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/dueQuery.js\":\"0167a5cf8e829f35\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/gradeDecision.js\":\"19bcb1988343384a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/index.js\":\"f883fb48d63acfe0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/keyHints.js\":\"9761153bd56352ff\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/reviewCardLayout.js\":\"cf5395dd120f6b12\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/reviewProgress.js\":\"d1cb4ecfc1ea79fb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/schema.js\":\"c20c7f3358ffe672\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/srs-review/useDueCards.js\":\"1a00943adaa49132\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/startup-metrics/index.js\":\"36f5003d50dcf9b3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/startup-metrics/record.js\":\"b27de60290950964\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/storage-persistence/index.js\":\"fa48fbb17b663ae2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/storage-persistence/persistenceStatus.js\":\"9ba3e2a3761f72d7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/storage-persistence/requestAction.js\":\"87d90a8c8f252d4d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/supertags/TypeChipsDecorator.js\":\"9af6d8c116851b49\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/supertags/codeMirrorExtensions.js\":\"223784b04fa78541\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/supertags/index.js\":\"18b27091c1c753c8\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/supertags/typeAutocomplete.js\":\"848eb590b6c23254\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"a3304759f87bef18\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/actions.js\":\"8fe683ad170b067c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/anchor.js\":\"ffef64d8292029fa\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/events.js\":\"da12e8bac32b453f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/gestureActions.js\":\"418fefa1d8d75804\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/index.js\":\"44acd675d1b1e591\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"115a111d386df90b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/sync-metrics/collect.js\":\"75409b288c7dee80\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/sync-metrics/index.js\":\"f75b6f34c9666dda\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/sync-metrics/record.js\":\"620bd9618a5c59c9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/RejectionDialog.js\":\"0684dde15f244d1b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/SystemStatusHeaderItem.js\":\"099ae800e0c222c7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/index.js\":\"86fda75af31cf8ea\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/model.js\":\"7dcbdb4ba7df2023\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/queueCounts.js\":\"2835fe204da6335b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/rejectedHelpers.js\":\"ccdf794ba6f91152\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/rematerializeAction.js\":\"ff7bffc1d0a9c4cc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/system-status/useHysteresis.js\":\"79724e84587e65e1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/ColumnHeaders.js\":\"f0ea989471c4c49d\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/QueryUi.js\":\"8690071b3f7a59e5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/TableLayout.js\":\"f3244905a26b5553\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/actions.js\":\"663d527aad8e4694\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/cellEdits.js\":\"9357e4262885f02f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/childrenViews.js\":\"22fe8694c23ce740\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/columns.js\":\"526abd82aa817ad9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/controller.js\":\"8bbcf61cf3428ad9\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/convert.js\":\"7091b83f43d164d0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/dataExtension.js\":\"ce865eedcd084006\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/index.js\":\"54135899d08eadea\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/keys.js\":\"55179cc2c69378d5\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/model.js\":\"15016cf85b7e016a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/QueryText.js\":\"a69a2bbc1504834f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/backfill.js\":\"8d7eaab6b599b638\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/completion.js\":\"3eb61c3e6f957d8f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/format.js\":\"d9351b280f4a7cd4\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/parse.js\":\"f166967890bcffcc\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/queryValue.js\":\"fb106faf3b167792\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/registrations.js\":\"1f0450798b0275a6\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/query/source.js\":\"d18d741284d6b0c2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/registry.js\":\"2049799026e1763e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/rowGutter.js\":\"655c581474be06fe\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/rowVerbs.js\":\"c86eadade8e46751\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/schema.js\":\"57ff1d7e60284fdf\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/tables/sort.js\":\"2033d6e124ffd84e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/theme-toggle/effect.js\":\"0b1f830564069310\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/theme-toggle/index.js\":\"da59a15e799633d3\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/theme-toggle/theme.js\":\"26fe72103f400715\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/todo/actions.js\":\"ec8be917b38b4731\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/todo/dataExtension.js\":\"d653fbe3b0a860a2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/todo/index.js\":\"3f1d3d0a60c31a5c\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/todo/schema.js\":\"8dfaead10892125a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/TouchSelectionLayer.js\":\"72649bf05785f411\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/actions.js\":\"337ba86c316c5436\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/defaultItems.js\":\"723315b8aa8ba4f7\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/facet.js\":\"9009171517f00e48\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/holdRecognizer.js\":\"70c834efd1581d46\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/touch-selection/index.js\":\"c942f172d6be290b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/update-indicator/UpdateIndicator.js\":\"c3cd60fca05a39e0\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/update-indicator/index.js\":\"e6d210de2d77100e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/update-indicator/loadTimes.js\":\"a13b35ea7b1d4e98\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/VideoNotesRenderer.js\":\"a4a0fbea57044c0b\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/VideoPlayerRenderer.js\":\"5576d7e77109489e\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/VideoTimeStamp.js\":\"291cfdf857a3dd7a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/actions.js\":\"05da303277790d4f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/index.js\":\"63c1497018fbc5fb\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/markdown.js\":\"0c2b8d0a7808f8a1\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/notes.js\":\"375b4186838ac214\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/registry.js\":\"58c1d0a9540ccdae\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/remark-timestamps.js\":\"fbc6015bc10d3682\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/video-player/view.js\":\"2d8418034f25fc48\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-link-hints/LinkHints.js\":\"17cc3a7f1ed55015\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-link-hints/index.js\":\"9410e1918f928171\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-link-hints/model.js\":\"d21d95cef1eb5b2f\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-link-hints/settings.js\":\"3cb535e9590684a2\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-normal-mode/actions.js\":\"184cd8c67c1349fd\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-normal-mode/index.js\":\"95c7c9d4a07a6809\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/vim-normal-mode/interactions.js\":\"0269d0c049bb3c1a\",\"/knowledge-medium/pr-preview/pr-1984/src/plugins/workspace-header/index.js\":\"454fcb0f7023522f\",\"/knowledge-medium/pr-preview/pr-1984/src/registerServiceWorker.js\":\"2113be0801abe23f\",\"/knowledge-medium/pr-preview/pr-1984/src/requestPersistentStorage.js\":\"d9672f363bececf4\",\"/knowledge-medium/pr-preview/pr-1984/src/services/authRequestDeadline.js\":\"2e1841e204cf5e3f\",\"/knowledge-medium/pr-preview/pr-1984/src/services/authStorage.js\":\"6190c22888ff3ea2\",\"/knowledge-medium/pr-preview/pr-1984/src/services/powersync.js\":\"bde5fd473b09a676\",\"/knowledge-medium/pr-preview/pr-1984/src/services/supabase.js\":\"419fd13f5be2855b\",\"/knowledge-medium/pr-preview/pr-1984/src/services/uploadErrorClassifier.js\":\"91ce091701521cc1\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/ActiveContexts.js\":\"f4fd42e89593f932\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/HotkeyReconciler.js\":\"7744031fa553853b\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/WipeLocalDataDialog.js\":\"118a5f85d23d361b\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/actionDispatch.js\":\"87667bcf379c1e12\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/actionKeyHints.js\":\"0fddf35c9f417a4f\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/actionRefItems.js\":\"cc7392bec1e092ee\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/applyKeybindingOverrides.js\":\"37d3a36af2c00062\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/blockActions.js\":\"eabb3b0cec4cecdc\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/blockMergeGesture.js\":\"3242f5cacc48dce5\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/canonicalizeChord.js\":\"c19d896b53c7d193\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/defaultContexts.js\":\"62b345d5f8f07bb0\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/defaultShortcuts.js\":\"0c6be52cf9107827\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/effectiveActions.js\":\"7ede60f916184672\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/formatChord.js\":\"fc3ac05374c92ff6\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/gestureAction.js\":\"8065519a4da6b9ed\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/gestureBinding.js\":\"0ee75fdceb3b5997\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/holdRegistry.js\":\"c6ad766c50c276d5\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/keybindingConflicts.js\":\"5adc933048a417e3\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/keybindingOverrides.js\":\"91c0a69ae5d15aba\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/pointerAction.js\":\"f634f8d7f91980a4\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/resolve.js\":\"8caa214e26a614b2\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/runAction.js\":\"e192f9f99769398f\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/sequenceMatcher.js\":\"852fb0e9bc37e5eb\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/types.js\":\"8a4b6950f45074dd\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/useActionContext.js\":\"2a4d604cc3857b3d\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/useActionDiscovery.js\":\"f00db305b9e9255a\",\"/knowledge-medium/pr-preview/pr-1984/src/shortcuts/utils.js\":\"7518df4c1e230f2c\",\"/knowledge-medium/pr-preview/pr-1984/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1984/src/sw/bootStore.js\":\"d41872ed55626d2d\",\"/knowledge-medium/pr-preview/pr-1984/src/sw/previewDatabases.js\":\"8f6a04492c5d60a7\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/byteTransform.js\":\"58f05ee0386a929c\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/attachmentCleaner.js\":\"da4186197ff3d5e2\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/attachmentParts.js\":\"d7c96f2c1262fcd8\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/bundleParts.js\":\"b50f797a2c173d06\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/bundleRecord.js\":\"ef492fada2403dae\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/manifest.js\":\"25b855eb6b12bce0\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/takeBundle.js\":\"ddf7758bb745393c\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/bundle/verifyBundle.js\":\"0348c1f67200d178\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/cleaningStage.js\":\"b5d8041dac686987\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/conversionKey.js\":\"f4dee94b7583f8f6\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/conversionServer.js\":\"91fdd53f20101183\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/flip.js\":\"59b81b48aec9e233\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/flipAttempts.js\":\"9f63f0d322a33c1b\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/pages.js\":\"2ddcf7564f7d34ac\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/preflight.js\":\"c095ff0828ff8c7f\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/reseal.js\":\"2d6a5a1ec358c6a1\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/runConversion.js\":\"ad4d5db7fd24a101\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/runLock.js\":\"6b9a005a46ed0cb1\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/sealing.js\":\"dbea91670c6d4a36\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/sealingStage.js\":\"5f18e3eb556ee5c3\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/stage.js\":\"f6dace2d403927b0\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/conversion/verifyReseal.js\":\"01f8d79ae700f5f3\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/aad.js\":\"0c32a22212869aa1\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/aead.js\":\"48739caa521dfc74\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/base32.js\":\"b347183c061dda5f\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/base64url.js\":\"4086de145892e54f\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/binaryEnvelope.js\":\"ebadd83b95aa4c4b\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/byteAead.js\":\"144fbe94f06fb0e9\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/canary.js\":\"b1f63765a5fc9c51\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/contentHash.js\":\"73ef7c002e83cfe3\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/contentKey.js\":\"b6c77a55f95e3e6f\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/derivedIdNamespace.js\":\"dd09a66eb425dcab\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/envelope.js\":\"440f4b49279f4e29\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/hex.js\":\"5547a6bf73c7d505\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/sha256Hex.js\":\"f999cc782a3bdeba\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/crypto/workspaceKey.js\":\"8c5d62c406abf73c\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/conversionState.js\":\"4d2e197caa0a437a\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/flows/createEncryptedWorkspace.js\":\"7cb48c41b549e9a6\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/flows/pastedKey.js\":\"25a43242dd9d85ac\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"87b2c49d955b295f\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/flows/upgradeWorkspacePin.js\":\"917cd108e0553837\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/keyStore.js\":\"f0481e9b708bf990\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/mintWorkspaceKey.js\":\"f8723cd6101417c1\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/modePin.js\":\"cba6fc9f6010e94d\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/openWorkspaceKeys.js\":\"db97f15d42ddedbb\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/resolveWorkspaceEntry.js\":\"e013a55efba0f8d6\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/resolver.js\":\"ae5332277e56590c\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/keys/workspaceAccess.js\":\"bef4efa1a4b84c71\",\"/knowledge-medium/pr-preview/pr-1984/src/sync/transform.js\":\"319ff42c66cc8666\",\"/knowledge-medium/pr-preview/pr-1984/src/themeBootDefaults.js\":\"8f0d40eac5911a72\",\"/knowledge-medium/pr-preview/pr-1984/src/types.js\":\"5096f7ecbf4e685f\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/ClientLocalSettings.js\":\"45f32cf522c0375c\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/abortableSleep.js\":\"828ba06b6552068d\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/array.js\":\"e6801857d973ad45\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/backlinkAutocomplete.js\":\"a4a22e3c4db7c757\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/blockCrumbs.js\":\"74a2ab85ce0bfc6c\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/blockrefAutocomplete.js\":\"67003187a040d780\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/cadencedIdleJob.js\":\"dea61eefe34fe699\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/callbackSet.js\":\"9fafa22f832f4195\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/clientId.js\":\"e080f93d86ee55ae\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/codemirror.js\":\"d669a49dc8db1299\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/codemirrorCompletion.js\":\"bd11c9afb60e94f2\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/copy.js\":\"5d27f531dacc1102\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/dailyPage.js\":\"84f4f91c03091d99\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/dbForensics.js\":\"d046269f78946c82\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/dbForensicsHooks.js\":\"e8300ee9c10543bf\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/deleteBlockThroughUi.js\":\"6352a8010c8a7695\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/dialogs.js\":\"0c0e0d4e72c1738b\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/dom.js\":\"5adf2b8222c029e1\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/downloadBlob.js\":\"727c9ee3a6280228\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/drawnWalk.js\":\"a05ae5870d893e10\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/exportSqliteDb.js\":\"aeed426be22891f9\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/fileSystemAccess.js\":\"10b225a7d948aad7\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/flipSlide.js\":\"ee2d78156614fb90\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/fnv1a.js\":\"a12c393ed09b71fe\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/formatBytes.js\":\"40b5546da62de2db\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/fuzzyRank.js\":\"c8298e89f94aeb7f\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/idbKeyedStore.js\":\"ad8ff21366ce72df\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/idleCallbackPolyfill.js\":\"c596a49e5e9cb4b5\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/keyboardAwareScroll.js\":\"372bc564a1267485\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/keyboardViewport.js\":\"34a11ff4bb1cf423\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/lastWorkspace.js\":\"a3ec4a3502608dab\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/layoutColumns.js\":\"ca744018d95641fa\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/layoutSessionDom.js\":\"6432064bad3e963c\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/layoutSessionId.js\":\"7587ee7bb667ec9a\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/linkClickGestures.js\":\"0c0ac71a99156698\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/linkTargetAutocomplete.js\":\"54e1415b27ffe81e\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/localDbCorruption.js\":\"336c8cbac29be389\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/localDbRecovery.js\":\"486110cc64037a43\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/markdownParser.js\":\"a3425d5d1d5c4bc8\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/memoize.js\":\"6754397280ef2b9a\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/nameFieldCommit.js\":\"6572dfca39c6e014\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/nameList.js\":\"f2fb3dcda254af83\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/navigation.js\":\"02439072cb8c33d6\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/omnilinerNamespace.js\":\"9d284f9fa5ddb4cb\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/opfsPageScan.js\":\"399224931029e79d\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelClearance.js\":\"da624ebc176c2263\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelHistory.js\":\"2464d84466ef33ca\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelLanes.js\":\"015fedce52d3ad49\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelLayoutProjection.js\":\"268d536204a24cc0\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelScrollAnchor.js\":\"e16919185fc609ea\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/panelUrlFlags.js\":\"0467e03038a099cf\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/platform.js\":\"acaaf0e8a6a55ebc\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/pluralize.js\":\"38ff9f44c6c6cb6a\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/propertyCreation.js\":\"beac1f1c656fb8ab\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/propertyNavigation.js\":\"0c10c05722372ce0\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/propertyValueContext.js\":\"486c67c938c08d6d\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/react.js\":\"19fd42e6823204a3\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/relativeDate.js\":\"f9c5f85903cc54b9\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/relativeTime.js\":\"e379a6e0177476fc\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/renderScope.js\":\"fa130175c3ecac56\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/resolvedThenable.js\":\"16c7e17bd5ccd7cd\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/routing.js\":\"cc23993c1cb82a71\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/safeMode.js\":\"984c54a022501fa6\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/scheduleIdle.js\":\"0a2a03320d97db8b\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/screenWakeLock.js\":\"3540a6bd68810407\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/selection.js\":\"0c48b7ca1f42e161\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/softKeyboardGrab.js\":\"548abd887d31ab6a\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/startupTimeline.js\":\"c2f86350c62ad45a\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/state.js\":\"293b4cbdc1d9e12b\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/string.js\":\"d8c6be23533db378\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/surfaceZoom.js\":\"d17df6b46c72e645\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/time.js\":\"b6f0ec75467e5552\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/toast.js\":\"52c500469ff3bdd2\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/toggleStore.js\":\"76a572c1394bb5b1\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/untilStopped.js\":\"81520fce70de6bd1\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/userActivity.js\":\"e94d0c5d505fede4\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/viewTransition.js\":\"55d5f29068fa1d84\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/viewport.js\":\"de013cd113885aed\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/webLock.js\":\"06d4994ee71a8dda\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/workspaceRecovery.js\":\"889ad1d208846cad\",\"/knowledge-medium/pr-preview/pr-1984/src/utils/workspaceSnapshotStore.js\":\"e534ed51b9af7e81\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-compiler-runtime.js\":\"097a48b7f0668687\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-client.js\":\"23fddd046d393c45\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-server-edge.js\":\"39fccffd0458ea67\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-server.js\":\"6962a8ddf9ddf594\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-static-edge.js\":\"1ae54ab7d67addc8\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-static.js\":\"4d77036d80978ab5\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom-test-utils.js\":\"09b975c8bc3aa41a\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-dom.js\":\"1bab9786b4c5ff52\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react-jsx-runtime.js\":\"a25f65924832ec88\",\"/knowledge-medium/pr-preview/pr-1984/src/vendor/react.js\":\"87aa2296290c6de4\",\"/knowledge-medium/pr-preview/pr-1984/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1984/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1984/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

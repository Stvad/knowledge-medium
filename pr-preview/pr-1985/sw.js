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
		buildId: "15edf9a181df-d7fffd81",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1985/\":\"251b21bad23abded\",\"/knowledge-medium/pr-preview/pr-1985/index.html\":\"251b21bad23abded\",\"/knowledge-medium/pr-preview/pr-1985/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1985/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1985/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1985/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1985/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1985/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1985/app.css\":\"263d920369ec2607\",\"/knowledge-medium/pr-preview/pr-1985/assets/FacadeVFS-CN07Nm6x.js\":\"0bd7d41d8d5660c3\",\"/knowledge-medium/pr-preview/pr-1985/assets/OPFSCoopSyncVFS-CD5vLvNI.js\":\"5d3a46e936fdc28b\",\"/knowledge-medium/pr-preview/pr-1985/assets/OPFSWriteAheadVFS-2HJ-fCsn.js\":\"8bc7a9d114a1583a\",\"/knowledge-medium/pr-preview/pr-1985/assets/wa-sqlite-CbTIdiZq.js\":\"ed477ddb2cbb10a1\",\"/knowledge-medium/pr-preview/pr-1985/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1985/assets/wa-sqlite-async-7SDzO_OG.js\":\"b3cad66eb62f6613\",\"/knowledge-medium/pr-preview/pr-1985/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1985/assets/worker-6rfug1U5.js\":\"ddd87bffd92a26d5\",\"/knowledge-medium/pr-preview/pr-1985/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1985/chunks/app-a5VIvVxb.js\":\"7a27cd495bf9b930\",\"/knowledge-medium/pr-preview/pr-1985/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1985/index.js\":\"41f0f9f48ab3f23b\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1985/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1985/assets/AccessHandlePoolVFS-CvGgpIhm.js\":\"85bad4ece148eb17\",\"/knowledge-medium/pr-preview/pr-1985/assets/IDBBatchAtomicVFS-D3Dlz1NL.js\":\"b3779a11fbcc6551\",\"/knowledge-medium/pr-preview/pr-1985/assets/MemoryVFS-WbGOLcrq.js\":\"25ec5d56cc06abec\",\"/knowledge-medium/pr-preview/pr-1985/assets/SimpleOpfsFileSystem-Cj8EcOSK.js\":\"2317d663e0cbdb09\",\"/knowledge-medium/pr-preview/pr-1985/assets/mc-wa-sqlite-Bq5zulRj.js\":\"4abc44368329d58d\",\"/knowledge-medium/pr-preview/pr-1985/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1985/assets/mc-wa-sqlite-async-B0176tka.js\":\"7604c7f5109ea52f\",\"/knowledge-medium/pr-preview/pr-1985/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1985/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1985/chunks/AccessHandlePoolVFS-BLcKksUv.js\":\"7f3ac1c730a46406\",\"/knowledge-medium/pr-preview/pr-1985/chunks/FacadeVFS-4mhe8Xqh.js\":\"09a7678b2c9384dd\",\"/knowledge-medium/pr-preview/pr-1985/chunks/IDBBatchAtomicVFS-BQPrYa5z.js\":\"66713be7d7734b2c\",\"/knowledge-medium/pr-preview/pr-1985/chunks/MemoryVFS-cKxJ8yZY.js\":\"35af80361c6e35b3\",\"/knowledge-medium/pr-preview/pr-1985/chunks/OPFSCoopSyncVFS-7oXssloP.js\":\"576a28d711eb929c\",\"/knowledge-medium/pr-preview/pr-1985/chunks/OPFSWriteAheadVFS-BzfStPyM.js\":\"b40c1381cc31076c\",\"/knowledge-medium/pr-preview/pr-1985/chunks/Preview-C9bzFdh1.js\":\"d6f74fb026b4ac75\",\"/knowledge-medium/pr-preview/pr-1985/chunks/SimpleOpfsFileSystem-DOP0gJ1T.js\":\"f064a867b0539093\",\"/knowledge-medium/pr-preview/pr-1985/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1985/chunks/card-BvZVKzYe.js\":\"048bf216cbc8981b\",\"/knowledge-medium/pr-preview/pr-1985/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1985/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1985/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1985/chunks/dist-Duv31LAh.js\":\"2a9cce70b3849f81\",\"/knowledge-medium/pr-preview/pr-1985/chunks/freezeExtensionImports-unVxX8RA.js\":\"24120af51ffc9202\",\"/knowledge-medium/pr-preview/pr-1985/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1985/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1985/chunks/mc-wa-sqlite-async-CA8AX3IN.js\":\"1bda88d14b0c18c7\",\"/knowledge-medium/pr-preview/pr-1985/chunks/mc-wa-sqlite-uHvJx3kX.js\":\"a8741a84516ed9c2\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-6l924-f7.js\":\"aec08c93d4336ae2\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-B38ZA_zT.js\":\"7df071a9f9c84219\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-B9aITmrx.js\":\"5cc63722732ae203\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-BJ2OsiVx.js\":\"aa7706fd1640e37b\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-BhGo9KBp.js\":\"04274b035606ddf2\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-CjskudO1.js\":\"e104104e108e7b1f\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-DOBnoknA.js\":\"dab48ba097901828\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-D_AEx4kH.js\":\"6c1f7cf5ea0c5864\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-dom-server-legacy.browser.production-DEk-6ATv.js\":\"5afad2c1de501980\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-dom-server.browser.production-ZeV9NqjD.js\":\"0e4abc739bff3ad7\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-dom-server.edge.production-Bgs5BX0T.js\":\"32f1323b1fc5ab25\",\"/knowledge-medium/pr-preview/pr-1985/chunks/server.browser-Gv6TY_2R.js\":\"79c5907c051d53d5\",\"/knowledge-medium/pr-preview/pr-1985/chunks/textarea-BY_mf1bd.js\":\"280c93a6bf834c23\",\"/knowledge-medium/pr-preview/pr-1985/chunks/ui-DYWJ6pc2.js\":\"fffb89e2c353ab66\",\"/knowledge-medium/pr-preview/pr-1985/chunks/wa-sqlite-async-h3jlDJc_.js\":\"3425cd218864c411\",\"/knowledge-medium/pr-preview/pr-1985/chunks/wa-sqlite-cKhXBxFg.js\":\"0d9a6b5f1964e5c5\",\"/knowledge-medium/pr-preview/pr-1985/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1985/extension-utilities.css\":\"2cfde8c26e405965\",\"/knowledge-medium/pr-preview/pr-1985/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1985/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1985/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1985/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1985/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1985/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1985/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1985/src/App.js\":\"d335097673f2b56d\",\"/knowledge-medium/pr-preview/pr-1985/src/appUpdate.js\":\"ef46a306258bbbb2\",\"/knowledge-medium/pr-preview/pr-1985/src/appVersion.js\":\"12e19f8e3ec6f9ce\",\"/knowledge-medium/pr-preview/pr-1985/src/bootstrap/initialLayout.js\":\"4e21832a90a7134e\",\"/knowledge-medium/pr-preview/pr-1985/src/bootstrap/openWorkspaceData.js\":\"29e974513fee249b\",\"/knowledge-medium/pr-preview/pr-1985/src/bootstrap/resolveWorkspace.js\":\"5757e5742d08e9db\",\"/knowledge-medium/pr-preview/pr-1985/src/bootstrap/workspaceBootstrap.js\":\"1907146b44991325\",\"/knowledge-medium/pr-preview/pr-1985/src/components/BlockComponent.js\":\"564d3898c722cb71\",\"/knowledge-medium/pr-preview/pr-1985/src/components/BlockCrumbs.js\":\"23a174fd7f5436d3\",\"/knowledge-medium/pr-preview/pr-1985/src/components/BlockEditor.js\":\"d6c3ded852274743\",\"/knowledge-medium/pr-preview/pr-1985/src/components/BlockLoadingPlaceholder.js\":\"7d8be88a478d79a4\",\"/knowledge-medium/pr-preview/pr-1985/src/components/BlockProperties.js\":\"d31b35290891ea0f\",\"/knowledge-medium/pr-preview/pr-1985/src/components/BlockSearchPicker.js\":\"246a6c714a8c5ed2\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ConfirmBulkDeleteDialog.js\":\"37d933662bb247cf\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ConsentDialog.js\":\"dcde743502edb847\",\"/knowledge-medium/pr-preview/pr-1985/src/components/DividerHandle.js\":\"5486dd9d420de750\",\"/knowledge-medium/pr-preview/pr-1985/src/components/DraftEditor.js\":\"8e0077bc92ad917c\",\"/knowledge-medium/pr-preview/pr-1985/src/components/GutterPill.js\":\"4a480bf189798211\",\"/knowledge-medium/pr-preview/pr-1985/src/components/Header.js\":\"1ad3a0f526a77e8e\",\"/knowledge-medium/pr-preview/pr-1985/src/components/LazyBlockComponent.js\":\"f8e7e49e0ef75258\",\"/knowledge-medium/pr-preview/pr-1985/src/components/Login.js\":\"dffa38919181f02d\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ZoomableSurface.js\":\"93eeba53eaefb30c\",\"/knowledge-medium/pr-preview/pr-1985/src/components/editModeKeepalive.js\":\"1fbd9aabb41137b5\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyDisplay/PropertyDisplayScope.js\":\"6914f57ee225e19d\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"28f7a4ebb0e396aa\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyEditors/RefPropertyEditor.js\":\"753392562e022e31\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyEditors/RefTargetTypePicker.js\":\"d8fffa089ffef651\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyEditors/SelectPropertyEditor.js\":\"ea05dbc134a7ba49\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyEditors/TypesPropertyEditor.js\":\"9dbc96b116a4850e\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyEditors/defaults.js\":\"9b0967d2c4fe7e51\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyEditors/kernelValuePresets.js\":\"66c7650e432ab8b7\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyEditors/selectablePresets.js\":\"fb45c0330fe4274f\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyEditors/typesPropertyUi.js\":\"a41326df8d61bbfd\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/AddPropertyForm.js\":\"49b9fbd3fd631b16\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/PropertyPicker.js\":\"ce080a351e36380b\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/PropertyRow.js\":\"0d8124a584090e57\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/Rows.js\":\"4cdc273f5085ba36\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/actions.js\":\"327960cb70efc003\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/declarationOnly.js\":\"526f13fb8fc2beca\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/layout.js\":\"07c79d25c8111708\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/model.js\":\"f6ddcd4e506ac985\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/shapeUi.js\":\"1f13f83ce657d963\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/shapes.js\":\"55f42ea8f9da5fed\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/usePropertyEditingActivation.js\":\"6d7c691425aef9fd\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/visibility.js\":\"d5e0aec92868ba87\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanelSections.js\":\"560f678b1d4cced9\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/BlockEmbed.js\":\"08517c5fb02410a5\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/BlockLink.js\":\"e111677746c05245\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/BlockRef.js\":\"2911ca53e686ca9f\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/CompactReferenceLink.js\":\"ed2106ea845fbf9b\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/ReferenceLink.js\":\"77616ddce17236f8\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/cycleGuard.js\":\"157055f623f32709\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/cycleGuardContext.js\":\"d595888226718997\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/linkInteraction.js\":\"e59422418b19f892\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/referenceLayout.js\":\"77b454129ff895f0\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/useBlockRefAncestors.js\":\"42329cc14f335aea\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/BlockGutter.js\":\"5a017dc116ea9706\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/BlockInfoDialog.js\":\"60992b8f5c288ec6\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/BlockReadText.js\":\"00f8ac35c83a8266\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/BlockTypeBlockRenderer.js\":\"9ecc443f955655c0\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/BulletHoverCard.js\":\"6bcf1f27a7305850\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/CodeMirrorContentRenderer.js\":\"71bb359e2c1d9c31\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"4611847d74cf937b\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/ColumnResizeHandles.js\":\"e773d8373965fb14\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"5061e13b7e753caf\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/DefaultBlockRenderer.js\":\"ff7b78d50b66b707\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/LayoutRenderer.js\":\"f806a15b0eb64952\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/MarkdownContentRenderer.js\":\"2b06d33e4035d877\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/MissingDataRenderer.js\":\"9da28add7404b3b1\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/PanelRenderer.js\":\"6ee82f03a030aa5d\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/PropertySchemaBlockRenderer.js\":\"d413289681a9e5fd\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/TopLevelRenderer.js\":\"eaac0a206e57e7b9\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/blockGutterMode.js\":\"37a974a12cc68ed9\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/blockTitleText.js\":\"01262c116ba4c995\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/layoutRootContext.js\":\"f00c82ce883375f9\",\"/knowledge-medium/pr-preview/pr-1985/src/components/typeChip/TypeChip.js\":\"2be141eef08b8aeb\",\"/knowledge-medium/pr-preview/pr-1985/src/components/typeChip/chipStyle.js\":\"77a5739d8df53782\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/anchored-floating.js\":\"e81e48826058ac1b\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/button.js\":\"495760e5ec91a6d3\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/card.js\":\"914877b82bd25dc7\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/checkbox.js\":\"cfce008fdbdc25d2\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/collapsible.js\":\"ab3f3428fb43eaca\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/command.js\":\"a363d56b40cf013f\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/context-menu.js\":\"b2d1a8f55c30a23b\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/dialog.js\":\"7fedcd898b07f8e1\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/dropdown-menu.js\":\"f6982e52b6ac7227\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/floating-listbox.js\":\"9bdc6a26753a6633\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/index.js\":\"fb39f2fd10da16f9\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/input.js\":\"1e7bdfb99d89074c\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/kbd.js\":\"52228e2804b29b2a\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/label.js\":\"a32477c8fed13400\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/textarea.js\":\"b88717c8c9a3ab3d\",\"/knowledge-medium/pr-preview/pr-1985/src/components/useEditModeYieldKeepalive.js\":\"e5ed7ccd2a5f86bb\",\"/knowledge-medium/pr-preview/pr-1985/src/components/util/BootFallback.js\":\"9d66ac9a8d8a547c\",\"/knowledge-medium/pr-preview/pr-1985/src/components/util/FocusedRowLazyMount.js\":\"053956a5b3d41270\",\"/knowledge-medium/pr-preview/pr-1985/src/components/util/LazyViewportMount.js\":\"25064be78b0a1ebd\",\"/knowledge-medium/pr-preview/pr-1985/src/components/util/LocalDbCorruptionFallback.js\":\"6af573abd956432c\",\"/knowledge-medium/pr-preview/pr-1985/src/components/util/error.js\":\"7519b77b6a84cd10\",\"/knowledge-medium/pr-preview/pr-1985/src/components/util/lazyMountRegistry.js\":\"9efff6fbcd2ea755\",\"/knowledge-medium/pr-preview/pr-1985/src/components/util/suspense.js\":\"d78bfeea6c715854\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/CreateWorkspaceDialog.js\":\"fdc843c87ecb78b3\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/PendingInvitations.js\":\"659d1c95fc1cd92f\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/SyncProgress.js\":\"519545df389b05c1\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/UnlockProgress.js\":\"e7619004fd9964b0\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/WorkspaceKeyGate.js\":\"84cc17fca44cde39\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/WorkspaceSettingsDialog.js\":\"0692fe68e43ce230\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/WorkspaceSwitcher.js\":\"892da32a23b51036\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/WorkspaceSyncGate.js\":\"8beb4f7e58a70e29\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/conversion/ConversionFlow.js\":\"a3432e09851b5d69\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/conversion/ConversionFlowHost.js\":\"8dd8d72d514b8551\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/conversion/EncryptionSection.js\":\"21258d0bccfb097a\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/conversion/attachmentPrompts.js\":\"5e25fad291604850\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/conversion/bundleFolderPrompts.js\":\"bf877f7b11c44895\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/conversion/conversionFlowDeps.js\":\"443bfff2fed0c12a\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/conversion/conversionFlowStore.js\":\"85fc66b1897049be\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/conversion/flowUi.js\":\"6ec2ab244a2e8da6\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/conversion/useConversionRun.js\":\"1eee0f997fccb601\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/keyUi.js\":\"d11d9cfadf113194\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/useCloseOnKeyLoss.js\":\"0be2622a7f8b0d57\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/useCloseOnServerE2ee.js\":\"bd0727dd4fc4fba7\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/workspaceUnlocked.js\":\"88f4ed5e74c0a857\",\"/knowledge-medium/pr-preview/pr-1985/src/context/backgroundSubtree.js\":\"7dee30d8f3a41044\",\"/knowledge-medium/pr-preview/pr-1985/src/context/block.js\":\"67f578dad1ad5516\",\"/knowledge-medium/pr-preview/pr-1985/src/context/layoutWsContext.js\":\"0cc27e9ac8e5f4ce\",\"/knowledge-medium/pr-preview/pr-1985/src/context/propertyDisplay.js\":\"b467c65a85c1c1d0\",\"/knowledge-medium/pr-preview/pr-1985/src/context/repo.js\":\"7074a8ee8ccaad2f\",\"/knowledge-medium/pr-preview/pr-1985/src/data/aliasClaim.js\":\"08557c693e1a3d57\",\"/knowledge-medium/pr-preview/pr-1985/src/data/aliasSeatNamespace.js\":\"fc83e21725ad3097\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/blockData.js\":\"fda535cb6da360fe\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/blockType.js\":\"b6e1866eaef75e7a\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/changeScope.js\":\"aca66ecd923f5aac\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/codecs.js\":\"3e653179ea530590\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/derivedData.js\":\"94c48d40b253a45c\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/errors.js\":\"03e7878833c6f172\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/events.js\":\"625bfc169e7eb942\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/handle.js\":\"18cf6aeaac6e9c42\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/index.js\":\"5b436799f849d958\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/mutator.js\":\"04f3a63be0f62928\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/processor.js\":\"3eb97ec6d4e94b7b\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/propertySchema.js\":\"02e6b333e2733c1c\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/query.js\":\"a5415b91cdf176b5\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/sameTxProcessor.js\":\"16d46f1f76b1912f\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/schema.js\":\"18cf6aeaac6e9c42\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/tx.js\":\"18cf6aeaac6e9c42\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/typedBlockQuery.js\":\"d7c9457d1c66986d\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/user.js\":\"2fc5a4fa1593d099\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/valuePresetCore.js\":\"700d946740ff3513\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/valuePresets.js\":\"3b0f8f424b43e29d\",\"/knowledge-medium/pr-preview/pr-1985/src/data/attachmentCleanerIOVerb.js\":\"c5030896e7cf7bd5\",\"/knowledge-medium/pr-preview/pr-1985/src/data/block.js\":\"28db2ce1daf137ea\",\"/knowledge-medium/pr-preview/pr-1985/src/data/blockCache.js\":\"b8fe369b53a9e535\",\"/knowledge-medium/pr-preview/pr-1985/src/data/blockId.js\":\"545e4ca8252fd54a\",\"/knowledge-medium/pr-preview/pr-1985/src/data/blockLiveness.js\":\"906522cb1bd8ab39\",\"/knowledge-medium/pr-preview/pr-1985/src/data/blockMerge.js\":\"11e5bd05730c7569\",\"/knowledge-medium/pr-preview/pr-1985/src/data/blockSchema.js\":\"79c2e21c53fd3fa2\",\"/knowledge-medium/pr-preview/pr-1985/src/data/blockTypeLookup.js\":\"62cec88491dce2bd\",\"/knowledge-medium/pr-preview/pr-1985/src/data/blockTypes.js\":\"cfc7cca1dd15deca\",\"/knowledge-medium/pr-preview/pr-1985/src/data/childrenView.js\":\"3313d9362b3ad9a6\",\"/knowledge-medium/pr-preview/pr-1985/src/data/clientContext.js\":\"8d6c2959ab5c41ca\",\"/knowledge-medium/pr-preview/pr-1985/src/data/dbFileSiblings.js\":\"cb9327b6de4fcf58\",\"/knowledge-medium/pr-preview/pr-1985/src/data/definitionSeeds.js\":\"42bc50beb3c541fd\",\"/knowledge-medium/pr-preview/pr-1985/src/data/derivedIds.js\":\"0b432d6e40b27e94\",\"/knowledge-medium/pr-preview/pr-1985/src/data/drawnSubtree.js\":\"5c4acd412ed8b00c\",\"/knowledge-medium/pr-preview/pr-1985/src/data/facetBridge.js\":\"4240f5312e4c27e2\",\"/knowledge-medium/pr-preview/pr-1985/src/data/facets.js\":\"1e6b82aa3d22b59c\",\"/knowledge-medium/pr-preview/pr-1985/src/data/globalState.js\":\"7ba8fbb3595fc2d5\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/aliasClaimRederiveProcessor.js\":\"5e73bdcecd161cff\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/ancestorBatch.js\":\"4d51ce7115356048\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/blockTypeTypeifyProcessor.js\":\"83ab4c5262289e8c\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/clientSchema.js\":\"207d5d4029a4d457\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/commitPipeline.js\":\"2a79da38e75e29c6\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/devAssertions.js\":\"ae4b9ef9a91d74cc\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/firstSync.js\":\"be6ac64d277d94e2\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/freshInitialLoad.js\":\"efc494590a8c57e6\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/graphBackfillClaim.js\":\"60237c12fdb79bd6\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/handleStore.js\":\"efe9a4c9e1b16878\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/idleMarkerJobs.js\":\"e53f596feefefe15\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/initialDownload.js\":\"55840a243990cc90\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/initializeClientDatabase.js\":\"04f77271bc40ffc2\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/jsonCanonical.js\":\"82029ea5c0734870\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/kernelInvalidation.js\":\"90d1f272b9bffd33\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/kernelProcessors.js\":\"ae36cf2aed0f74f9\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/kernelQueries.js\":\"c08739ccaddca014\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/mergeTypeMembershipProcessor.js\":\"649126113dc77886\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/normalizeReferencesProcessor.js\":\"23b3b2e789299736\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/poolInstrumentation.js\":\"d3b466f875b3be04\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/processorRunner.js\":\"1be49d21c343ebce\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/propertyCellBackfill.js\":\"e5d7d4b3b0d19e22\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/propertyChildMint.js\":\"20b23a62883b969f\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/propertyChildrenProcessor.js\":\"6cfb3422af310ca9\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/propertyDefinitionChangeProcessor.js\":\"9320f11f8bc8c4f0\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/propertyDefinitionSynthesis.js\":\"53e3d64dfad8b27e\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/propertyKeyScan.js\":\"ddd84a5bb4c18de1\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/propertySchemaResolution.js\":\"aef0c8a7de4bf1c7\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/propertyValueEdits.js\":\"33fe5d24381034d1\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/raiseProtocol.js\":\"3ab762f249461f0e\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/readBatch.js\":\"93e58933fa09bb5c\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/readerCatchUp.js\":\"f0a547b2555d7126\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/refProjection.js\":\"c7bdfa92b78644ba\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/referenceTargetLookups.js\":\"89a4d4956a9517e2\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/referenceTargetProcessor.js\":\"7ad3eb4aa1c88990\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/replayMerge.js\":\"38c2b1d04f152133\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/sqlBinds.js\":\"197c342f9c6e7094\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"1072b4d817209051\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/syncObserver/arrivalProcessors.js\":\"e7eb34ada1729056\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/syncObserver/invalidate.js\":\"8e8ebdf0ad4fbcc4\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/syncObserver/materialize.js\":\"dbe3c7c4938725e3\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/syncObserver/observer.js\":\"99b2b66094ff146b\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/syncObserver/reconcile.js\":\"9a86def3bb1a2ea5\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/timingMetrics.js\":\"9d5fdeefda4b23a0\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/treeQueries.js\":\"773668f1428c2aec\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/txEngine.js\":\"4d23c408eda1d150\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/txSnapshots.js\":\"a35b54cda1370cac\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/typedBlockQuery.js\":\"5e588058c98d0b67\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/undoManager.js\":\"0786f94bd7e1f0a9\",\"/knowledge-medium/pr-preview/pr-1985/src/data/invalidation.js\":\"01733056a168753b\",\"/knowledge-medium/pr-preview/pr-1985/src/data/kernelDataExtension.js\":\"ca7b9755b33d88f8\",\"/knowledge-medium/pr-preview/pr-1985/src/data/kernelPage.js\":\"e185b3e2506282c5\",\"/knowledge-medium/pr-preview/pr-1985/src/data/kernelValuePresetCores.js\":\"8922a56380914cd8\",\"/knowledge-medium/pr-preview/pr-1985/src/data/localDbCorruptionSignal.js\":\"ea2d10c936d605ea\",\"/knowledge-medium/pr-preview/pr-1985/src/data/localDbStorage.js\":\"35207b005253e617\",\"/knowledge-medium/pr-preview/pr-1985/src/data/localDbVfs.js\":\"314514bea5fdf1fe\",\"/knowledge-medium/pr-preview/pr-1985/src/data/localSchema.js\":\"695db0fc57527048\",\"/knowledge-medium/pr-preview/pr-1985/src/data/maintenance.js\":\"2842a8da1b2244c8\",\"/knowledge-medium/pr-preview/pr-1985/src/data/mergeProperties.js\":\"ea9bd6a1f09c15ab\",\"/knowledge-medium/pr-preview/pr-1985/src/data/metricsConsoleHook.js\":\"a6bfa3e3d3cc7820\",\"/knowledge-medium/pr-preview/pr-1985/src/data/migrationsPage.js\":\"da72b89657832ebc\",\"/knowledge-medium/pr-preview/pr-1985/src/data/mutators.js\":\"1fdc14fa70fca03c\",\"/knowledge-medium/pr-preview/pr-1985/src/data/orderKey.js\":\"fbae6eedfa22a14c\",\"/knowledge-medium/pr-preview/pr-1985/src/data/orderKeyPlacement.js\":\"ff22429fa74922c4\",\"/knowledge-medium/pr-preview/pr-1985/src/data/outlineSurface.js\":\"0296fcc926fd4e4b\",\"/knowledge-medium/pr-preview/pr-1985/src/data/pendingEditorContent.js\":\"718a55c089926ecd\",\"/knowledge-medium/pr-preview/pr-1985/src/data/pendingUploadsSql.js\":\"5b842a6e1d6bbaa7\",\"/knowledge-medium/pr-preview/pr-1985/src/data/pluginStateExtensions.js\":\"b4657ea408fb9e53\",\"/knowledge-medium/pr-preview/pr-1985/src/data/powerSyncLogger.js\":\"cd2d6ce53f2ad395\",\"/knowledge-medium/pr-preview/pr-1985/src/data/projectorRuntime.js\":\"fb675a5bf0dbfb6c\",\"/knowledge-medium/pr-preview/pr-1985/src/data/properties.js\":\"fc54ffcc77476183\",\"/knowledge-medium/pr-preview/pr-1985/src/data/propertiesPage.js\":\"ded7f1106d8afbe2\",\"/knowledge-medium/pr-preview/pr-1985/src/data/propertyChildren.js\":\"78cef32b7f841a9a\",\"/knowledge-medium/pr-preview/pr-1985/src/data/propertyDefinitionFanout.js\":\"c7ec4514089f3228\",\"/knowledge-medium/pr-preview/pr-1985/src/data/propertyDefinitionMetadata.js\":\"2cfc6d1f78b4b429\",\"/knowledge-medium/pr-preview/pr-1985/src/data/propertyDefinitionRegistry.js\":\"67dff1d724992e39\",\"/knowledge-medium/pr-preview/pr-1985/src/data/propertyDisplayMode.js\":\"9d2f24413d4add88\",\"/knowledge-medium/pr-preview/pr-1985/src/data/propertyRowCreation.js\":\"ca3e764bc19af60e\",\"/knowledge-medium/pr-preview/pr-1985/src/data/propertySchemaCreation.js\":\"706d1031e61a8f76\",\"/knowledge-medium/pr-preview/pr-1985/src/data/propertySeeds.js\":\"136d0f41004d4ab5\",\"/knowledge-medium/pr-preview/pr-1985/src/data/recentsPage.js\":\"766bd3bcd8fad6f4\",\"/knowledge-medium/pr-preview/pr-1985/src/data/refTargetComparableProperty.js\":\"5ae672ff58fc3bb0\",\"/knowledge-medium/pr-preview/pr-1985/src/data/referenceBlock.js\":\"2c076f03593b48c2\",\"/knowledge-medium/pr-preview/pr-1985/src/data/rejectedUploads.js\":\"b6ff77678939ff49\",\"/knowledge-medium/pr-preview/pr-1985/src/data/releasePowerSyncConnection.js\":\"8c27f21702ac3c57\",\"/knowledge-medium/pr-preview/pr-1985/src/data/repo.js\":\"8ea1e6920b758018\",\"/knowledge-medium/pr-preview/pr-1985/src/data/repoProvider.js\":\"21df3d5df853e58d\",\"/knowledge-medium/pr-preview/pr-1985/src/data/rowProperty.js\":\"d1bf1b38f42b5f52\",\"/knowledge-medium/pr-preview/pr-1985/src/data/searchFilter.js\":\"9b44495bffaab926\",\"/knowledge-medium/pr-preview/pr-1985/src/data/seedIdentityLedger.js\":\"7b07f3e62b5f2aa2\",\"/knowledge-medium/pr-preview/pr-1985/src/data/stateBlocks.js\":\"a9ae512fcdf985ce\",\"/knowledge-medium/pr-preview/pr-1985/src/data/structuralEditPolicy.js\":\"4358a698f63336d9\",\"/knowledge-medium/pr-preview/pr-1985/src/data/structuralInsert.js\":\"8dedeb704e35194a\",\"/knowledge-medium/pr-preview/pr-1985/src/data/subtreeDelete.js\":\"e291689be6771f72\",\"/knowledge-medium/pr-preview/pr-1985/src/data/syncStreamLock.js\":\"71b3f358911f9f8b\",\"/knowledge-medium/pr-preview/pr-1985/src/data/syncedTableSqlRecognizer.js\":\"efdfedb8633c30ec\",\"/knowledge-medium/pr-preview/pr-1985/src/data/syncedTableWriteGuard.js\":\"c356dc7ca5830ce0\",\"/knowledge-medium/pr-preview/pr-1985/src/data/targets.js\":\"b26b923bef821ae3\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typeColors.js\":\"85ed49247ca5c0e0\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typeDefinitionMetadata.js\":\"c697a906e8be271f\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typeDefinitionRegistry.js\":\"f2f6b90cc03299a8\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typeExtraction.js\":\"6e65fb511bf592f0\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typeInitialValues.js\":\"ad68c5d368df8b81\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typePropertyGroups.js\":\"364aa67ea6b58246\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typeSeeds.js\":\"b9628ffb2a90aa38\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typeTagger.js\":\"b6d17f4e8e12741c\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typedRecords.js\":\"2841380167962271\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typesPage.js\":\"55321e858b4620b9\",\"/knowledge-medium/pr-preview/pr-1985/src/data/userPrefs.js\":\"0b1cb7d771a21f71\",\"/knowledge-medium/pr-preview/pr-1985/src/data/userSchemasService.js\":\"6502e59ba3a56892\",\"/knowledge-medium/pr-preview/pr-1985/src/data/userTypesService.js\":\"dc2360c5434907e9\",\"/knowledge-medium/pr-preview/pr-1985/src/data/valuePresetRegistry.js\":\"63bb94cfa3e21377\",\"/knowledge-medium/pr-preview/pr-1985/src/data/visibleChildren.js\":\"259e265e74c3c560\",\"/knowledge-medium/pr-preview/pr-1985/src/data/workspaceConversion.js\":\"995af6de4703d2fc\",\"/knowledge-medium/pr-preview/pr-1985/src/data/workspaceFirstSync.js\":\"3fab53a87f3fa167\",\"/knowledge-medium/pr-preview/pr-1985/src/data/workspaceIdNamespace.js\":\"839f3ad0d71a7c9b\",\"/knowledge-medium/pr-preview/pr-1985/src/data/workspaceSchema.js\":\"ff7b96739a3b3e01\",\"/knowledge-medium/pr-preview/pr-1985/src/data/workspaces.js\":\"bac17b223bdf01d5\",\"/knowledge-medium/pr-preview/pr-1985/src/data/writeAheadLog.js\":\"18bbda95e968a667\",\"/knowledge-medium/pr-preview/pr-1985/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/BlockPasteShellDecorator.js\":\"22b0cb85ee6bf4dc\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/atTrigger.js\":\"5652c4611a5bb89e\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/autocomplete.js\":\"221b1c17c975b43f\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/codeMirrorExtensions.js\":\"31c219d07a92d848\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/contentFlush.js\":\"b74f81515b39deec\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/defaultInteractions.js\":\"8c72a82e983fa34d\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/editSettleSignal.js\":\"2d341d47c2ebf9c5\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/insertImage.js\":\"a5ff37ad2dd3053c\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/referenceCompletionRange.js\":\"2caa445e307f0948\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/referenceTargetTypes.js\":\"53d131fbab3091a7\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/syntaxContext.js\":\"335fe04ebde77413\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/triggerMatch.js\":\"a2d799a05a62aa6e\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/AppRuntimeProvider.js\":\"02eb1aa7084e1229\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/BlockFocusShellDecorator.js\":\"34efcdbdc0904fd4\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/ExtensionRenderBoundary.js\":\"d39dc6541b892612\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/PanelContentRecovery.js\":\"aa85ea9a1e5aece1\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/apiCatalog.js\":\"f6aaa1ff024f3fa5\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/appRuntimeController.js\":\"c7c3cd896c291d0d\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/approveExtensionHere.js\":\"63191e0236bec558\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/armedCutAppMount.js\":\"7f82417b3e411b93\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/batchableKeyedStore.js\":\"b26ef4f2199c46d8\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/blockInteraction.js\":\"a62a97af61cd9b65\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/blockSelectionAction.js\":\"001bfb57cc06fd7a\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/buildApprovalRecord.js\":\"ec6e9cbfa7889eb7\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/compileExtensionModule.js\":\"9051c98e070bedc5\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/compiledModuleCache.js\":\"0a833fc041507448\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/confirmExtensionApproval.js\":\"dd933e6a3d80c80a\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/continuousGestures.js\":\"ed299ba25e36685a\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/core.js\":\"f954df8a9e0b181b\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/defaultRenderers.js\":\"f8db7d807a92fee9\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/definitionFanoutAppMount.js\":\"b72c9e19d85d8998\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/dialogAppMount.js\":\"d14f4cc79fea52cd\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/dynamicExtensionSeeds.js\":\"d89fcb30e5c8edc0\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/dynamicExtensions.js\":\"74b2374aad60a4fa\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/exampleExtensions.js\":\"791623c143f1e2f2\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/extensionApprovalStatus.js\":\"f3477be0042431c2\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/extensionImportPolicy.js\":\"3562539592cd390a\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/extensionLoadErrorToast.js\":\"c4b52b94c74ea4cd\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/extensionLoadErrors.js\":\"deb0031aa48129cb\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/extensionLookup.js\":\"b2b477324d325e53\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/extensionToggles.js\":\"bba0ea2bf6969de4\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/extensionUtilitiesCss.js\":\"b564c423b2775cce\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/kernelPageDeletionGuard.js\":\"15fa059bc28134a8\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/liveRuntime.js\":\"eab864fded894e99\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/normalizeExtensionSource.js\":\"4c2ba48ecac042c8\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/openExtensionsSettings.js\":\"33063d2eddeeb0d9\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/overridesCache.js\":\"49618702a5af86a5\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/pluginIds.js\":\"62419db3aaf46791\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/processorRejectionToast.js\":\"95161a8497b7eb22\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/runtimeActions.js\":\"2c51fdb26c35435c\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/runtimeContext.js\":\"0f0539da65306fd5\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/staticAppExtensions.js\":\"b7bc4df13f4fb147\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/staticDataExtensions.js\":\"fce2be72c8300c13\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/toastAppMount.js\":\"2b2a347bc60c6f9c\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/transpileExtension.js\":\"2a07ce2453586c6b\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/useOverrides.js\":\"b0b1db246b9d71d1\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/useShortcutSurfaceActivations.js\":\"7ca9604660687874\",\"/knowledge-medium/pr-preview/pr-1985/src/facets/discoverToggleTree.js\":\"3864d94ee8680c67\",\"/knowledge-medium/pr-preview/pr-1985/src/facets/facet.js\":\"a815c84be3d8ee5d\",\"/knowledge-medium/pr-preview/pr-1985/src/facets/resolveAppRuntime.js\":\"9f2f55bc1b3dd1c2\",\"/knowledge-medium/pr-preview/pr-1985/src/facets/runtimeEvents.js\":\"4efa007303eb40fc\",\"/knowledge-medium/pr-preview/pr-1985/src/facets/togglable.js\":\"54ab47012f92994b\",\"/knowledge-medium/pr-preview/pr-1985/src/facets/variantFacet.js\":\"296108c3241eeaad\",\"/knowledge-medium/pr-preview/pr-1985/src/facets/verbFacet.js\":\"8cd1d9a10cb480d7\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/block.js\":\"8b15f6240cdbb0cc\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/focusedChild.js\":\"1007a41be6a453b8\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/propertySchemas.js\":\"e54aba21a697f968\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/typeRegistry.js\":\"77b1d295c666f169\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useAncestorCrumbs.js\":\"826cfbafcc9dc705\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useAutocompleteListbox.js\":\"fd863bef0a5700f5\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useDebouncedSearch.js\":\"b44f3d3c06d7c782\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useDebouncedValue.js\":\"77fe3e1a31e9c7a6\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useFacetValue.js\":\"4f849ffc46a84e5b\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useIsFocalRender.js\":\"4863e908500cd27e\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useIsReadOnly.js\":\"606e457d3b437f72\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useMaterializeBacklog.js\":\"6f828e46b731596c\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useMinuteClock.js\":\"cc4d9c064728dcf1\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/usePanelLayoutProjection.js\":\"76097344ce79cc00\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/usePendingInvitations.js\":\"3e3deddee0d2f482\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useRendererRegistry.js\":\"f4fd39cbe8a2e4db\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useRetainedFieldRows.js\":\"34a33cf83275627a\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useWorkspaces.js\":\"8cb55b674a5e1938\",\"/knowledge-medium/pr-preview/pr-1985/src/lib/utils.js\":\"e76d95b55d72f248\",\"/knowledge-medium/pr-preview/pr-1985/src/main.js\":\"5c876f853018d83a\",\"/knowledge-medium/pr-preview/pr-1985/src/markdown/MarkdownImage.js\":\"8404d03bf0dc6f41\",\"/knowledge-medium/pr-preview/pr-1985/src/markdown/blockSeparators.js\":\"8c45962e3cd825d8\",\"/knowledge-medium/pr-preview/pr-1985/src/markdown/context.js\":\"4f1d4ce1a4eeac82\",\"/knowledge-medium/pr-preview/pr-1985/src/markdown/defaultMarkdownExtension.js\":\"c2ca14cc9ff3ce4e\",\"/knowledge-medium/pr-preview/pr-1985/src/markdown/extensions.js\":\"1beccddd432ca241\",\"/knowledge-medium/pr-preview/pr-1985/src/markdown/renderMarkdownHtml.js\":\"1ec9d611dcc06712\",\"/knowledge-medium/pr-preview/pr-1985/src/minimal-editor.js\":\"e1038f23d46040d3\",\"/knowledge-medium/pr-preview/pr-1985/src/paste/armedCut.js\":\"7c8ae908ac47dd3e\",\"/knowledge-medium/pr-preview/pr-1985/src/paste/captureMediaVerb.js\":\"4b6551cf00d6f70c\",\"/knowledge-medium/pr-preview/pr-1985/src/paste/clipboard.js\":\"a4b0a959300ccb95\",\"/knowledge-medium/pr-preview/pr-1985/src/paste/decision.js\":\"6bdfae63d10cdf76\",\"/knowledge-medium/pr-preview/pr-1985/src/paste/operations.js\":\"0d5d226deb0908c0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/account-header/AccountHeaderItem.js\":\"501126330f47e03a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/account-header/index.js\":\"7838a3e4c755ca76\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"fb4fe9357368247b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/askAgent.js\":\"136152066907ff98\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/askedStore.js\":\"1d016e0c46cf96be\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"df532b803ac43bd2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/chipState.js\":\"ddcaf6b99647a9fd\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/dataExtension.js\":\"c9a374f4e71c0f71\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/index.js\":\"2d9410aba0ff362a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"3ebf3b016befefc0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/retryAgent.js\":\"68d2d6a8ae0c280c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/schema.js\":\"2fd0ccffc59fb2ff\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/AgentTokensDialog.js\":\"47384b36904a400b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/BridgePairingDialog.js\":\"7626d32efb4c682b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/addMedia.js\":\"e24ac65b790b5e87\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/backlinks.js\":\"ce6466c07ac3361b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/block.js\":\"d7ae57a4491e445f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/context.js\":\"045856c0f70a8176\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/displayIds.js\":\"555df0fa1271b653\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/index.js\":\"bbc8584efbd86fac\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/outline.js\":\"2f4be75110086667\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/properties.js\":\"7640a496be9af601\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/refs.js\":\"00ed3a63dec927b1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"4d5537fb666e76f8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/search.js\":\"3c0ddb7c39e46f1e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/shared.js\":\"fb016fb82024d6fe\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"e9dd5a2297e8ec87\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/text.js\":\"1b8dd40fdb01587e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentWrites.js\":\"ae8e09599414c60f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/authoringCatalog.js\":\"bbdb827658b6a059\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/blockRefTargets.js\":\"e1a1bc30541a6775\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/bridge.js\":\"fcdf5525b8a54f09\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/bridgeLoop.js\":\"6a10b1d6f7cee78d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/changeHistory.js\":\"d1de549bceea0d2b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/commands.js\":\"0754dba3fc6ad6f2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/commentsCommands.js\":\"c8692f1a0c4cc7c2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/dataExtension.js\":\"5365981de699d7c1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/dataModelGuide.js\":\"9910bc660c0d3859\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/dayPropertyInputs.js\":\"7c851fcfd38fb775\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/describeRuntime.js\":\"2dfe89b6772a8310\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/extensionLint.js\":\"861ce819427e8f6c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/grainAudit.js\":\"5d5cb4cef3330bf5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/healthCommand.js\":\"abb644746a11af59\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/index.js\":\"3f69f8b6cad71451\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/presetIdentity.js\":\"65fdc3411d31f1a5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"e112684911d92614\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/readMedia.js\":\"d5972ea02ed9811b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/schema.js\":\"ee7de7cc482b1539\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/serialization.js\":\"88caa1379ab00d1e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/targets.js\":\"f2ad7ac11053a784\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/tokens.js\":\"ec662c67f02cc735\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/watchEvents.js\":\"a9cfd578c3cce8f5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/workspaceGuard.js\":\"f43ca552b6f2857e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/writeCommands.js\":\"f957b5a5c4db7f69\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/alias/AliasCollisionToast.js\":\"8fcddb4de85865ae\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/alias/DuplicateNameBanner.js\":\"cf264b1707ee5e79\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/alias/collisionMerge.js\":\"ea9d4ce130218d34\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/alias/dataExtension.js\":\"aea83c558d519ea7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/alias/index.js\":\"18d525c82b9d72d6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/alias/mergeCollisionAction.js\":\"74767f7fd1f8df07\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/alias/pageStyling.js\":\"f1b61be81d519632\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/alias/rejectionToast.js\":\"52affd85538f2e38\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/alias/syncProcessor.js\":\"bdba399dbc382887\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/actions.js\":\"6f68732aa9ec3627\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/addComment.js\":\"7a87cdb6077d1c9d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/anchor.js\":\"b7e210723b2ea661\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/anchorState.js\":\"af97c78e07f4afc0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/commentCard.js\":\"63943d44f6753a48\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/commentLinks.js\":\"23c356449da0955f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/commentMoveActions.js\":\"c162b2385672f723\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/commentTargetPicker.js\":\"aec37090f38332a3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/confirmThreadDeletion.js\":\"3f6935d72138a9f9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/container.js\":\"cb41aa94601549cb\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/dataExtension.js\":\"218684c37e5d57ec\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/deleteComment.js\":\"d0d435848f743d2e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/highlights.js\":\"4143896d66f73a06\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/index.js\":\"e03ff90bc3ae1430\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/linkedCommentsPill.js\":\"384a5bc078208507\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/margin.js\":\"08c2357342beb03e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/marginAnchorLinks.js\":\"10977c337d7b6a16\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/marginSchema.js\":\"9290a8a50bbf8135\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/newComment.js\":\"baf8a2fb24afa1e7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/placement.js\":\"541e68d771b9826e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/queries.js\":\"cf04b1e7f2f25961\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/quotePosition.js\":\"9730901f05691152\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/quotedIn.js\":\"703d0b1c5ba4fde0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/quotedRange.js\":\"5cd7a94b6fe2205f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/rangeRefs.js\":\"ea8c8f0a6e994b4e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/readHighlights.js\":\"7ce46b9d6e2cb332\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/readSelection.js\":\"bb1b6bb48c326e8c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/readSelectionUi.js\":\"8cf8dc0d74c1c794\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/reanchor.js\":\"ad83a67e3e2b1139\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/schema.js\":\"4543fe593f439e8d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/scope.js\":\"248eae4747a85214\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/scopeThreads.js\":\"17e1bca61345abb5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/splitRetarget.js\":\"7693346b99bdf075\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/suggestionCard.js\":\"77e700a860587dbd\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/suggestions.js\":\"086786e8cfb265a3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/summaries.js\":\"7ba418fab71c0d43\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/summaryBatch.js\":\"a988a7366a22d4a2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/surface.js\":\"feddf1c443cffc5c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/threadNavigation.js\":\"2cecf29c2000a619\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/threads.js\":\"c2f47225bdd3974d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/ui.js\":\"c4fb8e2462f90f3a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/uiStore.js\":\"a80f451e7ba49f88\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/app-intents/appIntents.js\":\"690a32c08c888322\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/app-intents/confirmSharedContent.js\":\"faa303fe6deb9416\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/app-intents/index.js\":\"2769e4627e0ed1e6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/app-update-prompt/index.js\":\"df35debf5fccc266\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/app-update-prompt/status.js\":\"9ce03cac21bd1a4f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"870fce1e90f2bce5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/MediaBlockRenderer.js\":\"6d0b76e7cfce5798\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/MediaDownLaneReplicator.js\":\"df52149c63594994\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/MediaUploadReconciler.js\":\"792026860ebdce8e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/assetDownLane.js\":\"6e0265ef1f29659d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/assetResolver.js\":\"046b4104e9ecfdc6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/assetUpload.js\":\"1c13681d3ca84fe9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/attachmentCleanerIO.js\":\"f55cbbc4edbcbca3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/audit/supabaseAuditIO.js\":\"606d4684865b3ee3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/blobStore.js\":\"701281528bb3d4be\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/browserMedia.js\":\"05b3a08529bc37ee\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/byteStore.js\":\"580e1d6b768f0a60\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/cleanerIO.js\":\"f6f5e950775a6d28\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/cleanupAttachments.js\":\"68a569d74c509d3e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/dataExtension.js\":\"5e56fcba906c109c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/downLane.js\":\"3defb3a2bcdb7186\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/index.js\":\"7065731a42dd8e62\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/insertImageContribution.js\":\"d11ebce0d41b9c09\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/laneArming.js\":\"e06094e29a15dfcf\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/laneLock.js\":\"d8a8f08ce9f010bd\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/mediaBlock.js\":\"1ffc8a8603cae4f5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/mediaCapture.js\":\"a41c82ea616ff47c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/mediaLanes.js\":\"626bfde48b29b6ce\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/mediaViewers.js\":\"2b4c820a2288a328\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/mediaViewersFacet.js\":\"812ff4e632fe8df9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/pasteCapture.js\":\"ce7785e465ae59aa\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/resolver.js\":\"db72cc4af107dbb8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/retryUploadsAction.js\":\"f09ee98906a28148\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/storagePaths.js\":\"5e04d73865cc9b7f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/uploadDrain.js\":\"786ef9f9eeed2990\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/uploadLaneStatus.js\":\"a9097b04b02cb021\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/uploadReconcile.js\":\"13e74b5d207e5eff\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/uploadRecovery.js\":\"866306fca5cf962e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/uploadStore.js\":\"386a16e96ad8325c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/useAssetObjectUrl.js\":\"255d74d57ee7ea2a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"6eefb04dacf47ce2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks-view/BacklinksViewSection.js\":\"aad46ea21a25b9d9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks-view/facet.js\":\"31a036b23c7b8645\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks-view/index.js\":\"c8edee18a75b620c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks-view/prop.js\":\"e09ca0ec9999d5bf\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/BacklinkFilters.js\":\"6ef2c1f38433c661\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"e2d5920939949008\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/BlockEntry.js\":\"8a5b811d14bf4342\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/LinkedReferences.js\":\"2a4986b2a4cc7965\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"155e0ff1f724cc64\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/dailyNoteDefaults.js\":\"63567be06c48dbb8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/dataExtension.js\":\"910a8b524131eab4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/edgeExclusions.js\":\"c1998b4b747e2e7d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/filterProperty.js\":\"01c16d8eedb52866\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/index.js\":\"ba9408cd2aba84e7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"a7d9d3b0e428f740\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/inline-counts/applies.js\":\"90b070e21de2d7f3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/inline-counts/countQuery.js\":\"77eb9f01b7d5b8b6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/inline-counts/expansionStore.js\":\"5fd4b93b1f407fc6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/inline-counts/index.js\":\"6b7ada7ab21ec1c8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"c7114ebca1056b39\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/presentationInvalidation.js\":\"bd7bfcde6d4c48ab\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/propertyEditorOverride.js\":\"e54d83825cf1aeaa\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/propertyFilter.js\":\"ffd3a1191e61978a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/query.js\":\"7f130fd276864ed3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/resolveFilter.js\":\"f3ddb238f2a6d6fa\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/sourceBatch.js\":\"7f4dc3a104c441db\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/sources.js\":\"5575cc6c66428253\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/useBacklinks.js\":\"3120d9548c8705f0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"0baf16ec59d51336\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/birthday/BirthdayCelebration.js\":\"d6698f2c24baa86c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/birthday/BirthdayOverlay.js\":\"d3d97f45d47afaaf\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/birthday/gate.js\":\"d77b87f676add2c3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/birthday/index.js\":\"1b23d2cced336fd6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/birthday/wolfTheme.js\":\"b859e9aec9bd658b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-drag/BlockDragLayer.js\":\"87f0aef7dcf4e675\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-drag/dragController.js\":\"2d4948925ea60e7d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-drag/dropTarget.js\":\"5da24049a4db1845\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-drag/index.js\":\"86a234cc4f6f3f2c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-drag/projection.js\":\"4cba38320d73f9c5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-info/BlockMetaCard.js\":\"0948d0062df3dd07\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-info/index.js\":\"99cc2db6e39382e2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-tagging/AddTagDialog.js\":\"35da3da398adb465\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"c8fd57cd73ca454f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-tagging/TagNameIssueHint.js\":\"233dbdaa789796ce\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-tagging/addTagAction.js\":\"532aa0aefee4478e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-tagging/appendTag.js\":\"a0d1657241663ace\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-tagging/config.js\":\"63635e8a1b12aa78\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-tagging/dataExtension.js\":\"fe2f4af72a37253b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-tagging/index.js\":\"035d0c209ff2a5ea\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-tagging/propertyEditorOverride.js\":\"36e9adabc490211d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/breadcrumbs/BreadcrumbList.js\":\"a1cd2e36e45a519e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"324ebe4e889dbe4f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/breadcrumbs/Breadcrumbs.js\":\"67ece05dbbde77b4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"3651aabb6a4f8922\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"fca0ff135d12b67a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/breadcrumbs/index.js\":\"941deb558976669a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"b88001a09f6db9fd\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/CharacterCountItem.js\":\"848c48dca52161b1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/ProfilePropertyEditor.js\":\"39d30718ef8519bf\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/actions.js\":\"bc64f0fcd19105d9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/blockType.js\":\"a7e8dc985f93b8a7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/charCount.js\":\"a9b0a8afc550b361\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/dataExtension.js\":\"795aebcdf52b3467\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/index.js\":\"43953c48530f5040\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/profiles.js\":\"9f45551547171e5b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/properties.js\":\"b1513349d452a1ca\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/subtree.js\":\"1245713d951e9529\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/textCounts.js\":\"c73f6a7525df9c6d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/colemak-keybindings/index.js\":\"98bb5335468f00e4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/command-palette/CommandPalette.js\":\"456f724f613703d7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/command-palette/HeaderItem.js\":\"244d51c4dcb1c860\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/command-palette/context.js\":\"e2bd7e5879dcef57\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/command-palette/index.js\":\"3040c44019eb29a1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/command-palette/selection.js\":\"66fcc60cad0f803e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/command-palette/toggleStore.js\":\"9abef004ccc57072\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/command-palette/useCommandPaletteActions.js\":\"5e182807265d7d47\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/ContributorBadges.js\":\"dbd14c530eec81f8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/ProfilePicture.js\":\"8b304aeac24216c5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/author.js\":\"b3c66471f938e8ec\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/codeMirrorExtensions.js\":\"3ff387941c6282fc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/dataExtension.js\":\"869a57a7c5917d51\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/index.js\":\"764fd7c49a12baaf\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/mentionAutocomplete.js\":\"a8ee8cc63429601e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/processor.js\":\"68d651ac9199950a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/profiles.js\":\"2677e3b3df9b910a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/queries.js\":\"6586f39e2facfb14\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/schema.js\":\"3632bb0bc5dff216\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/useCommentAuthor.js\":\"1a447d21247d38e9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"7cdfd306b40a1136\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/cursor-follows-scroll/followOrigin.js\":\"cf525cee7511bc73\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/cursor-follows-scroll/index.js\":\"a88e02a07a472c02\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"463678ad8b602c21\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"da84c69bb2fb4de6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/CalendarGrid.js\":\"21aa79c3907beeea\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/DailyNotePicker.js\":\"1e2e2e2521decd7a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"39bf51294a52f7d7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/DateNavDecorator.js\":\"143c03f6ab0b8420\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/DateScrubOverlay.js\":\"80d24a7023f8dce1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/DayPropertyControl.js\":\"bce879301f1f61ef\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/DayValueReferenceControl.js\":\"f8025fb1be7d9fb3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/HeaderItem.js\":\"1c85b91940078d47\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/ReschedulePicker.js\":\"0e3563265d66ad06\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/SpreadDatesDialog.js\":\"11b63d6f4887380b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/actions.js\":\"dbaa486e3306c623\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/blockDateAdapter.js\":\"084f926346620460\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/calendar.js\":\"a6d4f6debe156de7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/dailyNotes.js\":\"162db021cfe9f109\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/dataExtension.js\":\"e6b519b73aa0a217\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/dateScrubActions.js\":\"00d35ec6c0587944\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/dateScrubGesture.js\":\"614bf41135182971\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/dateScrubGestureActions.js\":\"bfd22a2b2dd18a20\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/dateScrubRecognizer.js\":\"669e777f8af89551\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/dayProperty.js\":\"c8e8eede40920da7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"51e967d6c713303a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/deletionGuard.js\":\"c38e172dd9c26c54\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/dueQuery.js\":\"9769de2242b2c99b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/index.js\":\"d1245766e32d4d77\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/landing.js\":\"ed5566bc70702046\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/localSchema.js\":\"ff8e9678e293a9cf\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/referenceDateAdapter.js\":\"ee576082a17a12f8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/rescheduleAction.js\":\"e8ade6f278cf1126\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/schema.js\":\"346bcfd94fac8c40\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/spreadBlockDates.js\":\"a53f469e5c57cec2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/spreadDatesAction.js\":\"850217ca415ce55c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/today.js\":\"3250dfdc23794611\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"565858253e5789b8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"0e6b69d4c0812a5c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/audit.js\":\"38ed32582a5ea49a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/auditAction.js\":\"5983f421d2a704ff\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/auditRanges.js\":\"ee62fc04d38f4418\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/diagnosticsSource.js\":\"13003b8c13d9add6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/divergenceScan.js\":\"fabaa2c92c8f8a01\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/index.js\":\"eefc8ac670eaa1a0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/propertyChildrenChecks.js\":\"75dabb8b0b83d4f0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/referencesMirror.js\":\"3686a5f87fd78eff\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/rowJson.js\":\"7be6969f2224669d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/schedule.js\":\"3646614f12ef788a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/store.js\":\"d0a3c9e874f5ed3d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-maintenance/action.js\":\"c5cf04fc359cd429\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-maintenance/index.js\":\"151dde16d158f5a4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-maintenance/plugin.js\":\"675979b640c9768e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"8aeb90f57eb8c4ff\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/actions.js\":\"40a044698215e0d7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/changeMarker.js\":\"20f5cc73a8dbb9a2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/diagnostics.js\":\"ed227d01a321e35c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/fileSystemAccess.js\":\"e74ebcd30e704f9b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/filenames.js\":\"ed3668d6a5a718d0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/index.js\":\"30fdb1448770a721\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/mirror.js\":\"762c8f53a495e65a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/runLock.js\":\"fdd28bf08b0dd49a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/runtimeHealth.js\":\"b157a8c5834122e6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/schedule.js\":\"e056f4ef39fd8fc0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/store.js\":\"6db9b6886ea2c0cc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/default-themes/index.js\":\"9d9842478e533705\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/default-themes/themes.js\":\"470ed795388e4314\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/diagnostics/facet.js\":\"9550e607597b049f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/diagnostics/useDiagnostics.js\":\"fecc4dde81bb6b43\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extension-prompts/dismissals.js\":\"49f866543996a288\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extension-prompts/index.js\":\"a5678d1cdac24bfa\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extension-prompts/status.js\":\"136ef9ee2bbc459d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extension-prompts/store.js\":\"404b8510cf174e09\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"5e793ab547686168\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extensions-settings/ExtensionsSettings.js\":\"f416c8cf5aaaeff8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extensions-settings/actions.js\":\"46170dcc50e1aea4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extensions-settings/config.js\":\"15c2cb014acfa004\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extensions-settings/dataExtension.js\":\"9cfce776e79dadb9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extensions-settings/effect.js\":\"2e1d720f1216d406\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extensions-settings/index.js\":\"558e1cc233c106dd\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extensions-settings/propertyEditorOverride.js\":\"4bc0a2b67928733d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extensions-settings/useToggleTree.js\":\"17b06e9f28a1ba3a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extract-type/ExtractTypeDialog.js\":\"40df5036f47fb3ff\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"a4ea314faa8e714b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extract-type/PropertyShapePicker.js\":\"cf5b3f0d57a17ed4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extract-type/action.js\":\"42a6d6258e5911b1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extract-type/index.js\":\"54d52cccb4e48434\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/find-replace/FindReplaceDialog.js\":\"99e0c7497d8cdbe6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/find-replace/HeaderItem.js\":\"c5c1acc615b85cc6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/find-replace/dataExtension.js\":\"e5965129c0cd0ae2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/find-replace/index.js\":\"5244257d9e5d6b65\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/find-replace/search.js\":\"2f6c2532cd2a129f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/find-replace/toggleStore.js\":\"9b90b3ff73b3d546\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/LocationPropertyEditor.js\":\"cb36a513deddebc3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/MapView.js\":\"b02d74fc3f74e82d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/blockTypes.js\":\"d7122300fb89428d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/codeMirrorExtensions.js\":\"bc7f475a1e1d96f4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/createOrFindPlace.js\":\"53a228b521ddba88\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/currentLocation.js\":\"19a2fbfa5e6bc3f4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/dataExtension.js\":\"83801d4b9d9900c2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/geoContentDecorator.js\":\"821177c051fbc98f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/googlePlacesClient.js\":\"8639873fe79bc8f1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/index.js\":\"b387b497c02d22a6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/locationsPage.js\":\"17996e045be9f10d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/mapViewport.js\":\"5635f6ddb3d50a41\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/pickCurrentLocation.js\":\"80ce18bb43f36540\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/placeAutocomplete.js\":\"44162b337b4a61a7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/placeNameCollision.js\":\"480b2731efed0f45\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/properties.js\":\"c9db96934b66bd28\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/propertyEditorOverrides.js\":\"1e7aa7528f84d880\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/query.js\":\"2000f3eee1d7caed\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/usePlaceSearch.js\":\"28faaf8fb3073805\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"c65e7848a8a41487\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"b54cec47c4d1cc96\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"56199e4ff689f2b9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/config.js\":\"dd3664f0f07ec284\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/dataExtension.js\":\"91497992eb6288eb\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/facet.js\":\"20927461ae3e887e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/grouping.js\":\"5edc1bce82a5a589\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/index.js\":\"4ba9c006f62ec548\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"da79288917fe9ecf\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/query.js\":\"405579ad605011ee\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/resolveConfig.js\":\"d5c6a815c1d34631\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"b86513b5a9133af8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"a8a8624bb0ce92eb\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/HtmlDocumentContent.js\":\"364f99c4d2270d6e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/HtmlFrame.js\":\"af4962d27a0cc74c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/actions.js\":\"e6411be58fcba829\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/blockType.js\":\"ecc6377a2126f8ed\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/confirmRunScripts.js\":\"b5dd0af977d45e87\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/dataExtension.js\":\"f07a534f23f88628\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/frameAnnotations.js\":\"ed3a1f5683ff9a95\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/frameDocument.js\":\"9b3500a9fa45d81a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/frameTheme.js\":\"2c6121cc52859be9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/index.js\":\"c6f30277297219c8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/scriptConsent.js\":\"698561acdb9a31b9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/sourceMap.js\":\"86dec7eef5badd01\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/useDocumentScripts.js\":\"23d03461cc87ab21\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/interaction-metrics/index.js\":\"2e50370f8745c821\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/interaction-metrics/record.js\":\"12f755fcaaf9795f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/interaction-metrics/recordStore.js\":\"3cee33b0ded472fc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/interaction-metrics/responsiveness.js\":\"3cb41b87f7f566c4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/interaction-metrics/schedule.js\":\"dbb196c851cbca7b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/interaction-metrics/sessionContext.js\":\"8b118f1c52064ab2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"2677ba9989de2cae\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"a266a6240d625cb6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/actions.js\":\"eec8e90e3a7d4f32\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/config.js\":\"e15ce2cda7906f60\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/dataExtension.js\":\"a74e5f5f27002023\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/effect.js\":\"0d4e7ef22232a725\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/index.js\":\"f20f8c4e99f63677\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/keyCapture.js\":\"9d2054b802a72177\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/overrideStore.js\":\"16ccad6a0f432db1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"7434619bfaea78de\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/left-sidebar/HeaderItem.js\":\"7d81a86554182b79\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/left-sidebar/LeftSidebar.js\":\"81c711a6ea195755\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/left-sidebar/actions.js\":\"cc18ab0b0f6f2a00\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/left-sidebar/facet.js\":\"64083696f62d09ed\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/left-sidebar/index.js\":\"ae1469ec5dc7647e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/left-sidebar/shortcuts.js\":\"955d943f07648b4d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/left-sidebar/toggleStore.js\":\"0f96a95da725b346\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/merge-blocks/MergePicker.js\":\"1dabcf7dcbdef801\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/merge-blocks/index.js\":\"d92001eb61427d48\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/merge-blocks/mergeAction.js\":\"3ddd4fc75dc8ec60\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/merge-blocks/strategy.js\":\"c4ac870658d78270\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-bottom-nav/Button.js\":\"e5ec7263cadd1e2d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"f6a9548e356bb58c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-bottom-nav/defaultItems.js\":\"3fd3dc7017a61548\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-bottom-nav/facet.js\":\"d2851feaf88e15d6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-bottom-nav/index.js\":\"f9d6033afab0e295\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"ad9ba432b87d029e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-keyboard-toolbar/actions.js\":\"60fdc9a9ba2a65fb\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"6c563e47ada4871c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-keyboard-toolbar/facet.js\":\"ec0f29ad35b44ae9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-keyboard-toolbar/index.js\":\"2a7341f225087698\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/move-blocks/MoveDestinationPicker.js\":\"74d0d9ae63ed4954\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/move-blocks/blockSubtreeMembership.js\":\"7d1a7529c9f5bfa6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/move-blocks/contextMenuItem.js\":\"4d67dc54a1b2b68a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/move-blocks/index.js\":\"c107df827f512b9e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/move-blocks/moveAction.js\":\"b3a739250045d490\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/move-blocks/moveBlocks.js\":\"142afae559b35092\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/move-blocks/selectionAfterMove.js\":\"2305ca8a3e39ca11\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/onboarding/TutorialBanner.js\":\"36f061176d734c63\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/onboarding/action.js\":\"6197444117ede986\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/onboarding/bannerDismissal.js\":\"c82ea28ab0e05dbd\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/onboarding/documents/cheatSheet.js\":\"5d1c6d7a98193b02\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/onboarding/index.js\":\"60e97730e0ceba6e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/onboarding/keys.js\":\"8692a933021bd596\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/onboarding/landing.js\":\"ed0bd897748a345b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/onboarding/outline.js\":\"0ba40f85976748ad\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/onboarding/seed.js\":\"49498142de50a6df\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/PerfTrendDialog.js\":\"ffcc637b87870d7e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/analyze.js\":\"da61be8f96c0f190\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/diagnosticsSource.js\":\"2537b5c1474d254e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/index.js\":\"11a6c5df408ab6d4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/load.js\":\"0e36e7872645885b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/monitorRun.js\":\"460e3349ba46e081\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/schedule.js\":\"04029306b7cd8853\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/series.js\":\"ad8127d3c28a96db\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/store.js\":\"de27d272a838f4d7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/trendAction.js\":\"4b66c46f667752af\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/verdict.js\":\"5645dfdf767656bc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/plain-outliner/clickToEditAction.js\":\"913e61248c124fab\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/plain-outliner/index.js\":\"87cb0c338cfe7e1b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/plain-outliner/interactions.js\":\"3ace90f1d2ed66a1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"6a7bbac2bab02ba4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/properties-migration/MigrationGate.js\":\"ef76da5b53ba544a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/properties-migration/MigrationGateDialog.js\":\"22071e2f14ae9019\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/properties-migration/action.js\":\"c171e41910814bfe\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/properties-migration/index.js\":\"9c257d4cf0caa29e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/properties-migration/localRunMessage.js\":\"dc6249b388972a29\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/properties-migration/plugin.js\":\"412e995b9a8e4110\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/properties-migration/progressReport.js\":\"d16f0f82821d4a9b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/properties-migration/sweepProgress.js\":\"352b0fbb3e44fda9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/property-rows/FieldRowRenderer.js\":\"5ba5e8ddfc39aff6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/property-rows/ValueRowRenderer.js\":\"8f0086eb186ff7d4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/property-rows/actions.js\":\"cdf74af1d05e283b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/property-rows/autocomplete.js\":\"68388a18ef2a50e3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/property-rows/fieldRow.js\":\"abfb3ca9d2d02069\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/property-rows/index.js\":\"1bf1ea870e5a1a5a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/property-rows/referenceWarning.js\":\"fd3bbf0d603cd714\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/property-rows/valueAutocomplete.js\":\"50c6f1fba192a8ab\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/property-rows/valueSchema.js\":\"5bbc0b92fef9a337\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/quick-find/HeaderItem.js\":\"5884da32204446c8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/quick-find/QuickFind.js\":\"8085e9995024d993\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/quick-find/index.js\":\"d00a83cb7fa754ff\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/quick-find/recents.js\":\"3e6cc37f6d8f3fb4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/quick-find/resultItems.js\":\"94c1c11aa985338f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/quick-find/selection.js\":\"11531234f9c8c26e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/quick-find/toggleStore.js\":\"1415d832396a09a9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/recents/HeaderItem.js\":\"f2cb45c5632406eb\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/recents/RecentsPageBlockRenderer.js\":\"39cc4368ea06d3a6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/recents/grouping.js\":\"b9a8f4cd0102760a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/recents/index.js\":\"462d603cc2986076\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/recents/target.js\":\"d17492ebdf1367de\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/codeMirrorExtensions.js\":\"33690faba2aebe82\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/contentPrefill.js\":\"e7f563e70fd0dd72\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/dataExtension.js\":\"251122867e096e6f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/index.js\":\"6828381cada22e1a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"ebb94adae4f6f95a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/invalidation.js\":\"377b17d073986dc8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/localSchema.js\":\"3a309d9411673b15\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/markdown/blockrefs/index.js\":\"7b82af597586e908\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"f125292d51bc93a6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/markdown/index.js\":\"f4ab705adc869bdc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/markdown/referenceNode.js\":\"588f9e98ab1c150a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/markdown/remark-reference-occurrences.js\":\"749c20b5818e346d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"32f019c29a3ddfe5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/markdown/wikilinks/index.js\":\"c8999a5a89e58fc0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"2fd7104f24ff4f63\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"af51b396c0bf2a1d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/mergeRetargetProcessor.js\":\"8afdccc3eb4c3493\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/parseFence.js\":\"3311b3127b68d617\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/referenceParser.js\":\"ce9b08e57988e8f5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/referenceProjection.js\":\"63aa8cb585ef1114\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/referencesProcessor.js\":\"f848580c386aefc9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/renameProcessor.js\":\"9f81d9dc5f798ae5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/spanReplacement.js\":\"c08b7a0bff9edb8a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/rich-paste/htmlToOutline.js\":\"e3eaf1b92730e912\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/rich-paste/index.js\":\"231a832792fd097c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/rich-paste/normalizeClipboardDom.js\":\"747eca88ab21c98d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/rich-paste/pasteDecision.js\":\"ebe245ec85f6c796\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/action.js\":\"4859dde30a579bb0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/blockIds.js\":\"10c0c8ef780583e7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/content.js\":\"de89b307f96eaa0f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/effect.js\":\"d72a185d9954b588\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/ids.js\":\"9333d3ccf264f13c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/import.js\":\"b2e66a63246cff91\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/index.js\":\"123854c1193ce9de\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/plan.js\":\"c52d5ea8385060d3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/plugin.js\":\"14fe6f4a48ff28cc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/promotion.js\":\"0ef9a51ed92ecb5d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/properties.js\":\"49d07e78b0d7e62f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/references.js\":\"6760a923bd10cfe8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/report.js\":\"4d8de51c683bd2ff\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/roamMemo.js\":\"dbe166df96d209a0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/runtime.js\":\"bfcd750feaaa5675\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/schemaReconciliation.js\":\"27b32479705c63ba\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/srsMarkers.js\":\"5709ea83e602568c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/todo.js\":\"f16a286c9659bd4f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/typeCandidates.js\":\"9a99529e53db63f7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/types.js\":\"a8227c5f22a3f202\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/search-health/index.js\":\"2be7f6011cd057a8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/search-health/store.js\":\"c847f99b4cd0c5c9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/shortcut-help/HeaderItem.js\":\"3425494915cab061\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"32fc77370e71ff32\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/shortcut-help/index.js\":\"e2b679e8958cfb0b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/shortcut-help/model.js\":\"709d5625dcadd3a2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/shortcut-help/toggleStore.js\":\"48fee6be5c87c91c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/shortcut-help/useKeyInspector.js\":\"70c66d2598645826\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"d1eeb92bf5e3ad9e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/spatial-navigation/ShellDecorator.js\":\"5706f7b7f4f397c4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/spatial-navigation/actions.js\":\"08b75b9d20a8def4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/spatial-navigation/exclusionsFacet.js\":\"7ffcde2fd7c656ae\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/spatial-navigation/index.js\":\"87686d7212cbe0c5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/spatial-navigation/shell.js\":\"d196b7b9f55499f7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/spatial-navigation/surface.js\":\"3ed2cc72351ab87e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/spatial-navigation/walker.js\":\"66b15ddb7a2868c6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/RescheduleToast.js\":\"bb205f7df6622715\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/dataExtension.js\":\"2a460bd9cd8a0edd\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/index.js\":\"6c38fe6a5e64f387\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/indicator.js\":\"1b374fb9455a5fae\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/moveSrsState.js\":\"7ce54f26208c3b87\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"599438c9a98bf9df\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/scheduler.js\":\"57067dde3b9fc24b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/schema.js\":\"ec1342e9b0881ca3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"f2a62e0a03489be9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/srsClipboard.js\":\"5481e7898d31ad59\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"4cf43e0ec7a3d3c3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/DailyNoteReviewHint.js\":\"467b827a2c4681f3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/DeckPicker.js\":\"2a5c83411d4c9907\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/ReviewControls.js\":\"f821e8e2c932ff72\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/ReviewDeckRenderer.js\":\"f9678233253062be\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/ReviewSession.js\":\"27d809037d464785\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/actions.js\":\"6da20dd324522da7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/archive.js\":\"23338818b96ed20f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/dataExtension.js\":\"eedb3badaacb192e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/deck.js\":\"b90cc01a53a2f2d7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/dueQuery.js\":\"9ab551b889129e25\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/gradeDecision.js\":\"e9abe08b3fb19eb8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/index.js\":\"b1c0df4d8fe4849a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/keyHints.js\":\"da5a80ace63259cd\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/reviewCardLayout.js\":\"6089f23cacea15d5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/reviewProgress.js\":\"fba3bb7d88415752\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/schema.js\":\"a88c53d2a460ed76\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/useDueCards.js\":\"64f298b15317f116\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/startup-metrics/index.js\":\"c2f0a83f30a82a69\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/startup-metrics/record.js\":\"a6ea959520edd0cc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/storage-persistence/index.js\":\"71db0c0f10e45093\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/storage-persistence/persistenceStatus.js\":\"68e965ff2bb3c0c9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/storage-persistence/requestAction.js\":\"546e3fb8e3803fb5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/supertags/TypeChipsDecorator.js\":\"f7de70b8f64a52c1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/supertags/codeMirrorExtensions.js\":\"d21c0c1a62c3e3ca\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/supertags/index.js\":\"b510f8625d7ac8bf\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/supertags/typeAutocomplete.js\":\"b4510266c3367a27\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"8103c9a49d0b67d9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/swipe-quick-actions/actions.js\":\"bbd9ad6d1d1b0e81\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/swipe-quick-actions/anchor.js\":\"d0bdad4ea86c3322\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/swipe-quick-actions/events.js\":\"370ddaf848c9ffb4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/swipe-quick-actions/gestureActions.js\":\"75b54a426dddc52f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/swipe-quick-actions/index.js\":\"9e8711ded4b270f0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"732d5a1934f48240\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/sync-metrics/collect.js\":\"e761815e4ab5f37e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/sync-metrics/index.js\":\"a39d2bce357283d8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/sync-metrics/record.js\":\"b60a339100f2cee7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/system-status/RejectionDialog.js\":\"1b9890c105d14f93\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/system-status/SystemStatusHeaderItem.js\":\"5ce8aef316146de9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/system-status/index.js\":\"778a66c9a0a6f695\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/system-status/model.js\":\"38ab38763f34d32c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/system-status/queueCounts.js\":\"476646654aadfa09\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/system-status/rejectedHelpers.js\":\"f25df9f817016b52\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/system-status/rematerializeAction.js\":\"cdbce6dbd93d3996\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/system-status/useHysteresis.js\":\"0bb0a754dd72b604\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/ColumnHeaders.js\":\"f971ad755c3c0aa5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/QueryUi.js\":\"27a95222ca08d955\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/TableLayout.js\":\"fb2ccbcca79c9373\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/actions.js\":\"4d03d80ed0d3d23d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/cellEdits.js\":\"d9351eab55a3e205\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/childrenViews.js\":\"916b2de1ace138d3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/columns.js\":\"e5c90a3f065ab102\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/controller.js\":\"c347fa52b4d60f7c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/convert.js\":\"f97f0efbef46f42a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/dataExtension.js\":\"ede0d121273be572\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/index.js\":\"c2c387eec63ea901\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/keys.js\":\"42c63357f7964502\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/model.js\":\"d40e4783b551559a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/query/QueryText.js\":\"94d957cee3d8b649\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/query/backfill.js\":\"26783f683496eadb\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/query/completion.js\":\"cf55983440a2f53e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/query/format.js\":\"ab4881cb55c3ae7b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/query/parse.js\":\"30f041776a96f372\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/query/queryValue.js\":\"4ebd305891e7db4c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/query/registrations.js\":\"8fc1464dae0083e1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/query/source.js\":\"b56f2e2ae94a4cdd\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/registry.js\":\"7e95d725c1347e29\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/rowGutter.js\":\"aa8c58297f9a7ca8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/rowVerbs.js\":\"2257931dab60edb9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/schema.js\":\"5c3038cd60065096\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/sort.js\":\"29c5a14ec28e2104\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/theme-toggle/effect.js\":\"4cca86b8e31d3de0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/theme-toggle/index.js\":\"f76f4001d6d11b4a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/theme-toggle/theme.js\":\"524bcd22bd9039ff\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/todo/actions.js\":\"3fde15b3c4b216ef\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/todo/dataExtension.js\":\"87fa1a365d4065ba\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/todo/index.js\":\"b639d826f0f3887c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/todo/schema.js\":\"39832e34af64c6a6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/touch-selection/TouchSelectionLayer.js\":\"a90527874ea7e9aa\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/touch-selection/actions.js\":\"39e2befee9139ada\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/touch-selection/defaultItems.js\":\"9daa2db36e8415a9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/touch-selection/facet.js\":\"cab10736aea77a91\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/touch-selection/holdRecognizer.js\":\"fa4361e6dc12b59e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/touch-selection/index.js\":\"417fb94ee6de82cb\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/update-indicator/UpdateIndicator.js\":\"4b6cd31c5f543c69\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/update-indicator/index.js\":\"76cbc4d50b300c54\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/update-indicator/loadTimes.js\":\"d4bd4692e723ebd5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/VideoNotesRenderer.js\":\"2bdbf5e0e76a7d48\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/VideoPlayerRenderer.js\":\"9b1aeb36d0943c63\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/VideoTimeStamp.js\":\"7182f914c511585f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/actions.js\":\"221bca839a38a6d4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/index.js\":\"9b3231d6d3389b49\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/markdown.js\":\"7282c1c9a31ab9b0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/notes.js\":\"07782f0616207c47\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/registry.js\":\"2ba23c24b3c0d7b8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/remark-timestamps.js\":\"91f791e943bc98e3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/view.js\":\"2f87afa7e7af2756\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/vim-link-hints/LinkHints.js\":\"c59e6f4d13b16b34\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/vim-link-hints/index.js\":\"3ea2d770eac21a53\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/vim-link-hints/model.js\":\"00f4a569ce23c1be\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/vim-link-hints/settings.js\":\"c53a3751c85308e4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/vim-normal-mode/actions.js\":\"88741d5653fe2d4e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/vim-normal-mode/index.js\":\"0927d406fb8cfe87\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/vim-normal-mode/interactions.js\":\"547766e7a1ade4f9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/workspace-header/index.js\":\"9b1c0d11cd779980\",\"/knowledge-medium/pr-preview/pr-1985/src/registerServiceWorker.js\":\"0a3b1fe953e779b2\",\"/knowledge-medium/pr-preview/pr-1985/src/requestPersistentStorage.js\":\"a53f4a9963e0be38\",\"/knowledge-medium/pr-preview/pr-1985/src/services/authRequestDeadline.js\":\"f0a363657719a188\",\"/knowledge-medium/pr-preview/pr-1985/src/services/authStorage.js\":\"fa9c54c134be009f\",\"/knowledge-medium/pr-preview/pr-1985/src/services/powersync.js\":\"78b3c20c4f4d48c8\",\"/knowledge-medium/pr-preview/pr-1985/src/services/supabase.js\":\"51bb1a222dee1776\",\"/knowledge-medium/pr-preview/pr-1985/src/services/uploadErrorClassifier.js\":\"1ea69b3566e66150\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/ActiveContexts.js\":\"ea67d3afbb4ca5dd\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/HotkeyReconciler.js\":\"0019f2b56890961f\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/WipeLocalDataDialog.js\":\"c7d20c7d79b7f54a\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/actionDispatch.js\":\"e185a0212797bd28\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/actionKeyHints.js\":\"7093c107c311d742\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/actionRefItems.js\":\"a54e79f89248199e\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/applyKeybindingOverrides.js\":\"a824c4c8e5238add\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/blockActions.js\":\"8eea0b3f0668198f\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/blockMergeGesture.js\":\"9d19c839b604b07f\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/canonicalizeChord.js\":\"e1c9ca7276eaaffb\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/defaultContexts.js\":\"c9fda5b670be3600\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/defaultShortcuts.js\":\"94d6ad0ba84d5ec9\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/effectiveActions.js\":\"d8ef021f6ba3c965\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/formatChord.js\":\"57c2be512e58a81a\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/gestureAction.js\":\"b882743611f5b7bc\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/gestureBinding.js\":\"e1f4e6a9f3c90a81\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/holdRegistry.js\":\"9cd8854972c1999d\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/keybindingConflicts.js\":\"22bb37197ba55037\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/keybindingOverrides.js\":\"7166ee43120aeef4\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/pointerAction.js\":\"5633cd21bddb32de\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/resolve.js\":\"630f10e25336133b\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/runAction.js\":\"f181c415bd2ad93d\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/sequenceMatcher.js\":\"fa3081817b276465\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/types.js\":\"228f656326e8aed8\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/useActionContext.js\":\"d4ed9e64d03fe6d0\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/useActionDiscovery.js\":\"681e550a76cf1186\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/utils.js\":\"a86afbd89edb08a9\",\"/knowledge-medium/pr-preview/pr-1985/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1985/src/sw/bootStore.js\":\"8b375f9c497e9071\",\"/knowledge-medium/pr-preview/pr-1985/src/sw/previewDatabases.js\":\"7e1e892086eb761c\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/byteTransform.js\":\"8f87606093d8f5e5\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/attachmentCleaner.js\":\"3323f500538e35c5\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/bundle/attachmentParts.js\":\"92a10e7045ed86bd\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/bundle/bundleParts.js\":\"e698cf3af1c55ab1\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/bundle/bundleRecord.js\":\"ef2f03ef1f206637\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/bundle/manifest.js\":\"998e910a06e1fc62\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/bundle/takeBundle.js\":\"39ba333ad7172b2e\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/bundle/verifyBundle.js\":\"73732b75c1014488\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/cleaningStage.js\":\"b2386a596cb2440d\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/conversionKey.js\":\"6cb0a936330f5340\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/conversionServer.js\":\"04dd186c30f50f97\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/flip.js\":\"1b551971b9a8d6a9\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/flipAttempts.js\":\"0c6d484119c03fa4\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/pages.js\":\"6aeeeac2a6e1aeff\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/preflight.js\":\"dfddc8dcd36209b2\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/reseal.js\":\"6179a4a35340e647\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/runConversion.js\":\"2b10c54d39118800\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/runLock.js\":\"eefece26f40c85a3\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/sealing.js\":\"5deea662950ca478\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/sealingStage.js\":\"be2352a8673aa278\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/stage.js\":\"dba44130c75a8e7f\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/verifyReseal.js\":\"16c0bb1adbaab023\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/aad.js\":\"d3f65db06c7f256d\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/aead.js\":\"49392cb19cabd900\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/base32.js\":\"1dae6e597e4fab13\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/base64url.js\":\"079e6325c8e65fb3\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/binaryEnvelope.js\":\"c55ca862ad710351\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/byteAead.js\":\"55644b80b33d6f8d\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/canary.js\":\"4c6648419a87374f\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/contentHash.js\":\"5f8b6a359b5fb7d5\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/contentKey.js\":\"7fdce363e8423a8a\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/derivedIdNamespace.js\":\"f47ccaa3dd7b5ac2\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/envelope.js\":\"e5b59f1e95dbc764\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/hex.js\":\"6cfb25442fad7180\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/sha256Hex.js\":\"3e09260ae4c0216a\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/workspaceKey.js\":\"b3da6699b6111843\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/conversionState.js\":\"d3866738ee7d81e2\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/flows/createEncryptedWorkspace.js\":\"159a990d13e1c5fa\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/flows/pastedKey.js\":\"40e0d8fe714e615d\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"1ce05fac93d030a5\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/flows/upgradeWorkspacePin.js\":\"6811bcac4341498c\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/keyStore.js\":\"7bd235f64e16c9db\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/mintWorkspaceKey.js\":\"5f0d1139e986eac0\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/modePin.js\":\"00ebf80e186de92b\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/openWorkspaceKeys.js\":\"bd7d52a26ef536f1\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/resolveWorkspaceEntry.js\":\"a9f07a69bac2975c\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/resolver.js\":\"03471869a8ecfe1b\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/workspaceAccess.js\":\"07b7bd4642354247\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/transform.js\":\"30eaf676d46f296a\",\"/knowledge-medium/pr-preview/pr-1985/src/themeBootDefaults.js\":\"ed3b7c9036edd143\",\"/knowledge-medium/pr-preview/pr-1985/src/types.js\":\"e31745d4c155a062\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/ClientLocalSettings.js\":\"7af7db3bf006a67f\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/abortableSleep.js\":\"df5d26b596449bc2\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/array.js\":\"bb1acfbd1d47bef1\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/backlinkAutocomplete.js\":\"0df191320a89c63a\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/blockCrumbs.js\":\"c77ca268927fbf4c\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/blockrefAutocomplete.js\":\"45a8e7a25e6eddbd\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/cadencedIdleJob.js\":\"362d3076be1ca340\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/callbackSet.js\":\"c4a190e8e18cd056\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/clientId.js\":\"8a9561c8673be13c\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/codemirror.js\":\"74c42ec6da334fe9\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/codemirrorCompletion.js\":\"37dd34bb46313dfb\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/copy.js\":\"ba5c3003e87cd9b4\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/dailyPage.js\":\"d0d1e509d6f39abb\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/dbForensics.js\":\"de0a346eaf8e856d\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/dbForensicsHooks.js\":\"f0e7a6ab9f84cc5a\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/deleteBlockThroughUi.js\":\"ba90b040d5b37ebd\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/dialogs.js\":\"d7260018d73ab893\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/dom.js\":\"7addd777e394003f\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/downloadBlob.js\":\"a361bd758b0224f4\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/drawnWalk.js\":\"d48e5fafa46cd9ae\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/exportSqliteDb.js\":\"3557fb81440bba4b\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/fileSystemAccess.js\":\"67bb7df6ac8df601\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/flipSlide.js\":\"b2611db79dacdfc2\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/fnv1a.js\":\"71b58f3e68cd3f79\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/formatBytes.js\":\"51b7a053e814155a\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/fuzzyRank.js\":\"51074ffabf951ecc\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/idbKeyedStore.js\":\"82459310c1096598\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/idleCallbackPolyfill.js\":\"d1533057a43c1781\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/keyboardAwareScroll.js\":\"9702fe2817977a54\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/keyboardViewport.js\":\"941f3d132df08c2c\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/lastWorkspace.js\":\"6bb52154f8ba1ae9\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/layoutColumns.js\":\"9c12c7bb0509b4d2\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/layoutSessionDom.js\":\"503762218653a87d\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/layoutSessionId.js\":\"63ef3989973fe550\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/linkClickGestures.js\":\"bed3a920549a337a\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/linkTargetAutocomplete.js\":\"cf5658d47829779b\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/localDbCorruption.js\":\"dbe832333a79c692\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/localDbRecovery.js\":\"ffbf78a1bc0bd3f3\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/markdownParser.js\":\"fb4d02780b49dd9b\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/memoize.js\":\"e7787d4d6b9c0a80\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/nameFieldCommit.js\":\"433d98e694c9d9b9\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/nameList.js\":\"f0050ab64cb9a192\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/navigation.js\":\"200c3ad2027b95bd\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/omnilinerNamespace.js\":\"2c8ee6f2f4376dcc\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/opfsPageScan.js\":\"f34c4e6de94728cd\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/panelClearance.js\":\"c45d2950ff3dab0d\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/panelHistory.js\":\"27865f2bab784073\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/panelLanes.js\":\"28f6faf454bdb78a\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/panelLayoutProjection.js\":\"8ce7fac1028986c1\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/panelScrollAnchor.js\":\"da9f551ab2c2cd77\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/panelUrlFlags.js\":\"aaf8bf3293aa2f4b\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/platform.js\":\"33d943e40d2c07b3\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/pluralize.js\":\"e8b9cb71c9ba3b6c\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/propertyCreation.js\":\"a9ca325d464a9dda\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/propertyNavigation.js\":\"ed5d8bbfe7e373ca\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/propertyValueContext.js\":\"046c47f0afeba5b5\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/react.js\":\"594324e4a96fa2a0\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/relativeDate.js\":\"e8641db5b1ecca59\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/relativeTime.js\":\"3830c061e8533660\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/renderScope.js\":\"1d80c9f788edb671\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/resolvedThenable.js\":\"43b082a88f1b2bce\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/routing.js\":\"41b52b31c49fbdee\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/safeMode.js\":\"6961fe2d738e1d8c\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/scheduleIdle.js\":\"7b6398822b6fb4a4\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/screenWakeLock.js\":\"43abe20d11b7f4f9\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/selection.js\":\"f7984bddd5fc3c7b\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/softKeyboardGrab.js\":\"2369316d56b98321\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/startupTimeline.js\":\"7ee50be2ba461553\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/state.js\":\"c1af9487b7850c07\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/string.js\":\"b7e6b4bd19d2804a\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/surfaceZoom.js\":\"c40c63a984759c4c\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/time.js\":\"446235a9d4e6e54b\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/toast.js\":\"cdc479299c856156\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/toggleStore.js\":\"e7abef6586b51afa\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/untilStopped.js\":\"fed23e2d97b01b72\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/userActivity.js\":\"be8410f3564856d2\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/viewTransition.js\":\"4e5785c95f37bd08\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/viewport.js\":\"14b28a9908d6101d\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/webLock.js\":\"b10b1b34ad0a4329\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/workspaceRecovery.js\":\"745c83e422992f42\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/workspaceSnapshotStore.js\":\"a59b01e70f303bdf\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-compiler-runtime.js\":\"6a20f8df59c15de1\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-dom-client.js\":\"cbcb513c0afb4478\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-dom-server-edge.js\":\"76ca48434ebcb5f5\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-dom-server.js\":\"c3970cdbb5219bcd\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-dom-static-edge.js\":\"99bddaf529f27383\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-dom-static.js\":\"27e4107ef1786c2b\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-dom-test-utils.js\":\"b9937363bf1bb447\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-dom.js\":\"d47badd0d1edcd57\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-jsx-runtime.js\":\"41bb4bc98564ab43\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react.js\":\"3c31d278d40ef287\",\"/knowledge-medium/pr-preview/pr-1985/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1985/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1985/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

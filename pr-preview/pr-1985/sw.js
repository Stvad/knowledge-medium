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
		buildId: "0cd81deb861b-400bec2e",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1985/\":\"b21fb567b1215962\",\"/knowledge-medium/pr-preview/pr-1985/index.html\":\"b21fb567b1215962\",\"/knowledge-medium/pr-preview/pr-1985/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1985/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1985/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1985/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1985/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1985/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1985/app.css\":\"4e43e75ce41f4199\",\"/knowledge-medium/pr-preview/pr-1985/assets/FacadeVFS-CN07Nm6x.js\":\"0bd7d41d8d5660c3\",\"/knowledge-medium/pr-preview/pr-1985/assets/OPFSCoopSyncVFS-CD5vLvNI.js\":\"5d3a46e936fdc28b\",\"/knowledge-medium/pr-preview/pr-1985/assets/OPFSWriteAheadVFS-2HJ-fCsn.js\":\"8bc7a9d114a1583a\",\"/knowledge-medium/pr-preview/pr-1985/assets/wa-sqlite-CbTIdiZq.js\":\"ed477ddb2cbb10a1\",\"/knowledge-medium/pr-preview/pr-1985/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1985/assets/wa-sqlite-async-7SDzO_OG.js\":\"b3cad66eb62f6613\",\"/knowledge-medium/pr-preview/pr-1985/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1985/assets/worker-6rfug1U5.js\":\"ddd87bffd92a26d5\",\"/knowledge-medium/pr-preview/pr-1985/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1985/chunks/app-DluG1icr.js\":\"bc8d4de1ffe08504\",\"/knowledge-medium/pr-preview/pr-1985/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1985/index.js\":\"e3d3de639f823620\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1985/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1985/assets/AccessHandlePoolVFS-CvGgpIhm.js\":\"85bad4ece148eb17\",\"/knowledge-medium/pr-preview/pr-1985/assets/IDBBatchAtomicVFS-D3Dlz1NL.js\":\"b3779a11fbcc6551\",\"/knowledge-medium/pr-preview/pr-1985/assets/MemoryVFS-WbGOLcrq.js\":\"25ec5d56cc06abec\",\"/knowledge-medium/pr-preview/pr-1985/assets/SimpleOpfsFileSystem-Cj8EcOSK.js\":\"2317d663e0cbdb09\",\"/knowledge-medium/pr-preview/pr-1985/assets/mc-wa-sqlite-Bq5zulRj.js\":\"4abc44368329d58d\",\"/knowledge-medium/pr-preview/pr-1985/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1985/assets/mc-wa-sqlite-async-B0176tka.js\":\"7604c7f5109ea52f\",\"/knowledge-medium/pr-preview/pr-1985/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1985/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1985/chunks/AccessHandlePoolVFS-D2Y2Podh.js\":\"2e8ae24ed61e3f37\",\"/knowledge-medium/pr-preview/pr-1985/chunks/FacadeVFS-_rAy-mBT.js\":\"c7bcbbf2250e7cbd\",\"/knowledge-medium/pr-preview/pr-1985/chunks/IDBBatchAtomicVFS-DHgYMxA9.js\":\"e2ac5ca005a2d538\",\"/knowledge-medium/pr-preview/pr-1985/chunks/MemoryVFS-BQqfysKj.js\":\"5b5e4af13d4a48f4\",\"/knowledge-medium/pr-preview/pr-1985/chunks/OPFSCoopSyncVFS-w3QDckFW.js\":\"7a7cd1d7e2fdbe0e\",\"/knowledge-medium/pr-preview/pr-1985/chunks/OPFSWriteAheadVFS-Bdjsh8Cx.js\":\"a4d04aef823babc8\",\"/knowledge-medium/pr-preview/pr-1985/chunks/Preview-BHD4Pyvl.js\":\"1c60cdcd7c2a9619\",\"/knowledge-medium/pr-preview/pr-1985/chunks/SimpleOpfsFileSystem-CltEoRz7.js\":\"e021c54304154c37\",\"/knowledge-medium/pr-preview/pr-1985/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1985/chunks/card-i5PxMMpM.js\":\"e535ac5f0af60c92\",\"/knowledge-medium/pr-preview/pr-1985/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1985/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1985/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1985/chunks/dist-D8AEeMZm.js\":\"a9ab44c4aab4a4d7\",\"/knowledge-medium/pr-preview/pr-1985/chunks/freezeExtensionImports-BIg_cK-J.js\":\"d3372ef1ba47a385\",\"/knowledge-medium/pr-preview/pr-1985/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1985/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1985/chunks/mc-wa-sqlite-async-CA8AX3IN.js\":\"1bda88d14b0c18c7\",\"/knowledge-medium/pr-preview/pr-1985/chunks/mc-wa-sqlite-uHvJx3kX.js\":\"a8741a84516ed9c2\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-12k6--LK.js\":\"972fa49d269d2e1f\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-B5N-3MS-.js\":\"9be5f79b8e485304\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-Bc6SgbxB.js\":\"642edd5f08f49138\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-BcH7O3VQ.js\":\"9b379e3bdd1555ab\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-D89GCHyH.js\":\"530ca113524ac6d0\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-DDoMnWEx.js\":\"8587210bffbe8fc0\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-DSfB_uNR.js\":\"a533297789b6cf8a\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-Dh7me97e.js\":\"7fce334cd59dbce0\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-dom-server-legacy.browser.production-DuLKAi4Y.js\":\"0406389231d8df41\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-dom-server.browser.production-D0llt-Qi.js\":\"88046aba2c559209\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-dom-server.edge.production-DMb8gGee.js\":\"6ec96e40bf317639\",\"/knowledge-medium/pr-preview/pr-1985/chunks/server.browser-BQPevjhB.js\":\"5d888103533f3fec\",\"/knowledge-medium/pr-preview/pr-1985/chunks/textarea-A3S7VfGH.js\":\"f56c3368fb0c98d8\",\"/knowledge-medium/pr-preview/pr-1985/chunks/ui-DdQxnLfM.js\":\"59917f1eccf51a0f\",\"/knowledge-medium/pr-preview/pr-1985/chunks/wa-sqlite-async-h3jlDJc_.js\":\"3425cd218864c411\",\"/knowledge-medium/pr-preview/pr-1985/chunks/wa-sqlite-cKhXBxFg.js\":\"0d9a6b5f1964e5c5\",\"/knowledge-medium/pr-preview/pr-1985/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1985/extension-utilities.css\":\"4ce89fb2d7d2440a\",\"/knowledge-medium/pr-preview/pr-1985/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1985/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1985/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1985/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1985/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1985/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1985/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1985/src/App.js\":\"c1341703857784e2\",\"/knowledge-medium/pr-preview/pr-1985/src/appUpdate.js\":\"f0f7a01c04c3f91d\",\"/knowledge-medium/pr-preview/pr-1985/src/appVersion.js\":\"80df38486793bc51\",\"/knowledge-medium/pr-preview/pr-1985/src/bootstrap/initialLayout.js\":\"63d215c2d883fe8a\",\"/knowledge-medium/pr-preview/pr-1985/src/bootstrap/openWorkspaceData.js\":\"4ee909d35aab576c\",\"/knowledge-medium/pr-preview/pr-1985/src/bootstrap/resolveWorkspace.js\":\"9eb0446a78aae500\",\"/knowledge-medium/pr-preview/pr-1985/src/bootstrap/workspaceBootstrap.js\":\"1380664610d9c198\",\"/knowledge-medium/pr-preview/pr-1985/src/components/BlockComponent.js\":\"cb2a96ed9cce3072\",\"/knowledge-medium/pr-preview/pr-1985/src/components/BlockCrumbs.js\":\"118dc0fc40382d30\",\"/knowledge-medium/pr-preview/pr-1985/src/components/BlockEditor.js\":\"5c45508e08d5db01\",\"/knowledge-medium/pr-preview/pr-1985/src/components/BlockLoadingPlaceholder.js\":\"8b0b361a3ae3729d\",\"/knowledge-medium/pr-preview/pr-1985/src/components/BlockProperties.js\":\"adb60ac981a6c2d2\",\"/knowledge-medium/pr-preview/pr-1985/src/components/BlockSearchPicker.js\":\"f880ff92b49252fe\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ConfirmBulkDeleteDialog.js\":\"693df0c6a9d63b83\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ConsentDialog.js\":\"bd8efa1adb1e6287\",\"/knowledge-medium/pr-preview/pr-1985/src/components/DividerHandle.js\":\"8650aeca280fc9e8\",\"/knowledge-medium/pr-preview/pr-1985/src/components/DraftEditor.js\":\"2a4dc77ca5e39aac\",\"/knowledge-medium/pr-preview/pr-1985/src/components/GutterPill.js\":\"92bfe2062328e292\",\"/knowledge-medium/pr-preview/pr-1985/src/components/Header.js\":\"50d968dd2a2c40ff\",\"/knowledge-medium/pr-preview/pr-1985/src/components/LazyBlockComponent.js\":\"99b4290266da356a\",\"/knowledge-medium/pr-preview/pr-1985/src/components/Login.js\":\"5a2bc10666ba609e\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ZoomableSurface.js\":\"82348cd5532f4e19\",\"/knowledge-medium/pr-preview/pr-1985/src/components/editModeKeepalive.js\":\"0c24e55ef9764427\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyDisplay/PropertyDisplayScope.js\":\"1f1dd4c84e3ca7fa\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"12706b727de5f1ce\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyEditors/RefPropertyEditor.js\":\"2b367a246376a63d\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyEditors/RefTargetTypePicker.js\":\"4dbe820478ed5032\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyEditors/SelectPropertyEditor.js\":\"8fe4cff3dc19e16e\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyEditors/TypesPropertyEditor.js\":\"eb301bb11ca8db2f\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyEditors/defaults.js\":\"365786e65da24ef8\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyEditors/kernelValuePresets.js\":\"243d7ebda6f12dd8\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyEditors/selectablePresets.js\":\"e844786266b01ae4\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyEditors/typesPropertyUi.js\":\"9d3f565a3691256e\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/AddPropertyForm.js\":\"305782298550e97f\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/PropertyPicker.js\":\"54cdaa89800e905f\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/PropertyRow.js\":\"a3510aa28be46cef\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/Rows.js\":\"ff90ef4c08cf138e\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/actions.js\":\"c3239b0c6820c8a2\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/declarationOnly.js\":\"373c36a98fd0916d\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/layout.js\":\"3f4f1218df6dda13\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/model.js\":\"cb435dc054f028e2\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/shapeUi.js\":\"def4cb8dab9c7bac\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/shapes.js\":\"1c4bdf4673a40eb3\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/usePropertyEditingActivation.js\":\"3e2b5d62469f4995\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/visibility.js\":\"f63aaed5b94a67e6\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanelSections.js\":\"9596796b6a261013\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/BlockEmbed.js\":\"5a04d7af32ffc08a\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/BlockLink.js\":\"07f2f18aa00d713d\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/BlockRef.js\":\"ba55abeae3072b65\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/CompactReferenceLink.js\":\"1b3cadb04505f9d1\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/ReferenceLink.js\":\"142f3ac69499e7ba\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/cycleGuard.js\":\"4c242742a2b7a236\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/cycleGuardContext.js\":\"577fe34a64419e4d\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/linkInteraction.js\":\"79db2ceaf2f962b0\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/referenceLayout.js\":\"95849046a5b3c67e\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/useBlockRefAncestors.js\":\"a83975a89ac9c2b2\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/BlockGutter.js\":\"9b88a6cc45c09325\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/BlockInfoDialog.js\":\"9e9cc26efdbf5236\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/BlockReadText.js\":\"6f779b454fc5e0a8\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/BlockTypeBlockRenderer.js\":\"005d6776373d5ad5\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/BulletHoverCard.js\":\"15e4b9f403e55c3b\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/CodeMirrorContentRenderer.js\":\"7617a3df319c8b95\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"cb9f74619e05ebe4\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/ColumnResizeHandles.js\":\"8835e455f5165c87\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"7d7d93bfbc74fbee\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/DefaultBlockRenderer.js\":\"68835939efd4c413\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/LayoutRenderer.js\":\"1e2d332138e26c54\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/MarkdownContentRenderer.js\":\"f672be5b8e797453\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/MissingDataRenderer.js\":\"7169eacf6fd58b25\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/PanelRenderer.js\":\"318116303358728b\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/PropertySchemaBlockRenderer.js\":\"0faa29500193f6c4\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/TopLevelRenderer.js\":\"583bc115355dbac2\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/blockGutterMode.js\":\"b233bf314bc50bba\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/blockTitleText.js\":\"e3d8012752ad8dc3\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/layoutRootContext.js\":\"4a8d841b4497c56b\",\"/knowledge-medium/pr-preview/pr-1985/src/components/typeChip/TypeChip.js\":\"4a253b3ddee78102\",\"/knowledge-medium/pr-preview/pr-1985/src/components/typeChip/chipStyle.js\":\"33ace3002ab3a082\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/anchored-floating.js\":\"8316f7f5c1dd9204\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/button.js\":\"de7992aef6ea4950\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/card.js\":\"40e738259a5fd353\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/checkbox.js\":\"c0ee8472670ce7d5\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/collapsible.js\":\"67b6b3fd509b9237\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/command.js\":\"f8ca7aa4c6924a29\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/context-menu.js\":\"0175ee04eb92bc76\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/dialog.js\":\"2d3b1b6162ef5e4a\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/dropdown-menu.js\":\"7d7ac522d21c3941\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/floating-listbox.js\":\"926253ca666a3da5\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/index.js\":\"a7de5f6b12f6b641\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/input.js\":\"faeed1e9ea570f70\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/kbd.js\":\"3e112a50862d1b86\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/label.js\":\"0e3a7eb0871caa6d\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/textarea.js\":\"f0e389ae702cc0b9\",\"/knowledge-medium/pr-preview/pr-1985/src/components/useEditModeYieldKeepalive.js\":\"27736bdf49644d62\",\"/knowledge-medium/pr-preview/pr-1985/src/components/util/BootFallback.js\":\"c07ec14b27c394da\",\"/knowledge-medium/pr-preview/pr-1985/src/components/util/FocusedRowLazyMount.js\":\"ba70d3461f19c0fc\",\"/knowledge-medium/pr-preview/pr-1985/src/components/util/LazyViewportMount.js\":\"c563e198c908f549\",\"/knowledge-medium/pr-preview/pr-1985/src/components/util/LocalDbCorruptionFallback.js\":\"03cf559bb8bbae07\",\"/knowledge-medium/pr-preview/pr-1985/src/components/util/error.js\":\"3c414eaf89931ad7\",\"/knowledge-medium/pr-preview/pr-1985/src/components/util/lazyMountRegistry.js\":\"24f0d694a45fe05c\",\"/knowledge-medium/pr-preview/pr-1985/src/components/util/suspense.js\":\"4ff8acbb45a4c305\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/CreateWorkspaceDialog.js\":\"7e9e7b49825d8b73\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/PendingInvitations.js\":\"d343bd1d89bf1c46\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/SyncProgress.js\":\"7e42629e0d150825\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/UnlockProgress.js\":\"bb7f4b27534608ed\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/WorkspaceKeyGate.js\":\"9b7bda06db34d27c\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/WorkspaceSettingsDialog.js\":\"e542e85ce7fdb239\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/WorkspaceSwitcher.js\":\"a0f625ec303e3b6f\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/WorkspaceSyncGate.js\":\"386e715f1054653e\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/conversion/ConversionFlow.js\":\"99fb0233704ba686\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/conversion/ConversionFlowHost.js\":\"621b0577532a486f\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/conversion/EncryptionSection.js\":\"e8cda54ea294b118\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/conversion/attachmentPrompts.js\":\"a642a4050f0f03a0\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/conversion/bundleFolderPrompts.js\":\"fe436ca55e6482ad\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/conversion/conversionFlowDeps.js\":\"1a864efb89ba9686\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/conversion/conversionFlowStore.js\":\"fd5ff9f6792e8b16\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/conversion/flowUi.js\":\"dc78c368f8bf7803\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/conversion/useConversionRun.js\":\"34f3edfa1fae5e39\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/keyUi.js\":\"282d6587f865694b\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/useCloseOnKeyLoss.js\":\"6e68bb0eb68a87e6\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/useCloseOnServerE2ee.js\":\"bde326cee820b5a8\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/workspaceUnlocked.js\":\"c6ecdf6c6ac13d20\",\"/knowledge-medium/pr-preview/pr-1985/src/context/backgroundSubtree.js\":\"36e031da34a91d49\",\"/knowledge-medium/pr-preview/pr-1985/src/context/block.js\":\"d4b009d8ee8eb228\",\"/knowledge-medium/pr-preview/pr-1985/src/context/layoutWsContext.js\":\"c8dbfebb2edfb342\",\"/knowledge-medium/pr-preview/pr-1985/src/context/propertyDisplay.js\":\"ceb5cec2d86241ed\",\"/knowledge-medium/pr-preview/pr-1985/src/context/repo.js\":\"6f0837593ece86a6\",\"/knowledge-medium/pr-preview/pr-1985/src/data/aliasClaim.js\":\"85fac51b9ac71d25\",\"/knowledge-medium/pr-preview/pr-1985/src/data/aliasSeatNamespace.js\":\"53c4b19036214c7f\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/blockData.js\":\"d8fccd27c295bf32\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/blockType.js\":\"83c12cbbbd489446\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/changeScope.js\":\"78c8b26a604c2283\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/codecs.js\":\"754b8b8fa86e3de9\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/derivedData.js\":\"be76486fbbc8ccbc\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/errors.js\":\"0c15ec1dcb57f1be\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/events.js\":\"eba750478a412028\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/handle.js\":\"cfd99c3ae923de56\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/index.js\":\"6fe4b89af8ec0c13\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/mutator.js\":\"5051a1979ed9f322\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/processor.js\":\"5be9c484394b4326\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/propertySchema.js\":\"9e8116c8b18d4172\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/query.js\":\"42c6a85ed4ae7461\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/sameTxProcessor.js\":\"5b28b127307834bb\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/schema.js\":\"cfd99c3ae923de56\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/tx.js\":\"cfd99c3ae923de56\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/typedBlockQuery.js\":\"ef9009cc0978b679\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/user.js\":\"aeb7f523e5f98b17\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/valuePresetCore.js\":\"e725194efa152ecf\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/valuePresets.js\":\"8128020b9782fea8\",\"/knowledge-medium/pr-preview/pr-1985/src/data/attachmentCleanerIOVerb.js\":\"8832f76cb3e8d39c\",\"/knowledge-medium/pr-preview/pr-1985/src/data/block.js\":\"6a3d1d39846eda1b\",\"/knowledge-medium/pr-preview/pr-1985/src/data/blockCache.js\":\"b9bcd47c48084e12\",\"/knowledge-medium/pr-preview/pr-1985/src/data/blockId.js\":\"778165723278ed25\",\"/knowledge-medium/pr-preview/pr-1985/src/data/blockLiveness.js\":\"7238a2c64955363b\",\"/knowledge-medium/pr-preview/pr-1985/src/data/blockMerge.js\":\"ddce9c27b68bb00a\",\"/knowledge-medium/pr-preview/pr-1985/src/data/blockSchema.js\":\"4fe307f6a8dbe3f8\",\"/knowledge-medium/pr-preview/pr-1985/src/data/blockTypeLookup.js\":\"dd05e8109d362b4b\",\"/knowledge-medium/pr-preview/pr-1985/src/data/blockTypes.js\":\"cbf84777ff2b2bd6\",\"/knowledge-medium/pr-preview/pr-1985/src/data/childrenView.js\":\"10a04c1036f3662e\",\"/knowledge-medium/pr-preview/pr-1985/src/data/clientContext.js\":\"9de5c4258f51c2b5\",\"/knowledge-medium/pr-preview/pr-1985/src/data/dbFileSiblings.js\":\"47ad7527dfc5cf8e\",\"/knowledge-medium/pr-preview/pr-1985/src/data/definitionSeeds.js\":\"9ab970b9191246e3\",\"/knowledge-medium/pr-preview/pr-1985/src/data/derivedIds.js\":\"8c2abbebed900f4d\",\"/knowledge-medium/pr-preview/pr-1985/src/data/drawnSubtree.js\":\"ff73f25e33978586\",\"/knowledge-medium/pr-preview/pr-1985/src/data/facetBridge.js\":\"3ada73de65215332\",\"/knowledge-medium/pr-preview/pr-1985/src/data/facets.js\":\"fd8a486ab53c9de9\",\"/knowledge-medium/pr-preview/pr-1985/src/data/globalState.js\":\"46793e59b76a0c7e\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/aliasClaimRederiveProcessor.js\":\"8a062248fa3d4d39\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/ancestorBatch.js\":\"fd9613ef030acb14\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/blockTypeTypeifyProcessor.js\":\"515db2add35f82f2\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/clientSchema.js\":\"00582212ba65f3e6\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/commitPipeline.js\":\"1ac74dbe785abe5a\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/devAssertions.js\":\"75e47090e8e263f9\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/firstSync.js\":\"204e8533d18e2964\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/freshInitialLoad.js\":\"ddfcc62cfbeef9f9\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/graphBackfillClaim.js\":\"c4c9fa8394ef5cfd\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/handleStore.js\":\"9bcadc4d4fe1bbed\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/idleMarkerJobs.js\":\"8802d607fb38de2d\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/initialDownload.js\":\"b6081384f915545c\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/initializeClientDatabase.js\":\"c347560c7d172fe1\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/jsonCanonical.js\":\"0e34bd03964f5af2\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/kernelInvalidation.js\":\"bec9db2f40d4f8e9\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/kernelProcessors.js\":\"c9a948db9844c005\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/kernelQueries.js\":\"1c30b0ab8af125d6\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/mergeTypeMembershipProcessor.js\":\"b7659bc764d10ea5\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/normalizeReferencesProcessor.js\":\"b41b50b8ed35ae52\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/poolInstrumentation.js\":\"ab272a48c730a1ab\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/processorRunner.js\":\"28cbd95db076dd6a\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/propertyCellBackfill.js\":\"f03204f72cbe150a\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/propertyChildMint.js\":\"8603769da3c28b8b\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/propertyChildrenProcessor.js\":\"e9360487704125bc\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/propertyDefinitionChangeProcessor.js\":\"0547218985eafbb5\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/propertyDefinitionSynthesis.js\":\"dca0597cc6499ab0\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/propertyKeyScan.js\":\"5c9067be02ee759a\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/propertySchemaResolution.js\":\"74586148b7c4a24d\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/propertyValueEdits.js\":\"a7ebaf41b8aad7a9\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/raiseProtocol.js\":\"fe7b8b068c603a88\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/readBatch.js\":\"67fbc84d98a3af2d\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/readerCatchUp.js\":\"aca7cfb82701cfcb\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/refProjection.js\":\"c3a9372ee4f1196b\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/referenceTargetLookups.js\":\"a299bc6b484483eb\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/referenceTargetProcessor.js\":\"eed6ba3157005a58\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/replayMerge.js\":\"b120def76c3bf7ce\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/sqlBinds.js\":\"c2da664adf97f820\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"c66c2eb5251c976b\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/syncObserver/arrivalProcessors.js\":\"2e8aa8d3b85396f7\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/syncObserver/invalidate.js\":\"4b805b13476c336c\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/syncObserver/materialize.js\":\"ac1e5fa622bdee69\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/syncObserver/observer.js\":\"fb57a89d35f429a6\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/syncObserver/reconcile.js\":\"d8f177a8e2308e51\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/timingMetrics.js\":\"b6c1a38520849040\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/treeQueries.js\":\"988400c774651d46\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/txEngine.js\":\"5e5a043e79baa1d0\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/txSnapshots.js\":\"d2e6cd8aab9b6244\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/typedBlockQuery.js\":\"66200f4ce3013cc2\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/undoManager.js\":\"e2f144ad27c9d7af\",\"/knowledge-medium/pr-preview/pr-1985/src/data/invalidation.js\":\"9bd052b1b11ca730\",\"/knowledge-medium/pr-preview/pr-1985/src/data/kernelDataExtension.js\":\"fddb7fe3103b135d\",\"/knowledge-medium/pr-preview/pr-1985/src/data/kernelPage.js\":\"2a9f7b6605fcd978\",\"/knowledge-medium/pr-preview/pr-1985/src/data/kernelValuePresetCores.js\":\"ffa0bf2ab8aa2b02\",\"/knowledge-medium/pr-preview/pr-1985/src/data/localDbCorruptionSignal.js\":\"b59b6350924e6b06\",\"/knowledge-medium/pr-preview/pr-1985/src/data/localDbStorage.js\":\"13d1ab8ef3febd42\",\"/knowledge-medium/pr-preview/pr-1985/src/data/localDbVfs.js\":\"ec3e797a37af4612\",\"/knowledge-medium/pr-preview/pr-1985/src/data/localSchema.js\":\"7a6274e4d6dd5c3a\",\"/knowledge-medium/pr-preview/pr-1985/src/data/maintenance.js\":\"9170b7245038d91c\",\"/knowledge-medium/pr-preview/pr-1985/src/data/mergeProperties.js\":\"006fbb9e8d82d17a\",\"/knowledge-medium/pr-preview/pr-1985/src/data/metricsConsoleHook.js\":\"9ba059be7b62430b\",\"/knowledge-medium/pr-preview/pr-1985/src/data/migrationsPage.js\":\"87d7899585f98ee9\",\"/knowledge-medium/pr-preview/pr-1985/src/data/mutators.js\":\"fd46271aa57b2cf6\",\"/knowledge-medium/pr-preview/pr-1985/src/data/orderKey.js\":\"afd8e523add97cae\",\"/knowledge-medium/pr-preview/pr-1985/src/data/orderKeyPlacement.js\":\"e28652d78a9f7c63\",\"/knowledge-medium/pr-preview/pr-1985/src/data/outlineSurface.js\":\"553577e57280dd25\",\"/knowledge-medium/pr-preview/pr-1985/src/data/pendingEditorContent.js\":\"9bcce324ec1d3582\",\"/knowledge-medium/pr-preview/pr-1985/src/data/pendingUploadsSql.js\":\"810160c83d2b4489\",\"/knowledge-medium/pr-preview/pr-1985/src/data/pluginStateExtensions.js\":\"1c6f66b96125508f\",\"/knowledge-medium/pr-preview/pr-1985/src/data/powerSyncLogger.js\":\"4fe5441332257970\",\"/knowledge-medium/pr-preview/pr-1985/src/data/projectorRuntime.js\":\"b69ef75808dd8850\",\"/knowledge-medium/pr-preview/pr-1985/src/data/properties.js\":\"9ae4def8a49977f5\",\"/knowledge-medium/pr-preview/pr-1985/src/data/propertiesPage.js\":\"bc47fdf929897135\",\"/knowledge-medium/pr-preview/pr-1985/src/data/propertyChildren.js\":\"1da8e6310cf5a883\",\"/knowledge-medium/pr-preview/pr-1985/src/data/propertyDefinitionFanout.js\":\"7c20a8d502f0ada0\",\"/knowledge-medium/pr-preview/pr-1985/src/data/propertyDefinitionMetadata.js\":\"7aaa9ba6fdab525f\",\"/knowledge-medium/pr-preview/pr-1985/src/data/propertyDefinitionRegistry.js\":\"d092d27479fbd772\",\"/knowledge-medium/pr-preview/pr-1985/src/data/propertyDisplayMode.js\":\"80021ae7ca07a43f\",\"/knowledge-medium/pr-preview/pr-1985/src/data/propertyRowCreation.js\":\"6a432a06706bd729\",\"/knowledge-medium/pr-preview/pr-1985/src/data/propertySchemaCreation.js\":\"f42c9e1d1e934b28\",\"/knowledge-medium/pr-preview/pr-1985/src/data/propertySeeds.js\":\"001747156fca38d2\",\"/knowledge-medium/pr-preview/pr-1985/src/data/recentsPage.js\":\"a7398ed0ce6a7ddb\",\"/knowledge-medium/pr-preview/pr-1985/src/data/refTargetComparableProperty.js\":\"148b90f779a1b500\",\"/knowledge-medium/pr-preview/pr-1985/src/data/referenceBlock.js\":\"35ec3ead50311d88\",\"/knowledge-medium/pr-preview/pr-1985/src/data/rejectedUploads.js\":\"2402e8070d161f2a\",\"/knowledge-medium/pr-preview/pr-1985/src/data/releasePowerSyncConnection.js\":\"7716e84bb204b818\",\"/knowledge-medium/pr-preview/pr-1985/src/data/repo.js\":\"7cc7f3c3516f98a1\",\"/knowledge-medium/pr-preview/pr-1985/src/data/repoProvider.js\":\"4a5328a22100962f\",\"/knowledge-medium/pr-preview/pr-1985/src/data/rowProperty.js\":\"3415e98f26f19d01\",\"/knowledge-medium/pr-preview/pr-1985/src/data/searchFilter.js\":\"e13322629574942a\",\"/knowledge-medium/pr-preview/pr-1985/src/data/seedIdentityLedger.js\":\"e39969f01935e44a\",\"/knowledge-medium/pr-preview/pr-1985/src/data/stateBlocks.js\":\"deaffd69f860da29\",\"/knowledge-medium/pr-preview/pr-1985/src/data/structuralEditPolicy.js\":\"554a10617275780a\",\"/knowledge-medium/pr-preview/pr-1985/src/data/structuralInsert.js\":\"ba4525440c7450d8\",\"/knowledge-medium/pr-preview/pr-1985/src/data/subtreeDelete.js\":\"d1b4e5fff5f628f2\",\"/knowledge-medium/pr-preview/pr-1985/src/data/syncStreamLock.js\":\"f3da6227a615e39a\",\"/knowledge-medium/pr-preview/pr-1985/src/data/syncedTableSqlRecognizer.js\":\"13a3fb00deaa9400\",\"/knowledge-medium/pr-preview/pr-1985/src/data/syncedTableWriteGuard.js\":\"ec19abae24b758df\",\"/knowledge-medium/pr-preview/pr-1985/src/data/targets.js\":\"6c79bfb0a3022138\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typeColors.js\":\"f6adc9d891ecea5b\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typeDefinitionMetadata.js\":\"a30774323068bdb6\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typeDefinitionRegistry.js\":\"11818def3ef378f8\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typeExtraction.js\":\"1357e44656fb9eb8\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typeInitialValues.js\":\"1f870b590eff36c7\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typePropertyGroups.js\":\"a3598d93bb40400d\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typeSeeds.js\":\"b6ac9e9c0e28171a\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typeTagger.js\":\"dd8c186409677fbd\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typedRecords.js\":\"922917b60abd04ce\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typesPage.js\":\"14bf05ee2f636592\",\"/knowledge-medium/pr-preview/pr-1985/src/data/userPrefs.js\":\"abd5fd93ff31f35d\",\"/knowledge-medium/pr-preview/pr-1985/src/data/userSchemasService.js\":\"5a54cfbdb7ee6829\",\"/knowledge-medium/pr-preview/pr-1985/src/data/userTypesService.js\":\"cd48cd3be4b9de43\",\"/knowledge-medium/pr-preview/pr-1985/src/data/valuePresetRegistry.js\":\"e8c00e3508126ae3\",\"/knowledge-medium/pr-preview/pr-1985/src/data/visibleChildren.js\":\"cc447a7f67842880\",\"/knowledge-medium/pr-preview/pr-1985/src/data/workspaceConversion.js\":\"6e87b6d7e17b8cec\",\"/knowledge-medium/pr-preview/pr-1985/src/data/workspaceFirstSync.js\":\"6fb647748cb1c0d1\",\"/knowledge-medium/pr-preview/pr-1985/src/data/workspaceIdNamespace.js\":\"59367e2b0f50a820\",\"/knowledge-medium/pr-preview/pr-1985/src/data/workspaceSchema.js\":\"0c5e9709da04c456\",\"/knowledge-medium/pr-preview/pr-1985/src/data/workspaces.js\":\"4054031fa16e4602\",\"/knowledge-medium/pr-preview/pr-1985/src/data/writeAheadLog.js\":\"3650fd31ec520f62\",\"/knowledge-medium/pr-preview/pr-1985/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/BlockPasteShellDecorator.js\":\"ae3fffe98ec093fe\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/atTrigger.js\":\"56c81540f8e93e69\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/autocomplete.js\":\"41ca760b407a12c0\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/codeMirrorExtensions.js\":\"30d8cea46e4eff3a\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/contentFlush.js\":\"20e6e4506e53433a\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/defaultInteractions.js\":\"b7deaa144f73184b\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/editSettleSignal.js\":\"4f6c13123e816dda\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/insertImage.js\":\"db126c557b6805e4\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/referenceCompletionRange.js\":\"67eda406dcb4db42\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/referenceTargetTypes.js\":\"5d752f59b5df718e\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/syntaxContext.js\":\"6f968465a68fa9d2\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/triggerMatch.js\":\"8691400ad6ee8855\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/AppRuntimeProvider.js\":\"e9f05d97e410ab10\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/BlockFocusShellDecorator.js\":\"c44b68046beee20c\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/ExtensionRenderBoundary.js\":\"b01b4b4c7d03e00a\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/PanelContentRecovery.js\":\"34f1d349ad4e8d62\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/apiCatalog.js\":\"2c3d697406c8466f\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/appRuntimeController.js\":\"3fd7ed244197e317\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/approveExtensionHere.js\":\"3ca0666f6c29a963\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/armedCutAppMount.js\":\"837eef37c84177fb\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/batchableKeyedStore.js\":\"78c32d609c73481e\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/blockInteraction.js\":\"4532d69f2f66afd3\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/blockSelectionAction.js\":\"653ae86b77511530\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/buildApprovalRecord.js\":\"6e5e2d19c8c67254\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/compileExtensionModule.js\":\"d1e0b0f4e5d3f0f4\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/compiledModuleCache.js\":\"e61c71b1a2b5b842\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/confirmExtensionApproval.js\":\"e77b5e3a6c0af858\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/continuousGestures.js\":\"44419ce831d612df\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/core.js\":\"f40b20cd0e2d48d6\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/defaultRenderers.js\":\"2f6a72dbf1a537ec\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/definitionFanoutAppMount.js\":\"7472d8ad21af7be0\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/dialogAppMount.js\":\"cc503f5b9f43da6d\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/dynamicExtensionSeeds.js\":\"122b63fafc8421bb\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/dynamicExtensions.js\":\"bb1602f1929ca6cd\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/exampleExtensions.js\":\"e15257c41ff0b7b4\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/extensionApprovalStatus.js\":\"6d569a01be739bb6\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/extensionImportPolicy.js\":\"818e6d84915b604f\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/extensionLoadErrorToast.js\":\"e0c3859dc411b252\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/extensionLoadErrors.js\":\"fc22365785889a27\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/extensionLookup.js\":\"1e69f9dfda221f91\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/extensionToggles.js\":\"a486e0daf4366271\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/extensionUtilitiesCss.js\":\"e967ce79ec1214f2\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/kernelPageDeletionGuard.js\":\"1d648945ee2a2468\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/liveRuntime.js\":\"d0e551bcd07ca931\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/normalizeExtensionSource.js\":\"50714e07529193b1\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/openExtensionsSettings.js\":\"3e575563cd9c43fb\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/overridesCache.js\":\"94872bf133fc4387\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/pluginIds.js\":\"f6bf749b3722cb9b\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/processorRejectionToast.js\":\"ae2d6594e93f6d79\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/runtimeActions.js\":\"fba9053a6be84f06\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/runtimeContext.js\":\"757dc6f2488122ad\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/staticAppExtensions.js\":\"b0e18850cda70489\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/staticDataExtensions.js\":\"992fb7876ee5a524\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/toastAppMount.js\":\"1e93b01ae1039a02\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/transpileExtension.js\":\"04de95c800ac1f86\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/useOverrides.js\":\"f65bda0420b1c3fd\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/useShortcutSurfaceActivations.js\":\"912052fe594ec7e8\",\"/knowledge-medium/pr-preview/pr-1985/src/facets/discoverToggleTree.js\":\"41d5e3f521956006\",\"/knowledge-medium/pr-preview/pr-1985/src/facets/facet.js\":\"2b58bbb1b2c5a479\",\"/knowledge-medium/pr-preview/pr-1985/src/facets/resolveAppRuntime.js\":\"7a0472a592b41bea\",\"/knowledge-medium/pr-preview/pr-1985/src/facets/runtimeEvents.js\":\"acff10113ee294f4\",\"/knowledge-medium/pr-preview/pr-1985/src/facets/togglable.js\":\"694245807bb713c5\",\"/knowledge-medium/pr-preview/pr-1985/src/facets/variantFacet.js\":\"442d64a6a58accb4\",\"/knowledge-medium/pr-preview/pr-1985/src/facets/verbFacet.js\":\"34921f5889613dad\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/block.js\":\"65dd06017fae1f71\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/focusedChild.js\":\"924ab862b2f07024\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/propertySchemas.js\":\"33c1c0c50a98ea64\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/typeRegistry.js\":\"cc304fb94b02559b\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useAncestorCrumbs.js\":\"751a09faf925ea26\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useAutocompleteListbox.js\":\"88a4c7b7a6d50838\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useDebouncedSearch.js\":\"14326c785d7c7519\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useDebouncedValue.js\":\"1e4e486d89449621\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useFacetValue.js\":\"968d376113104020\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useIsFocalRender.js\":\"9b5b7655c1908409\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useIsReadOnly.js\":\"0fc60b61b6069886\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useMaterializeBacklog.js\":\"6f359f3fa7eec0ae\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useMinuteClock.js\":\"579e1fbb112849d6\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/usePanelLayoutProjection.js\":\"dd80bce831871e18\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/usePendingInvitations.js\":\"6fed7757c42674b5\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useRendererRegistry.js\":\"8b3df567903b4e08\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useRetainedFieldRows.js\":\"e4273b1ba2b2284f\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useWorkspaces.js\":\"86ed8e666fca9060\",\"/knowledge-medium/pr-preview/pr-1985/src/lib/utils.js\":\"4c90abc2807166af\",\"/knowledge-medium/pr-preview/pr-1985/src/main.js\":\"40baed6947585bf5\",\"/knowledge-medium/pr-preview/pr-1985/src/markdown/MarkdownImage.js\":\"3a57d35b02f0dc91\",\"/knowledge-medium/pr-preview/pr-1985/src/markdown/blockSeparators.js\":\"00d7f51fe232a73a\",\"/knowledge-medium/pr-preview/pr-1985/src/markdown/context.js\":\"3fb899d6f8a8b935\",\"/knowledge-medium/pr-preview/pr-1985/src/markdown/defaultMarkdownExtension.js\":\"94cb62fa5cfdaedb\",\"/knowledge-medium/pr-preview/pr-1985/src/markdown/extensions.js\":\"8fecdf77b09a78e9\",\"/knowledge-medium/pr-preview/pr-1985/src/markdown/renderMarkdownHtml.js\":\"066627e8755a483d\",\"/knowledge-medium/pr-preview/pr-1985/src/minimal-editor.js\":\"8cfcd6016726f313\",\"/knowledge-medium/pr-preview/pr-1985/src/paste/armedCut.js\":\"684d0cd0df3202ff\",\"/knowledge-medium/pr-preview/pr-1985/src/paste/captureMediaVerb.js\":\"450c3764aa266fd9\",\"/knowledge-medium/pr-preview/pr-1985/src/paste/clipboard.js\":\"8496cb5a0de7caab\",\"/knowledge-medium/pr-preview/pr-1985/src/paste/decision.js\":\"df838591c492d2f5\",\"/knowledge-medium/pr-preview/pr-1985/src/paste/operations.js\":\"b455b1fb7173b976\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/account-header/AccountHeaderItem.js\":\"fb728649666571fc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/account-header/index.js\":\"c8a3f57e85cce48a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"c2f7644add5e7208\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/askAgent.js\":\"6b8cc5ddf4e1f545\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/askedStore.js\":\"4c4071feae51cda5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"a48a6c1bf2d14cba\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/chipState.js\":\"4abe9f27dd5c9778\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/dataExtension.js\":\"9fefac271f3cd2f3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/index.js\":\"826bd107508daa80\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"54e3a9b17977220c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/retryAgent.js\":\"017b26884728e59d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/schema.js\":\"d830f49841eb1e25\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/AgentTokensDialog.js\":\"adb69a9a4f2200dd\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/BridgePairingDialog.js\":\"7742d552ff8571b5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/addMedia.js\":\"62d42e4a6f8a8550\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/backlinks.js\":\"56d147b29686a5e0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/block.js\":\"dfa8437410dae081\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/context.js\":\"11b9938c4fab7197\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/displayIds.js\":\"24da61948b1365e8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/index.js\":\"8a6e3f99d449fdeb\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/outline.js\":\"07ef309e215efa4f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/properties.js\":\"1bbc8de543e533ff\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/refs.js\":\"1f22d8df71de73ce\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"609935bf1b1c293c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/search.js\":\"6f4e386eac7a3bc9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/shared.js\":\"94d494cc613e10d2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"2056f6b5a03712ea\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/text.js\":\"2c2bc389f27789cb\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentWrites.js\":\"a4e999f9936873ed\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/authoringCatalog.js\":\"e8b9d9f33086826c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/blockRefTargets.js\":\"d3b703a23f936eb5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/bridge.js\":\"bd461cfafc8b40d0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/bridgeLoop.js\":\"ca9d1a1616dbaf15\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/changeHistory.js\":\"34837b4835698989\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/commands.js\":\"a8f2058160bb3ac6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/commentsCommands.js\":\"e6ee33ecfb2ff33c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/dataExtension.js\":\"d51178748eb20216\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/dataModelGuide.js\":\"9cad3abb8ebea1db\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/dayPropertyInputs.js\":\"390f70eb9cb616f4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/describeRuntime.js\":\"4ab2f546c3bfb43d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/extensionLint.js\":\"11127304be638a9d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/grainAudit.js\":\"45182d517006c456\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/healthCommand.js\":\"2ae93992b2aaeba2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/index.js\":\"9d36c9ab07e50067\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/presetIdentity.js\":\"4d75141be73b1f58\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"ccc3ad91d2948318\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/readMedia.js\":\"b7acbb1b1633ec56\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/schema.js\":\"86dab3e2b33c1087\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/serialization.js\":\"93a5c58703512423\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/targets.js\":\"b0c3d57eb0c56d62\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/tokens.js\":\"9565875e97aceaca\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/watchEvents.js\":\"10961462013bdcf9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/workspaceGuard.js\":\"ee134ba01f1bd337\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/writeCommands.js\":\"7be7cd29c60d8f2d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/alias/AliasCollisionToast.js\":\"890279e706912ec9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/alias/DuplicateNameBanner.js\":\"f1181a69916e4892\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/alias/collisionMerge.js\":\"398bc30d6d654d90\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/alias/dataExtension.js\":\"6984c310446218bb\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/alias/index.js\":\"0a87c5a841a9200a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/alias/mergeCollisionAction.js\":\"5c22278c89db878b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/alias/pageStyling.js\":\"90425d6d182b7c4b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/alias/rejectionToast.js\":\"181f3789c80e70b8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/alias/syncProcessor.js\":\"c05b53e8e28ee21d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/actions.js\":\"ce8c4817e77a3baa\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/addComment.js\":\"5f5bdcd09af83398\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/anchor.js\":\"026da1421df177a7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/anchorState.js\":\"e5e6bb0a65a5395a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/commentCard.js\":\"fb398a149893dc36\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/commentLinks.js\":\"e7084f84b74b8fe8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/commentMoveActions.js\":\"50f7299731bb2193\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/commentTargetPicker.js\":\"9c405a1af813b9a0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/confirmThreadDeletion.js\":\"d0b696951ae2fcb7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/container.js\":\"83b8b61df068489f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/dataExtension.js\":\"1c82a0fecded4787\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/deleteComment.js\":\"96f6576b9f572fdc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/highlights.js\":\"2d59bbb320c76c67\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/index.js\":\"19a8af8e9c0711b4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/linkedCommentsPill.js\":\"8c3fb38df303851a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/margin.js\":\"23a5bc58208e609c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/marginAnchorLinks.js\":\"f6d86e1cc4052782\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/marginSchema.js\":\"e8b64f8ed56e80c7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/newComment.js\":\"99bbf780beae2560\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/placement.js\":\"a31208809aae44b3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/queries.js\":\"9a3a647be0b8bd05\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/quotePosition.js\":\"78c8f997d771ec57\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/quotedIn.js\":\"226c17a64969d9aa\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/quotedRange.js\":\"0df40bbd553084f5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/rangeRefs.js\":\"e9a4b7daf5f29570\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/readHighlights.js\":\"fcdbf038d3ea309c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/readSelection.js\":\"5b1829d593f61dce\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/readSelectionUi.js\":\"da2f55dd1f760a57\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/reanchor.js\":\"d998aa39e47ff528\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/schema.js\":\"15c5c3641b577c2e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/scope.js\":\"c48f68b71aaaefa0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/scopeThreads.js\":\"a5f1562edee0ae9b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/splitRetarget.js\":\"ca58e3b1acb685a0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/suggestionCard.js\":\"774f8d215dbb5fcd\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/suggestions.js\":\"0fb20356589fb18c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/summaries.js\":\"611f14a978a1b012\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/summaryBatch.js\":\"201bd010064f434b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/surface.js\":\"aa40fdbdae7e214b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/threadNavigation.js\":\"ace19a5815f6b30f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/threads.js\":\"dbf444dc14124f60\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/ui.js\":\"f32953d62a2afa57\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/uiStore.js\":\"cd0986e6eeffc644\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/app-intents/appIntents.js\":\"20d8781a422b133c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/app-intents/confirmSharedContent.js\":\"a8d4d76f3e6e9559\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/app-intents/index.js\":\"b105f83af649f84f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/app-update-prompt/index.js\":\"83edf6a935f77660\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/app-update-prompt/status.js\":\"b56482f7baa0aaf3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"49a992e3143cffc5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/MediaBlockRenderer.js\":\"4db55d9b4e899e9c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/MediaDownLaneReplicator.js\":\"b1b14048757a469a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/MediaUploadReconciler.js\":\"5d02069bebaadcfc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/assetDownLane.js\":\"3484d016c84cad0a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/assetResolver.js\":\"e2aa676558f95f5d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/assetUpload.js\":\"a3915e7ab62da69a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/attachmentCleanerIO.js\":\"f725fef0c2b2a08c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/audit/supabaseAuditIO.js\":\"46a819a61fb3b039\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/blobStore.js\":\"d4253f4b0b315d87\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/browserMedia.js\":\"8618ead5a5282780\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/byteStore.js\":\"a3eaa8a2d392cc5a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/cleanerIO.js\":\"20bfae2e256b7cd2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/cleanupAttachments.js\":\"43605981205fcd42\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/dataExtension.js\":\"3ab9b64c8918c8dc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/downLane.js\":\"91eb86c2893ba7a3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/index.js\":\"be1bc0430f8f2a0c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/insertImageContribution.js\":\"b0c08c0062de569a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/laneArming.js\":\"a60195cf3c202f2d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/laneLock.js\":\"ee5b3e8f32b611b3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/mediaBlock.js\":\"b982891e7105a5ad\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/mediaCapture.js\":\"52735b3f073bcebe\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/mediaLanes.js\":\"65a73088fe0cb5d7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/mediaViewers.js\":\"668d3b5765329830\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/mediaViewersFacet.js\":\"92450b53a3e0964a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/pasteCapture.js\":\"f8ea684d2e21fbf0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/resolver.js\":\"6b8f90c35e805d54\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/retryUploadsAction.js\":\"5d7fabdbd1c7cee4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/storagePaths.js\":\"23ed2577dc509d34\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/uploadDrain.js\":\"6b3738e278917772\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/uploadLaneStatus.js\":\"ad0eaa4502e9d95e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/uploadReconcile.js\":\"7a78f44ce1da408e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/uploadRecovery.js\":\"0b4a207bf1cfa5a2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/uploadStore.js\":\"63c4550ee32f79c4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/useAssetObjectUrl.js\":\"3465ae7039884721\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"bf4eba788a4eafef\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks-view/BacklinksViewSection.js\":\"05cfad688c41b355\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks-view/facet.js\":\"91d6740563d7db68\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks-view/index.js\":\"b56ef9eba9c36f11\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks-view/prop.js\":\"35e28dc16fe8b760\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/BacklinkFilters.js\":\"ec0739f653316133\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"af558b1683fa1349\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/BlockEntry.js\":\"54a8ed0896702e88\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/LinkedReferences.js\":\"d7f533bb4aa98b3a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"b3a5f63361ed13b7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/dailyNoteDefaults.js\":\"582a3d9a747c4787\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/dataExtension.js\":\"1a3cfe8e2a81df44\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/edgeExclusions.js\":\"07836691ed233952\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/filterProperty.js\":\"7e53af07600f5098\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/index.js\":\"2742defc5c35f59d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"faaedeb0ad356315\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/inline-counts/applies.js\":\"4cfb5bd9f1404407\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/inline-counts/countQuery.js\":\"fad4faf5dcfe8ad7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/inline-counts/expansionStore.js\":\"82d95df6b4d42341\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/inline-counts/index.js\":\"8edbf090cfced4c9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"9aed08994c9dd018\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/presentationInvalidation.js\":\"b3f34f9ff3fa84b5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/propertyEditorOverride.js\":\"1fbd325833274b16\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/propertyFilter.js\":\"fe0bdecfb241ee5a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/query.js\":\"659bc43b394c2a38\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/resolveFilter.js\":\"7de36dd4e26540cf\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/sourceBatch.js\":\"52b922c00127cef5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/sources.js\":\"647b13667b8da6ce\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/useBacklinks.js\":\"2a87fac2d8f84516\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"a8ca4109f0ed386e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/birthday/BirthdayCelebration.js\":\"cc5674f3397a7ce1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/birthday/BirthdayOverlay.js\":\"a2afbce64bc6c26c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/birthday/gate.js\":\"23339d4871dae9dd\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/birthday/index.js\":\"91356636146fa57e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/birthday/wolfTheme.js\":\"2be49bc50efabc2e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-drag/BlockDragLayer.js\":\"cca7301e02934672\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-drag/dragController.js\":\"35ac7c1fe79c98af\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-drag/dropTarget.js\":\"404ca5620e766451\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-drag/index.js\":\"d43325cc681f7518\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-drag/projection.js\":\"ecb6afc2c52a4ffe\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-info/BlockMetaCard.js\":\"2bda7ab0883ba72e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-info/index.js\":\"c3be471828823dae\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-tagging/AddTagDialog.js\":\"8c7487c110500af2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"5917bc3a1c9d3644\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-tagging/TagNameIssueHint.js\":\"ed433e6934ea0354\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-tagging/addTagAction.js\":\"59cf9667832b31d5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-tagging/appendTag.js\":\"0014dbca4f25c52b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-tagging/config.js\":\"83b1338babaf0005\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-tagging/dataExtension.js\":\"3af86311d8c13192\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-tagging/index.js\":\"1f15c6ea14c10e68\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-tagging/propertyEditorOverride.js\":\"5778d6a5a32993fb\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/breadcrumbs/BreadcrumbList.js\":\"c6de2c23f58f60b1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"da75e51cad0b572d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/breadcrumbs/Breadcrumbs.js\":\"56cf427c2730be40\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"459a0892033c84d8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"339cd009297c3549\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/breadcrumbs/index.js\":\"832941f7914272ff\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"6d7b6cf3f1c979c5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/CharacterCountItem.js\":\"9d458d0c0db04efc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/ProfilePropertyEditor.js\":\"090ac3a3a51590d9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/actions.js\":\"f9dbfe3a4743e93a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/blockType.js\":\"e9aa99a727baa38e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/charCount.js\":\"0e8efa4060fec86a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/dataExtension.js\":\"8b873abac11f3350\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/index.js\":\"64b24b75b98e1250\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/profiles.js\":\"07095f0cfacdc46d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/properties.js\":\"885de5c98ca43f09\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/subtree.js\":\"92581e7a0e50a0ea\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/textCounts.js\":\"6b0135fb7dc42416\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/colemak-keybindings/index.js\":\"09c26a716835501e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/command-palette/CommandPalette.js\":\"5485d6fbb719e472\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/command-palette/HeaderItem.js\":\"b517ca9b6af1fe1a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/command-palette/context.js\":\"ebe3109ee869528c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/command-palette/index.js\":\"ae88bb4ad0299e8b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/command-palette/selection.js\":\"34a0e567e1aecb5a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/command-palette/toggleStore.js\":\"357227b99008a413\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/command-palette/useCommandPaletteActions.js\":\"9b04fd1bc1b6b876\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/ContributorBadges.js\":\"38e9af9e061b6018\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/ProfilePicture.js\":\"f9e6e704ead27699\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/author.js\":\"74c50b69860440c7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/codeMirrorExtensions.js\":\"4397ac1df36d2e9a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/dataExtension.js\":\"e167da3136c568ab\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/index.js\":\"b8048ac082cd4462\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/mentionAutocomplete.js\":\"c5d469e8d0d0b6b1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/processor.js\":\"0ac5d504ad10327d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/profiles.js\":\"45f3101592aa4523\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/queries.js\":\"85a699d78eb2320e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/schema.js\":\"a661dfc5c08a4f5c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/useCommentAuthor.js\":\"9efede782f99e12f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"f86ab4217601f57b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/cursor-follows-scroll/followOrigin.js\":\"0331f72adb931406\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/cursor-follows-scroll/index.js\":\"c8f0cbd5c8b66bf3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"3fe77dc6ad392078\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"3334cef6d15dfe96\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/CalendarGrid.js\":\"86595dcaf97df96c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/DailyNotePicker.js\":\"59d73f56ba31f140\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"e1f6a87ab2fa3395\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/DateNavDecorator.js\":\"3865b56fc74c2ac3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/DateScrubOverlay.js\":\"55f34bb5834753b8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/DayPropertyControl.js\":\"8aefb2b44cb8988e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/DayValueReferenceControl.js\":\"7572928f28db6f39\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/HeaderItem.js\":\"93f005d129857d94\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/ReschedulePicker.js\":\"3ee95b170cf80c2f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/SpreadDatesDialog.js\":\"b0f519a1eb189999\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/actions.js\":\"e1236b9ddde944fb\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/blockDateAdapter.js\":\"ff66570b148c4d01\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/calendar.js\":\"29968c2c1d4be896\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/dailyNotes.js\":\"2d2a348cec3fa22a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/dataExtension.js\":\"fad0ef740299c5d4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/dateScrubActions.js\":\"313b5e524300326f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/dateScrubGesture.js\":\"e0f2f62aa1fe12aa\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/dateScrubGestureActions.js\":\"aa8808b0ed55cd87\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/dateScrubRecognizer.js\":\"2972d320fa629bcd\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/dayProperty.js\":\"0816f9c8e851c547\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"812c6d1e21acfcea\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/deletionGuard.js\":\"b6015f0575c7c8ea\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/dueQuery.js\":\"f512650b96028347\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/index.js\":\"ec556cb3b991c51a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/landing.js\":\"449c023d587d8a5f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/localSchema.js\":\"19ebdd8e0fbffee0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/referenceDateAdapter.js\":\"a64d260161135369\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/rescheduleAction.js\":\"0d1c5f55323fe991\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/schema.js\":\"e3c644b14c223262\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/spreadBlockDates.js\":\"0f0d3482af246f3d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/spreadDatesAction.js\":\"0b3929e6ca4134a2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/today.js\":\"c20d5d56abbac87a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"59679f6e3b918737\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"42a5c6208e5b937d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/audit.js\":\"b31019ed844214e1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/auditAction.js\":\"5696af74a35467d9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/auditRanges.js\":\"be768ace611ec17a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/diagnosticsSource.js\":\"e10d0381f06acb1a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/divergenceScan.js\":\"be97add74ec9fc86\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/index.js\":\"963efc5f08433a79\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/propertyChildrenChecks.js\":\"47d216a2611a1716\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/referencesMirror.js\":\"288fc7e2f8dc0e58\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/rowJson.js\":\"504c3d803f329a7d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/schedule.js\":\"9ef4b8ed336ed132\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/store.js\":\"052dedcb23d8b1ec\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-maintenance/action.js\":\"ee69ed44999d9286\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-maintenance/index.js\":\"fa6ea156bf50e3b5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-maintenance/plugin.js\":\"f115cfc9ab9b2115\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"cec64bbf25948ba4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/actions.js\":\"8695fe235f902d0e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/changeMarker.js\":\"2b12c5053560680f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/diagnostics.js\":\"bc50fa9a0b1c2e8e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/fileSystemAccess.js\":\"cef72dc0c992a8c7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/filenames.js\":\"1cf87ec086318511\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/index.js\":\"ab2e290f9f7fda66\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/mirror.js\":\"29b38ee9f913f669\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/runLock.js\":\"9e0c5fbd57ef335b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/runtimeHealth.js\":\"292f6588482d5f17\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/schedule.js\":\"8f55546543584951\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/store.js\":\"3d514235c02c9b9c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/default-themes/index.js\":\"85449dcfd887d8ac\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/default-themes/themes.js\":\"4f927ab028c418e3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/diagnostics/facet.js\":\"e1d8d82c9031c74e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/diagnostics/useDiagnostics.js\":\"f3fe44ce79b26d5a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extension-prompts/dismissals.js\":\"2a708f729a5a4296\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extension-prompts/index.js\":\"4bb09bf7f419eb1d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extension-prompts/status.js\":\"7fe262ea7d07e63f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extension-prompts/store.js\":\"b4410501654448be\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"611d333f2f19c5ba\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extensions-settings/ExtensionsSettings.js\":\"7a20a598cd1d1530\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extensions-settings/actions.js\":\"afdd075146ca06ee\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extensions-settings/config.js\":\"dd132ae694f9d62c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extensions-settings/dataExtension.js\":\"a105897800632923\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extensions-settings/effect.js\":\"2c69fc38eca1f8d4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extensions-settings/index.js\":\"fa7675b583c5cedd\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extensions-settings/propertyEditorOverride.js\":\"773e280fec812bc8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extensions-settings/useToggleTree.js\":\"5e132d35704e1851\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extract-type/ExtractTypeDialog.js\":\"d7fc51106e743169\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"b8bd6b0c26b65b6f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extract-type/PropertyShapePicker.js\":\"f082dc2670f765fa\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extract-type/action.js\":\"f57a55fda7b02c78\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extract-type/index.js\":\"fd412962ee33e140\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/find-replace/FindReplaceDialog.js\":\"8af5ca06d1243f44\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/find-replace/HeaderItem.js\":\"fa4852309530e396\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/find-replace/dataExtension.js\":\"7395bbf4306e6bbe\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/find-replace/index.js\":\"f094a25ccbc5a2ff\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/find-replace/search.js\":\"3788bf1347fc29a1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/find-replace/toggleStore.js\":\"21daeead0eb9cfb9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/LocationPropertyEditor.js\":\"b811b831f1c0823d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/MapView.js\":\"53dff832ed35d670\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/blockTypes.js\":\"00d06631ab8fefca\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/codeMirrorExtensions.js\":\"f99a4272c0fe7e81\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/createOrFindPlace.js\":\"6ffff9bd378a5664\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/currentLocation.js\":\"ca5fdf385aa2e5d8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/dataExtension.js\":\"109a0dc4d2d59f56\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/geoContentDecorator.js\":\"e509708f9418c645\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/googlePlacesClient.js\":\"e1e0859cea7d6830\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/index.js\":\"fcc23c4f27af82c7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/locationsPage.js\":\"5105081feb8663f6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/mapViewport.js\":\"644be71fd359ba60\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/pickCurrentLocation.js\":\"68191b4fc2f656e4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/placeAutocomplete.js\":\"4fe878b3546a20bb\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/placeNameCollision.js\":\"2614d2917753b937\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/properties.js\":\"76730b05e035c8f9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/propertyEditorOverrides.js\":\"b2b29fc24ec9883d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/query.js\":\"21cdbb3f6ffb7da6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/usePlaceSearch.js\":\"c74fe18ac280d27e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"7f2a5f25c187d871\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"ea960ea087119bd0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"72b178e5e74f46f9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/config.js\":\"09209a362b9eda99\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/dataExtension.js\":\"1c78799d6533936b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/facet.js\":\"7a89dc5199954fe1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/grouping.js\":\"31aa5f9b3b768912\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/index.js\":\"018213fd2e84b6de\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"952a6f3c9010ed04\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/query.js\":\"95f68a74e7100a8f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/resolveConfig.js\":\"1b23793b8bbfe08a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"2039a33c205aace6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"21e60dce43b90ca6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/HtmlDocumentContent.js\":\"a997f8c873ad4c31\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/HtmlFrame.js\":\"bf1b3665598893e9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/actions.js\":\"4f2628e92db1c06b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/blockType.js\":\"b07d02594df1a7c8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/confirmRunScripts.js\":\"5873f9a5a08c5b01\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/dataExtension.js\":\"216171793aadd2f6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/frameAnnotations.js\":\"65ba5dc4dc490d9a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/frameDocument.js\":\"48257ade35add589\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/frameTheme.js\":\"cd59a62592717927\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/index.js\":\"63befae772615b9b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/scriptConsent.js\":\"e6eb252f8f25f2d7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/sourceMap.js\":\"734f3b6cde008cdb\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/useDocumentScripts.js\":\"09878e10581a0a0e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/interaction-metrics/index.js\":\"855870f0ea008f13\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/interaction-metrics/record.js\":\"3f8e0ecde49fdca6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/interaction-metrics/recordStore.js\":\"b375a05f82c84cb0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/interaction-metrics/responsiveness.js\":\"884a4c07a1c5fa8f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/interaction-metrics/schedule.js\":\"f425b86c9e86854d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/interaction-metrics/sessionContext.js\":\"edd0f89032a06d39\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"ee7c3b973d871dd9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"690b55baaab72a9c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/actions.js\":\"e57573856f279f0f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/config.js\":\"7daeffca07615221\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/dataExtension.js\":\"30ab72881b7fc8c2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/effect.js\":\"7daf17c80731634d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/index.js\":\"7a942f7dbf89fc95\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/keyCapture.js\":\"efa535e2ac02d719\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/overrideStore.js\":\"1f6a974bc9e274a1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"2637d8e210015c7d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/left-sidebar/HeaderItem.js\":\"eaf1c256066e9d6e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/left-sidebar/LeftSidebar.js\":\"362f181f90e3e412\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/left-sidebar/actions.js\":\"198dc610c54a48b4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/left-sidebar/facet.js\":\"4296441bf28edf0d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/left-sidebar/index.js\":\"efbfeb57a512d3ea\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/left-sidebar/shortcuts.js\":\"be800c2cfdd3486e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/left-sidebar/toggleStore.js\":\"b885c60537f4b23a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/merge-blocks/MergePicker.js\":\"6a840397fd453806\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/merge-blocks/index.js\":\"9c50f4b0128751cd\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/merge-blocks/mergeAction.js\":\"9d96abac34948236\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/merge-blocks/strategy.js\":\"f29539dac10aeff2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-bottom-nav/Button.js\":\"fc89d8ea4ea55eda\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"6160153f8d8fdfe6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-bottom-nav/defaultItems.js\":\"f4a915608896f7e3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-bottom-nav/facet.js\":\"74ee1a4a1fd72175\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-bottom-nav/index.js\":\"fb48afa676e877e4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"364bafaa6452cabf\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-keyboard-toolbar/actions.js\":\"8ea29b2c636344d1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"ae78b7d39926bcbd\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-keyboard-toolbar/facet.js\":\"6099cdbf55296dd0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-keyboard-toolbar/index.js\":\"7c9a9f6d5a5593f5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/move-blocks/MoveDestinationPicker.js\":\"9a4f2a43a84bbeda\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/move-blocks/blockSubtreeMembership.js\":\"4f9aa9ec1b3a38e3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/move-blocks/contextMenuItem.js\":\"e6fd072f2118d2ba\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/move-blocks/index.js\":\"bb1e9fde941913ea\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/move-blocks/moveAction.js\":\"f904f60c8c1a1fdc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/move-blocks/moveBlocks.js\":\"cb031099ee13fbfc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/move-blocks/selectionAfterMove.js\":\"64095a583cf628c5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/onboarding/TutorialBanner.js\":\"b8741dfe9976fc39\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/onboarding/action.js\":\"8e38f960ef4fbb54\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/onboarding/bannerDismissal.js\":\"38af5c3ac3345957\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/onboarding/documents/cheatSheet.js\":\"0e32948572fa7e14\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/onboarding/index.js\":\"8c2d715bb229afe0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/onboarding/keys.js\":\"86a2b73c80026591\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/onboarding/landing.js\":\"add4658aea33df09\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/onboarding/outline.js\":\"f946b04ffc178d1a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/onboarding/seed.js\":\"22ca44581d20cf21\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/PerfTrendDialog.js\":\"ac9d5c32df8baf91\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/analyze.js\":\"3bb5966010abdf07\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/diagnosticsSource.js\":\"e9d3876e0cf3534b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/index.js\":\"890f177ad01e8e77\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/load.js\":\"13420657c88e4d38\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/monitorRun.js\":\"68d686fef316c9a3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/schedule.js\":\"23312e4191986d36\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/series.js\":\"9d26855bfc5e1919\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/store.js\":\"d9de4b075ccd2546\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/trendAction.js\":\"313cf817242077be\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/verdict.js\":\"a40a507936b7c383\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/plain-outliner/clickToEditAction.js\":\"64e78f02b1aada56\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/plain-outliner/index.js\":\"7ff56643d9396f1b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/plain-outliner/interactions.js\":\"df053401c9fc2694\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"269f9c2ccdf10bce\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/properties-migration/MigrationGate.js\":\"6ec5e71b19f55cb6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/properties-migration/MigrationGateDialog.js\":\"cdf2504bab5a18a5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/properties-migration/action.js\":\"c703dec434a407a7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/properties-migration/index.js\":\"95c4dfe71762240d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/properties-migration/localRunMessage.js\":\"ed0e936de18f8069\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/properties-migration/plugin.js\":\"cfd9e032188b51e6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/properties-migration/progressReport.js\":\"a9442f8d368fecaf\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/properties-migration/sweepProgress.js\":\"752a53fe35c5ee55\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/property-rows/FieldRowRenderer.js\":\"63dfc1769bd5d537\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/property-rows/ValueRowRenderer.js\":\"dade2b903146d998\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/property-rows/actions.js\":\"dbf0949a6b4b3344\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/property-rows/autocomplete.js\":\"deccc46a8f520356\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/property-rows/fieldRow.js\":\"d2eb621dc93984e3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/property-rows/index.js\":\"4238efd8483cdbf8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/property-rows/referenceWarning.js\":\"d507b0ea49680586\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/property-rows/valueAutocomplete.js\":\"43c237d0d437e39b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/property-rows/valueSchema.js\":\"ed07497355147606\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/quick-find/HeaderItem.js\":\"7db3192c4250e58b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/quick-find/QuickFind.js\":\"6eebfb2f883c672e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/quick-find/index.js\":\"33b2bac4c6322a9d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/quick-find/recents.js\":\"96bd044dc9dc295e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/quick-find/resultItems.js\":\"b093e3f0019fab9a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/quick-find/selection.js\":\"d8f50213725989c1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/quick-find/toggleStore.js\":\"75c9be38f252a642\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/recents/HeaderItem.js\":\"f5be4de0b16a8841\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/recents/RecentsPageBlockRenderer.js\":\"72df16a7225d7222\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/recents/grouping.js\":\"0e3ce71e3a3dfd5e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/recents/index.js\":\"2c14dc7d7e28c77e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/recents/target.js\":\"5f55afd6f26525bc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/codeMirrorExtensions.js\":\"1ded1c7356ae163c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/contentPrefill.js\":\"278fed5998b559d9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/dataExtension.js\":\"ef0bbd85dc96abde\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/index.js\":\"cb458c5d6337a2f1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"e759b63ebc694aea\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/invalidation.js\":\"2ce7d2dcbfd87b90\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/localSchema.js\":\"ad1f8f3115b0ac67\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/markdown/blockrefs/index.js\":\"3855b9ba44844a75\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"c9270d55f3530489\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/markdown/index.js\":\"2ef816672b611446\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/markdown/referenceNode.js\":\"586ae69c890423bd\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/markdown/remark-reference-occurrences.js\":\"2d5fcb70b43c1df0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"5423e8f0775a9542\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/markdown/wikilinks/index.js\":\"865619c1b4383140\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"579fcedc39acf5a0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"0b04f7a74073e147\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/mergeRetargetProcessor.js\":\"9f3696982edbc58e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/parseFence.js\":\"051acef5ada1625e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/referenceParser.js\":\"7c2310a48b618dad\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/referenceProjection.js\":\"2a894fc25303fa44\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/referencesProcessor.js\":\"3f6a7c1fd422d0e6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/renameProcessor.js\":\"2ea8df408f0ebf89\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/spanReplacement.js\":\"47b59991c0f4e844\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/rich-paste/htmlToOutline.js\":\"5a4006a20a267b60\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/rich-paste/index.js\":\"cdc9af823038cda2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/rich-paste/normalizeClipboardDom.js\":\"05501f7712804233\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/rich-paste/pasteDecision.js\":\"ad4919998974e84f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/action.js\":\"44d3aa4d6579084e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/blockIds.js\":\"c777da45e8b8ff03\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/content.js\":\"1c5a6220a8ae592d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/effect.js\":\"06903b349499d733\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/ids.js\":\"a07eadcec0edc63b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/import.js\":\"5002335c9abd0a87\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/index.js\":\"0ee3fc2ac6039faa\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/plan.js\":\"8d7e9945597ac173\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/plugin.js\":\"b71ee9817f0f1267\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/promotion.js\":\"912903ee6651cc8a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/properties.js\":\"e3397ed0993f6ffd\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/references.js\":\"074580767347551c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/report.js\":\"5a4a6f1b68263f69\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/roamMemo.js\":\"599f197c495adb02\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/runtime.js\":\"a1d7228fcb85023e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/schemaReconciliation.js\":\"0d06720f12d320e2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/srsMarkers.js\":\"a643f3d1b04a7066\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/todo.js\":\"17e2a929e5768e02\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/typeCandidates.js\":\"83d5569229b7aef9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/types.js\":\"3a80c88aa89346b9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/search-health/index.js\":\"080bec3461c1e8c2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/search-health/store.js\":\"9513605b92bfe65a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/shortcut-help/HeaderItem.js\":\"a34f59223ecf119e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"91319a9f45a8dcf3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/shortcut-help/index.js\":\"f3df225938cc42b4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/shortcut-help/model.js\":\"8787d393d4cb4188\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/shortcut-help/toggleStore.js\":\"202c4f2dd6a79d9d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/shortcut-help/useKeyInspector.js\":\"689a86d5c27354d2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"9932a2221bb8c399\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/spatial-navigation/ShellDecorator.js\":\"c22250a21cab40b6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/spatial-navigation/actions.js\":\"92f8e63c99adbfdf\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/spatial-navigation/exclusionsFacet.js\":\"5363cf081bc17774\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/spatial-navigation/index.js\":\"30d8a2be5e70e01b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/spatial-navigation/shell.js\":\"558cc7c11c9fc5da\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/spatial-navigation/surface.js\":\"817ec4bf57751d27\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/spatial-navigation/walker.js\":\"8a506326ed3b6d9d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/RescheduleToast.js\":\"72dabcdffcd8aedf\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/dataExtension.js\":\"6e217e4fd7657626\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/index.js\":\"dcd62b97325aff9b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/indicator.js\":\"09f9a2037f9bca80\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/moveSrsState.js\":\"2668dac237b30685\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"8daeab10efbc18a8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/scheduler.js\":\"094d4cf9b221a5a9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/schema.js\":\"fdaaad4b521fdd39\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"8f7c7f5e017a9512\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/srsClipboard.js\":\"c20d46d70afa12c7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"e30432d9457896fc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/DailyNoteReviewHint.js\":\"ac989f19e56369c8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/DeckPicker.js\":\"0fcb69e9a48ece4d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/ReviewControls.js\":\"b7f9b7437e5ae56e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/ReviewDeckRenderer.js\":\"6d8298d38c2efe27\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/ReviewSession.js\":\"31a506a12ce49cd8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/actions.js\":\"1d140d79104072e0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/archive.js\":\"46c9760920aae39c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/dataExtension.js\":\"85ccea7068f54150\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/deck.js\":\"f0b9098cc6d292a1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/dueQuery.js\":\"ec8855e47480f180\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/gradeDecision.js\":\"35f67a3fd7cb3fbf\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/index.js\":\"82f2c20718ff1e00\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/keyHints.js\":\"3245df5adbea4b87\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/reviewCardLayout.js\":\"3433611a4b39617b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/reviewProgress.js\":\"5902fe606cf74e3e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/schema.js\":\"37aa61ee77ba8b22\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/useDueCards.js\":\"f700c3af655d4686\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/startup-metrics/index.js\":\"a081b51a02c49c84\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/startup-metrics/record.js\":\"342776d5a34f0a85\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/storage-persistence/index.js\":\"8f0928657c8fc74d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/storage-persistence/persistenceStatus.js\":\"3ddcddb7fbb85d86\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/storage-persistence/requestAction.js\":\"bff7afc5d0f23220\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/supertags/TypeChipsDecorator.js\":\"57b5d154691b1e60\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/supertags/codeMirrorExtensions.js\":\"3664762275ea5850\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/supertags/index.js\":\"cdffe6cacb0ad820\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/supertags/typeAutocomplete.js\":\"3cd2c836ff3b71dd\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"f3012ce6520f5998\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/swipe-quick-actions/actions.js\":\"cf85e23212ebc57a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/swipe-quick-actions/anchor.js\":\"a79f7fde8e30ff01\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/swipe-quick-actions/events.js\":\"7196cd8692dbbdc1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/swipe-quick-actions/gestureActions.js\":\"07fd3e8fcc4a570a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/swipe-quick-actions/index.js\":\"75a7cd9285e16ec0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"59abf1fdea95268d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/sync-metrics/collect.js\":\"7f445fd8daa961b4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/sync-metrics/index.js\":\"8be13bbe48f021fe\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/sync-metrics/record.js\":\"b9932bbe0088453e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/system-status/RejectionDialog.js\":\"184d1a16e2b8d539\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/system-status/SystemStatusHeaderItem.js\":\"10b0f3ea0baf2cc8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/system-status/index.js\":\"dbdea97675531e3d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/system-status/model.js\":\"e82f4c55ec2e6c32\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/system-status/queueCounts.js\":\"bf71a54121207037\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/system-status/rejectedHelpers.js\":\"de24818386f50e8c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/system-status/rematerializeAction.js\":\"c39fc445584fb06c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/system-status/useHysteresis.js\":\"ca6ba240a2136004\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/ColumnHeaders.js\":\"2725222016aaf1d9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/QueryUi.js\":\"fa4e35d2ec31aa07\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/TableLayout.js\":\"f4a4a5125ea1855f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/actions.js\":\"f859c675359e3c48\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/cellEdits.js\":\"d93ecb7312732e13\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/childrenViews.js\":\"a397930ca7d471cb\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/columns.js\":\"e54ba5f5b5521ee1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/controller.js\":\"409aa254d2a55795\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/convert.js\":\"032bdc5e29ed963f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/dataExtension.js\":\"8dbe1e5784dd9769\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/index.js\":\"f1b5e85f9be11333\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/keys.js\":\"72b23bee31f6f993\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/model.js\":\"3fa068755befdaf1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/query/QueryText.js\":\"3e86f5491226b27b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/query/backfill.js\":\"450817e8fb0445ca\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/query/completion.js\":\"06ca45c6669e9921\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/query/format.js\":\"f1c407923b39d377\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/query/parse.js\":\"e8eca431c835d405\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/query/queryValue.js\":\"bbcbd24877c66de1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/query/registrations.js\":\"778597a5693d80db\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/query/source.js\":\"c76c4f2fac423821\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/registry.js\":\"6b16c760ee5ed673\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/rowGutter.js\":\"e907fd004cbf35d5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/rowVerbs.js\":\"3cfb50a613d62498\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/schema.js\":\"23831ee321d72d14\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/sort.js\":\"ce41f1cedf16f9ad\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/theme-toggle/effect.js\":\"e45cdd8522b32986\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/theme-toggle/index.js\":\"dd8ac004da134f93\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/theme-toggle/theme.js\":\"3fbd0041b78ac6a4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/todo/actions.js\":\"d7355bd263ebbe61\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/todo/dataExtension.js\":\"9fd52488c3d237d7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/todo/index.js\":\"2aa5cbf927f6e9f8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/todo/schema.js\":\"e64785e1fe24f1cc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/touch-selection/TouchSelectionLayer.js\":\"e8cb38f234005008\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/touch-selection/actions.js\":\"c810b6cc518c1951\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/touch-selection/defaultItems.js\":\"6dbb998f4be0a4db\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/touch-selection/facet.js\":\"ec98b90ef2804c81\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/touch-selection/holdRecognizer.js\":\"c4ac11eb9d66ff46\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/touch-selection/index.js\":\"a3699b0a67afccd2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/update-indicator/UpdateIndicator.js\":\"5c5c7daa6a398403\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/update-indicator/index.js\":\"2687848dfc2680b5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/update-indicator/loadTimes.js\":\"93fd27de4a9809db\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/VideoNotesRenderer.js\":\"249caf3a9e17bf20\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/VideoPlayerRenderer.js\":\"07c3def845be48f2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/VideoTimeStamp.js\":\"bba655155893422a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/actions.js\":\"60c9dbf9fb3d1fd4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/index.js\":\"541e45f2e8c77785\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/markdown.js\":\"fd185445c88c5db6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/notes.js\":\"0f73c29fad2fe8f4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/registry.js\":\"0b6c4a93064998be\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/remark-timestamps.js\":\"545f98cacb7fc566\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/view.js\":\"fcf3d0097465a99a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/vim-link-hints/LinkHints.js\":\"464d71d29ccfd34e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/vim-link-hints/index.js\":\"9891f8b197e4f843\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/vim-link-hints/model.js\":\"6cefe52bbda9de5e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/vim-link-hints/settings.js\":\"b0098c3fc57c20a2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/vim-normal-mode/actions.js\":\"b6e7d40acd1c999d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/vim-normal-mode/index.js\":\"7eb6640179a99532\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/vim-normal-mode/interactions.js\":\"71ca84647d20d626\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/workspace-header/index.js\":\"7a6b8af096755a56\",\"/knowledge-medium/pr-preview/pr-1985/src/registerServiceWorker.js\":\"70f3aa87d172d55d\",\"/knowledge-medium/pr-preview/pr-1985/src/requestPersistentStorage.js\":\"319b370642ad14e4\",\"/knowledge-medium/pr-preview/pr-1985/src/services/authRequestDeadline.js\":\"8ac60c77e1fcbdae\",\"/knowledge-medium/pr-preview/pr-1985/src/services/authStorage.js\":\"77670cf09630e407\",\"/knowledge-medium/pr-preview/pr-1985/src/services/powersync.js\":\"9a8d8fbd586c94cd\",\"/knowledge-medium/pr-preview/pr-1985/src/services/supabase.js\":\"1d7b72ca61bb6d79\",\"/knowledge-medium/pr-preview/pr-1985/src/services/uploadErrorClassifier.js\":\"af5ca750ab8173d4\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/ActiveContexts.js\":\"2cc0c4c3d9cf39d6\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/HotkeyReconciler.js\":\"a569530dedc2ade9\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/WipeLocalDataDialog.js\":\"81088a6058395298\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/actionDispatch.js\":\"d9295a962e9ddfe7\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/actionKeyHints.js\":\"bcadfee3097c97e7\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/actionRefItems.js\":\"206166edb291cfa4\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/applyKeybindingOverrides.js\":\"77a7963878752c5f\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/blockActions.js\":\"b824c0e08c93c89a\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/blockMergeGesture.js\":\"2de32de87dbd0275\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/canonicalizeChord.js\":\"2da23c809a37c443\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/defaultContexts.js\":\"303a0a17b6a5f2db\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/defaultShortcuts.js\":\"842d65306079c86f\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/effectiveActions.js\":\"2cb388adccb56b70\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/formatChord.js\":\"45698a5c35f34677\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/gestureAction.js\":\"e2bee86c162156fc\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/gestureBinding.js\":\"c7814229fe79efff\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/holdRegistry.js\":\"d17dc74056c2f2fc\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/keybindingConflicts.js\":\"007a23d8ae948311\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/keybindingOverrides.js\":\"939b9d2089df67eb\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/pointerAction.js\":\"645962d99c8acfad\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/resolve.js\":\"90d69b86a559c421\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/runAction.js\":\"fd57fee5d20ce842\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/sequenceMatcher.js\":\"f2aa1d518f4ff7a2\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/types.js\":\"41f66c71c3b20cba\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/useActionContext.js\":\"087d31e627876e98\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/useActionDiscovery.js\":\"1d899e561e3dfb4b\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/utils.js\":\"111a9cf7aab2cc3c\",\"/knowledge-medium/pr-preview/pr-1985/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1985/src/sw/bootStore.js\":\"831de3160d4ed81c\",\"/knowledge-medium/pr-preview/pr-1985/src/sw/previewDatabases.js\":\"86e82387c6cabdc9\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/byteTransform.js\":\"65162a770239cd6d\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/attachmentCleaner.js\":\"947ed8dc40c6cceb\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/bundle/attachmentParts.js\":\"1cd6f0e09dfc99b3\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/bundle/bundleParts.js\":\"2d0bb31a4508127b\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/bundle/bundleRecord.js\":\"cea98fec1135803d\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/bundle/manifest.js\":\"b14fda6f9118a1c9\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/bundle/takeBundle.js\":\"b5e344da5a12a76c\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/bundle/verifyBundle.js\":\"1645f7afa8790790\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/cleaningStage.js\":\"09a040dc04ec0aa6\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/conversionKey.js\":\"dedad57da03e7826\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/conversionServer.js\":\"1418545887d5710e\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/flip.js\":\"0af0c45e4896b7d8\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/flipAttempts.js\":\"71bf186c9f9dffab\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/pages.js\":\"38ec429e6a8a7272\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/preflight.js\":\"5cf0fea1d51d2ac1\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/reseal.js\":\"4e4bd0e6dcb8b614\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/runConversion.js\":\"3a12dcd7a01850e1\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/runLock.js\":\"3f465395489b9cd8\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/sealing.js\":\"f178ae77d8695ad8\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/sealingStage.js\":\"d759d66e96a05fcb\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/stage.js\":\"eba5790213bd6c14\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/verifyReseal.js\":\"cc5a5654e2712320\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/aad.js\":\"be84a8fe09d4c098\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/aead.js\":\"1285a39e6a67190c\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/base32.js\":\"0fd27588ea1441a2\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/base64url.js\":\"3ebd76fab75dd5a0\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/binaryEnvelope.js\":\"857c74a92bc288d7\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/byteAead.js\":\"bb890ad869bb2e3c\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/canary.js\":\"c84f17bf35000f9f\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/contentHash.js\":\"dd65615257e59740\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/contentKey.js\":\"156fe4112673496d\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/derivedIdNamespace.js\":\"a047aee049423c09\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/envelope.js\":\"88210b0f44d30fe0\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/hex.js\":\"ada7db7b6b06a78d\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/sha256Hex.js\":\"f7e69c2ff02a85fe\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/workspaceKey.js\":\"62d64854099927bb\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/conversionState.js\":\"cfec22a3cf892683\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/flows/createEncryptedWorkspace.js\":\"c7a1af9b33b9e6bc\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/flows/pastedKey.js\":\"009e229880306c44\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"84f040e79db19b10\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/flows/upgradeWorkspacePin.js\":\"68d0911922119ff9\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/keyStore.js\":\"0bfe33fbedd2c2b7\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/mintWorkspaceKey.js\":\"3808ad011c184e53\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/modePin.js\":\"e84b52324b2e5fd7\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/openWorkspaceKeys.js\":\"9450d214e21f0254\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/resolveWorkspaceEntry.js\":\"8d8208d468452036\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/resolver.js\":\"2bae5e01bef8fcf8\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/workspaceAccess.js\":\"56fdd4e53f9242ab\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/transform.js\":\"d580206466b04e89\",\"/knowledge-medium/pr-preview/pr-1985/src/themeBootDefaults.js\":\"f8da74a45b4661ee\",\"/knowledge-medium/pr-preview/pr-1985/src/types.js\":\"fe3e4d2df4654f52\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/ClientLocalSettings.js\":\"357da3b0aafc05a9\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/abortableSleep.js\":\"560762104a0bf37d\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/array.js\":\"dcecd73629352e73\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/backlinkAutocomplete.js\":\"6d9ed6fdf0180886\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/blockCrumbs.js\":\"73d9156d827a3dc0\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/blockrefAutocomplete.js\":\"88c9108e17f9da0f\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/cadencedIdleJob.js\":\"c124f22d2bedc3dd\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/callbackSet.js\":\"1639c9a4b8ed21cd\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/clientId.js\":\"fb16be35b2cd9050\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/codemirror.js\":\"83bdc5372270a86a\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/codemirrorCompletion.js\":\"f21b6e62b23fa8cf\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/copy.js\":\"3ed51658c886cb50\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/dailyPage.js\":\"8b7d9bce27e0704e\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/dbForensics.js\":\"7fc17c911f194405\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/dbForensicsHooks.js\":\"ad626fbd77ccbce0\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/deleteBlockThroughUi.js\":\"6ca0cc52b38c2ec3\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/dialogs.js\":\"5bd1e0e8dc973deb\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/dom.js\":\"546a0bbe62511d2a\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/downloadBlob.js\":\"ecb8044f9ac66e79\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/drawnWalk.js\":\"1e29b11f9749d63b\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/exportSqliteDb.js\":\"5eafe32bdc2cd269\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/fileSystemAccess.js\":\"09d5d98389e16bd3\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/flipSlide.js\":\"2208b051ed22b07c\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/fnv1a.js\":\"5e3426fbf0710fcc\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/formatBytes.js\":\"6d50fbb0b8e5ae2c\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/fuzzyRank.js\":\"ae94a201f6332f68\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/idbKeyedStore.js\":\"f9b6b1c9dec99a25\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/idleCallbackPolyfill.js\":\"db3d53e374529e28\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/keyboardAwareScroll.js\":\"e4638384d9d56d81\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/keyboardViewport.js\":\"fc7675d7cf46a233\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/lastWorkspace.js\":\"fd1af1ecac667b97\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/layoutColumns.js\":\"2907947c15e478df\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/layoutSessionDom.js\":\"8e72b102bffead6a\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/layoutSessionId.js\":\"e26095c780bb6df2\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/linkClickGestures.js\":\"8ceb45da7f9b66fe\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/linkTargetAutocomplete.js\":\"94ab51c40df83cc0\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/localDbCorruption.js\":\"7c7f88f03d03cc74\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/localDbRecovery.js\":\"94a5de1711328f8f\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/markdownParser.js\":\"cac9089afda69311\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/memoize.js\":\"2a1c57a368f512b7\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/nameFieldCommit.js\":\"a0a3b44aef8388c5\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/nameList.js\":\"e990cd8e4597655e\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/navigation.js\":\"29d67c0ce3eb4226\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/omnilinerNamespace.js\":\"c028a598acff149a\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/opfsPageScan.js\":\"e68aea27e4adedb6\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/panelClearance.js\":\"56b7f79a442f3c45\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/panelHistory.js\":\"93c2eb4f6a970b92\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/panelLanes.js\":\"d10c1809e72b8c99\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/panelLayoutProjection.js\":\"39c2eab0ab6d2572\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/panelScrollAnchor.js\":\"27d48db863b37a6a\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/panelUrlFlags.js\":\"c739a2d338657c45\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/platform.js\":\"592e0216142442f9\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/pluralize.js\":\"9ca671e7e7a672e9\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/propertyCreation.js\":\"8401682249164436\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/propertyNavigation.js\":\"2abf73d80c2fdd5d\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/propertyValueContext.js\":\"9366270b44fef37a\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/react.js\":\"819e1fb0d1d702d6\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/relativeDate.js\":\"139c091fde03fc9d\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/relativeTime.js\":\"5e5710cb21352122\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/renderScope.js\":\"1ba59dfd4d09e796\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/resolvedThenable.js\":\"f92e22a6d8e96d91\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/routing.js\":\"3b2a04a28e99b5fb\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/safeMode.js\":\"b5b9ef2a0647fbd8\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/scheduleIdle.js\":\"453dd5c2d064f6ff\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/screenWakeLock.js\":\"23279df0ad7c669e\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/selection.js\":\"b1db702e2dd8c91b\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/softKeyboardGrab.js\":\"249dcade8167e07b\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/startupTimeline.js\":\"e375cf4543b8e59f\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/state.js\":\"3081817dff6dda6e\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/string.js\":\"c7fb4ec5f00d84a6\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/surfaceZoom.js\":\"7997b80f2f827790\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/time.js\":\"febb2e1013df84a1\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/toast.js\":\"faa98f4ca3ac01fc\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/toggleStore.js\":\"8f29e2a4e1cc7a3b\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/untilStopped.js\":\"4e50355d5753d52c\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/userActivity.js\":\"9e85c22fe4041255\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/viewTransition.js\":\"3455239d3a870380\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/viewport.js\":\"f97317cd10e45d95\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/webLock.js\":\"b7ed462e1fc829b4\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/workspaceRecovery.js\":\"202a2e90ab7c4c5e\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/workspaceSnapshotStore.js\":\"da3ab99f1a7c6211\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-compiler-runtime.js\":\"a4af54a354aeb4fe\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-dom-client.js\":\"26c9e2940a9efdc0\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-dom-server-edge.js\":\"0732e810af700607\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-dom-server.js\":\"7874760355321863\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-dom-static-edge.js\":\"936254bfb1562679\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-dom-static.js\":\"56663e2c3a683c82\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-dom-test-utils.js\":\"d4c06826f5e52d53\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-dom.js\":\"3dae0e04e97f3c5e\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-jsx-runtime.js\":\"7d2725cb3c488345\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react.js\":\"d62aa252f3f9c1a6\",\"/knowledge-medium/pr-preview/pr-1985/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1985/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1985/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

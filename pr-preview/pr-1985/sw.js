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
		buildId: "b19897f33983-bee0e1f3",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1985/\":\"8bb0256d8f3661bb\",\"/knowledge-medium/pr-preview/pr-1985/index.html\":\"8bb0256d8f3661bb\",\"/knowledge-medium/pr-preview/pr-1985/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1985/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1985/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1985/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1985/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1985/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1985/app.css\":\"263d920369ec2607\",\"/knowledge-medium/pr-preview/pr-1985/assets/FacadeVFS-CN07Nm6x.js\":\"0bd7d41d8d5660c3\",\"/knowledge-medium/pr-preview/pr-1985/assets/OPFSCoopSyncVFS-CD5vLvNI.js\":\"5d3a46e936fdc28b\",\"/knowledge-medium/pr-preview/pr-1985/assets/OPFSWriteAheadVFS-2HJ-fCsn.js\":\"8bc7a9d114a1583a\",\"/knowledge-medium/pr-preview/pr-1985/assets/wa-sqlite-CbTIdiZq.js\":\"ed477ddb2cbb10a1\",\"/knowledge-medium/pr-preview/pr-1985/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1985/assets/wa-sqlite-async-7SDzO_OG.js\":\"b3cad66eb62f6613\",\"/knowledge-medium/pr-preview/pr-1985/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1985/assets/worker-6rfug1U5.js\":\"ddd87bffd92a26d5\",\"/knowledge-medium/pr-preview/pr-1985/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1985/chunks/app-DYB284-5.js\":\"d2307ed5790ebb40\",\"/knowledge-medium/pr-preview/pr-1985/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1985/index.js\":\"5371cc14be7598a6\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1985/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1985/assets/AccessHandlePoolVFS-CvGgpIhm.js\":\"85bad4ece148eb17\",\"/knowledge-medium/pr-preview/pr-1985/assets/IDBBatchAtomicVFS-D3Dlz1NL.js\":\"b3779a11fbcc6551\",\"/knowledge-medium/pr-preview/pr-1985/assets/MemoryVFS-WbGOLcrq.js\":\"25ec5d56cc06abec\",\"/knowledge-medium/pr-preview/pr-1985/assets/SimpleOpfsFileSystem-Cj8EcOSK.js\":\"2317d663e0cbdb09\",\"/knowledge-medium/pr-preview/pr-1985/assets/mc-wa-sqlite-Bq5zulRj.js\":\"4abc44368329d58d\",\"/knowledge-medium/pr-preview/pr-1985/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1985/assets/mc-wa-sqlite-async-B0176tka.js\":\"7604c7f5109ea52f\",\"/knowledge-medium/pr-preview/pr-1985/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1985/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1985/chunks/AccessHandlePoolVFS-CmYjWEvB.js\":\"56ff6e613ccbaa18\",\"/knowledge-medium/pr-preview/pr-1985/chunks/FacadeVFS-DAR2Rjw2.js\":\"883d1903d3248c30\",\"/knowledge-medium/pr-preview/pr-1985/chunks/IDBBatchAtomicVFS-Bie1ZmAo.js\":\"028465cc8f944f6a\",\"/knowledge-medium/pr-preview/pr-1985/chunks/MemoryVFS-DDbiM-MN.js\":\"2b61ad644a4c1aa5\",\"/knowledge-medium/pr-preview/pr-1985/chunks/OPFSCoopSyncVFS-SipDWZAf.js\":\"baf8e87f4c49ca70\",\"/knowledge-medium/pr-preview/pr-1985/chunks/OPFSWriteAheadVFS-B8PFGaaG.js\":\"e75dba4092047d55\",\"/knowledge-medium/pr-preview/pr-1985/chunks/Preview-BM5Ofcev.js\":\"75083078923370a9\",\"/knowledge-medium/pr-preview/pr-1985/chunks/SimpleOpfsFileSystem-Ba4poxkZ.js\":\"9bb7a74a10ec0d28\",\"/knowledge-medium/pr-preview/pr-1985/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1985/chunks/card-CnHDBxpF.js\":\"9bee87a7de4ff135\",\"/knowledge-medium/pr-preview/pr-1985/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1985/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1985/chunks/dist-BVfYgv47.js\":\"5f1bfd60c339b143\",\"/knowledge-medium/pr-preview/pr-1985/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1985/chunks/freezeExtensionImports-D-Q_a7og.js\":\"8bc069001a7479f9\",\"/knowledge-medium/pr-preview/pr-1985/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1985/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1985/chunks/mc-wa-sqlite-async-CA8AX3IN.js\":\"1bda88d14b0c18c7\",\"/knowledge-medium/pr-preview/pr-1985/chunks/mc-wa-sqlite-uHvJx3kX.js\":\"a8741a84516ed9c2\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-B1iPlPvg.js\":\"f72104dffbb819ed\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-CFn-7Qls.js\":\"e9cf6f0833cadc56\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-CeNFrfeS.js\":\"dc1c0fcc600b3e18\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-CpTJDscJ.js\":\"3ede8dee322b07d7\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-DVLIhkLU.js\":\"8697637bb46b6007\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-M3S3OJWE.js\":\"81a305943cd66fc1\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-QjZxfe-S.js\":\"07e85d85886aa966\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-WgZlnD_q.js\":\"51411d767b201d7b\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-dom-server-legacy.browser.production-BW-uuV3z.js\":\"2f05ac27f736dabf\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-dom-server.browser.production-DtnasGbA.js\":\"21e2853cf187cd2c\",\"/knowledge-medium/pr-preview/pr-1985/chunks/react-dom-server.edge.production-BxWr-Bs8.js\":\"928a52e048a298fd\",\"/knowledge-medium/pr-preview/pr-1985/chunks/server.browser-D3DR0hZ9.js\":\"137096b470f9d3cc\",\"/knowledge-medium/pr-preview/pr-1985/chunks/textarea-CyLnqedm.js\":\"cb1572405c9e500d\",\"/knowledge-medium/pr-preview/pr-1985/chunks/ui-4391YDWB.js\":\"c39de506457ca9b2\",\"/knowledge-medium/pr-preview/pr-1985/chunks/wa-sqlite-async-h3jlDJc_.js\":\"3425cd218864c411\",\"/knowledge-medium/pr-preview/pr-1985/chunks/wa-sqlite-cKhXBxFg.js\":\"0d9a6b5f1964e5c5\",\"/knowledge-medium/pr-preview/pr-1985/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1985/extension-utilities.css\":\"2cfde8c26e405965\",\"/knowledge-medium/pr-preview/pr-1985/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1985/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1985/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1985/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1985/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1985/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1985/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1985/src/App.js\":\"c8f8302a5d767199\",\"/knowledge-medium/pr-preview/pr-1985/src/appUpdate.js\":\"3c1306850f740c61\",\"/knowledge-medium/pr-preview/pr-1985/src/appVersion.js\":\"5aa7e492acec73b9\",\"/knowledge-medium/pr-preview/pr-1985/src/bootstrap/initialLayout.js\":\"e8257c82f5220018\",\"/knowledge-medium/pr-preview/pr-1985/src/bootstrap/openWorkspaceData.js\":\"e53c64e630d43500\",\"/knowledge-medium/pr-preview/pr-1985/src/bootstrap/resolveWorkspace.js\":\"284e7a29f6af5db1\",\"/knowledge-medium/pr-preview/pr-1985/src/bootstrap/workspaceBootstrap.js\":\"4a1d0d84e6d14107\",\"/knowledge-medium/pr-preview/pr-1985/src/components/BlockComponent.js\":\"53946557e07be9fa\",\"/knowledge-medium/pr-preview/pr-1985/src/components/BlockCrumbs.js\":\"ab193e89b12393d9\",\"/knowledge-medium/pr-preview/pr-1985/src/components/BlockEditor.js\":\"2820db21615c45cc\",\"/knowledge-medium/pr-preview/pr-1985/src/components/BlockLoadingPlaceholder.js\":\"775fd6525e12e3dc\",\"/knowledge-medium/pr-preview/pr-1985/src/components/BlockProperties.js\":\"761b35175a6f29fc\",\"/knowledge-medium/pr-preview/pr-1985/src/components/BlockSearchPicker.js\":\"a7fae97963920eab\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ConfirmBulkDeleteDialog.js\":\"23565c802239de4b\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ConsentDialog.js\":\"246a02a25d410ad8\",\"/knowledge-medium/pr-preview/pr-1985/src/components/DividerHandle.js\":\"eee80d900048f439\",\"/knowledge-medium/pr-preview/pr-1985/src/components/DraftEditor.js\":\"7519e83be07646e3\",\"/knowledge-medium/pr-preview/pr-1985/src/components/GutterPill.js\":\"4b135cd5fdbdeb36\",\"/knowledge-medium/pr-preview/pr-1985/src/components/Header.js\":\"acd263c837939009\",\"/knowledge-medium/pr-preview/pr-1985/src/components/LazyBlockComponent.js\":\"9ba8057e5c682050\",\"/knowledge-medium/pr-preview/pr-1985/src/components/Login.js\":\"dc6683dfd912c74a\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ZoomableSurface.js\":\"36477712bab6eda7\",\"/knowledge-medium/pr-preview/pr-1985/src/components/editModeKeepalive.js\":\"c839925bfa4fc8f2\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyDisplay/PropertyDisplayScope.js\":\"435086bf684e2679\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"b45ce6ef179022e6\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyEditors/RefPropertyEditor.js\":\"90f1612ccc82d32f\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyEditors/RefTargetTypePicker.js\":\"38ab6eb87b428195\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyEditors/SelectPropertyEditor.js\":\"79d6fdbf744a4809\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyEditors/TypesPropertyEditor.js\":\"8e98eb34fa05bb27\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyEditors/defaults.js\":\"4e1562f83a693f77\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyEditors/kernelValuePresets.js\":\"dc6843b1d96c464c\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyEditors/selectablePresets.js\":\"af6fffb2b5f05256\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyEditors/typesPropertyUi.js\":\"6bfeab0cedb79524\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/AddPropertyForm.js\":\"f1f99351aa8059bd\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/PropertyPicker.js\":\"12c7af7aa7d4e30e\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/PropertyRow.js\":\"7bfbd5d44fe4040c\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/Rows.js\":\"40e9456b1a052e5c\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/actions.js\":\"d167adf73ad601d2\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/declarationOnly.js\":\"dc97baf94697ee7c\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/layout.js\":\"1d6efead9032cd6f\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/model.js\":\"b67480ded7f22b64\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/shapeUi.js\":\"7705a8506e62f596\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/shapes.js\":\"dea0f1b77bf0854f\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/usePropertyEditingActivation.js\":\"aa058be3fde94928\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanel/visibility.js\":\"c850b104da9ae967\",\"/knowledge-medium/pr-preview/pr-1985/src/components/propertyPanelSections.js\":\"a8c6da56ada48d07\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/BlockEmbed.js\":\"c310709e14560211\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/BlockLink.js\":\"85cd3699df5e31c9\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/BlockRef.js\":\"daa33d00c4e07bde\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/CompactReferenceLink.js\":\"b2391ac5d21e2259\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/ReferenceLink.js\":\"42125aba40c3aaed\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/cycleGuard.js\":\"fd31ceeb1fa95cc7\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/cycleGuardContext.js\":\"c56b34be1e13a951\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/linkInteraction.js\":\"2eb8ac0eb8a5c3f3\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/referenceLayout.js\":\"7a1e81dd4a3c8769\",\"/knowledge-medium/pr-preview/pr-1985/src/components/references/useBlockRefAncestors.js\":\"a8fe32292b89d2cd\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/BlockGutter.js\":\"c4ab80ee42d1ce97\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/BlockInfoDialog.js\":\"0ef68bff013631cf\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/BlockReadText.js\":\"32ebf8a2c8703f62\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/BlockTypeBlockRenderer.js\":\"b329ee08b78f2f96\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/BulletHoverCard.js\":\"ffcabfc21f21a133\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/CodeMirrorContentRenderer.js\":\"630127fe8c36d477\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"c1a891a93b7c4b81\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/ColumnResizeHandles.js\":\"ca9e926199d9911c\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"91fcb29af124d4bb\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/DefaultBlockRenderer.js\":\"bb33f07dd45a7ca8\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/LayoutRenderer.js\":\"ce07493e3b33bd23\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/MarkdownContentRenderer.js\":\"107d1fd0d73f8a57\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/MissingDataRenderer.js\":\"acd03b27e52da6f6\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/PanelRenderer.js\":\"9d40c310d78ee115\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/PropertySchemaBlockRenderer.js\":\"9e041af987d17373\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/TopLevelRenderer.js\":\"49f9258c27348957\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/blockGutterMode.js\":\"7d23fa3083b19b95\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/blockTitleText.js\":\"22e23d6030a18d7f\",\"/knowledge-medium/pr-preview/pr-1985/src/components/renderer/layoutRootContext.js\":\"e1b980211804debc\",\"/knowledge-medium/pr-preview/pr-1985/src/components/typeChip/TypeChip.js\":\"47deb5597ea3cb82\",\"/knowledge-medium/pr-preview/pr-1985/src/components/typeChip/chipStyle.js\":\"dedcd2b615a86fe7\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/anchored-floating.js\":\"39673110dbec9c3e\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/button.js\":\"5c68c66585886d8a\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/card.js\":\"d249bf8862ab6c56\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/checkbox.js\":\"ed161792d24a3d57\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/collapsible.js\":\"0cc1cf89e1e04303\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/command.js\":\"332fe6c13eb8170a\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/context-menu.js\":\"d49f53a91b45edb0\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/dialog.js\":\"30a03904ce6914f1\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/dropdown-menu.js\":\"21f834de56daf970\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/floating-listbox.js\":\"3be8d4990a17ada6\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/index.js\":\"f38a4a87d9125be6\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/input.js\":\"916713357bfc4a37\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/kbd.js\":\"8ae8eb6ed1025fe6\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/label.js\":\"4ace48d9aafcf119\",\"/knowledge-medium/pr-preview/pr-1985/src/components/ui/textarea.js\":\"b6e223b4564780b8\",\"/knowledge-medium/pr-preview/pr-1985/src/components/useEditModeYieldKeepalive.js\":\"fd07b582dd97b782\",\"/knowledge-medium/pr-preview/pr-1985/src/components/util/BootFallback.js\":\"507068a49017d9f8\",\"/knowledge-medium/pr-preview/pr-1985/src/components/util/FocusedRowLazyMount.js\":\"8ee6264b9b88ecac\",\"/knowledge-medium/pr-preview/pr-1985/src/components/util/LazyViewportMount.js\":\"e9c3813d3fb0897d\",\"/knowledge-medium/pr-preview/pr-1985/src/components/util/LocalDbCorruptionFallback.js\":\"b18a64e4343958a4\",\"/knowledge-medium/pr-preview/pr-1985/src/components/util/error.js\":\"dc84ef343c85c99a\",\"/knowledge-medium/pr-preview/pr-1985/src/components/util/lazyMountRegistry.js\":\"cfa76461575b5284\",\"/knowledge-medium/pr-preview/pr-1985/src/components/util/suspense.js\":\"96880c9acc2f8423\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/CreateWorkspaceDialog.js\":\"bd44652b1a58603a\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/PendingInvitations.js\":\"65d79fe3f7e3fa6a\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/SyncProgress.js\":\"8cc7af7be2842ef9\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/UnlockProgress.js\":\"bfc33062eeca95da\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/WorkspaceKeyGate.js\":\"63e87395a85370fc\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/WorkspaceSettingsDialog.js\":\"f888b70ae9cbc044\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/WorkspaceSwitcher.js\":\"6c5adc5b687fc9fb\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/WorkspaceSyncGate.js\":\"506ad55493a431e7\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/conversion/ConversionFlow.js\":\"1a9b707ffe631ac8\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/conversion/ConversionFlowHost.js\":\"f9c2b47f0550a258\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/conversion/EncryptionSection.js\":\"06db21db980c1933\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/conversion/attachmentPrompts.js\":\"f4e90313b343d544\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/conversion/bundleFolderPrompts.js\":\"0ae9dae8fa3f8d7c\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/conversion/conversionFlowDeps.js\":\"64b49e34a4d09902\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/conversion/conversionFlowStore.js\":\"86db352bb556f1a0\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/conversion/flowUi.js\":\"8b8542d6735a871d\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/conversion/useConversionRun.js\":\"62e2ccc2bbde2a1a\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/keyUi.js\":\"cb08ae9251a04ab0\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/useCloseOnKeyLoss.js\":\"7cd9e3a9d208f033\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/useCloseOnServerE2ee.js\":\"7d024187c4b57825\",\"/knowledge-medium/pr-preview/pr-1985/src/components/workspace/workspaceUnlocked.js\":\"65ea2087570c34aa\",\"/knowledge-medium/pr-preview/pr-1985/src/context/backgroundSubtree.js\":\"a4e744a818c7ecf0\",\"/knowledge-medium/pr-preview/pr-1985/src/context/block.js\":\"01d755959bed931b\",\"/knowledge-medium/pr-preview/pr-1985/src/context/layoutWsContext.js\":\"f91147aaf84bbc11\",\"/knowledge-medium/pr-preview/pr-1985/src/context/propertyDisplay.js\":\"4116d0ec8e82b967\",\"/knowledge-medium/pr-preview/pr-1985/src/context/repo.js\":\"716e4cddf1351ed8\",\"/knowledge-medium/pr-preview/pr-1985/src/data/aliasClaim.js\":\"4bb1937deacffd74\",\"/knowledge-medium/pr-preview/pr-1985/src/data/aliasSeatNamespace.js\":\"19f3d2943d28f1c4\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/blockData.js\":\"9b879d34bdcf6150\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/blockType.js\":\"5f1937c0128508f3\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/changeScope.js\":\"bafe2d40d9f1c00e\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/codecs.js\":\"8dc495a42c87903b\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/derivedData.js\":\"5ba2a44aca3339f3\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/errors.js\":\"8d8f74de4023a227\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/events.js\":\"0a6645bea866fd07\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/handle.js\":\"ccdfe64f41bac659\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/index.js\":\"b22a4b86f53e516a\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/mutator.js\":\"78efe45684ce9afe\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/processor.js\":\"b1c247bd97ae82ab\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/propertySchema.js\":\"55a4cf1d833681a3\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/query.js\":\"ede7d99f864474ed\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/sameTxProcessor.js\":\"e3c26107c46a295d\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/schema.js\":\"ccdfe64f41bac659\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/tx.js\":\"ccdfe64f41bac659\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/typedBlockQuery.js\":\"27c57bf7df8b3536\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/user.js\":\"a42f26e3aeda4cc3\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/valuePresetCore.js\":\"483988209f5270b6\",\"/knowledge-medium/pr-preview/pr-1985/src/data/api/valuePresets.js\":\"35f9a4de031f40ca\",\"/knowledge-medium/pr-preview/pr-1985/src/data/attachmentCleanerIOVerb.js\":\"612ad1c3218c434e\",\"/knowledge-medium/pr-preview/pr-1985/src/data/block.js\":\"adafe005738eb57a\",\"/knowledge-medium/pr-preview/pr-1985/src/data/blockCache.js\":\"5fc471b5b4379151\",\"/knowledge-medium/pr-preview/pr-1985/src/data/blockId.js\":\"ff893284373cab08\",\"/knowledge-medium/pr-preview/pr-1985/src/data/blockLiveness.js\":\"e048f664f9478509\",\"/knowledge-medium/pr-preview/pr-1985/src/data/blockMerge.js\":\"96483c50f097cf21\",\"/knowledge-medium/pr-preview/pr-1985/src/data/blockSchema.js\":\"caf71c5451b61498\",\"/knowledge-medium/pr-preview/pr-1985/src/data/blockTypeLookup.js\":\"0a6c5db26afd1106\",\"/knowledge-medium/pr-preview/pr-1985/src/data/blockTypes.js\":\"029e3540dc66f5f0\",\"/knowledge-medium/pr-preview/pr-1985/src/data/childrenView.js\":\"16920ead3a95a6eb\",\"/knowledge-medium/pr-preview/pr-1985/src/data/clientContext.js\":\"3cacd3d4f577ffea\",\"/knowledge-medium/pr-preview/pr-1985/src/data/dbFileSiblings.js\":\"cb90ac1f2732d58c\",\"/knowledge-medium/pr-preview/pr-1985/src/data/definitionSeeds.js\":\"520de928b57383e1\",\"/knowledge-medium/pr-preview/pr-1985/src/data/derivedIds.js\":\"c4953eebcfe4624a\",\"/knowledge-medium/pr-preview/pr-1985/src/data/drawnSubtree.js\":\"11f6db6e80d269f5\",\"/knowledge-medium/pr-preview/pr-1985/src/data/facetBridge.js\":\"f18db23261e5901f\",\"/knowledge-medium/pr-preview/pr-1985/src/data/facets.js\":\"9f68eb52857a859f\",\"/knowledge-medium/pr-preview/pr-1985/src/data/globalState.js\":\"bf46d4587eb7f8fd\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/aliasClaimRederiveProcessor.js\":\"ad121cf819938ea0\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/ancestorBatch.js\":\"c3b15606b6e90749\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/blockTypeTypeifyProcessor.js\":\"8ead8cfbf38afdd7\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/clientSchema.js\":\"c2d62e6f653ee103\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/commitPipeline.js\":\"ab74197d5077be5e\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/devAssertions.js\":\"a299367b5e3796e9\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/firstSync.js\":\"d9fa2588bb10cec9\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/freshInitialLoad.js\":\"b3d548ee5edcc255\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/graphBackfillClaim.js\":\"92b734213dcb7b44\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/handleStore.js\":\"e3bca836a490988d\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/idleMarkerJobs.js\":\"55db6f0a156d5bd5\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/initialDownload.js\":\"59195d2f84080920\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/initializeClientDatabase.js\":\"64f12ece3b591588\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/jsonCanonical.js\":\"07b0601c95cf1fa1\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/kernelInvalidation.js\":\"5b70368ec26b69e0\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/kernelProcessors.js\":\"4ac1343c20ef775a\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/kernelQueries.js\":\"bb6d446577b867cf\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/mergeTypeMembershipProcessor.js\":\"322657e6781b3d3d\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/normalizeReferencesProcessor.js\":\"98e5ab3c10c83bc7\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/poolInstrumentation.js\":\"0c383696939ad10c\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/processorRunner.js\":\"1150d08c84874ada\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/propertyCellBackfill.js\":\"f036d846db891ee6\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/propertyChildMint.js\":\"a8da7576fad0a71e\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/propertyChildrenProcessor.js\":\"86fc73563ffe7c42\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/propertyDefinitionChangeProcessor.js\":\"dce92a94739148ca\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/propertyDefinitionSynthesis.js\":\"497a4a4835af9ae8\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/propertyKeyScan.js\":\"015f2f05ec1bb80c\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/propertySchemaResolution.js\":\"f24e2a3bf8e3288b\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/propertyValueEdits.js\":\"8cf9760e0a7be3ca\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/raiseProtocol.js\":\"8f3fd34240491b3b\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/readBatch.js\":\"5fe8bcf8e7a2d30f\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/readerCatchUp.js\":\"a1124e09cc701b02\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/refProjection.js\":\"b8e3a9f8e271ffe5\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/referenceTargetLookups.js\":\"c13a9bad81cfa705\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/referenceTargetProcessor.js\":\"17e99c101748ca4d\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/replayMerge.js\":\"ab0b397c992dbee5\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/sqlBinds.js\":\"83076111d8bb31a1\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"b92e308b348123f0\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/syncObserver/arrivalProcessors.js\":\"343ce839c6dc42c5\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/syncObserver/invalidate.js\":\"441a528e5fbe0fe1\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/syncObserver/materialize.js\":\"0505b76f26f10a93\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/syncObserver/observer.js\":\"47f5e3711c94fa03\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/syncObserver/reconcile.js\":\"2a3c68734189650d\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/timingMetrics.js\":\"d2707a2dcc25723e\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/treeQueries.js\":\"7118f320a4d42897\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/txEngine.js\":\"4dd1cd5776ab2fbd\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/txSnapshots.js\":\"b1b114b194797fea\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/typedBlockQuery.js\":\"79ca9949771811e6\",\"/knowledge-medium/pr-preview/pr-1985/src/data/internals/undoManager.js\":\"c4a9830c1ceadc84\",\"/knowledge-medium/pr-preview/pr-1985/src/data/invalidation.js\":\"c301e7ebd4250ff0\",\"/knowledge-medium/pr-preview/pr-1985/src/data/kernelDataExtension.js\":\"7d18f62c52f2757b\",\"/knowledge-medium/pr-preview/pr-1985/src/data/kernelPage.js\":\"72e196ab9959b515\",\"/knowledge-medium/pr-preview/pr-1985/src/data/kernelValuePresetCores.js\":\"a967aaa049123caa\",\"/knowledge-medium/pr-preview/pr-1985/src/data/localDbCorruptionSignal.js\":\"3f662cc395f3bd0b\",\"/knowledge-medium/pr-preview/pr-1985/src/data/localDbStorage.js\":\"e801a85c4160a157\",\"/knowledge-medium/pr-preview/pr-1985/src/data/localDbVfs.js\":\"3f8d9f0bc16f2306\",\"/knowledge-medium/pr-preview/pr-1985/src/data/localSchema.js\":\"30621dd966bcddd4\",\"/knowledge-medium/pr-preview/pr-1985/src/data/maintenance.js\":\"9264a98f0663a554\",\"/knowledge-medium/pr-preview/pr-1985/src/data/mergeProperties.js\":\"50041b2cc3c4e187\",\"/knowledge-medium/pr-preview/pr-1985/src/data/metricsConsoleHook.js\":\"800b4a217677d79c\",\"/knowledge-medium/pr-preview/pr-1985/src/data/migrationsPage.js\":\"70a631e041eb7d1b\",\"/knowledge-medium/pr-preview/pr-1985/src/data/mutators.js\":\"4f2fb768a3eba9f0\",\"/knowledge-medium/pr-preview/pr-1985/src/data/orderKey.js\":\"a3ced05e33453d9f\",\"/knowledge-medium/pr-preview/pr-1985/src/data/orderKeyPlacement.js\":\"d6f5946922dff86b\",\"/knowledge-medium/pr-preview/pr-1985/src/data/outlineSurface.js\":\"1e3163b86e87dcba\",\"/knowledge-medium/pr-preview/pr-1985/src/data/pendingEditorContent.js\":\"6fa9ce6a1159f4cb\",\"/knowledge-medium/pr-preview/pr-1985/src/data/pendingUploadsSql.js\":\"bd1290a8901273d8\",\"/knowledge-medium/pr-preview/pr-1985/src/data/pluginStateExtensions.js\":\"17f7369a9773fd03\",\"/knowledge-medium/pr-preview/pr-1985/src/data/powerSyncLogger.js\":\"f4329edecf4ba06d\",\"/knowledge-medium/pr-preview/pr-1985/src/data/projectorRuntime.js\":\"3347190260f3f690\",\"/knowledge-medium/pr-preview/pr-1985/src/data/properties.js\":\"994dfdf3a6a3b44c\",\"/knowledge-medium/pr-preview/pr-1985/src/data/propertiesPage.js\":\"0350ebe2e2e316dd\",\"/knowledge-medium/pr-preview/pr-1985/src/data/propertyChildren.js\":\"c815e83813ff3bfd\",\"/knowledge-medium/pr-preview/pr-1985/src/data/propertyDefinitionFanout.js\":\"8fe72f799a861c89\",\"/knowledge-medium/pr-preview/pr-1985/src/data/propertyDefinitionMetadata.js\":\"526c537ebc1771b2\",\"/knowledge-medium/pr-preview/pr-1985/src/data/propertyDefinitionRegistry.js\":\"0ddc3530251fbcbb\",\"/knowledge-medium/pr-preview/pr-1985/src/data/propertyDisplayMode.js\":\"bba3880caa67f451\",\"/knowledge-medium/pr-preview/pr-1985/src/data/propertyRowCreation.js\":\"6ac68d22323c7130\",\"/knowledge-medium/pr-preview/pr-1985/src/data/propertySchemaCreation.js\":\"b882fac53a770b32\",\"/knowledge-medium/pr-preview/pr-1985/src/data/propertySeeds.js\":\"66af3bd9ee6e029e\",\"/knowledge-medium/pr-preview/pr-1985/src/data/recentsPage.js\":\"a48e704820ef5f0d\",\"/knowledge-medium/pr-preview/pr-1985/src/data/refTargetComparableProperty.js\":\"a2017a5d54580c4b\",\"/knowledge-medium/pr-preview/pr-1985/src/data/referenceBlock.js\":\"c4ea6bece070f3e0\",\"/knowledge-medium/pr-preview/pr-1985/src/data/rejectedUploads.js\":\"a19dc65a465f484b\",\"/knowledge-medium/pr-preview/pr-1985/src/data/releasePowerSyncConnection.js\":\"bd9ceb1184e3601a\",\"/knowledge-medium/pr-preview/pr-1985/src/data/repo.js\":\"6feefef035ccdcc4\",\"/knowledge-medium/pr-preview/pr-1985/src/data/repoProvider.js\":\"bcee1be65feb4090\",\"/knowledge-medium/pr-preview/pr-1985/src/data/rowProperty.js\":\"907ec20fc72d3a1a\",\"/knowledge-medium/pr-preview/pr-1985/src/data/searchFilter.js\":\"9fcc304a70a9e28c\",\"/knowledge-medium/pr-preview/pr-1985/src/data/seedIdentityLedger.js\":\"b94e579572d8ee3c\",\"/knowledge-medium/pr-preview/pr-1985/src/data/stateBlocks.js\":\"9c7f502b0abc9530\",\"/knowledge-medium/pr-preview/pr-1985/src/data/structuralEditPolicy.js\":\"d105926a3614de21\",\"/knowledge-medium/pr-preview/pr-1985/src/data/structuralInsert.js\":\"f3a83ff21e017e4a\",\"/knowledge-medium/pr-preview/pr-1985/src/data/subtreeDelete.js\":\"d968df7c16110b20\",\"/knowledge-medium/pr-preview/pr-1985/src/data/syncStreamLock.js\":\"9d328f1a96359a5b\",\"/knowledge-medium/pr-preview/pr-1985/src/data/syncedTableSqlRecognizer.js\":\"ba025f51043f5c81\",\"/knowledge-medium/pr-preview/pr-1985/src/data/syncedTableWriteGuard.js\":\"1a09aec7a94568c8\",\"/knowledge-medium/pr-preview/pr-1985/src/data/targets.js\":\"e71eb3adcb28719d\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typeColors.js\":\"0d13c5fd7852c6c9\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typeDefinitionMetadata.js\":\"6e6305f9d59209d8\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typeDefinitionRegistry.js\":\"9605724181ead076\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typeExtraction.js\":\"abbab64f4e7af2d9\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typeInitialValues.js\":\"c4b3160114aba398\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typePropertyGroups.js\":\"c8f9743f59ab67c7\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typeSeeds.js\":\"f0643d9854450698\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typeTagger.js\":\"adbdfbf6548762f6\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typedRecords.js\":\"dffeeab53f16ea98\",\"/knowledge-medium/pr-preview/pr-1985/src/data/typesPage.js\":\"988c4993e60d5e18\",\"/knowledge-medium/pr-preview/pr-1985/src/data/userPrefs.js\":\"500e75657dc622d3\",\"/knowledge-medium/pr-preview/pr-1985/src/data/userSchemasService.js\":\"dfe2b8db6893ed90\",\"/knowledge-medium/pr-preview/pr-1985/src/data/userTypesService.js\":\"8c210197025c5d79\",\"/knowledge-medium/pr-preview/pr-1985/src/data/valuePresetRegistry.js\":\"7ea76ae1f56bae59\",\"/knowledge-medium/pr-preview/pr-1985/src/data/visibleChildren.js\":\"ec0d7dedef7507ee\",\"/knowledge-medium/pr-preview/pr-1985/src/data/workspaceConversion.js\":\"ab4367f1a70d680b\",\"/knowledge-medium/pr-preview/pr-1985/src/data/workspaceFirstSync.js\":\"04f1dd3a35b09a2e\",\"/knowledge-medium/pr-preview/pr-1985/src/data/workspaceIdNamespace.js\":\"75ab8c7d396336bc\",\"/knowledge-medium/pr-preview/pr-1985/src/data/workspaceSchema.js\":\"d66dff2ef8b4a6d7\",\"/knowledge-medium/pr-preview/pr-1985/src/data/workspaces.js\":\"cf11f11392212263\",\"/knowledge-medium/pr-preview/pr-1985/src/data/writeAheadLog.js\":\"1c5f39c6e962f00d\",\"/knowledge-medium/pr-preview/pr-1985/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/BlockPasteShellDecorator.js\":\"5a9e16c6096c2f65\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/atTrigger.js\":\"0125e247e1d2efb3\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/autocomplete.js\":\"3c07ada22a714972\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/codeMirrorExtensions.js\":\"1b757927ac8f9181\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/contentFlush.js\":\"48462189af1f3500\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/defaultInteractions.js\":\"efc2e2daa2114cd2\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/editSettleSignal.js\":\"eb8e9381dcf5e16c\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/insertImage.js\":\"a62caf92c481373d\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/referenceCompletionRange.js\":\"d6b448661aed0d41\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/referenceTargetTypes.js\":\"0870607d89d29e90\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/syntaxContext.js\":\"543d144365bbb582\",\"/knowledge-medium/pr-preview/pr-1985/src/editor/triggerMatch.js\":\"45866753200aa66b\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/AppRuntimeProvider.js\":\"d65230f8e0411374\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/BlockFocusShellDecorator.js\":\"de8c4e4b33063af3\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/ExtensionRenderBoundary.js\":\"19553feff92ed5cc\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/PanelContentRecovery.js\":\"2a943175b389e588\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/apiCatalog.js\":\"c4e63cf5dcb47319\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/appRuntimeController.js\":\"88dea84a32260f5c\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/approveExtensionHere.js\":\"815ddb675957dd0f\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/armedCutAppMount.js\":\"69d66e8981791848\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/batchableKeyedStore.js\":\"409d90b9f0560fac\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/blockInteraction.js\":\"ba11868b530203e5\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/blockSelectionAction.js\":\"34228de4f73ca6c6\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/buildApprovalRecord.js\":\"dcf259c49b243318\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/compileExtensionModule.js\":\"7b2606482c6a3f73\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/compiledModuleCache.js\":\"2160e1264114fe48\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/confirmExtensionApproval.js\":\"b531937dbbce4a16\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/continuousGestures.js\":\"68f3a06b585b2dda\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/core.js\":\"3e316da80f767f05\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/defaultRenderers.js\":\"d4af6eac81e2a256\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/definitionFanoutAppMount.js\":\"2e24e35201aeaae0\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/dialogAppMount.js\":\"1e19f6a384a55cf2\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/dynamicExtensionSeeds.js\":\"bb2239320d36ec00\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/dynamicExtensions.js\":\"f9a6dfe6ca8e81b1\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/exampleExtensions.js\":\"761371deef501e64\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/extensionApprovalStatus.js\":\"378b2372952a1dc3\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/extensionImportPolicy.js\":\"e889d55004efe48f\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/extensionLoadErrorToast.js\":\"d5b6377c3d139bfa\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/extensionLoadErrors.js\":\"b3858ccde32321c8\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/extensionLookup.js\":\"3b4f72007efc10f2\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/extensionToggles.js\":\"0c141f8554977330\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/extensionUtilitiesCss.js\":\"705c17212b4507f2\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/kernelPageDeletionGuard.js\":\"554892b1e603f37d\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/liveRuntime.js\":\"eaa2b104747b33ea\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/normalizeExtensionSource.js\":\"ddfe732623bacea7\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/openExtensionsSettings.js\":\"1d38669d2bf51ffa\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/overridesCache.js\":\"a433f721d171ce68\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/pluginIds.js\":\"0af1ed3b414ffaba\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/processorRejectionToast.js\":\"eb9b37f542db5815\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/runtimeActions.js\":\"20255800889317f2\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/runtimeContext.js\":\"a119ced8821ddfd6\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/staticAppExtensions.js\":\"d406654b66cc27b2\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/staticDataExtensions.js\":\"b64ef8cc6be32699\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/toastAppMount.js\":\"6beb3a35e206ede9\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/transpileExtension.js\":\"6500c658813f0c4d\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/useOverrides.js\":\"6075ad5408804015\",\"/knowledge-medium/pr-preview/pr-1985/src/extensions/useShortcutSurfaceActivations.js\":\"4891ab625c8a76c2\",\"/knowledge-medium/pr-preview/pr-1985/src/facets/discoverToggleTree.js\":\"7db1d7d07dfdf0c3\",\"/knowledge-medium/pr-preview/pr-1985/src/facets/facet.js\":\"1a59b174db26b1de\",\"/knowledge-medium/pr-preview/pr-1985/src/facets/resolveAppRuntime.js\":\"7c8ab6fcb8fa23be\",\"/knowledge-medium/pr-preview/pr-1985/src/facets/runtimeEvents.js\":\"67992ae184daf616\",\"/knowledge-medium/pr-preview/pr-1985/src/facets/togglable.js\":\"816d929e0d822669\",\"/knowledge-medium/pr-preview/pr-1985/src/facets/variantFacet.js\":\"ed6193a554742db5\",\"/knowledge-medium/pr-preview/pr-1985/src/facets/verbFacet.js\":\"27314b9661b58ff9\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/block.js\":\"b16ca156dab70a9f\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/focusedChild.js\":\"58634eca33e7edf9\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/propertySchemas.js\":\"6155330c7ef2cda2\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/typeRegistry.js\":\"e6a397c4f8a49790\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useAncestorCrumbs.js\":\"08bfb7a2240c4cfe\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useAutocompleteListbox.js\":\"8937d1c798c26ce3\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useDebouncedSearch.js\":\"7fc28be21e68c49f\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useDebouncedValue.js\":\"322daaf23eb1d12a\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useFacetValue.js\":\"77fe0ee3051c8f25\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useIsFocalRender.js\":\"17d98e8e257c0cd3\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useIsReadOnly.js\":\"01d3664334c3c3d4\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useMaterializeBacklog.js\":\"83bd0934c9366bc9\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useMinuteClock.js\":\"7fe1373e587aef50\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/usePanelLayoutProjection.js\":\"5fd2f198784541b9\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/usePendingInvitations.js\":\"436f3410360eb263\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useRendererRegistry.js\":\"893f5bdd1f8577e5\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useRetainedFieldRows.js\":\"5ee77244d6dbb9ca\",\"/knowledge-medium/pr-preview/pr-1985/src/hooks/useWorkspaces.js\":\"bd8d6a6f954cd98e\",\"/knowledge-medium/pr-preview/pr-1985/src/lib/utils.js\":\"934c558c8e9c8bf7\",\"/knowledge-medium/pr-preview/pr-1985/src/main.js\":\"5fe3471631994e57\",\"/knowledge-medium/pr-preview/pr-1985/src/markdown/MarkdownImage.js\":\"bfb4509bebde23db\",\"/knowledge-medium/pr-preview/pr-1985/src/markdown/blockSeparators.js\":\"8aee6f917d6536c0\",\"/knowledge-medium/pr-preview/pr-1985/src/markdown/context.js\":\"b182eb8c1827b1e0\",\"/knowledge-medium/pr-preview/pr-1985/src/markdown/defaultMarkdownExtension.js\":\"aaf23aa9902908e4\",\"/knowledge-medium/pr-preview/pr-1985/src/markdown/extensions.js\":\"6d75958f987c5ca7\",\"/knowledge-medium/pr-preview/pr-1985/src/markdown/renderMarkdownHtml.js\":\"9db0602806452d3b\",\"/knowledge-medium/pr-preview/pr-1985/src/minimal-editor.js\":\"abd4b160cf19ff1e\",\"/knowledge-medium/pr-preview/pr-1985/src/paste/armedCut.js\":\"aa84b2b08a255306\",\"/knowledge-medium/pr-preview/pr-1985/src/paste/captureMediaVerb.js\":\"e64dd1be393040ae\",\"/knowledge-medium/pr-preview/pr-1985/src/paste/clipboard.js\":\"31895611f813e577\",\"/knowledge-medium/pr-preview/pr-1985/src/paste/decision.js\":\"28e50eb6cadabeef\",\"/knowledge-medium/pr-preview/pr-1985/src/paste/operations.js\":\"4fa4df5891e4075f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/account-header/AccountHeaderItem.js\":\"2eb9425b08166879\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/account-header/index.js\":\"32f250e19201b68a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"c274ee654bc57f1f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/askAgent.js\":\"2cbc7e64ed50789a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/askedStore.js\":\"18c871cc9bf77123\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"058d5ad357c33c29\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/chipState.js\":\"bc37daa38414ce68\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/dataExtension.js\":\"c891369704be9563\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/index.js\":\"580130dc3083a84b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"0fbe80f627fbd19f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/retryAgent.js\":\"c959b065a308557a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-dispatch-companion/schema.js\":\"2e74c15b01917789\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/AgentTokensDialog.js\":\"2af23047b36c381c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/BridgePairingDialog.js\":\"1076c6fcd2d0078a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/addMedia.js\":\"5efee29cc11117db\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/backlinks.js\":\"134c2a028bee45e5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/block.js\":\"30dbdadff25dfa9f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/context.js\":\"2eda233f591ad21d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/displayIds.js\":\"0ec8e8ee47ddd475\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/index.js\":\"ed60c9a53f382933\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/outline.js\":\"919d7ecf996335d2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/properties.js\":\"3d6474c74486e54c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/refs.js\":\"0560ccaac296fed1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"5f4cc3e16b354e79\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/search.js\":\"c1470f486f54402c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/shared.js\":\"2e3ed5383245b4fd\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"6c26dbd13b371d44\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentViews/text.js\":\"006f61add186130b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/agentWrites.js\":\"bba261e873799688\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/authoringCatalog.js\":\"3593021cd1852e57\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/blockRefTargets.js\":\"b6b892723daa174f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/bridge.js\":\"7dc76f138e7e07a9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/bridgeLoop.js\":\"fdcbdc23811bcbe8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/changeHistory.js\":\"1a9da3503e03c07a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/commands.js\":\"8d20791c77253551\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/commentsCommands.js\":\"183e8b3ff9c7037d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/dataExtension.js\":\"7a75f2328c049013\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/dataModelGuide.js\":\"549f3f3c6c6c25ed\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/dayPropertyInputs.js\":\"0fd42dc547f068dc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/describeRuntime.js\":\"d78c403cce684c25\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/extensionLint.js\":\"c91abd0886792e07\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/grainAudit.js\":\"71e413a1890bd090\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/healthCommand.js\":\"acee7de5ccd17b7a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/index.js\":\"e0a3851c48733045\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/presetIdentity.js\":\"04e720f5c17a7623\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"2b6124e8306afe62\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/readMedia.js\":\"8eaa756ef8038eaf\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/schema.js\":\"91a2ff381c1086f6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/serialization.js\":\"23297336ee754b99\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/targets.js\":\"06486ad516e255b8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/tokens.js\":\"9bc393258ffa0829\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/watchEvents.js\":\"9bf152a27f3824e7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/workspaceGuard.js\":\"72f83459f91ef43b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/agent-runtime/writeCommands.js\":\"6737c62528ec5add\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/alias/AliasCollisionToast.js\":\"6e3d8895a186aba5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/alias/DuplicateNameBanner.js\":\"399735d6b4177249\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/alias/collisionMerge.js\":\"4cf0bdc03d219bd5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/alias/dataExtension.js\":\"047f92bd6af0ca10\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/alias/index.js\":\"f22de7f0c14b780c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/alias/mergeCollisionAction.js\":\"d960f61e9dc17743\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/alias/pageStyling.js\":\"77964cc4fba117bf\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/alias/rejectionToast.js\":\"e936939240f8e39a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/alias/syncProcessor.js\":\"cb0e30a85e2b44b0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/actions.js\":\"e98e75582c9b9ce2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/addComment.js\":\"a223aea17f449f1f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/anchor.js\":\"936a3b4fd3bb82b0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/anchorState.js\":\"40dcd4b31c266381\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/commentCard.js\":\"8a8dafca25784047\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/commentLinks.js\":\"866733651d19d88f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/commentMoveActions.js\":\"71bac34be2b8e497\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/commentTargetPicker.js\":\"00fbcf93cd94960c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/confirmThreadDeletion.js\":\"d851176847c56a24\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/container.js\":\"01f0f240b924e9f7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/dataExtension.js\":\"c356e7f3395c0829\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/deleteComment.js\":\"8815356446719a07\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/highlights.js\":\"5f4e0e5bdc2e9497\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/index.js\":\"a96094b471d19f54\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/linkedCommentsPill.js\":\"e94dff48ac78b4cd\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/margin.js\":\"f21fb5c2fa59d35c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/marginAnchorLinks.js\":\"a36f1cd4f1191855\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/marginSchema.js\":\"8dbdb55e2b153be9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/newComment.js\":\"008b53afa9bdf377\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/placement.js\":\"43ec0d5b797a4f06\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/queries.js\":\"14a975be0a62226f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/quotePosition.js\":\"7dbe10c7dcadbf5e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/quotedIn.js\":\"78a4964f5cb62319\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/quotedRange.js\":\"4a745e5671fc8334\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/rangeRefs.js\":\"f0546bc5a41375ea\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/readHighlights.js\":\"f59eb6ea5e7a731d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/readSelection.js\":\"5bfa16243c4b1988\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/readSelectionUi.js\":\"2dac1386932953ba\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/reanchor.js\":\"24acea1dcdf1aa1f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/schema.js\":\"f4a049beda1eaaa2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/scope.js\":\"6f0aa8e24f8c7e19\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/scopeThreads.js\":\"f605d1e4b1079efa\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/splitRetarget.js\":\"c14b53130b53fd94\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/suggestionCard.js\":\"58143cca38a9492c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/suggestions.js\":\"7904339b1fc24e5c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/summaries.js\":\"4a2ef8c376590369\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/summaryBatch.js\":\"79dab83ebd9d4b59\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/surface.js\":\"5e43f0412659f62d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/threadNavigation.js\":\"7d58f2ac38f9b591\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/threads.js\":\"2bd2cb5cacfe0ab9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/ui.js\":\"6701ed19a27f8b2c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/annotations/uiStore.js\":\"31870118efe70e30\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/app-intents/appIntents.js\":\"2932d4fcb7b5e8ed\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/app-intents/confirmSharedContent.js\":\"aa821205332ffa98\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/app-intents/index.js\":\"c82050f9531b5c07\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/app-update-prompt/index.js\":\"10ecfdcec7c4f881\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/app-update-prompt/status.js\":\"50a5f9435b01c54f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"48f9eab81b902bc0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/MediaBlockRenderer.js\":\"b829d5452eee37d6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/MediaDownLaneReplicator.js\":\"1739487b04725cc9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/MediaUploadReconciler.js\":\"07ccfefd6a2f98a0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/assetDownLane.js\":\"9d5ae615a6f3d0b7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/assetResolver.js\":\"10021e308641f24b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/assetUpload.js\":\"3113bd3ce2adf0da\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/attachmentCleanerIO.js\":\"2812d7efa3331b5d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/audit/supabaseAuditIO.js\":\"72cd6ad75439348d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/blobStore.js\":\"922f1f25d5f7b4b0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/browserMedia.js\":\"6de03c6061aacc5d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/byteStore.js\":\"825e552513c613cc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/cleanerIO.js\":\"be03aa0d5975a92f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/cleanupAttachments.js\":\"f15afed8e93c1f9a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/dataExtension.js\":\"a0571ae7a4905a32\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/downLane.js\":\"4063c01359b92a56\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/index.js\":\"df5236a80755f8d2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/insertImageContribution.js\":\"b54772c4157dd52c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/laneArming.js\":\"1cb25ea5d5e05443\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/laneLock.js\":\"1854ffa924a18076\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/mediaBlock.js\":\"392cff8b215a3f8d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/mediaCapture.js\":\"9ae194b801e1e857\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/mediaLanes.js\":\"98904746b7d6e949\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/mediaViewers.js\":\"7ded59fad179e743\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/mediaViewersFacet.js\":\"d86e7cd08216e377\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/pasteCapture.js\":\"edc70f937c747775\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/resolver.js\":\"d756e516c812c82f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/retryUploadsAction.js\":\"36cc20f95210d976\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/storagePaths.js\":\"55e89d8452cd3c63\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/uploadDrain.js\":\"c811ab57f8453a7b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/uploadLaneStatus.js\":\"33b15347a5ab577d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/uploadReconcile.js\":\"139f2ceae69fd87b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/uploadRecovery.js\":\"1c2c0ea9aeeb9fc0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/uploadStore.js\":\"f991f7354533f60a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/attachments/useAssetObjectUrl.js\":\"bdfe3456da4ef0e5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"1f5a38febca880b0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks-view/BacklinksViewSection.js\":\"079d66cc4661ed59\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks-view/facet.js\":\"24af0b1ee62f4b63\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks-view/index.js\":\"893d8e556beeaf76\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks-view/prop.js\":\"b8ce9b1fdd364dd7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/BacklinkFilters.js\":\"df507d9604190e35\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"eadcf9127896154a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/BlockEntry.js\":\"609b984bc1f64486\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/LinkedReferences.js\":\"61a8eb10eca5609d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"8f9a2dd641519e4b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/dailyNoteDefaults.js\":\"8f2fae4f5589eb3d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/dataExtension.js\":\"5f4512d94151ee8a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/edgeExclusions.js\":\"32be2266fe0ae188\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/filterProperty.js\":\"a9d11f060f4752ab\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/index.js\":\"2e254e6541a05ad7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"7fd0f0a94f6ee9a2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/inline-counts/applies.js\":\"a1347b64558db808\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/inline-counts/countQuery.js\":\"3adfcd3eb6f9d909\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/inline-counts/expansionStore.js\":\"c97aa9b2d7a4fe25\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/inline-counts/index.js\":\"6ccc63ac8f5ce92e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"ac93212b1d3b9d33\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/presentationInvalidation.js\":\"7a1f9e12ecde0e52\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/propertyEditorOverride.js\":\"2b6cc86ec2d8a5e6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/propertyFilter.js\":\"ca3e6ddb08e95243\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/query.js\":\"687c824483d0f150\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/resolveFilter.js\":\"c35dae67e2479b59\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/sourceBatch.js\":\"696a2b3f76770897\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/sources.js\":\"f3f85e89e4e40dcc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/useBacklinks.js\":\"ad3d55ee41151bb7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"9200f61609828fae\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/birthday/BirthdayCelebration.js\":\"0709864eb950232d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/birthday/BirthdayOverlay.js\":\"f287e1cbe4d83428\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/birthday/gate.js\":\"a7561265f9796590\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/birthday/index.js\":\"5c59b4d1297c5403\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/birthday/wolfTheme.js\":\"e3bf7d74a1eaa07b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-drag/BlockDragLayer.js\":\"14d03e5f6f720112\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-drag/dragController.js\":\"fe4a83126371d0f1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-drag/dropTarget.js\":\"43c559013fd7ed7a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-drag/index.js\":\"5f15d40f931463ab\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-drag/projection.js\":\"958c96ecae449b2b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-info/BlockMetaCard.js\":\"1d5a371bccf6cb37\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-info/index.js\":\"0c4f392c2e0b20ee\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-tagging/AddTagDialog.js\":\"a233ee92fd6aada7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"8f470ac7db2e1ee1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-tagging/TagNameIssueHint.js\":\"3541b41cb7971302\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-tagging/addTagAction.js\":\"9d184a19270dab0b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-tagging/appendTag.js\":\"5ee8c1ea7dbba9e0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-tagging/config.js\":\"5b34009d8a5b324d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-tagging/dataExtension.js\":\"b8b7fce63c5d0e80\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-tagging/index.js\":\"f16c91d842e19d61\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/block-tagging/propertyEditorOverride.js\":\"6a4c0f522c508c61\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/breadcrumbs/BreadcrumbList.js\":\"8eb17c56024ea2e1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"b19aeb104a3e2585\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/breadcrumbs/Breadcrumbs.js\":\"dcd23dcacdedd76a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"17a9c2b34e5b5e98\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"6e2d5b40765ca0d3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/breadcrumbs/index.js\":\"5e6e863bad1a9f74\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"cb30e021fad680ad\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/CharacterCountItem.js\":\"c5c4e8517cbfc866\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/ProfilePropertyEditor.js\":\"745ca6c075804e97\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/actions.js\":\"ea164dbdcc2dcdfd\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/blockType.js\":\"067ee667d6fc57fc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/charCount.js\":\"41d97cba2177e990\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/dataExtension.js\":\"3ad9ef0d4aa2e95b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/index.js\":\"cdc5aa0d8a010781\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/profiles.js\":\"1c863beddc3d4e8b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/properties.js\":\"a62848eec00e2664\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/subtree.js\":\"9fef1026ffa993c8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/character-counter/textCounts.js\":\"02636d73cc3ff34e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/colemak-keybindings/index.js\":\"e732b0fcf45f99a6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/command-palette/CommandPalette.js\":\"bc46331a0f41a19c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/command-palette/HeaderItem.js\":\"a88ef2af75aa6c10\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/command-palette/context.js\":\"b225cc1bda8d4e34\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/command-palette/index.js\":\"f7c2cdfae3ebb84f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/command-palette/selection.js\":\"06216e88258f8823\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/command-palette/toggleStore.js\":\"d67d09b5ed49c349\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/command-palette/useCommandPaletteActions.js\":\"70cd787797143750\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/ContributorBadges.js\":\"a39a21777343e671\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/ProfilePicture.js\":\"5ea89816ba69c981\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/author.js\":\"ffcc3cca1b464417\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/codeMirrorExtensions.js\":\"b1edfde10888eef6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/dataExtension.js\":\"159d77d0c8ea1175\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/index.js\":\"64ad54f406d6385d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/mentionAutocomplete.js\":\"bec46f5cfb89a25f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/processor.js\":\"9f5f8050642c8b69\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/profiles.js\":\"c30e627b0e0854f2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/queries.js\":\"af93eee6f0df0d13\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/schema.js\":\"6766ab0abb3d2f2d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/contributors/useCommentAuthor.js\":\"2f7ed14960ddc788\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"60ac8513f4313ee8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/cursor-follows-scroll/followOrigin.js\":\"0525580e4c70d0eb\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/cursor-follows-scroll/index.js\":\"a527a24710ea6bfd\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"f0089c2fddfb99c1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"a6552cb63568cd41\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/CalendarGrid.js\":\"6303e8bddabfe8f8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/DailyNotePicker.js\":\"2d1a72e281b3a9ff\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"68a2fe20b07e4e56\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/DateNavDecorator.js\":\"14a92acee8d903aa\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/DateScrubOverlay.js\":\"dcd49241eafcef0c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/DayPropertyControl.js\":\"a4a1567e3e81fc94\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/DayValueReferenceControl.js\":\"7f611cc1e66ae719\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/HeaderItem.js\":\"22cd49ca62793fcb\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/ReschedulePicker.js\":\"62daafe0f1b2e93b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/SpreadDatesDialog.js\":\"294f612231b4ca9b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/actions.js\":\"a4960269f772f56e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/blockDateAdapter.js\":\"e436ab23041e1adc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/calendar.js\":\"a094f43feee29f13\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/dailyNotes.js\":\"68babf61e7a6e1b0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/dataExtension.js\":\"959d39134bb0e2b7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/dateScrubActions.js\":\"76c26ab9de09f878\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/dateScrubGesture.js\":\"eeea380bcaff3823\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/dateScrubGestureActions.js\":\"a5cb61006911b702\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/dateScrubRecognizer.js\":\"6795e6b3da751e8d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/dayProperty.js\":\"24f8939249ba1c16\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"082613ed7d80db8b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/deletionGuard.js\":\"66023609bb03353b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/dueQuery.js\":\"4699aa757ddf7480\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/index.js\":\"8af02663ca38efdc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/landing.js\":\"cfc97b8a848ce07f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/localSchema.js\":\"058faff22cbf1b3f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/referenceDateAdapter.js\":\"4fe461cee20957f6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/rescheduleAction.js\":\"ec7c30c264af7823\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/schema.js\":\"329cc0495cd60ccb\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/spreadBlockDates.js\":\"b83ebebcd57fe0c7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/spreadDatesAction.js\":\"79509a5153564517\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/today.js\":\"dc2035532e784a63\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"68ca07f71138048c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"34697c351a66b6fe\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/audit.js\":\"20bd85c8078f8cb8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/auditAction.js\":\"d7057ce3252a436a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/auditRanges.js\":\"3de4f8cec2d32c54\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/diagnosticsSource.js\":\"765408d042adcc0f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/divergenceScan.js\":\"b3ab5063da91ed06\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/index.js\":\"7eb4910e9f340dae\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/propertyChildrenChecks.js\":\"741a7c53edde461c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/referencesMirror.js\":\"cab83aeb783c0697\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/rowJson.js\":\"5868d29171209a20\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/schedule.js\":\"89694e7699579abb\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/data-integrity/store.js\":\"870ce7e7b3d74706\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-maintenance/action.js\":\"b8c0750d0455cd31\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-maintenance/index.js\":\"66c688cda731d6de\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-maintenance/plugin.js\":\"16285b4917967fb6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"334067bf1f0d3d18\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/actions.js\":\"9035323ffc64d802\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/changeMarker.js\":\"c4a27be9e4a71346\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/diagnostics.js\":\"cfeab83f8815eb6b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/fileSystemAccess.js\":\"458ff911dc4ca40d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/filenames.js\":\"3be2a22d8084d1e1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/index.js\":\"3cd496adf14ef397\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/mirror.js\":\"6c0009c13ae8a584\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/runLock.js\":\"4a733cc217e59278\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/runtimeHealth.js\":\"bd154ef274445407\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/schedule.js\":\"b16fa856b6bf5b4d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/db-mirror/store.js\":\"10c6ae2e770fe52d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/default-themes/index.js\":\"d6b9d530e617732b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/default-themes/themes.js\":\"a18a9fbf030b12f8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/diagnostics/facet.js\":\"6bea542a85421c8f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/diagnostics/useDiagnostics.js\":\"2ea60c83ac211ff4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extension-prompts/dismissals.js\":\"7421b7e9ee41296b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extension-prompts/index.js\":\"c360ce38715b3a12\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extension-prompts/status.js\":\"c4b1411cad857395\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extension-prompts/store.js\":\"e4187e6b269c8e76\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"0b8fa907ac7dfddd\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extensions-settings/ExtensionsSettings.js\":\"3326bcb2ceee1d81\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extensions-settings/actions.js\":\"ef64ef89eb4212a1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extensions-settings/config.js\":\"a447056d6f9cfdc3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extensions-settings/dataExtension.js\":\"51c61904ce2f9386\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extensions-settings/effect.js\":\"cfa8fe75118416bc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extensions-settings/index.js\":\"9a17d98015995a6c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extensions-settings/propertyEditorOverride.js\":\"a1cf54109eb33f50\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extensions-settings/useToggleTree.js\":\"8bc95c6ee184776f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extract-type/ExtractTypeDialog.js\":\"b29798bd12ad12d3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"4018390f30dc2cc2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extract-type/PropertyShapePicker.js\":\"70f14e5f88a97bef\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extract-type/action.js\":\"23560339ff6ec588\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/extract-type/index.js\":\"d55a584d6f3dd101\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/find-replace/FindReplaceDialog.js\":\"a4daf9ae3114fc27\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/find-replace/HeaderItem.js\":\"9cf2f681b4ae496a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/find-replace/dataExtension.js\":\"babf2e51f8327391\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/find-replace/index.js\":\"9d21eedb8d7e50fa\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/find-replace/search.js\":\"90e6402da2a5a8f3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/find-replace/toggleStore.js\":\"c2f4fbe90121d94d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/LocationPropertyEditor.js\":\"73f1819fa973ffb9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/MapView.js\":\"e1dcce09e67d5a2a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/blockTypes.js\":\"821dfc6c9c25251f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/codeMirrorExtensions.js\":\"19633d0f7e8fb90d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/createOrFindPlace.js\":\"7e1e5de5f089d0a8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/currentLocation.js\":\"2c4ea8dddf98f03b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/dataExtension.js\":\"1b4e157d219df465\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/geoContentDecorator.js\":\"25e65493487b1b55\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/googlePlacesClient.js\":\"218c527292844ec4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/index.js\":\"a42fb2c382151a3f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/locationsPage.js\":\"49faf411a1221096\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/mapViewport.js\":\"f79ff08c48983fc6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/pickCurrentLocation.js\":\"adee23112d30d4ae\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/placeAutocomplete.js\":\"37dbcbd512bb5f19\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/placeNameCollision.js\":\"c67f88d9817d3eb4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/properties.js\":\"2a0034253ee7f633\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/propertyEditorOverrides.js\":\"c56a49e4e1dcaaf4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/query.js\":\"d511bf8f5e187ae4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/geo/usePlaceSearch.js\":\"748ee869ac358f82\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"49df3547d32bad88\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"e3417d7622c0b39a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"34fcc8eb267880fd\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/config.js\":\"dd1bcead4d611c35\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/dataExtension.js\":\"93f86b59e72d8921\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/facet.js\":\"5214f0bad96fd8ac\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/grouping.js\":\"a2c670b7f6f20456\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/index.js\":\"ea75bf272e606de1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"6d21a768b5b0a502\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/query.js\":\"21dea9750dba4661\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/resolveConfig.js\":\"1b06bcbbfbaaffca\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"474de9f6382d98d3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"2ec16643dc418e6e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/HtmlDocumentContent.js\":\"918ec04b9a63052f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/HtmlFrame.js\":\"e0f27e917d6ba262\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/actions.js\":\"b699f78d461e0624\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/blockType.js\":\"0aed6a3f0e1f196a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/confirmRunScripts.js\":\"c9586ff76ec553ea\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/dataExtension.js\":\"81d955b4e45131aa\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/frameAnnotations.js\":\"32e142701f8342f7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/frameDocument.js\":\"9103bccbe1399459\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/frameTheme.js\":\"0c137888bf5cd904\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/index.js\":\"6c1078c35f018aa3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/scriptConsent.js\":\"1a0425a5d98882bb\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/sourceMap.js\":\"8fe7e47ae9c59321\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/html-document/useDocumentScripts.js\":\"14ecab5156c883d9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/interaction-metrics/index.js\":\"265a5ce36f5a834a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/interaction-metrics/record.js\":\"9d5b14bcd5ebae92\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/interaction-metrics/recordStore.js\":\"80a1fe79e57ca0c1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/interaction-metrics/responsiveness.js\":\"83adbca134ae37df\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/interaction-metrics/schedule.js\":\"c7c9fc5437c52bcb\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/interaction-metrics/sessionContext.js\":\"9e14ee3b18ca3225\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"9579c7ac96d1a31d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"07ece6ada592a8e8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/actions.js\":\"573ed9dc1ec71a85\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/config.js\":\"e264d5bd1989bc5c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/dataExtension.js\":\"442ab9ff91cbcc58\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/effect.js\":\"1733b0b14b89be30\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/index.js\":\"89047606f2098f56\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/keyCapture.js\":\"fa3868209096ebc5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/overrideStore.js\":\"41acd5700b66bb03\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"31c8a3cda9227b09\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/left-sidebar/HeaderItem.js\":\"9b58d5f058269b05\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/left-sidebar/LeftSidebar.js\":\"e121a59c38377400\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/left-sidebar/actions.js\":\"3bb51a93b96a1ff2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/left-sidebar/facet.js\":\"99824ba25deaff0b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/left-sidebar/index.js\":\"77c4c42dfc4ccf85\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/left-sidebar/shortcuts.js\":\"ee11f25371991eda\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/left-sidebar/toggleStore.js\":\"313a2630404d6320\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/merge-blocks/MergePicker.js\":\"dced45001cbfa522\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/merge-blocks/index.js\":\"9ab5e3a4ac1ff9f0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/merge-blocks/mergeAction.js\":\"784aa4d76e82abb7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/merge-blocks/strategy.js\":\"cabca480d4ab8943\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-bottom-nav/Button.js\":\"e275d9719f60fa39\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"764082a65bfa4514\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-bottom-nav/defaultItems.js\":\"2cebc5594a235467\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-bottom-nav/facet.js\":\"42d9a855eb38a1fb\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-bottom-nav/index.js\":\"bbaaca42a999f3d3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"b5f8c916b172daa4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-keyboard-toolbar/actions.js\":\"95d452dda4ca32f6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"a3d686167cd72a99\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-keyboard-toolbar/facet.js\":\"6c65baf936e9cbe0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/mobile-keyboard-toolbar/index.js\":\"c3c7ff14beaf9619\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/move-blocks/MoveDestinationPicker.js\":\"839d09a579cb7bc7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/move-blocks/blockSubtreeMembership.js\":\"3d17ec71ae664f1a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/move-blocks/contextMenuItem.js\":\"18ca16613ae49692\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/move-blocks/index.js\":\"81f76d1fbf145759\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/move-blocks/moveAction.js\":\"39ebb03273412f5c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/move-blocks/moveBlocks.js\":\"33763d60a2bf76b3\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/move-blocks/selectionAfterMove.js\":\"2f3945463e092a5b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/onboarding/TutorialBanner.js\":\"5fec6e7c240c2674\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/onboarding/action.js\":\"59df33c038cb0009\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/onboarding/bannerDismissal.js\":\"4d635ef26946e6eb\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/onboarding/documents/cheatSheet.js\":\"1aef654a149675ce\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/onboarding/index.js\":\"23be66c26097bc39\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/onboarding/keys.js\":\"144b555ab27dbe6c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/onboarding/landing.js\":\"cfc124c304a2f164\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/onboarding/outline.js\":\"338da0454f42e97d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/onboarding/seed.js\":\"297cfe932fe09093\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/PerfTrendDialog.js\":\"fc19506252b9ac28\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/analyze.js\":\"11c85cc45b714727\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/diagnosticsSource.js\":\"98aec89ed720ac31\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/index.js\":\"a53b0923f961d3cf\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/load.js\":\"ca5b3f9aabd39efc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/monitorRun.js\":\"7edc000ae98eafe4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/schedule.js\":\"c8967efa6baec428\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/series.js\":\"b77adfb7b64b26c6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/store.js\":\"4b1afbb0b91e24fb\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/trendAction.js\":\"04fa71d9ef035cd1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/perf-monitor/verdict.js\":\"67614f5fa713920b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/plain-outliner/clickToEditAction.js\":\"e35ea14d570dbb4b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/plain-outliner/index.js\":\"33b9186aa41d68fe\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/plain-outliner/interactions.js\":\"cd9f874b7a204d5b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"98fc0c3492609616\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/properties-migration/MigrationGate.js\":\"4b2fcc116f4d5616\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/properties-migration/MigrationGateDialog.js\":\"8b601ab2ccef4ebd\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/properties-migration/action.js\":\"8dac44860f923ade\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/properties-migration/index.js\":\"36726a3fc8d7d83c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/properties-migration/localRunMessage.js\":\"70a69bb9c6533faa\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/properties-migration/plugin.js\":\"901fd919680bb994\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/properties-migration/progressReport.js\":\"315cb0b445a471bd\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/properties-migration/sweepProgress.js\":\"23229f02e76483be\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/property-rows/FieldRowRenderer.js\":\"355eb4e7f1a45486\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/property-rows/ValueRowRenderer.js\":\"b4658e1ff7c73be9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/property-rows/actions.js\":\"d5f69f242a3f124f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/property-rows/autocomplete.js\":\"79ed9e2830c8c473\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/property-rows/fieldRow.js\":\"b412f2ed7a5ce0c5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/property-rows/index.js\":\"129a2956edaa16d2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/property-rows/referenceWarning.js\":\"eb91ccba125907b6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/property-rows/valueAutocomplete.js\":\"81108aab94837327\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/property-rows/valueSchema.js\":\"14555f9fadbb3b86\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/quick-find/HeaderItem.js\":\"a05462964438f56f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/quick-find/QuickFind.js\":\"5c21f851005829ef\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/quick-find/index.js\":\"50c6bb9d1fcc08c1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/quick-find/recents.js\":\"05ab209db581dc24\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/quick-find/resultItems.js\":\"36af2d251adad05a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/quick-find/selection.js\":\"61b1924c18804d8d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/quick-find/toggleStore.js\":\"a5c4b1e070e34943\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/recents/HeaderItem.js\":\"ac9d46105c86eaac\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/recents/RecentsPageBlockRenderer.js\":\"421aea1708c2e222\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/recents/grouping.js\":\"37e4a2a2d47a7e34\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/recents/index.js\":\"30efd27a5e5ac6ac\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/recents/target.js\":\"e9d326454c896905\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/codeMirrorExtensions.js\":\"b16e7c61028a5414\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/contentPrefill.js\":\"6ccf4823c32c63b7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/dataExtension.js\":\"78fca4950d342b0b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/index.js\":\"5c292139d1715c2d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"64aa1647a15c1535\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/invalidation.js\":\"e8b19606e07603e6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/localSchema.js\":\"9d01fd8ff3993e5e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/markdown/blockrefs/index.js\":\"27504737ae9b2be1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"b4209b148c48f893\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/markdown/index.js\":\"5ed3f1f23df45809\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/markdown/referenceNode.js\":\"c5d2979defd0e8bc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/markdown/remark-reference-occurrences.js\":\"3bf4c9d585fb9b6f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"3b2fa0eb9213152d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/markdown/wikilinks/index.js\":\"d0b472bb83c22d44\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"13a3b80a8edb4377\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"7a3bbfef62f673a4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/mergeRetargetProcessor.js\":\"1d038f66cf6236b1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/parseFence.js\":\"213c042e3b0405ba\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/referenceParser.js\":\"cd9a24b134e86411\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/referenceProjection.js\":\"ea08b79d881b5b50\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/referencesProcessor.js\":\"216344e94bd0d071\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/renameProcessor.js\":\"49e6f16a8e38876f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/references/spanReplacement.js\":\"c153d27aad9f6801\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/rich-paste/htmlToOutline.js\":\"b249fe37b542152e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/rich-paste/index.js\":\"4ebfecf149f07d41\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/rich-paste/normalizeClipboardDom.js\":\"cc98c0a4c195164d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/rich-paste/pasteDecision.js\":\"29d3ba3d995da7f9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/action.js\":\"e72aaf63f68890fc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/blockIds.js\":\"7c0fc06a66c3ba08\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/content.js\":\"94acd4c784bbbbfa\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/effect.js\":\"372c48cb8a013b06\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/ids.js\":\"bc1fbe5b03fed562\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/import.js\":\"b4ac2e6b0b37d741\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/index.js\":\"0928517c520dc6ed\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/plan.js\":\"65c8dbfc5a0cc4b9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/plugin.js\":\"a2e53898cb843b96\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/promotion.js\":\"54c49cdadd515d08\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/properties.js\":\"1838df76e070d6c4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/references.js\":\"f5c5fc953657fcf5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/report.js\":\"2a9a567b5d526b62\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/roamMemo.js\":\"90db8ae75a48172a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/runtime.js\":\"a869546404f8e692\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/schemaReconciliation.js\":\"845062e6007bbf06\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/srsMarkers.js\":\"38bc9151adeedc5b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/todo.js\":\"63804d8dc9c1fb7f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/typeCandidates.js\":\"c336de92913d9d52\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/roam-import/types.js\":\"aadf948e545c7c98\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/search-health/index.js\":\"7da88a9d46a6276f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/search-health/store.js\":\"127d757b445a0032\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/shortcut-help/HeaderItem.js\":\"b98b46c58e4930f9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"3f4c9364eb1d836f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/shortcut-help/index.js\":\"e456b830b6f110da\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/shortcut-help/model.js\":\"9f26a8c0e6dba9fe\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/shortcut-help/toggleStore.js\":\"84fd168ce0213408\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/shortcut-help/useKeyInspector.js\":\"307c616236416b87\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"3213e315bc650e38\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/spatial-navigation/ShellDecorator.js\":\"ce45b9827e35339d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/spatial-navigation/actions.js\":\"dd3ecb5579b33b0f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/spatial-navigation/exclusionsFacet.js\":\"51b86f351a56dab4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/spatial-navigation/index.js\":\"4e6e5876fe754a7a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/spatial-navigation/shell.js\":\"20443ea619903ef5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/spatial-navigation/surface.js\":\"4791a2a5085e0de4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/spatial-navigation/walker.js\":\"0634498c4dba2010\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/RescheduleToast.js\":\"c45dacec324b0800\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/dataExtension.js\":\"cdb436bf678df3d4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/index.js\":\"b3bf8b18ee229131\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/indicator.js\":\"0b7bf908cbfe2c92\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/moveSrsState.js\":\"f06529136deda9a8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"b7faf570e367deaf\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/scheduler.js\":\"cc54feec72f32a40\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/schema.js\":\"6f9b70b61b579899\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"eb9fb97295a0bd55\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/srsClipboard.js\":\"ecfc38c54b78b49a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"4941fd329f187888\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/DailyNoteReviewHint.js\":\"85e01d50960182cc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/DeckPicker.js\":\"df6542273cba706e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/ReviewControls.js\":\"30aa81feb21fd608\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/ReviewDeckRenderer.js\":\"d37d598057240bdc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/ReviewSession.js\":\"8b86ea4bb3c9e6e5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/actions.js\":\"7e97c34a46392ab9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/archive.js\":\"e6f00d5a1ad3a76b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/dataExtension.js\":\"3b7bad958f8f6a3d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/deck.js\":\"51853d58aa5f79eb\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/dueQuery.js\":\"ffffa3de640b08a0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/gradeDecision.js\":\"eb8e8380438af1bb\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/index.js\":\"4f7c66bfbf17406e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/keyHints.js\":\"9b8be3925951ae12\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/reviewCardLayout.js\":\"a87c5b9097325da5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/reviewProgress.js\":\"b84fa4882b815582\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/schema.js\":\"cf08f968d59b7a64\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/srs-review/useDueCards.js\":\"3f473356df32903c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/startup-metrics/index.js\":\"282238d15820b58f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/startup-metrics/record.js\":\"d1c7adbff480e119\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/storage-persistence/index.js\":\"57709e81a2b633d4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/storage-persistence/persistenceStatus.js\":\"20e4e6bd3e10455f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/storage-persistence/requestAction.js\":\"c24605c811a1cd9d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/supertags/TypeChipsDecorator.js\":\"1ed44cadc9893fac\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/supertags/codeMirrorExtensions.js\":\"eb182f6ac7090e5e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/supertags/index.js\":\"d2d90d431851ad47\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/supertags/typeAutocomplete.js\":\"e7391e0cd7f7374a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"db181f880f1ad1b8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/swipe-quick-actions/actions.js\":\"b6aa6e73bbc7ce37\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/swipe-quick-actions/anchor.js\":\"0de858fb8bae0221\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/swipe-quick-actions/events.js\":\"a5c9978b01047c1a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/swipe-quick-actions/gestureActions.js\":\"be8dd5d705a5c659\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/swipe-quick-actions/index.js\":\"b034996a5094e156\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"37b2e715f108c02a\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/sync-metrics/collect.js\":\"4f8bd9ef1b6d4bcc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/sync-metrics/index.js\":\"6860dbdd6c6ee2c4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/sync-metrics/record.js\":\"46d3f232c0f53866\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/system-status/RejectionDialog.js\":\"5cd7353191b723a8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/system-status/SystemStatusHeaderItem.js\":\"48ff64cb136149cf\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/system-status/index.js\":\"18b171affbe2e987\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/system-status/model.js\":\"7aabc7e661c1d7c9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/system-status/queueCounts.js\":\"22c19c1b3dc784ac\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/system-status/rejectedHelpers.js\":\"e3e144334d4dc92d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/system-status/rematerializeAction.js\":\"a1d39737d2736ea0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/system-status/useHysteresis.js\":\"54396196ba94c604\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/ColumnHeaders.js\":\"1a1b3188f871526f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/QueryUi.js\":\"ca639280b82ea127\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/TableLayout.js\":\"67700c480c99451b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/actions.js\":\"73541b1654a9ed21\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/cellEdits.js\":\"8cd2ad1062980561\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/childrenViews.js\":\"6d3c72a9f56ab412\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/columns.js\":\"a18d75e4c2c4442f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/controller.js\":\"74dd798aeac008d4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/convert.js\":\"d89a70e7480f6fb1\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/dataExtension.js\":\"f502993e746d7ae4\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/index.js\":\"2dbd8a40ee65433d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/keys.js\":\"6fb2dffedde8583b\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/model.js\":\"b5b7950b7e3ee988\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/query/QueryText.js\":\"e966a3b1b97fbbdd\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/query/backfill.js\":\"23e214f340f52b36\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/query/completion.js\":\"05c237e0e0cc9c3f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/query/format.js\":\"51a490662d69b834\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/query/parse.js\":\"e20694edc1fde7e5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/query/queryValue.js\":\"dc592b1d8cd83ef9\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/query/registrations.js\":\"6728c561f72b7189\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/query/source.js\":\"6d342d5adf3c4df2\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/registry.js\":\"317c20f522e42f98\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/rowGutter.js\":\"38bdee4f271d0a6e\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/rowVerbs.js\":\"146f7286dd02b4bd\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/schema.js\":\"bbde4df457735760\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/tables/sort.js\":\"a2d723904bff6ee6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/theme-toggle/effect.js\":\"5a4fc422788b1aaa\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/theme-toggle/index.js\":\"d9a73544df25bdf8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/theme-toggle/theme.js\":\"3dd03405e7ecf431\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/todo/actions.js\":\"9808289523cf34d6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/todo/dataExtension.js\":\"c22215a5e919e326\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/todo/index.js\":\"2f85b15ad50eb445\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/todo/schema.js\":\"3dd7e1238deebff0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/touch-selection/TouchSelectionLayer.js\":\"4025ce8d1e4f8d2f\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/touch-selection/actions.js\":\"7431ef1cf8815fa6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/touch-selection/defaultItems.js\":\"bca6557b404784fb\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/touch-selection/facet.js\":\"f96fd56709a51d06\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/touch-selection/holdRecognizer.js\":\"b5796cbeb6aa9768\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/touch-selection/index.js\":\"5c837fbf98d32214\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/update-indicator/UpdateIndicator.js\":\"ba27fd6ebfe9cf29\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/update-indicator/index.js\":\"a610c0d2800500c5\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/update-indicator/loadTimes.js\":\"3f26eac43db6d5ea\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/VideoNotesRenderer.js\":\"5e17152178a4dfd7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/VideoPlayerRenderer.js\":\"fc2887b911066ff0\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/VideoTimeStamp.js\":\"3d03b94cc928490d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/actions.js\":\"5be8fb2a608e4694\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/index.js\":\"be410617b0fe3e28\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/markdown.js\":\"2d584d8dc927ac19\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/notes.js\":\"5988f4bfd80c9fea\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/registry.js\":\"24043c884db84b60\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/remark-timestamps.js\":\"01c595abd19230b7\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/video-player/view.js\":\"97bcac1cb6f25a94\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/vim-link-hints/LinkHints.js\":\"15790abc23f188e8\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/vim-link-hints/index.js\":\"89e3af0944aa5a9c\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/vim-link-hints/model.js\":\"2677984ef5dbcf6d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/vim-link-hints/settings.js\":\"51c2c66815700104\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/vim-normal-mode/actions.js\":\"793eaf50592be9e6\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/vim-normal-mode/index.js\":\"f359168f558edcbc\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/vim-normal-mode/interactions.js\":\"1b43cfb0fdde841d\",\"/knowledge-medium/pr-preview/pr-1985/src/plugins/workspace-header/index.js\":\"5d325f7bf230dd8f\",\"/knowledge-medium/pr-preview/pr-1985/src/registerServiceWorker.js\":\"d47107ec40ef6e07\",\"/knowledge-medium/pr-preview/pr-1985/src/requestPersistentStorage.js\":\"5ff1d8a6b8ed703e\",\"/knowledge-medium/pr-preview/pr-1985/src/services/authRequestDeadline.js\":\"0eb54a82d75fb732\",\"/knowledge-medium/pr-preview/pr-1985/src/services/authStorage.js\":\"f3b68b9e17b19510\",\"/knowledge-medium/pr-preview/pr-1985/src/services/powersync.js\":\"a75a7450be0b0c9e\",\"/knowledge-medium/pr-preview/pr-1985/src/services/supabase.js\":\"a695765fb4c302c8\",\"/knowledge-medium/pr-preview/pr-1985/src/services/uploadErrorClassifier.js\":\"21f25399996a7815\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/ActiveContexts.js\":\"8d633c6272f218fa\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/HotkeyReconciler.js\":\"fb34e9b61fc5d195\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/WipeLocalDataDialog.js\":\"f2339de9f4d33fdb\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/actionDispatch.js\":\"0deb92877e07baf9\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/actionKeyHints.js\":\"56985ef11b465ebd\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/actionRefItems.js\":\"f4702d7af98d0426\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/applyKeybindingOverrides.js\":\"d34b531b64482f48\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/blockActions.js\":\"592922865c62d07b\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/blockMergeGesture.js\":\"1d89d39fccc04b62\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/canonicalizeChord.js\":\"5ecca32e205e6dec\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/defaultContexts.js\":\"9fdaecb4acd2d2b6\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/defaultShortcuts.js\":\"8dc80a6959cbe951\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/effectiveActions.js\":\"d85b87c2ef044815\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/formatChord.js\":\"00c1a9d26458142c\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/gestureAction.js\":\"db44b33646aedee4\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/gestureBinding.js\":\"99c21314ca359283\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/holdRegistry.js\":\"85af40923ccb8fa7\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/keybindingConflicts.js\":\"a33b32c65e1da5f5\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/keybindingOverrides.js\":\"a74014c95f08d82a\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/pointerAction.js\":\"2b4c16e43cd70d84\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/resolve.js\":\"23a23cde90153621\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/runAction.js\":\"7fce1171a36b7ccf\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/sequenceMatcher.js\":\"93870383c10acead\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/types.js\":\"25bd0aa4be079b10\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/useActionContext.js\":\"7a26f32e72766494\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/useActionDiscovery.js\":\"58379ca30b2bea57\",\"/knowledge-medium/pr-preview/pr-1985/src/shortcuts/utils.js\":\"ee27c7b4ae7b6a6e\",\"/knowledge-medium/pr-preview/pr-1985/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1985/src/sw/bootStore.js\":\"300ad8ba0bc35487\",\"/knowledge-medium/pr-preview/pr-1985/src/sw/previewDatabases.js\":\"1bdb2c43ff577424\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/byteTransform.js\":\"e3db3a4e70d3eaf8\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/attachmentCleaner.js\":\"2162f08709cda98a\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/bundle/attachmentParts.js\":\"56e3e6090c1edf54\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/bundle/bundleParts.js\":\"eab3ba4e199a3131\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/bundle/bundleRecord.js\":\"f25e9ebebfd2df66\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/bundle/manifest.js\":\"bf8d1695f2fcc42b\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/bundle/takeBundle.js\":\"d08bb5be983493b5\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/bundle/verifyBundle.js\":\"b201e2a01a413587\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/cleaningStage.js\":\"c6d29995586c0458\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/conversionKey.js\":\"bef89ad772cb920b\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/conversionServer.js\":\"028992c21a304e70\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/flip.js\":\"eabd9fd0d4710893\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/flipAttempts.js\":\"c26d7d73460bd65c\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/pages.js\":\"7df67a6cbd37b3d4\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/preflight.js\":\"9c8c6c72a64055b0\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/reseal.js\":\"0319fd7594dafd26\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/runConversion.js\":\"5108fba7539c6336\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/runLock.js\":\"c2fb3a0ba14b26b7\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/sealing.js\":\"021d54332267679d\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/sealingStage.js\":\"0e65add713b63f57\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/stage.js\":\"bb3d668303ea39eb\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/conversion/verifyReseal.js\":\"9ebed53046ee4527\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/aad.js\":\"f17602a9e6e8e2ad\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/aead.js\":\"05029e76dba85199\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/base32.js\":\"53bd220fa2ab7651\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/base64url.js\":\"f3ec785b824703d9\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/binaryEnvelope.js\":\"0ae27d2826818412\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/byteAead.js\":\"db93fb506782b6f8\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/canary.js\":\"6f29e75c08a81bda\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/contentHash.js\":\"8d46855bd5e07491\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/contentKey.js\":\"f6d2571e0dd24bdc\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/derivedIdNamespace.js\":\"34dbe3eaf6d38e09\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/envelope.js\":\"c00b5f6b7d650a21\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/hex.js\":\"a51224b5291fb416\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/sha256Hex.js\":\"550d60d96da15688\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/crypto/workspaceKey.js\":\"9bd4ea4593aadd9f\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/conversionState.js\":\"5bb282eb75dad960\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/flows/createEncryptedWorkspace.js\":\"70f371c96279e20a\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/flows/pastedKey.js\":\"b3fb7f70090ccb26\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"846cff699ad5c517\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/flows/upgradeWorkspacePin.js\":\"80d7b0cc7403cbd4\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/keyStore.js\":\"ee88989b83474318\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/mintWorkspaceKey.js\":\"4361220d5ef38e0d\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/modePin.js\":\"37aa93644386ed72\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/openWorkspaceKeys.js\":\"a5477347393f068d\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/resolveWorkspaceEntry.js\":\"6db4433d7e04e1bc\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/resolver.js\":\"64b86d0bac57dfbf\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/keys/workspaceAccess.js\":\"11b2124984d0d104\",\"/knowledge-medium/pr-preview/pr-1985/src/sync/transform.js\":\"416d999c04e39d29\",\"/knowledge-medium/pr-preview/pr-1985/src/themeBootDefaults.js\":\"41eac88009e19429\",\"/knowledge-medium/pr-preview/pr-1985/src/types.js\":\"fe0a6fbd541a2008\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/ClientLocalSettings.js\":\"59faec80d6f4c68a\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/abortableSleep.js\":\"8a277ba984b134e8\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/array.js\":\"19c0c2df5797846e\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/backlinkAutocomplete.js\":\"3dd23e6010bca08c\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/blockCrumbs.js\":\"813657160db5e8a3\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/blockrefAutocomplete.js\":\"6ca6c5d781d0f1d3\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/cadencedIdleJob.js\":\"d774354ac40f521c\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/callbackSet.js\":\"53d23acf9a0e81c6\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/clientId.js\":\"567db8385f515615\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/codemirror.js\":\"e890afe4152f521b\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/codemirrorCompletion.js\":\"2aad38836ed538b0\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/copy.js\":\"fcce293b95fc5168\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/dailyPage.js\":\"6c625be9c171c77a\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/dbForensics.js\":\"4c71e98ee01d2310\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/dbForensicsHooks.js\":\"7b49509ad9e96f0b\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/deleteBlockThroughUi.js\":\"cbd989308bc34990\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/dialogs.js\":\"7923971d4c248ad0\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/dom.js\":\"8d03e0c757c8bada\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/downloadBlob.js\":\"bbbdd8611533e948\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/drawnWalk.js\":\"6a0dfb0ba355a799\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/exportSqliteDb.js\":\"560db55e2fc12d53\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/fileSystemAccess.js\":\"f2d3f736e3bcfb36\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/flipSlide.js\":\"8eab43be83157845\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/fnv1a.js\":\"c068d8561e748d38\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/formatBytes.js\":\"3cb4f7fa0dffd907\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/fuzzyRank.js\":\"338f58c391cd24b2\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/idbKeyedStore.js\":\"fbf6a5c3cc338f68\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/idleCallbackPolyfill.js\":\"50c28165ea631f74\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/keyboardAwareScroll.js\":\"ecddbe5e4544220c\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/keyboardViewport.js\":\"9da05f807948e08a\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/lastWorkspace.js\":\"4e5ad6bdf0a7eb1a\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/layoutColumns.js\":\"2d67ef9cb49c4538\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/layoutSessionDom.js\":\"fb7ccf2788bdb806\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/layoutSessionId.js\":\"d3f150c321ca64b4\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/linkClickGestures.js\":\"60b73e1cf048bbcb\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/linkTargetAutocomplete.js\":\"2ba20f8f87b6103b\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/localDbCorruption.js\":\"4554d5547a91511f\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/localDbRecovery.js\":\"47a272c1fb07e1d5\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/markdownParser.js\":\"b1a7e475ec6e2fc5\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/memoize.js\":\"66223aee2814d8d2\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/nameFieldCommit.js\":\"eb54a39fff5fb6d4\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/nameList.js\":\"a0b0e291e049651a\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/navigation.js\":\"c9e514676768cdbf\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/omnilinerNamespace.js\":\"e6ebcf63748bb012\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/opfsPageScan.js\":\"8e6d49838d9b534d\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/panelClearance.js\":\"e8f7968d2dd957fe\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/panelHistory.js\":\"7de89deea0f0b625\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/panelLanes.js\":\"476670b20e3b6e74\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/panelLayoutProjection.js\":\"6feb0358d84c2e7a\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/panelScrollAnchor.js\":\"1a06aaf718fc6add\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/panelUrlFlags.js\":\"652882ca230fabf8\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/platform.js\":\"f54af41b19d33000\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/pluralize.js\":\"12a0e88952607ff0\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/propertyCreation.js\":\"951ff4be3cc19bec\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/propertyNavigation.js\":\"acd98fddf86fab66\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/propertyValueContext.js\":\"1b8ae4ab5188f550\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/react.js\":\"98cbdd1132a90fcc\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/relativeDate.js\":\"b4bfa800a3a58612\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/relativeTime.js\":\"c81ea539dac282ac\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/renderScope.js\":\"f8ce6ab55853fe44\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/resolvedThenable.js\":\"f051e5f39538ca02\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/routing.js\":\"ce09fd9a6bec8947\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/safeMode.js\":\"73ca0af5b6e8e4fb\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/scheduleIdle.js\":\"48c68c1bbb33adcf\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/screenWakeLock.js\":\"fc66f53388966e2c\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/selection.js\":\"17413117283e2c47\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/softKeyboardGrab.js\":\"897fbfca07ce7fca\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/startupTimeline.js\":\"674af0d9c9c693cd\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/state.js\":\"59472a614422c83a\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/string.js\":\"40aad4055851a445\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/surfaceZoom.js\":\"1a662236b2166286\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/time.js\":\"0898a96dcea1913a\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/toast.js\":\"1d5a7099a9a90aec\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/toggleStore.js\":\"897dd94dec092a8a\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/untilStopped.js\":\"3d366f6ab08d5fc5\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/userActivity.js\":\"8635cf00caee64bf\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/viewTransition.js\":\"97ba42303f34644a\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/viewport.js\":\"2cebeec3887bf2f7\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/webLock.js\":\"4b3e29b0a4bbddc6\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/workspaceRecovery.js\":\"1f2b9a4e6958058f\",\"/knowledge-medium/pr-preview/pr-1985/src/utils/workspaceSnapshotStore.js\":\"a811c54d6b213a17\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-compiler-runtime.js\":\"695f65bb68e875ec\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-dom-client.js\":\"8f31864b988c10ca\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-dom-server-edge.js\":\"1e6ff29ee68e885e\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-dom-server.js\":\"6ab624caf65da25d\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-dom-static-edge.js\":\"02ecf14c3f6be619\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-dom-static.js\":\"56f294d59605d3ac\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-dom-test-utils.js\":\"4cb807bb677cb9fd\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-dom.js\":\"5864a645479947a7\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react-jsx-runtime.js\":\"f71b41bab3a42f80\",\"/knowledge-medium/pr-preview/pr-1985/src/vendor/react.js\":\"2070b1a5ff089a8f\",\"/knowledge-medium/pr-preview/pr-1985/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1985/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1985/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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
